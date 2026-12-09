#!/usr/bin/env node
/**
 * ATLAS v1.4 验收 · 任务 3：回归与场景复核（纯离线，不写用户数据）。
 *
 * 用法：
 *   node scripts/verify-regression.mjs
 *
 * 覆盖：
 *   A. math-fixture 整份导出：核对 1.3.0→v1.4 Word 基线（tests/fixtures/baseline/word-baseline.json）
 *      的 303 OMML / 0 残留 / blip 22 / media 5，并用 `scripts/verify-docx.mjs` CLI 交叉检查；
 *   B. trace-fixture：用生产 `deriveLegacyTrace()` 验证旧数据状态映射（MATCHED/RECOVERED/
 *      PAGE_FALLBACK/PENDING_REVIEW/NOT_FOUND），并做仅内存的 hydration 投影对比；
 *   C. scope-fixture + `annotation-scope.ts resolveScope()`：独立重算未选题误执行率 / 已选题
 *      漏执行率 / 子题准确率 / 模糊识别率 / pending 用例；
 *   D. tests/fixtures/gray/* + `orientation-core.detectLocalOrientation()`：独立统计方向混淆
 *      矩阵、90/270 召回、错误旋转率；并用 `ensureImageOrientation()` + 注入内存 ImageOps
 *      做 App 级端到端复核（自动转正 vs 误旋转）；
 *   E. 非理科笔记本（英语阅读 / 英语听力 / 管理学）1.3.0 冻结源码 vs v1.4 当前源码导出对比，
 *      复核「非理科公式误伤」；微积分 1.3.0 vs v1.4 oMath 对照（D 报告 2020+18）。
 *
 * 输出：
 *   E:\ATLAS\09-技术文档\验收v1.4\regression-report.json
 *   E:\ATLAS\09-技术文档\验收v1.4\regression-report.md
 *   E:\ATLAS\09-技术文档\验收v1.4\word\regression\**\*.docx（证据）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TESTS = path.join(ROOT, 'tests');
const FIXTURES = path.join(TESTS, 'fixtures');

const DATA_ROOT = 'E:\\ATLAS';
const OUT_DIR = path.join(DATA_ROOT, '09-技术文档', '验收v1.4');
const WORD_DIR = path.join(OUT_DIR, 'word', 'regression');
const BUILD_DIR = path.join(OUT_DIR, '.build');
const REPORT_JSON = path.join(OUT_DIR, 'regression-report.json');
const REPORT_MD = path.join(OUT_DIR, 'regression-report.md');

const ELECTRON_STUB = path.join(TESTS, 'stubs', 'electron.ts');

const checks = [];
const anomalies = [];
const notes = [];

/** 生产源码关键文件（用于证明本次运行对应的代码版本；运行中途被改会显式报告）。 */
const SOURCE_FILES = [
  'shared/math.ts',
  'shared/math-ir.ts',
  'shared/coords.ts',
  'shared/question-number.ts',
  'shared/hierarchy.ts',
  'electron/lib/math-render.ts',
  'electron/lib/export-word.ts',
  'electron/lib/docx-verify.ts',
  'electron/lib/question-trace.ts',
  'electron/lib/trace-validate.ts',
  'electron/lib/annotation-scope.ts',
  'electron/lib/orientation-core.ts',
  'electron/lib/orientation.ts',
  'electron/lib/pagevision-core.ts',
  'electron/lib/notebooks.ts',
];

function hashSourceFiles() {
  const hashes = {};
  for (const rel of SOURCE_FILES) {
    const abs = path.join(ROOT, rel);
    hashes[rel] = fs.existsSync(abs) ? sha256(fs.readFileSync(abs)) : '(missing)';
  }
  return hashes;
}

function diffSourceHashes(before, after) {
  return Object.keys(before).filter((rel) => before[rel] !== after[rel]);
}

/** 与 key 顺序无关的计数对象比较。 */
function sameCounts(left, right) {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  for (const key of keys) {
    if ((left?.[key] ?? 0) !== (right?.[key] ?? 0)) return false;
  }
  return true;
}

/* ================================================================== */
/* 工具                                                                 */
/* ================================================================== */

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function resetDir(dir) {
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(path.resolve(WORD_DIR) + path.sep) && resolved !== path.resolve(WORD_DIR)) {
    throw new Error(`拒绝清理非验收 word 目录：${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  fs.mkdirSync(resolved, { recursive: true });
}

function check(id, name, ok, detail) {
  checks.push({ id, name, ok: Boolean(ok), detail: String(detail ?? '') });
  return ok;
}

function clip(value, maxLength) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function countBy(items, pick) {
  const counts = {};
  for (const item of items) {
    const key = String(pick(item) ?? '(none)');
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

const aliasPlugin = {
  name: 'atlas-regression-alias',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: ELECTRON_STUB }));
  },
};

async function buildBundle(entryContents, outfile) {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  await esbuild.build({
    stdin: { contents: entryContents, resolveDir: ROOT, sourcefile: 'regression-entry.ts', loader: 'ts' },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: 'inline',
    logLevel: 'silent',
    absWorkingDir: ROOT,
    plugins: [aliasPlugin],
  });
  const require = createRequire(import.meta.url);
  return require(outfile);
}

/** 读 docx 正文可见文本（document + header/footer 的 <w:t>）。 */
function docxVisibleText(api, docxPath) {
  const entries = api.readZipEntries(fs.readFileSync(docxPath));
  const chunks = [];
  for (const [name, data] of entries) {
    if (!/^word\/(?:document|header\d*|footer\d*)\.xml$/.test(name)) continue;
    const xml = data.toString('utf8');
    for (const node of xml.match(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g) ?? []) {
      const inner = node.replace(/^<w:t(?:\s[^>]*)?>/, '').replace(/<\/w:t>$/, '');
      chunks.push(api.decodeXmlEntities(inner));
    }
  }
  return chunks.join('');
}

/* ================================================================== */
/* A. math-fixture 整份导出                                            */
/* ================================================================== */

async function verifyMathFixture(api) {
  const notebook = readJson(path.join(FIXTURES, 'notebooks', 'math-fixture.json'));
  const baseline = readJson(path.join(FIXTURES, 'baseline', 'word-baseline.json'));
  const outDir = path.join(WORD_DIR, 'math-fixture');
  resetDir(outDir);
  const result = await api.exportNotebookWord(notebook, { dataRoot: path.join(FIXTURES, 'data'), outDir });
  const expected = result.math
    ? { formulas: result.math.formulas, rendered: result.math.rendered, degraded: result.math.degraded, issues: result.math.issues }
    : undefined;
  const verification = api.verifyDocxFile(result.path, expected);
  const entries = api.readZipEntries(fs.readFileSync(result.path));
  const documentXml = entries.get('word/document.xml')?.toString('utf8') ?? '';
  const mediaFiles = [...entries.keys()].filter((name) => name.startsWith('word/media/'));
  const visibleText = docxVisibleText(api, result.path);
  const residue = {
    dollar: (visibleText.match(/\$/g) ?? []).length,
    latexCommand: (visibleText.match(/\\[a-zA-Z]+/g) ?? []).length,
    caretBrace: (visibleText.match(/\^\{|_\{/g) ?? []).length,
    unicodeMathGlyphs: (visibleText.match(/[²³√∫∑∞π≤≥≠≈→α-ωΑ-Ω]/g) ?? []).length,
    limText: (visibleText.match(/(?:^|[^A-Za-z])lim\s*\(/g) ?? []).length,
  };
  const paragraphs = (documentXml.match(/<w:p[\s>]/g) ?? []).length;
  const blipRefs = (documentXml.match(/<a:blip[\s>]/g) ?? []).length;

  // CLI 交叉检查（与 docx-verify 同一实现，验证 scripts/verify-docx.mjs 可用）
  const cliReportPath = path.join(outDir, 'verify-docx-cli.json');
  const cliRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-docx.mjs'), result.path, '--json-out', cliReportPath], {
    cwd: ROOT,
    stdio: 'ignore',
    windowsHide: true,
  });
  const cliReport = fs.existsSync(cliReportPath) ? readJson(cliReportPath) : null;

  const section = {
    fixture: 'tests/fixtures/notebooks/math-fixture.json',
    outDir,
    docx: result.path,
    bytes: result.bytes,
    exportMath: result.math ?? null,
    verification,
    cli: {
      exitCode: cliRun.status,
      reportPath: cliReportPath,
      oMath: cliReport?.oMath ?? null,
      strayDelimiters: cliReport?.strayDelimiters ?? null,
      latexLeaks: cliReport?.latexLeaks ?? null,
      unicodeMath: cliReport?.unicodeMath ?? null,
      ok: cliReport?.ok ?? null,
      issues: cliReport?.issues ?? [],
    },
    docxFacts: {
      oMath: verification.oMath,
      oMathPara: verification.oMathPara,
      paragraphs,
      blipRefs,
      mediaFiles: mediaFiles.length,
      residue,
      appendixMath: visibleText.includes('公式转换异常'),
      appendixTrace: visibleText.includes('题目与原图溯源'),
      visibleTextLength: visibleText.length,
    },
    v134Baseline: {
      oMath: baseline.docx?.oMath ?? null,
      oMathPara: baseline.docx?.oMathPara ?? null,
      blipRefs: baseline.docx?.blipRefs ?? null,
      mediaFiles: baseline.docx?.mediaFiles ?? null,
      paragraphs: baseline.docx?.paragraphs ?? null,
      bytesApprox: baseline.docx?.bytesApprox ?? null,
      residue: baseline.residue ?? null,
    },
  };

  check('A1', 'math-fixture：oMath=303（1.3.0→v1.4 Word 基线）', verification.oMath === 303, `oMath=${verification.oMath}`);
  check('A2', 'math-fixture：oMathPara=0（docx 9.16.2）', verification.oMathPara === 0, `oMathPara=${verification.oMathPara}`);
  check('A3', 'math-fixture：$ / LaTeX / Unicode 残留=0', verification.strayDelimiters === 0 && verification.latexLeaks === 0 && verification.unicodeMath === 0, JSON.stringify({ dollar: verification.strayDelimiters, latex: verification.latexLeaks, unicode: verification.unicodeMath }));
  check('A4', 'math-fixture：blipRefs=22 / mediaFiles=5（与基线一致）', blipRefs === baseline.docx?.blipRefs && mediaFiles.length === baseline.docx?.mediaFiles, `blipRefs=${blipRefs}, mediaFiles=${mediaFiles.length}`);
  check('A5', 'math-fixture：image 引用数=22 = 题目 17 + 画书 3 + 封面 2（与基线一致）', blipRefs === 22, `blipRefs=${blipRefs}`);
  check('A6', 'math-fixture：ExportResult.math 与 DOCX oMath 对齐、degraded=0、issues=0',
    result.math?.rendered === verification.oMath && result.math?.degraded === 0 && result.math?.issues === 0,
    JSON.stringify(result.math));
  check('A7', 'math-fixture：raw 可见文本无异常附录', section.docxFacts.appendixMath === false && section.docxFacts.appendixTrace === false, `mathAppendix=${section.docxFacts.appendixMath}, traceAppendix=${section.docxFacts.appendixTrace}`);
  check('A8', 'scripts/verify-docx.mjs CLI：退出码 0 且与 docx-verify 结论一致', cliRun.status === 0 && cliReport?.oMath === verification.oMath && cliReport?.strayDelimiters === verification.strayDelimiters, `exit=${cliRun.status}, cli oMath=${cliReport?.oMath}, cli $=${cliReport?.strayDelimiters}`);
  check('A9', 'math-fixture：段落数 480（基线）', paragraphs === baseline.docx?.paragraphs, `paragraphs=${paragraphs}，基线 ${baseline.docx?.paragraphs}`);
  check('A10', 'math-fixture：docx 字节数 ≈63488（基线，允许时间戳字节波动）', Math.abs((result.bytes ?? 0) - (baseline.docx?.bytesApprox ?? 0)) <= 1024, `bytes=${result.bytes}, 基线≈${baseline.docx?.bytesApprox}`);

  return section;
}

/* ================================================================== */
/* B. trace-fixture：deriveLegacyTrace / hydration 状态映射             */
/* ================================================================== */

function traceHydrationProjection(api, notebook) {
  const clone = JSON.parse(JSON.stringify(notebook));
  clone.questions = Array.isArray(clone.questions) ? clone.questions : [];
  clone.sourceImages = Array.isArray(clone.sourceImages) ? clone.sourceImages : [];
  const imageOf = (question) =>
    clone.sourceImages.find((image) => image.id === question.sourceImageId) ??
    (question.page !== null && question.page !== undefined
      ? clone.sourceImages.find((image) => image.page === question.page)
      : undefined) ??
    (clone.sourceImages.length === 1 ? clone.sourceImages[0] : undefined) ??
    null;
  const pageImageOf = (image) => {
    if (!image) return null;
    const standardWidth = image.width || image.orientation?.standardSize?.width || 0;
    const standardHeight = image.height || image.orientation?.standardSize?.height || 0;
    const originalSize = image.orientation?.originalSize;
    return {
      id: image.id,
      relPath: image.relPath,
      page: image.page,
      standardWidth,
      standardHeight,
      originalWidth: originalSize?.width ?? image.originalWidth ?? standardWidth,
      originalHeight: originalSize?.height ?? image.originalHeight ?? standardHeight,
      orientation: image.orientation?.appliedRotation ?? 0,
      legacyOriginal: !image.originalRelPath,
    };
  };
  let changed = 0;
  for (const question of clone.questions) {
    const before = JSON.stringify(question);
    const image = imageOf(question);
    if (!question.trace) {
      const trace = api.deriveLegacyTrace(question, image ? pageImageOf(image) : null);
      if (trace) question.trace = trace;
    }
    if (!question.screenshotStatus) {
      question.screenshotStatus =
        question.trace?.screenshot.status ?? api.screenshotStatusFromCropStatus(question.cropStatus);
    }
    if (!question.cropStatus && question.screenshotStatus) {
      question.cropStatus = api.cropStatusFromScreenshotStatus(question.screenshotStatus);
    }
    if (JSON.stringify(question) !== before) changed += 1;
  }
  return { clone, changed };
}

async function verifyTraceFixture(api) {
  const notebook = readJson(path.join(FIXTURES, 'notebooks', 'trace-fixture.json'));
  const questions = notebook.questions;

  // (a) 现状 hydration：fixture 已带 trace/screenshotStatus，hydration 应为 no-op
  const asIs = traceHydrationProjection(api, notebook);
  const asIsStatuses = countBy(notebook.questions, (question) => question.screenshotStatus ?? question.trace?.screenshot?.status);

  // (b) 旧数据投影：剥掉 trace/screenshotStatus，模拟 1.3.0 数据，再按生产 hydration 逻辑推导
  const legacyNotebook = JSON.parse(JSON.stringify(notebook));
  for (const question of legacyNotebook.questions) {
    delete question.trace;
    delete question.screenshotStatus;
  }
  const legacy = traceHydrationProjection(api, legacyNotebook);
  const legacyStatuses = countBy(legacy.clone.questions, (question) => question.screenshotStatus);

  // 逐题对比 recorded（六阶段实际结果）vs legacy-derived
  const perQuestion = notebook.questions.map((recorded, index) => {
    const derived = legacy.clone.questions[index];
    const trace = derived.trace;
    const complete =
      Boolean(trace) &&
      trace.questionId === derived.id &&
      typeof trace.sourceImageId === 'string' &&
      typeof trace.sourcePage === 'number' &&
      trace.coordSpace === 'standard' &&
      Array.isArray(trace.screenshot?.attempts);
    return {
      id: recorded.id,
      number: recorded.number,
      cropStatus: recorded.cropStatus,
      recordedStatus: recorded.screenshotStatus ?? recorded.trace?.screenshot?.status ?? null,
      derivedStatus: derived.screenshotStatus ?? null,
      match: (recorded.screenshotStatus ?? recorded.trace?.screenshot?.status ?? null) === (derived.screenshotStatus ?? null),
      derivedTraceComplete: complete,
      derivedSourcePage: trace?.sourcePage ?? null,
      derivedBbox: trace?.bbox ?? null,
      derivedPageFallback: trace?.screenshot?.pageFallback ?? null,
      derivedValidated: trace?.screenshot?.validated ?? null,
      derivedRecovered: trace?.screenshot?.recovered ?? null,
      derivedAttempts: trace?.screenshot?.attempts?.length ?? null,
    };
  });
  const mismatches = perQuestion.filter((item) => !item.match);

  const mappingTable = ['verified', 'corrected', 'repaired', 'unverified', 'failed', undefined].map((value) => ({
    cropStatus: value ?? '(缺失)',
    status: api.screenshotStatusFromCropStatus(value) ?? null,
  }));

  const section = {
    fixture: 'tests/fixtures/notebooks/trace-fixture.json',
    questions: questions.length,
    asIsHydration: {
      statuses: asIsStatuses,
      changedQuestions: asIs.changed,
    },
    legacyDerived: {
      statuses: legacyStatuses,
      changedQuestions: legacy.changed,
      perQuestion,
      mismatches,
    },
    cropStatusToStatusMapping: mappingTable,
    reference: 'tests/recovery.test.ts / tests/traceability.test.ts 已有断言：verified→MATCHED、corrected/repaired→RECOVERED、unverified→PENDING_REVIEW、failed→NOT_FOUND',
  };

  const expectedRecorded = { MATCHED: 2, RECOVERED: 1, PAGE_FALLBACK: 1, PENDING_REVIEW: 2, NOT_FOUND: 0 };
  check('B1', 'trace-fixture：现状 hydration 不改动已有 trace/screenshotStatus', asIs.changed === 0, `changedQuestions=${asIs.changed}`);
  check('B2', 'trace-fixture：现状状态分布 = recorded（MATCHED 2 / RECOVERED 1 / PAGE_FALLBACK 1 / PENDING_REVIEW 2）',
    sameCounts(asIsStatuses, expectedRecorded), JSON.stringify(asIsStatuses));
  check('B3', 'trace-fixture：旧数据投影状态映射与 cropStatus 一一对应（MATCHED 1 / RECOVERED 2 / PENDING_REVIEW 2 / NOT_FOUND 1）',
    sameCounts(legacyStatuses, { MATCHED: 1, RECOVERED: 2, PENDING_REVIEW: 2, NOT_FOUND: 1 }), JSON.stringify(legacyStatuses));
  check('B4', 'trace-fixture：旧数据 trace 推导完整（questionId===id、sourceImageId/Page、coordSpace、attempts 数组）',
    perQuestion.every((item) => item.derivedTraceComplete), JSON.stringify(perQuestion.map((item) => ({ id: item.id, complete: item.derivedTraceComplete }))));
  check('B5', 'trace-fixture：cropStatus→status 映射与生产定义一致（5 值）',
    mappingTable[0].status === 'MATCHED' && mappingTable[1].status === 'RECOVERED' && mappingTable[2].status === 'RECOVERED' && mappingTable[3].status === 'PENDING_REVIEW' && mappingTable[4].status === 'NOT_FOUND' && mappingTable[5].status === null,
    JSON.stringify(mappingTable));
  if (mismatches.length > 0) {
    notes.push(
      `trace-fixture：旧数据推导与六阶段 recorded 状态有 ${mismatches.length} 处差异（${mismatches.map((item) => `${item.number}:${item.recordedStatus}→${item.derivedStatus}`).join('；')}）。` +
        '原因：`deriveLegacyTrace()` 只能从旧 cropStatus 反推（corrected→RECOVERED、unverified→PENDING_REVIEW），无法还原六阶段实际产出的 PAGE_FALLBACK / MATCHED；这是「旧数据推导」的固有口径，不是回归。',
    );
  }
  return section;
}

/* ================================================================== */
/* C. scope-fixture：范围解析指标                                       */
/* ================================================================== */

function scopeStateKey(api, number) {
  return api.parseQuestionNumber(number).normalized;
}

async function verifyScopeFixture(api) {
  const doc = readJson(path.join(FIXTURES, 'notebooks', 'scope-fixture.json'));
  const questions = doc.questions.map((question) => ({
    id: String(question.id),
    number: String(question.number),
    original: typeof question.original === 'string' ? question.original : undefined,
    bbox: question.bbox ?? null,
    page: question.page ?? null,
    sourceImageId: question.sourceImageId ?? null,
    parentNumber: question.parentNumber ?? null,
    subpart: question.subpart ?? null,
    parentQuestionId: question.parentQuestionId ?? null,
  }));

  const metrics = {
    cases: 0,
    entries: 0,
    truthSelected: 0,
    truthNotSelected: 0,
    truthUncertain: 0,
    executed: 0,
    misExecuted: [],
    missed: [],
    exactMismatch: [],
    subpartTotal: 0,
    subpartCorrect: 0,
    fuzzyExpected: 0,
    fuzzyDetected: 0,
    pendingCases: 0,
  };
  const isSelected = (state) => state === 'SELECTED' || state === 'INHERITED_SELECTED';
  const isNotSelected = (state) => state === 'NOT_SELECTED' || state === 'INHERITED_NOT_SELECTED';
  const cases = [];

  for (const markSet of doc.markSets) {
    metrics.cases += 1;
    const resolution = api.resolveScope({
      questions,
      marks: markSet.marks,
      markedLabels: markSet.markedLabels,
      questionFilter: markSet.questionFilter ?? 'marked_only',
    });
    const states = new Map(resolution.entries.map((entry) => [scopeStateKey(api, entry.number), entry.state]));
    const questionByKey = new Map(questions.map((question) => [scopeStateKey(api, question.number), question]));
    const caseMismatches = [];
    for (const [key, expected] of Object.entries(markSet.expected)) {
      const actual = states.get(key) ?? null;
      metrics.entries += 1;
      if (actual !== expected) {
        metrics.exactMismatch.push(`${markSet.id}:${key} 期望=${expected} 实际=${actual}`);
        caseMismatches.push(`${key}: 期望=${expected} 实际=${actual}`);
      }
      const truthClass = isSelected(expected) ? 'selected' : isNotSelected(expected) ? 'not-selected' : 'uncertain';
      if (truthClass === 'selected') metrics.truthSelected += 1;
      else if (truthClass === 'not-selected') metrics.truthNotSelected += 1;
      else metrics.truthUncertain += 1;
      if (isSelected(actual)) metrics.executed += 1;
      if (truthClass === 'not-selected' && isSelected(actual)) metrics.misExecuted.push(`${markSet.id}:${key}`);
      if (truthClass === 'selected' && !isSelected(actual)) metrics.missed.push(`${markSet.id}:${key}`);
      if (truthClass === 'uncertain') {
        metrics.fuzzyExpected += 1;
        if (actual === 'UNCERTAIN') metrics.fuzzyDetected += 1;
      }
      const question = questionByKey.get(key);
      if (question && question.subpart != null) {
        metrics.subpartTotal += 1;
        const correct =
          truthClass === 'selected' ? isSelected(actual) : truthClass === 'not-selected' ? !isSelected(actual) : actual === 'UNCERTAIN';
        if (correct) metrics.subpartCorrect += 1;
      }
    }
    const expectedUncertain = Object.values(markSet.expected).filter((state) => state === 'UNCERTAIN').length;
    const unresolvedOk = resolution.unresolvedCount === expectedUncertain;
    const hasPendingGroup = expectedUncertain === 0 ? true : resolution.groups.some((group) => group.resolution === 'pending');
    if (expectedUncertain > 0) {
      metrics.pendingCases += 1;
      if (!hasPendingGroup) caseMismatches.push('存在 UNCERTAIN 但没有 pending 题组');
    }
    if (!unresolvedOk) caseMismatches.push(`unresolvedCount=${resolution.unresolvedCount} 期望=${expectedUncertain}`);
    cases.push({
      id: markSet.id,
      description: markSet.description,
      questionFilter: markSet.questionFilter,
      marks: markSet.marks.length,
      expected: markSet.expected,
      actual: Object.fromEntries([...states.entries()]),
      mismatches: caseMismatches,
      groups: resolution.groups.length,
      pendingGroups: resolution.groups.filter((group) => group.resolution === 'pending').length,
      unresolvedCount: resolution.unresolvedCount,
    });
  }

  const misRate = metrics.truthNotSelected ? metrics.misExecuted.length / metrics.truthNotSelected : 0;
  const missedRate = metrics.truthSelected ? metrics.missed.length / metrics.truthSelected : 0;
  const subpartAccuracy = metrics.subpartTotal ? metrics.subpartCorrect / metrics.subpartTotal : 0;
  const fuzzyRate = metrics.fuzzyExpected ? metrics.fuzzyDetected / metrics.fuzzyExpected : 0;

  const section = {
    fixture: 'tests/fixtures/notebooks/scope-fixture.json',
    cases,
    metrics: {
      ...metrics,
      misRate,
      missedRate,
      subpartAccuracy,
      fuzzyRate,
      exactMismatchRate: metrics.entries ? metrics.exactMismatch.length / metrics.entries : 0,
    },
    referenceTestNote: {
      source: 'tests/scope.test.ts 运行输出（12 类用例，含 fixture 10 组 markSets + 2 组内联构造用例）',
      entries: 71,
      truthSelected: 21,
      truthNotSelected: 41,
      truthUncertain: 9,
      misRate: 0,
      missedRate: 0,
      subpart: '44/44',
      fuzzy: '9/9',
      pendingCases: '8/12',
    },
  };

  check('C1', 'scope-fixture：未选题误执行率 = 0', metrics.misExecuted.length === 0, `${metrics.misExecuted.length}/${metrics.truthNotSelected}，误执行：${metrics.misExecuted.join('、') || '无'}`);
  check('C2', 'scope-fixture：已选题漏执行率 = 0', metrics.missed.length === 0, `${metrics.missed.length}/${metrics.truthSelected}，漏执行：${metrics.missed.join('、') || '无'}`);
  check('C3', 'scope-fixture：子题选择准确率 = 100%', metrics.subpartTotal > 0 && metrics.subpartCorrect === metrics.subpartTotal, `${metrics.subpartCorrect}/${metrics.subpartTotal}`);
  check('C4', 'scope-fixture：模糊标记识别率 = 100%（UNCERTAIN 全部正确）', metrics.fuzzyExpected > 0 && metrics.fuzzyDetected === metrics.fuzzyExpected, `${metrics.fuzzyDetected}/${metrics.fuzzyExpected}`);
  check('C5', 'scope-fixture：逐题状态零差异', metrics.exactMismatch.length === 0, `${metrics.exactMismatch.length}/${metrics.entries}：${metrics.exactMismatch.slice(0, 6).join('；') || '无'}`);
  check('C6', 'scope-fixture：存在 UNCERTAIN 的用例都产出 pending 题组（禁止自动扩成全部）', metrics.pendingCases >= 6, `pendingCases=${metrics.pendingCases}/${metrics.cases}`);
  return section;
}

/* ================================================================== */
/* D. 方向：gray fixture 混淆矩阵 + ensure 端到端                        */
/* ================================================================== */

// 注入内存 ImageOps：像素只存内存，磁盘只写 marker 文件（与 tests/orientation.test.ts 的 FakeImageOps 同构）。
function createFakeOps(api, root) {
  const pixels = new Map();
  const calls = [];
  const marker = (abs, content) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(content, 'utf8'));
  };
  const ops = {
    readSize(abs) {
      const image = pixels.get(abs);
      return image ? { width: image.width, height: image.height } : null;
    },
    readGray(abs, maxSide) {
      const image = pixels.get(abs);
      return image ? api.resizeGray(image, maxSide) : null;
    },
    readModelImage(abs, maxSide) {
      const image = pixels.get(abs);
      if (!image) return null;
      const scaled = api.resizeGray(image, maxSide);
      return { base64: 'ZmFrZQ==', mime: 'image/jpeg', width: scaled.width, height: scaled.height };
    },
    rotateTo(sourceAbs, targetAbs, rotation) {
      calls.push({ kind: 'rotateTo', sourceAbs, targetAbs, rotation });
      const image = pixels.get(sourceAbs);
      if (!image) return null;
      const rotated = rotation === 0 ? { width: image.width, height: image.height, data: new Uint8Array(image.data) } : api.rotateGray(image, rotation);
      pixels.set(targetAbs, rotated);
      marker(targetAbs, `ROTATED:${rotation}:${rotated.width}x${rotated.height}`);
      return { width: rotated.width, height: rotated.height };
    },
    resizeTo(sourceAbs, targetAbs, maxSide) {
      calls.push({ kind: 'resizeTo', sourceAbs, targetAbs, maxSide });
      const image = pixels.get(sourceAbs);
      if (!image) return null;
      const scaled = api.resizeGray(image, maxSide);
      pixels.set(targetAbs, scaled);
      marker(targetAbs, `THUMB:${scaled.width}x${scaled.height}`);
      return { width: scaled.width, height: scaled.height };
    },
    copy(sourceAbs, targetAbs) {
      calls.push({ kind: 'copy', sourceAbs, targetAbs });
      try {
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        fs.copyFileSync(sourceAbs, targetAbs);
      } catch {
        return false;
      }
      const image = pixels.get(sourceAbs);
      if (image) pixels.set(targetAbs, { width: image.width, height: image.height, data: new Uint8Array(image.data) });
      return true;
    },
  };
  return { root, pixels, calls, ops };
}

function putImage(box, relPath, pixels, marker = 'IMG') {
  const abs = path.join(box.root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(`${marker}:${relPath}:${pixels.width}x${pixels.height}`, 'utf8'));
  box.pixels.set(abs, { width: pixels.width, height: pixels.height, data: new Uint8Array(pixels.data) });
  return abs;
}

function makeNotebook(id) {
  return {
    id,
    name: '方向验收',
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '',
    startPage: 1,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    accent: '#4f7cff',
    createdAt: 1,
    updatedAt: 1,
    status: 'ready',
    stats: { images: 0, analyzed: 0, pages: 0, questions: 0, highlights: 0, sections: 0, tokens: 0 },
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
    sourceImages: [],
    sections: [],
    questions: [],
    highlights: [],
    mindmap: null,
    mindmapAt: null,
  };
}

function makeSourceImage(overrides) {
  return {
    id: overrides.id,
    fileName: 'test.jpg',
    relPath: overrides.relPath,
    thumbRelPath: overrides.thumbRelPath ?? null,
    width: overrides.width ?? 100,
    height: overrides.height ?? 100,
    page: 1,
    status: 'pending',
    error: null,
    regions: [],
    markings: [],
    addedAt: 1,
    analyzedAt: null,
    ...overrides,
  };
}

async function verifyOrientation(api, tempRoot) {
  const manifest = readJson(path.join(FIXTURES, 'gray', 'manifest.json'));
  const entries = manifest.entries;
  const loadGray = (entry) => {
    const buffer = fs.readFileSync(path.join(FIXTURES, entry.file));
    if (buffer.length !== entry.width * entry.height) throw new Error(`灰度数据大小不符：${entry.file}`);
    return new Uint8Array(buffer);
  };

  // D1. 本地检测混淆矩阵（与 tests/orientation.test.ts 相同口径：resize 到 320 后检测）
  const confusion = new Map();
  const failures = [];
  let rotatedTotal = 0;
  let rotatedCorrect = 0;
  let rotatedHighConfidence = 0;
  let uprightTotal = 0;
  let uprightHandled = 0;
  let uprightMisRotated = 0;
  let landscapeEntries = 0;
  let landscapeWrong = 0;
  let ambiguousCount = 0;
  let everReturned180 = false;
  const detailRows = [];
  for (const entry of entries) {
    const gray = api.resizeGray({ width: entry.width, height: entry.height, data: loadGray(entry) }, 320);
    const result = api.detectLocalOrientation(gray);
    const expected = entry.expectedAppliedRotation;
    const key = `${entry.rotation}->${result.best}`;
    confusion.set(key, (confusion.get(key) ?? 0) + 1);
    if (result.best === 180) everReturned180 = true;
    const row = {
      file: entry.file,
      pageId: entry.pageId,
      rotation: entry.rotation,
      expectedAppliedRotation: expected,
      best: result.best,
      confidence: result.confidence,
      margin: result.margin,
      ambiguous180: result.ambiguous180,
      needsVision: result.needsVision,
    };
    detailRows.push(row);
    if (expected === 90 || expected === 270) {
      rotatedTotal += 1;
      if (result.best === expected) {
        rotatedCorrect += 1;
        if (result.confidence === 'high') rotatedHighConfidence += 1;
      } else {
        failures.push(`${entry.file} 期望 ${expected} 实际 ${result.best}（${result.confidence}）`);
      }
    } else {
      uprightTotal += 1;
      const ok = expected === 180 ? result.best === 0 && result.ambiguous180 : result.best === 0;
      if (ok) uprightHandled += 1;
      else failures.push(`${entry.file} 期望 0/180 实际 ${result.best}`);
      if (result.best === 90 || result.best === 270) uprightMisRotated += 1;
    }
    if (result.ambiguous180) ambiguousCount += 1;
    if (entry.landscapeContent && entry.rotation === 0) {
      landscapeEntries += 1;
      if (result.best !== 0) landscapeWrong += 1;
    }
  }
  const recall = rotatedTotal > 0 ? rotatedCorrect / rotatedTotal : 0;
  const uprightHandledRate = uprightTotal > 0 ? uprightHandled / uprightTotal : 0;
  const misRotationRate = uprightTotal > 0 ? uprightMisRotated / uprightTotal : 0;
  const confusionMatrix = Object.fromEntries([...confusion.entries()].sort());

  // 原始尺寸检测（不缩放）
  let rawCorrect = 0;
  let rawTotal = 0;
  for (const entry of entries) {
    if (entry.expectedAppliedRotation !== 90 && entry.expectedAppliedRotation !== 270) continue;
    rawTotal += 1;
    const raw = api.detectLocalOrientation({ width: entry.width, height: entry.height, data: loadGray(entry) });
    if (raw.best === entry.expectedAppliedRotation) rawCorrect += 1;
  }

  // D2. ensureImageOrientation 端到端（注入内存 ImageOps，90/270 自动转正 + 误旋转安全）
  const box = createFakeOps(api, tempRoot);
  const e2e = { total: 0, corrected: 0, auto: 0, preview: 0, visionCalls: 0, failures: [], pixelMatch: 0, decisions: {} };
  const safe = { total: 0, wronglyRotated: 0, failures: [] };

  for (const entry of entries) {
    const expected = entry.expectedAppliedRotation;
    const gray = { width: entry.width, height: entry.height, data: loadGray(entry) };
    if (expected === 90 || expected === 270) {
      const uprightEntry = entries.find((item) => item.pageId === entry.pageId && item.rotation === 0);
      if (!uprightEntry) {
        e2e.failures.push(`${entry.file} 缺少正立基准`);
        continue;
      }
      const uprightGray = { width: uprightEntry.width, height: uprightEntry.height, data: loadGray(uprightEntry) };
      e2e.total += 1;
      const slug = `${entry.pageId}-${entry.rotation}`.replace(/[^a-z0-9-]/gi, '-');
      const notebookId = `nb-e2e-${slug}`;
      const relOriginal = `03-数据/notebooks/${notebookId}/originals/${slug}.jpg`;
      const relStandard = `03-数据/notebooks/${notebookId}/images/${slug}.jpg`;
      putImage(box, relOriginal, gray, 'ORIG');
      const absStandard = putImage(box, relStandard, gray, 'STD');
      const image = makeSourceImage({
        id: slug,
        relPath: relStandard,
        thumbRelPath: `03-数据/notebooks/${notebookId}/thumbs/${slug}.jpg`,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
        orientation: api.createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      let visionCalls = 0;
      const outcome = await api.ensureImageOrientation(makeNotebook(notebookId), image, 'key', {
        root: box.root,
        imageOps: box.ops,
        now: () => 15000,
        visionDetector: async () => {
          visionCalls += 1;
          return { rotation: 0, raw: '{}' };
        },
      });
      e2e.visionCalls += visionCalls;
      e2e.decisions[outcome.decision] = (e2e.decisions[outcome.decision] ?? 0) + 1;
      if (visionCalls !== 0) e2e.failures.push(`${entry.file} 不应调用视觉模型（${visionCalls} 次）`);
      if (!outcome.rotated || outcome.appliedRotation !== expected) {
        e2e.failures.push(`${entry.file} 未按 ${expected}° 转正（rotated=${outcome.rotated}, applied=${outcome.appliedRotation}, reason=${outcome.reason}）`);
        continue;
      }
      if (outcome.method !== 'local') e2e.failures.push(`${entry.file} method 应为 local（实际 ${outcome.method}）`);
      const standardPixels = box.pixels.get(absStandard);
      if (standardPixels && sha256(Buffer.from(standardPixels.data)) === sha256(Buffer.from(uprightGray.data))) e2e.pixelMatch += 1;
      else e2e.failures.push(`${entry.file} 转正后像素与正立基准不一致`);
      e2e.corrected += 1;
      if (outcome.decision === 'auto') e2e.auto += 1;
      if (outcome.decision === 'preview') e2e.preview += 1;
    } else {
      safe.total += 1;
      const slug = `${entry.pageId}-${entry.rotation}-safe`.replace(/[^a-z0-9-]/gi, '-');
      const notebookId = `nb-safe-${slug}`;
      const relOriginal = `03-数据/notebooks/${notebookId}/originals/${slug}.jpg`;
      const relStandard = `03-数据/notebooks/${notebookId}/images/${slug}.jpg`;
      putImage(box, relOriginal, gray, 'ORIG');
      putImage(box, relStandard, gray, 'STD');
      const image = makeSourceImage({
        id: slug,
        relPath: relStandard,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
        orientation: api.createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      const outcome = await api.ensureImageOrientation(makeNotebook(notebookId), image, 'key', {
        root: box.root,
        imageOps: box.ops,
        now: () => 16000,
        allowVision: false,
      });
      if (outcome.rotated || outcome.rotation !== 0) {
        safe.wronglyRotated += 1;
        safe.failures.push(`${entry.file} 被误旋转 ${outcome.rotation}°`);
      }
      if (image.orientation?.appliedRotation !== 0) safe.failures.push(`${entry.file} appliedRotation≠0`);
    }
  }

  const section = {
    fixture: 'tests/fixtures/gray/manifest.json（23 条：真实 12 + 合成 11）',
    localDetection: {
      confusionMatrix,
      confusionText: [...confusion.entries()].sort().map(([key, count]) => `${key}:${count}`).join(' | '),
      rotatedTotal,
      rotatedCorrect,
      recall,
      rotatedHighConfidence,
      uprightTotal,
      uprightHandled,
      uprightHandledRate,
      uprightMisRotated,
      misRotationRate,
      landscapeEntries,
      landscapeWrong,
      landscapeProtected: landscapeEntries - landscapeWrong,
      ambiguousCount,
      everReturned180,
      rawSizeRotatedCorrect: rawCorrect,
      rawSizeRotatedTotal: rawTotal,
      failures,
      rows: detailRows,
    },
    ensureEndToEnd: {
      ...e2e,
    },
    safety: safe,
    referenceTestNote: {
      source: 'tests/orientation.test.ts 运行输出',
      confusion: '0->0:8 | 180->0:5 | 270->90:5 | 90->270:5',
      recall: '10/10',
      ensureE2e: '10/10，视觉调用 0，decision auto=8 preview=2',
      safety: '误旋转 0/13',
    },
  };

  check('D1', 'gray fixture：90/270 召回 = 100%（10/10）', rotatedCorrect === rotatedTotal && rotatedTotal === 10, `${rotatedCorrect}/${rotatedTotal}`);
  check('D2', 'gray fixture：0/180/低光/倾斜全部正确处理（0 或 ambiguous180）', uprightHandled === uprightTotal, `${uprightHandled}/${uprightTotal}`);
  check('D3', 'gray fixture：非横转竖误旋转 = 0/13', uprightMisRotated === 0 && uprightTotal >= 13, `${uprightMisRotated}/${uprightTotal}`);
  check('D4', 'gray fixture：横版原生内容未被强制转竖（1/1）', landscapeEntries >= 1 && landscapeWrong === 0, `${landscapeEntries - landscapeWrong}/${landscapeEntries}`);
  check('D5', 'gray fixture：detectLocalOrientation 从不返回 180（0/180 走 ambiguous180）', !everReturned180, `everReturned180=${everReturned180}`);
  check('D6', 'gray fixture：0/180 模糊标记 ambiguous180 ≥ 8 次', ambiguousCount >= 8, `ambiguous180=${ambiguousCount}`);
  check('D7', 'gray fixture：原始尺寸（不缩放）90/270 仍全部正确', rawCorrect === rawTotal && rawTotal === 10, `${rawCorrect}/${rawTotal}`);
  check('D8', 'ensure 端到端：90/270 自动转正 10/10 且视觉调用 0', e2e.corrected === e2e.total && e2e.total === 10 && e2e.visionCalls === 0, `${e2e.corrected}/${e2e.total}，visionCalls=${e2e.visionCalls}`);
  check('D9', 'ensure 端到端：转正后像素与正立基准完全一致', e2e.pixelMatch === e2e.total, `pixelMatch=${e2e.pixelMatch}/${e2e.total}`);
  check('D10', 'ensure 端到端：decision auto=8 / preview=2', e2e.auto === 8 && e2e.preview === 2, JSON.stringify(e2e.decisions));
  check('D11', 'ensure 安全性：0/180/横版/低光/倾斜 误旋转 = 0/13', safe.wronglyRotated === 0 && safe.total >= 13, `${safe.wronglyRotated}/${safe.total}`);
  for (const failure of [...failures, ...e2e.failures, ...safe.failures]) anomalies.push(`方向复核：${failure}`);
  return section;
}

/* ================================================================== */
/* E. 非理科 1.3.0 vs 1.4 对比 + 微积分 oMath 对照                      */
/* ================================================================== */

function stripAppendixAndWarnings(text) {
  let body = text;
  let cut = body.length;
  for (const heading of ['公式转换异常', '题目与原图溯源']) {
    const index = body.indexOf(heading);
    if (index >= 0 && index < cut) cut = index;
  }
  body = body.slice(0, cut);
  return body.replace(/⚠\s*/g, '');
}

function firstDiffIndex(left, right) {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    if (left[index] !== right[index]) return index;
  }
  return left.length === right.length ? -1 : limit;
}

async function compareNonScience(api, frozenApi) {
  const targets = [
    { dir: 'b058d3bc-98fb-4232-90fb-5752f434b481', name: '英语阅读', kind: 'english' },
    { dir: 'b627b9d5-4c67-4ea8-8c78-33f4a977ef47', name: '我的英语听力', kind: 'english' },
    { dir: 'd4f99d42-db83-40a9-9df5-17d109d25d71', name: '管理学', kind: 'notes' },
  ];
  const rows = [];
  for (const target of targets) {
    const notebookPath = path.join(DATA_ROOT, '03-数据', 'notebooks', target.dir, 'notebook.json');
    if (!fs.existsSync(notebookPath)) {
      rows.push({ ...target, error: `notebook.json 不存在：${notebookPath}` });
      continue;
    }
    const notebook = readJson(notebookPath);
    const legacyOut = path.join(WORD_DIR, 'non-science', 'v1.3.0', target.dir);
    const currentOut = path.join(WORD_DIR, 'non-science', 'v1.4.0', target.dir);
    resetDir(legacyOut);
    resetDir(currentOut);

    let legacyResult;
    let currentResult;
    try {
      legacyResult = await frozenApi.exportNotebookWord(notebook, { dataRoot: DATA_ROOT, outDir: legacyOut });
    } catch (error) {
      rows.push({ ...target, error: `1.3.0 导出异常：${String(error)}` });
      continue;
    }
    try {
      currentResult = await api.exportNotebookWord(notebook, { dataRoot: DATA_ROOT, outDir: currentOut });
    } catch (error) {
      rows.push({ ...target, error: `v1.4 导出异常：${String(error)}` });
      continue;
    }

    const legacyVerify = api.verifyDocxFile(legacyResult.path, { failOnUnicodeResidue: false });
    const currentVerify = api.verifyDocxFile(currentResult.path, {
      formulas: currentResult.math?.formulas,
      rendered: currentResult.math?.rendered,
      degraded: currentResult.math?.degraded,
      issues: currentResult.math?.issues,
      failOnUnicodeResidue: false,
    });
    const legacyText = docxVisibleText(api, legacyResult.path);
    const currentText = docxVisibleText(api, currentResult.path);
    const legacyBody = stripAppendixAndWarnings(legacyText);
    const currentBody = stripAppendixAndWarnings(currentText);
    const diffIndex = firstDiffIndex(legacyBody, currentBody);
    const result = {
      name: target.name,
      dir: target.dir,
      kind: target.kind,
      legacy: {
        docx: legacyResult.path,
        bytes: legacyResult.bytes,
        oMath: legacyVerify.oMath,
        display: legacyVerify.display,
        inline: legacyVerify.inline,
        strayDelimiters: legacyVerify.strayDelimiters,
        latexLeaks: legacyVerify.latexLeaks,
        unicodeMath: legacyVerify.unicodeMath,
        degradedMarkers: legacyVerify.degradedMarkers,
        media: legacyVerify.media,
        drawings: legacyVerify.drawings,
        paragraphs: legacyVerify.paragraphs,
        visibleTextLength: legacyText.length,
      },
      current: {
        docx: currentResult.path,
        bytes: currentResult.bytes,
        math: currentResult.math ?? null,
        verificationOk: currentVerify.ok,
        verificationRealIssues: (currentVerify.issues ?? []).filter((issue) => !/没有任何 Word 原生公式/.test(issue)),
        verificationStructuralIssues: (currentVerify.issues ?? []).filter((issue) => /没有任何 Word 原生公式/.test(issue)),
        oMath: currentVerify.oMath,
        display: currentVerify.display,
        inline: currentVerify.inline,
        strayDelimiters: currentVerify.strayDelimiters,
        latexLeaks: currentVerify.latexLeaks,
        unicodeMath: currentVerify.unicodeMath,
        degradedMarkers: currentVerify.degradedMarkers,
        media: currentVerify.media,
        drawings: currentVerify.drawings,
        paragraphs: currentVerify.paragraphs,
        visibleTextLength: currentText.length,
        appendixMath: currentText.includes('公式转换异常'),
        appendixTrace: currentText.includes('题目与原图溯源'),
      },
      bodyText: {
        equalAfterStrip: diffIndex === -1,
        lengthDelta: currentBody.length - legacyBody.length,
        firstDiffIndex: diffIndex,
        legacySnippet: diffIndex >= 0 ? clip(legacyBody.slice(Math.max(0, diffIndex - 40), diffIndex + 80), 160) : null,
        currentSnippet: diffIndex >= 0 ? clip(currentBody.slice(Math.max(0, diffIndex - 40), diffIndex + 80), 160) : null,
      },
      delta: {
        oMath: currentVerify.oMath - legacyVerify.oMath,
        degradedMarkers: currentVerify.degradedMarkers - legacyVerify.degradedMarkers,
        strayDelimiters: currentVerify.strayDelimiters - legacyVerify.strayDelimiters,
        drawings: currentVerify.drawings - legacyVerify.drawings,
        media: currentVerify.media - legacyVerify.media,
      },
    };
    rows.push(result);
  }

  // 微积分 1.3.0 vs v1.4（只看 oMath 数量对照；D 报告 1.3.0=2022、v1.4=2040）
  const calculusPath = path.join(DATA_ROOT, '03-数据', 'notebooks', '6cbed091-1698-42d8-b776-5898d818d64a', 'notebook.json');
  let calculus = null;
  if (fs.existsSync(calculusPath)) {
    const notebook = readJson(calculusPath);
    const legacyOut = path.join(WORD_DIR, 'calculus', 'v1.3.0');
    const currentOut = path.join(WORD_DIR, 'calculus', 'v1.4.0');
    resetDir(legacyOut);
    resetDir(currentOut);
    const legacyResult = await frozenApi.exportNotebookWord(notebook, { dataRoot: DATA_ROOT, outDir: legacyOut });
    const currentResult = await api.exportNotebookWord(notebook, { dataRoot: DATA_ROOT, outDir: currentOut });
    const legacyVerify = api.verifyDocxFile(legacyResult.path, { failOnUnicodeResidue: false });
    const currentVerify = api.verifyDocxFile(currentResult.path, {
      formulas: currentResult.math?.formulas,
      rendered: currentResult.math?.rendered,
      degraded: currentResult.math?.degraded,
      issues: currentResult.math?.issues,
      failOnUnicodeResidue: false,
    });
    calculus = {
      legacy130: { docx: legacyResult.path, oMath: legacyVerify.oMath, bytes: legacyResult.bytes, degradedMarkers: legacyVerify.degradedMarkers, stray: legacyVerify.strayDelimiters, latex: legacyVerify.latexLeaks, unicode: legacyVerify.unicodeMath },
      current140: { docx: currentResult.path, oMath: currentVerify.oMath, math: currentResult.math ?? null, bytes: currentResult.bytes, degradedMarkers: currentVerify.degradedMarkers, stray: currentVerify.strayDelimiters, latex: currentVerify.latexLeaks, unicode: currentVerify.unicodeMath },
      delta: {
        oMath: currentVerify.oMath - legacyVerify.oMath,
        bytes: currentResult.bytes - legacyResult.bytes,
      },
    };
  }

  const section = { nonScience: rows, calculus };

  check('E1', '非理科 1.3.0 导出无崩溃（英语阅读/英语听力/管理学）', rows.every((row) => !row.error), rows.map((row) => row.error ?? 'ok').join('；'));
  check('E2', '非理科：v1.4 未新增 LaTeX / Unicode 残留', rows.every((row) => !row.error && row.current.latexLeaks === 0 && row.current.unicodeMath === 0), rows.map((row) => row.error ?? `${row.name}: latex=${row.current.latexLeaks}, unicode=${row.current.unicodeMath}`).join('；'));
  check('E3', '非理科：v1.4 图片嵌入数与 1.3.0 一致（drawings/media 无丢失）', rows.every((row) => !row.error && row.delta.drawings === 0 && row.delta.media === 0), rows.map((row) => row.error ?? `${row.name}: Δdrawings=${row.delta.drawings}, Δmedia=${row.delta.media}`).join('；'));

  const englishReading = rows.find((row) => row.name === '英语阅读');
  const englishListening = rows.find((row) => row.name === '我的英语听力');
  const management = rows.find((row) => row.name === '管理学');
  check('E4', '非理科误伤复核：英语阅读 v1.4 新增 degraded/⚠（依赖 Track D 修复）', Boolean(englishReading) && !englishReading.error && englishReading.delta.degradedMarkers === 0 && englishReading.current.degradedMarkers === 0, englishReading && !englishReading.error ? `1.3.0 ⚠=${englishReading.legacy.degradedMarkers}，v1.4 ⚠=${englishReading.current.degradedMarkers}，v1.4 附录=${englishReading.current.appendixMath}` : '缺失');
  check('E5', '非理科误伤复核：英语听力 v1.4 未把标题转成公式（依赖 Track D 修复）', Boolean(englishListening) && !englishListening.error && englishListening.delta.oMath === 0 && englishListening.bodyText.equalAfterStrip, englishListening && !englishListening.error ? `1.3.0 oMath=${englishListening.legacy.oMath}，v1.4 oMath=${englishListening.current.oMath}，正文（去附录/⚠ 后）一致=${englishListening.bodyText.equalAfterStrip}` : '缺失');
  check('E6', '非理科：管理学（notes）导出内容与 1.3.0 一致（去附录/⚠ 后正文完全一致）', Boolean(management) && !management.error && management.bodyText.equalAfterStrip, management && !management.error ? `bodyEqual=${management.bodyText.equalAfterStrip}，ΔoMath=${management.delta.oMath}，Δbytes=${management.current.bytes - management.legacy.bytes}` : '缺失');
  check('E7', '非理科：v1.4 strayDelimiters 与 1.3.0 相同（源文本字面 $，而非新增泄漏）', rows.every((row) => !row.error && row.delta.strayDelimiters === 0), rows.map((row) => row.error ?? `${row.name}: 1.3.0=${row.legacy.strayDelimiters}, v1.4=${row.current.strayDelimiters}`).join('；'));
  check('E8', '微积分：1.3.0 oMath=2022（D 报告基线）', Boolean(calculus) && calculus.legacy130.oMath === 2022, calculus ? `1.3.0 oMath=${calculus.legacy130.oMath}` : '缺失');
  check('E9', '微积分：v1.4 oMath=2040（D 报告）', Boolean(calculus) && calculus.current140.oMath === 2040, calculus ? `v1.4 oMath=${calculus.current140.oMath}` : '缺失');
  check('E10', '微积分：v1.4 - 1.3.0 = +18（D 报告）', Boolean(calculus) && calculus.delta.oMath === 18, calculus ? `ΔoMath=${calculus.delta.oMath}` : '缺失');
  check('E11', 'Track D 缺陷 3 复验：无公式文档（英语阅读/管理学）verifyDocxFile 不再误报 ok=false',
    rows.filter((row) => !row.error && ['英语阅读', '管理学'].includes(row.name)).every((row) => row.current.verificationOk === true),
    rows.filter((row) => !row.error && ['英语阅读', '管理学'].includes(row.name)).map((row) => `${row.name}: ok=${row.current.verificationOk}，结构问题=${row.current.verificationStructuralIssues.length}，其他问题=${row.current.verificationRealIssues.length}`).join('；'));
  check('E12', 'Track D 缺陷 2 复验：听力货币 $1.2 million 不再被计为 strayDelimiters',
    Boolean(englishListening) && !englishListening.error && englishListening.current.strayDelimiters === 0,
    englishListening && !englishListening.error ? `v1.4 stray=${englishListening.current.strayDelimiters}（1.3.0=${englishListening.legacy.strayDelimiters}）` : '缺失');
  check('E13', 'Track D 缺陷 1 复验：英语阅读不再出现 degraded/⚠/「公式转换异常」附录',
    Boolean(englishReading) && !englishReading.error && englishReading.current.degradedMarkers === 0 && englishReading.current.appendixMath === false,
    englishReading && !englishReading.error ? `degradedMarkers=${englishReading.current.degradedMarkers}，formulas=${englishReading.current.math?.formulas}，附录=${englishReading.current.appendixMath}` : '缺失');
  for (const row of rows) {
    if (row.error) anomalies.push(`${row.name}：${row.error}`);
  }
  return section;
}

/* ================================================================== */
/* Markdown                                                             */
/* ================================================================== */

function buildMarkdown(report) {
  const lines = [];
  lines.push('# ATLAS v1.4 回归与场景复核报告（纯离线）');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- Node：${report.node}；平台：${report.platform}`);
  lines.push(`- 脚本：\`scripts/verify-regression.mjs\``);
  lines.push(`- 结论：**${report.summary.ok ? 'PASS' : 'FAIL'}**（${report.summary.checksPassed}/${report.summary.checksRun} 项检查通过，${report.summary.checksFailed} 项失败，${report.summary.noteCount ?? 0} 条口径说明）`);
  if (report.sourceHashes?.changedDuringRun?.length > 0) {
    lines.push(`- ⚠ **本次运行期间生产源码被并发修改**：${report.sourceHashes.changedDuringRun.join('、')}；结果只对应打包时刻的源码，需在代码冻结后重跑。`);
  } else {
    lines.push(`- 源码版本：运行前后 ${SOURCE_FILES.length} 个关键文件 sha256 完全一致（见 JSON sourceHashes）。`);
  }
  lines.push('');
  lines.push('## 检查项汇总');
  lines.push('');
  lines.push('| # | 检查项 | 结果 | 详情 |');
  lines.push('| --- | --- | --- | --- |');
  for (const item of report.checks) {
    lines.push(`| ${item.id} | ${escapeText(item.name)} | ${item.ok ? 'PASS' : 'FAIL'} | ${escapeText(clip(item.detail, 220))} |`);
  }
  lines.push('');

  const fixture = report.sections.mathFixture;
  lines.push('## A. math-fixture 整份导出（Track D 回归）');
  lines.push('');
  lines.push('| 指标 | 1.3.0/v1.4 Word 基线 | 本次导出 | 一致 |');
  lines.push('| --- | ---: | ---: | --- |');
  lines.push(`| oMath | ${fixture.v134Baseline.oMath} | ${fixture.docxFacts.oMath} | ${fixture.v134Baseline.oMath === fixture.docxFacts.oMath ? '✓' : '✗'} |`);
  lines.push(`| oMathPara | ${fixture.v134Baseline.oMathPara} | ${fixture.docxFacts.oMathPara} | ${fixture.v134Baseline.oMathPara === fixture.docxFacts.oMathPara ? '✓' : '✗'} |`);
  lines.push(`| paragraphs | ${fixture.v134Baseline.paragraphs} | ${fixture.docxFacts.paragraphs} | ${fixture.v134Baseline.paragraphs === fixture.docxFacts.paragraphs ? '✓' : '✗'} |`);
  lines.push(`| blipRefs | ${fixture.v134Baseline.blipRefs} | ${fixture.docxFacts.blipRefs} | ${fixture.v134Baseline.blipRefs === fixture.docxFacts.blipRefs ? '✓' : '✗'} |`);
  lines.push(`| mediaFiles | ${fixture.v134Baseline.mediaFiles} | ${fixture.docxFacts.mediaFiles} | ${fixture.v134Baseline.mediaFiles === fixture.docxFacts.mediaFiles ? '✓' : '✗'} |`);
  lines.push(`| bytes | ≈${fixture.v134Baseline.bytesApprox} | ${fixture.bytes} | 量级一致 |`);
  lines.push(`| $ / LaTeX / Unicode 残留 | 0 / 0 / 0 | ${fixture.verification.strayDelimiters} / ${fixture.verification.latexLeaks} / ${fixture.verification.unicodeMath} | ${fixture.verification.strayDelimiters + fixture.verification.latexLeaks + fixture.verification.unicodeMath === 0 ? '✓' : '✗'} |`);
  lines.push('');
  lines.push(`- ` + '`scripts/verify-docx.mjs` CLI：exit=' + `${fixture.cli.exitCode}, oMath=${fixture.cli.oMath}, $=${fixture.cli.strayDelimiters}, ok=${fixture.cli.ok}` + '。');
  lines.push(`- 证据：\`${fixture.docx}\``);
  lines.push('');

  const trace = report.sections.traceHydration;
  lines.push('## B. trace-fixture：旧数据 trace 状态映射');
  lines.push('');
  lines.push(`- 现状 hydration：${JSON.stringify(trace.asIsHydration.statuses)}（changedQuestions=${trace.asIsHydration.changedQuestions}）`);
  lines.push(`- 旧数据投影（剥掉 trace 后按生产 hydration 推导）：${JSON.stringify(trace.legacyDerived.statuses)}`);
  lines.push('');
  lines.push('| 题号 | cropStatus | 六阶段 recorded 状态 | 旧数据推导状态 | 一致 | trace 完整 | pageFallback |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const row of trace.legacyDerived.perQuestion) {
    lines.push(`| ${row.number} | ${row.cropStatus} | ${row.recordedStatus} | ${row.derivedStatus} | ${row.match ? '✓' : '✗'} | ${row.derivedTraceComplete ? '✓' : '✗'} | ${row.derivedPageFallback} |`);
  }
  lines.push('');
  lines.push('> 差异原因：`deriveLegacyTrace()` 只能按 `cropStatus` 反推（corrected→RECOVERED、unverified→PENDING_REVIEW），无法还原六阶段实际产出的 PAGE_FALLBACK / MATCHED；这是旧数据推导的固有口径，不是回归。');
  lines.push('');

  const scope = report.sections.scope;
  lines.push('## C. scope-fixture：范围解析指标');
  lines.push('');
  lines.push(`- 用例：${scope.metrics.cases} 组标记集（fixture markSets），逐题条目 ${scope.metrics.entries}；真值：选中 ${scope.metrics.truthSelected} / 未选 ${scope.metrics.truthNotSelected} / 模糊 ${scope.metrics.truthUncertain}`);
  lines.push(`- **未选题误执行率：${(scope.metrics.misRate * 100).toFixed(2)}%（${scope.metrics.misExecuted.length}/${scope.metrics.truthNotSelected}）**`);
  lines.push(`- **已选题漏执行率：${(scope.metrics.missedRate * 100).toFixed(2)}%（${scope.metrics.missed.length}/${scope.metrics.truthSelected}）**`);
  lines.push(`- 子题选择准确率：${(scope.metrics.subpartAccuracy * 100).toFixed(2)}%（${scope.metrics.subpartCorrect}/${scope.metrics.subpartTotal}）`);
  lines.push(`- 模糊标记识别率：${(scope.metrics.fuzzyRate * 100).toFixed(2)}%（${scope.metrics.fuzzyDetected}/${scope.metrics.fuzzyExpected}）`);
  lines.push(`- 逐题状态差异：${scope.metrics.exactMismatch.length}/${scope.metrics.entries}；pending 用例：${scope.metrics.pendingCases}/${scope.metrics.cases}`);
  lines.push(`- 参考 tests/scope.test.ts（12 类用例，含 2 个内联用例）：题数 71，误执行 0/41，漏执行 0/21，子题 44/44，模糊 9/9，pending 8/12 —— 与本次 fixture 口径（10 组）数字不同是因为用例数不同，率值一致。`);
  lines.push('');

  const orientation = report.sections.orientation;
  lines.push('## D. 方向：gray fixture 混淆矩阵与 ensure 端到端');
  lines.push('');
  lines.push('### D1. 本地检测混淆矩阵（rotation→best）');
  lines.push('');
  lines.push(`\`${orientation.localDetection.confusionText}\``);
  lines.push('');
  lines.push(`- 90/270 召回：**${orientation.localDetection.rotatedCorrect}/${orientation.localDetection.rotatedTotal} = ${(orientation.localDetection.recall * 100).toFixed(1)}%**，其中高置信度 ${orientation.localDetection.rotatedHighConfidence}/${orientation.localDetection.rotatedCorrect}`);
  lines.push(`- 0/180/低光/倾斜正确处理：${orientation.localDetection.uprightHandled}/${orientation.localDetection.uprightTotal}`);
  lines.push(`- 错误旋转率（0/180 被转 90/270）：**${orientation.localDetection.uprightMisRotated}/${orientation.localDetection.uprightTotal} = ${(orientation.localDetection.misRotationRate * 100).toFixed(2)}%**（目标 ≤0.5%）`);
  lines.push(`- 横版保护：${orientation.localDetection.landscapeProtected}/${orientation.localDetection.landscapeEntries}；ambiguous180 标记 ${orientation.localDetection.ambiguousCount} 次；从不返回 180=${orientation.localDetection.everReturned180}`);
  lines.push(`- 原始尺寸（不缩放）90/270：${orientation.localDetection.rawSizeRotatedCorrect}/${orientation.localDetection.rawSizeRotatedTotal}`);
  lines.push('');
  lines.push('### D2. ensureImageOrientation 端到端（注入内存 ImageOps）');
  lines.push('');
  lines.push(`- 90/270 自动转正：**${orientation.ensureEndToEnd.corrected}/${orientation.ensureEndToEnd.total}**，像素与正立基准一致 ${orientation.ensureEndToEnd.pixelMatch}/${orientation.ensureEndToEnd.total}，视觉调用 ${orientation.ensureEndToEnd.visionCalls}`);
  lines.push(`- decision 分布：${JSON.stringify(orientation.ensureEndToEnd.decisions)}`);
  lines.push(`- 安全性（0/180/横版/低光/倾斜）：误旋转 **${orientation.safety.wronglyRotated}/${orientation.safety.total}**`);
  lines.push('');

  const nonScience = report.sections.nonScienceBaseline;
  lines.push('## E. 非理科 1.3.0 vs 1.4.0 对比（公式误伤复核）');
  lines.push('');
  lines.push('| notebook | 版本 | oMath | ⚠ | stray `$` | LaTeX | Unicode | drawings | 公式附录 | 字节 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |');
  for (const row of nonScience.nonScience) {
    if (row.error) {
      lines.push(`| ${escapeText(row.name)} | - | - | - | - | - | - | - | - | 失败：${escapeText(row.error)} |`);
      continue;
    }
    lines.push(`| ${escapeText(row.name)} | 1.3.0 | ${row.legacy.oMath} | ${row.legacy.degradedMarkers} | ${row.legacy.strayDelimiters} | ${row.legacy.latexLeaks} | ${row.legacy.unicodeMath} | ${row.legacy.drawings} | 无 | ${row.legacy.bytes} |`);
    lines.push(`| ${escapeText(row.name)} | 1.4.0 | ${row.current.oMath} | ${row.current.degradedMarkers} | ${row.current.strayDelimiters} | ${row.current.latexLeaks} | ${row.current.unicodeMath} | ${row.current.drawings} | ${row.current.appendixMath ? '有' : '无'} | ${row.current.bytes} |`);
  }
  lines.push('');
  lines.push('| notebook | 正文（去附录/⚠ 后）与 1.3.0 一致 | 首个差异位置 | 差异片段（1.3.0 → 1.4.0） |');
  lines.push('| --- | --- | ---: | --- |');
  for (const row of nonScience.nonScience) {
    if (row.error) continue;
    lines.push(`| ${escapeText(row.name)} | ${row.bodyText.equalAfterStrip ? '✓' : '✗'} | ${row.bodyText.firstDiffIndex} | ${row.bodyText.equalAfterStrip ? '—' : escapeText(`${row.bodyText.legacySnippet} → ${row.bodyText.currentSnippet}`)} |`);
  }
  lines.push('');
  lines.push('> 说明：英语阅读正文不一致来自 **1.3.0 的历史行为**——1.3.0 把 2 个知识点 `formula` 字段（`plan on + n./doing`、`make sb. pay for sth.`）当公式吞进 OMML，正文里看不到；v1.4 走统一公式入口后判为非公式并保留为正文，因此可见文本反而多出 39 字符。这是修复方向正确的变化，不是内容丢失。');
  lines.push('');
  lines.push(`- 微积分 oMath：1.3.0 冻结源码 = **${nonScience.calculus?.legacy130.oMath}**，v1.4 = **${nonScience.calculus?.current140.oMath}**，Δ=**${nonScience.calculus?.delta.oMath}**（D 报告：2022 → 2040，+18）。`);
  lines.push('');

  lines.push('## F. 异常 / 说明');
  lines.push('');
  if (report.anomalies.length === 0) lines.push('- 无。');
  for (const item of report.anomalies) lines.push(`- ${item}`);
  for (const item of report.notes ?? []) lines.push(`- （口径说明）${item}`);
  lines.push('');
  lines.push('## G. 证据文件');
  lines.push('');
  lines.push(`- \`${REPORT_JSON}\``);
  lines.push(`- \`${WORD_DIR}\`（math-fixture / non-science / calculus 的 1.3.0 与 1.4.0 导出 docx）`);
  lines.push(`- \`${BUILD_DIR / 'verify-regression.cjs'}\`（当前源码 esbuild 打包入口）`);
  lines.push(`- \`${BUILD_DIR / 'verify-regression-frozen.cjs'}\`（1.3.0 冻结源码 esbuild 打包入口）`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function escapeText(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/* ================================================================== */
/* 主流程                                                               */
/* ================================================================== */

async function main() {
  const startedAt = Date.now();
  const sourceHashesBefore = hashSourceFiles();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-verify-regression-'));
  // 让 logger / paths 的工作目录落在系统临时目录（不写 03-数据/04-输出/06-日志）
  process.env.ATLAS_HOME = tempRoot;
  fs.mkdirSync(path.join(tempRoot, '06-日志'), { recursive: true });

  if (!fs.existsSync(path.join(DATA_ROOT, '09-技术文档'))) {
    throw new Error('验收目录不存在：E:\\ATLAS\\09-技术文档');
  }
  resetDir(WORD_DIR);

  console.log('[verify-regression] 打包当前源码（export-word / docx-verify / question-trace / annotation-scope / orientation）…');
  const api = await buildBundle(
    `
import { exportNotebookWord } from './electron/lib/export-word';
import { verifyDocxFile, readZipEntries, decodeXmlEntities } from './electron/lib/docx-verify';
import { deriveLegacyTrace, screenshotStatusFromCropStatus, cropStatusFromScreenshotStatus } from './electron/lib/question-trace';
import { resolveScope } from './electron/lib/annotation-scope';
import { parseQuestionNumber } from './shared/question-number';
import { detectLocalOrientation } from './electron/lib/orientation-core';
import { resizeGray, rotateGray } from './electron/lib/pagevision-core';
import { createOrientationRecord, ensureImageOrientation } from './electron/lib/orientation';

export {
  exportNotebookWord,
  verifyDocxFile,
  readZipEntries,
  decodeXmlEntities,
  deriveLegacyTrace,
  screenshotStatusFromCropStatus,
  cropStatusFromScreenshotStatus,
  resolveScope,
  parseQuestionNumber,
  detectLocalOrientation,
  resizeGray,
  rotateGray,
  createOrientationRecord,
  ensureImageOrientation,
};
`,
    path.join(BUILD_DIR, 'verify-regression.cjs'),
  );

  console.log('[verify-regression] 打包 1.3.0 冻结源码（export-word）…');
  const frozenApi = await buildBundle(
    `
import { exportNotebookWord } from './tests/fixtures/baseline/source-1.3.0/electron/lib/export-word';
export { exportNotebookWord };
`,
    path.join(BUILD_DIR, 'verify-regression-frozen.cjs'),
  );

  console.log('\n[verify-regression] A. math-fixture 整份导出…');
  const mathFixture = await verifyMathFixture(api);
  console.log(`  oMath=${mathFixture.docxFacts.oMath}, blipRefs=${mathFixture.docxFacts.blipRefs}, media=${mathFixture.docxFacts.mediaFiles}, issues=${mathFixture.verification.issues.length}`);

  console.log('\n[verify-regression] B. trace-fixture 状态映射…');
  const traceHydration = await verifyTraceFixture(api);
  console.log(`  现状=${JSON.stringify(traceHydration.asIsHydration.statuses)}；旧数据投影=${JSON.stringify(traceHydration.legacyDerived.statuses)}`);

  console.log('\n[verify-regression] C. scope-fixture 范围解析…');
  const scope = await verifyScopeFixture(api);
  console.log(`  误执行 ${scope.metrics.misExecuted.length}/${scope.metrics.truthNotSelected}，漏执行 ${scope.metrics.missed.length}/${scope.metrics.truthSelected}，子题 ${scope.metrics.subpartCorrect}/${scope.metrics.subpartTotal}，模糊 ${scope.metrics.fuzzyDetected}/${scope.metrics.fuzzyExpected}`);

  console.log('\n[verify-regression] D. 方向混淆矩阵与 ensure 端到端…');
  const orientation = await verifyOrientation(api, tempRoot);
  console.log(`  混淆矩阵 ${orientation.localDetection.confusionText}`);
  console.log(`  90/270 召回 ${orientation.localDetection.rotatedCorrect}/${orientation.localDetection.rotatedTotal}；误旋转 ${orientation.localDetection.uprightMisRotated}/${orientation.localDetection.uprightTotal}；ensure 转正 ${orientation.ensureEndToEnd.corrected}/${orientation.ensureEndToEnd.total}`);

  console.log('\n[verify-regression] E. 非理科 1.3.0 vs 1.4.0 + 微积分 oMath 对照（导出耗时较长）…');
  const nonScienceBaseline = await compareNonScience(api, frozenApi);
  for (const row of nonScienceBaseline.nonScience) {
    if (row.error) console.log(`  ${row.name}: ${row.error}`);
    else console.log(`  ${row.name}: 1.3.0 oMath=${row.legacy.oMath} ⚠=${row.legacy.degradedMarkers} $=${row.legacy.strayDelimiters} → v1.4 oMath=${row.current.oMath} ⚠=${row.current.degradedMarkers} $=${row.current.strayDelimiters}，正文一致=${row.bodyText.equalAfterStrip}`);
  }
  if (nonScienceBaseline.calculus) {
    console.log(`  微积分：1.3.0 oMath=${nonScienceBaseline.calculus.legacy130.oMath} → v1.4 oMath=${nonScienceBaseline.calculus.current140.oMath}（Δ${nonScienceBaseline.calculus.delta.oMath}）`);
  }

  // 保存方向 e2e 期间产生的日志作为证据（logger 写到 ATLAS_HOME/06-日志）
  const logDir = path.join(tempRoot, '06-日志');
  if (fs.existsSync(logDir)) {
    const logFiles = fs.readdirSync(logDir).filter((name) => name.endsWith('.log'));
    if (logFiles.length > 0) {
      fs.mkdirSync(BUILD_DIR, { recursive: true });
      fs.copyFileSync(path.join(logDir, logFiles[0]), path.join(BUILD_DIR, 'orientation-e2e.log'));
    }
  }

  const sourceHashesAfter = hashSourceFiles();
  const changedSources = diffSourceHashes(sourceHashesBefore, sourceHashesAfter);
  if (changedSources.length > 0) {
    anomalies.push(
      `生产源码在本次运行期间被修改（${changedSources.join('、')}）：本次结果对应「打包时刻」的源码，不能作为稳定基线；请在代码冻结后重跑。`,
    );
  }

  const checksFailed = checks.filter((item) => !item.ok).length;
  const report = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    projectRoot: ROOT,
    durationMs: Date.now() - startedAt,
    sourceHashes: { before: sourceHashesBefore, after: sourceHashesAfter, changedDuringRun: changedSources },
    sections: { mathFixture, traceHydration, scope, orientation, nonScienceBaseline },
    checks,
    anomalies,
    notes,
    summary: {
      ok: checksFailed === 0 && anomalies.length === 0,
      checksRun: checks.length,
      checksPassed: checks.length - checksFailed,
      checksFailed,
      anomalyCount: anomalies.length,
      noteCount: notes.length,
    },
  };

  writeJson(REPORT_JSON, report);
  fs.writeFileSync(REPORT_MD, buildMarkdown(report), 'utf8');
  console.log(`\n[verify-regression] 报告：${REPORT_JSON}`);
  console.log(`[verify-regression] 报告：${REPORT_MD}`);
  console.log(`[verify-regression] 检查 ${report.summary.checksPassed}/${report.summary.checksRun} 通过；异常 ${anomalies.length} 条；结论：${report.summary.ok ? 'PASS' : 'FAIL'}`);

  // 清理系统临时目录
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响报告 */
  }
  process.exitCode = report.summary.ok ? 0 : 1;
}

main().catch((error) => {
  console.error('[verify-regression] 运行异常：', error);
  process.exitCode = 2;
});
