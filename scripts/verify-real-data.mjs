#!/usr/bin/env node
/**
 * ATLAS v1.4 验收 · 任务 2：真实数据导出验收（只读 03-数据）。
 *
 * 用法：
 *   node scripts/verify-real-data.mjs
 *
 * 流程：
 *   1. 用 esbuild 把 `electron/lib/export-word.ts`、`electron/lib/docx-verify.ts`、
 *      `electron/lib/question-trace.ts` 的公开函数打成一个 CJS 临时 bundle（写入
 *      `09-技术文档/验收v1.4/.build/`，不污染测试用的 `.test-build/`）；
 *   2. 对 `03-数据` 下全部文件做 before 快照（路径 / 字节数 / sha256 / mtime）；
 *   3. 遍历 `03-数据/notebooks/*\/notebook.json`（4 本），每本导出两次：
 *      - raw：磁盘上原始 JSON（不做任何 hydration，绝不写回）；
 *      - hydrated：内存中复刻 `notebooks.ts hydrateLegacyTraceData()` 的公开函数调用
 *        （deriveLegacyTrace + 状态映射），代表 App 打开笔记后的真实导出路径；
 *      两次都只写 `09-技术文档/验收v1.4/word/`，不写 03-数据；
 *   4. 用 `verifyDocxFile` 统计每份 docx（oMath / display / inline / 残留 / ⚠ / media /
 *      drawings / 附录等），并额外扫描正文文本确认「题目与原图溯源」「公式转换异常」附录；
 *   5. after 快照并逐文件比对，断言 03-数据 完全未变；
 *   6. 输出 `real-data-report.json` 与 `real-data-report.md`。
 *
 * 本脚本只读用户数据、只写验收目录；发现不一致会如实写入报告，不美化数字。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const DATA_ROOT = 'E:\\ATLAS';
const NOTEBOOKS_DIR = path.join(DATA_ROOT, '03-数据', 'notebooks');
const OUT_DIR = path.join(DATA_ROOT, '09-技术文档', '验收v1.4');
const WORD_RAW_DIR = path.join(OUT_DIR, 'word', 'raw');
const WORD_HYDRATED_DIR = path.join(OUT_DIR, 'word', 'hydrated');
const BUILD_DIR = path.join(OUT_DIR, '.build');
const REPORT_JSON = path.join(OUT_DIR, 'real-data-report.json');
const REPORT_MD = path.join(OUT_DIR, 'real-data-report.md');

const NOTEBOOK_DIR_NAMES = fs.existsSync(NOTEBOOKS_DIR)
  ? fs.readdirSync(NOTEBOOKS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(NOTEBOOKS_DIR, entry.name, 'notebook.json')))
      .map((entry) => entry.name)
      .sort()
  : [];

/** 生产源码关键文件（用于记录本次导出对应的代码版本；运行中途被改会显式报告）。 */
const SOURCE_FILES = [
  'shared/math.ts',
  'shared/math-ir.ts',
  'electron/lib/math-render.ts',
  'electron/lib/export-word.ts',
  'electron/lib/docx-verify.ts',
  'electron/lib/question-trace.ts',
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

/* ================================================================== */
/* 小工具                                                               */
/* ================================================================== */

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filePath) {
  return sha256(fs.readFileSync(filePath));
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
  if (!resolved.startsWith(path.resolve(OUT_DIR) + path.sep)) {
    throw new Error(`拒绝清理非验收目录：${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  fs.mkdirSync(resolved, { recursive: true });
}

function listFilesRecursive(dir, output = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, output);
    else if (entry.isFile()) output.push(full);
  }
  return output;
}

function snapshotTree(rootDir, label) {
  const files = {};
  let totalBytes = 0;
  const list = listFilesRecursive(rootDir).sort();
  for (const full of list) {
    const stat = fs.statSync(full);
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    files[rel] = { bytes: stat.size, mtimeMs: stat.mtimeMs, sha256: sha256File(full) };
    totalBytes += stat.size;
  }
  return { label, rootDir, fileCount: list.length, totalBytes, files };
}

function diffSnapshots(before, after) {
  const added = [];
  const removed = [];
  const changed = [];
  const mtimeOnly = [];
  const keys = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  for (const rel of [...keys].sort()) {
    const left = before.files[rel];
    const right = after.files[rel];
    if (!left) added.push(rel);
    else if (!right) removed.push(rel);
    else if (left.sha256 !== right.sha256 || left.bytes !== right.bytes) {
      changed.push({ rel, before: left, after: right });
    } else if (left.mtimeMs !== right.mtimeMs) {
      mtimeOnly.push(rel);
    }
  }
  return { added, removed, changed, mtimeOnly, identical: added.length + removed.length + changed.length === 0 };
}

/* ================================================================== */
/* esbuild：把生产源码打成可 require 的 CJS bundle                        */
/* ================================================================== */

const ELECTRON_STUB = path.join(ROOT, 'tests', 'stubs', 'electron.ts');

const aliasPlugin = {
  name: 'atlas-verify-alias',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: ELECTRON_STUB }));
  },
};

async function buildRealDataBundle() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const outfile = path.join(BUILD_DIR, 'verify-real-data.cjs');
  const entry = `
import { exportNotebookWord } from './electron/lib/export-word';
import { verifyDocxFile, verifyDocxMath, readZipEntries, decodeXmlEntities } from './electron/lib/docx-verify';
import {
  deriveLegacyTrace,
  screenshotStatusFromCropStatus,
  cropStatusFromScreenshotStatus,
} from './electron/lib/question-trace';

export {
  exportNotebookWord,
  verifyDocxFile,
  verifyDocxMath,
  readZipEntries,
  decodeXmlEntities,
  deriveLegacyTrace,
  screenshotStatusFromCropStatus,
  cropStatusFromScreenshotStatus,
};
`;
  await esbuild.build({
    stdin: { contents: entry, resolveDir: ROOT, sourcefile: 'verify-real-data-entry.ts', loader: 'ts' },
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

/** 读 docx 正文可见文本（含 header/footer），用于找附录标题 / 截图状态提示。 */
function docxVisibleText(api, docxPath) {
  const entries = api.readZipEntries(fs.readFileSync(docxPath));
  const chunks = [];
  for (const [name, data] of entries) {
    if (!/^word\/(?:document|header\d*|footer\d*)\.xml$/.test(name)) continue;
    const xml = data.toString('utf8');
    const textNodes = xml.match(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g) ?? [];
    for (const node of textNodes) {
      const inner = node.replace(/^<w:t(?:\s[^>]*)?>/, '').replace(/<\/w:t>$/, '');
      chunks.push(api.decodeXmlEntities(inner));
    }
  }
  return chunks.join('');
}

/* ================================================================== */
/* 与 notebooks.ts 保持一致的 hydration 复刻（仅内存）                     */
/* ================================================================== */

/**
 * 复刻 `notebooks.ts tracePageImageFromSource()`（私有函数，字段映射逐行一致）。
 */
function tracePageImageFromSource(image) {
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
}

/** 复刻 `notebooks.ts findSourceImageForQuestion()`。 */
function findSourceImageForQuestion(notebook, question) {
  return (
    notebook.sourceImages.find((image) => image.id === question.sourceImageId) ??
    (question.page !== null && question.page !== undefined
      ? notebook.sourceImages.find((image) => image.page === question.page)
      : undefined) ??
    (notebook.sourceImages.length === 1 ? notebook.sourceImages[0] : undefined) ??
    null
  );
}

/**
 * 复刻 `notebooks.ts hydrateLegacyTraceData()`（私有函数，逐行一致；只在内存中执行，
 * 不调用 loadNotebook / saveNotebook，因此不会触发旧数据修复写回）。
 */
function hydrateProjection(api, notebook) {
  const clone = JSON.parse(JSON.stringify(notebook));
  clone.questions = Array.isArray(clone.questions) ? clone.questions : [];
  clone.sourceImages = Array.isArray(clone.sourceImages) ? clone.sourceImages : [];
  for (const question of clone.questions) {
    const image = findSourceImageForQuestion(clone, question);
    if (!question.trace) {
      const trace = api.deriveLegacyTrace(question, image ? tracePageImageFromSource(image) : null);
      if (trace) question.trace = trace;
    }
    if (!question.screenshotStatus) {
      question.screenshotStatus =
        question.trace?.screenshot.status ?? api.screenshotStatusFromCropStatus(question.cropStatus);
    }
    if (!question.cropStatus && question.screenshotStatus) {
      question.cropStatus = api.cropStatusFromScreenshotStatus(question.screenshotStatus);
    }
  }
  return clone;
}

/* ================================================================== */
/* 数据侧统计                                                            */
/* ================================================================== */

function toCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function questionImageExists(dataRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false;
  const absolute = path.join(dataRoot, ...relPath.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.'));
  return fs.existsSync(absolute);
}

/**
 * 与 export-word 的图片兜底顺序一致，推导「应嵌入的图片引用数」：
 * - 题干主图：loadFirstImage([question.image, findSourceImageRelPath(...)])；
 * - 出处截图：loadFirstImage([question.sourceImage, question.image, pageImageRel])，
 *   且 relPath 与主图不同时才追加（export-word.ts L1170-1174）；
 * - 画书图片：highlight.image。
 */
function expectedImageRefs(notebook, dataRoot) {
  const exists = (relPath) => questionImageExists(dataRoot, relPath);
  const sourceImages = notebook.sourceImages ?? [];
  const byId = new Map(sourceImages.map((image) => [String(image?.id ?? ''), String(image?.relPath ?? '')]));
  const byPage = new Map(
    sourceImages
      .filter((image) => image?.page !== null && image?.page !== undefined)
      .map((image) => [String(image.page), String(image?.relPath ?? '')]),
  );
  const findSourceImageRelPath = (sourceImageId, page) => {
    if (sourceImages.length === 0) return null;
    if (sourceImageId) {
      const rel = byId.get(String(sourceImageId));
      if (exists(rel)) return rel;
    }
    if (page !== null && page !== undefined) {
      const rel = byPage.get(String(page));
      if (exists(rel)) return rel;
    }
    return null;
  };
  const firstImage = (candidates) => {
    for (const candidate of candidates) {
      if (exists(candidate)) return String(candidate);
    }
    return null;
  };
  let questionImages = 0;
  let sourceImages_ = 0;
  for (const question of notebook.questions ?? []) {
    const pageImageRel = findSourceImageRelPath(question?.sourceImageId, question?.page ?? null);
    const mainImage = firstImage([question?.image, pageImageRel]);
    if (mainImage) questionImages += 1;
    const sourceImage = firstImage([question?.sourceImage, question?.image, pageImageRel]);
    if (sourceImage && sourceImage !== mainImage) sourceImages_ += 1;
  }
  const highlightImages = (notebook.highlights ?? []).filter((highlight) => exists(highlight?.image)).length;
  return {
    // v1.6.2：Word 报告取消画书摘录，导出图数不再包含画书截图。
    // 正文 document.xml 只统计封面 Logo；页眉 Logo 在 header XML。
    total: questionImages + sourceImages_ + 1,
    questionImages,
    questionSourceImages: sourceImages_,
    highlightImages,
  };
}

function countBy(items, pick) {
  const counts = {};
  for (const item of items) {
    const key = String(pick(item) ?? '(none)');
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function isTraceComplete(question) {
  const trace = question.trace;
  if (!trace) return false;
  return (
    trace.questionId === question.id &&
    typeof trace.sourceImageId === 'string' && trace.sourceImageId.length > 0 &&
    (typeof trace.sourcePageId === 'string' || trace.sourcePageId === null) &&
    Number.isFinite(trace.originalWidth) && Number.isFinite(trace.originalHeight) &&
    Number.isFinite(trace.standardWidth) && Number.isFinite(trace.standardHeight) &&
    trace.coordSpace === 'standard' &&
    Boolean(trace.screenshot) && Array.isArray(trace.screenshot.attempts) &&
    Boolean(trace.screenshot.status)
  );
}

function analyzeNotebook(api, notebook, dataRoot) {
  const questions = Array.isArray(notebook.questions) ? notebook.questions : [];
  const sourceImages = Array.isArray(notebook.sourceImages) ? notebook.sourceImages : [];
  const highlights = Array.isArray(notebook.highlights) ? notebook.highlights : [];
  const textValues = collectTextValues(notebook);
  const dollarFields = textValues.filter((item) => item.value.includes('$'));
  const dollarCount = dollarFields.reduce((sum, item) => sum + (item.value.match(/\$/g) ?? []).length, 0);
  const underscoreBlankFields = textValues.filter((item) => /(^|[^A-Za-z0-9])_{2,}/.test(item.value));
  const formulaItems = questions.reduce((sum, question) => sum + (Array.isArray(question?.formulas) ? question.formulas.length : 0), 0);
  const knowledgeFormula = questions.reduce(
    (sum, question) => sum + (question?.knowledgePoints ?? []).filter((point) => point && String(point.formula ?? '').trim()).length,
    0,
  );
  const traced = questions.filter((question) => question?.trace);
  const traceComplete = questions.filter(isTraceComplete);
  const screenshotStatus = countBy(questions, (question) => question?.screenshotStatus ?? question?.trace?.screenshot?.status);
  const cropStatus = countBy(questions, (question) => question?.cropStatus);
  const selection = countBy(questions, (question) => question?.selection);
  const scope = notebook.scope ?? null;
  const scopeGroups = Array.isArray(scope?.groups) ? scope.groups : [];
  const scopeEntries = Array.isArray(scope?.entries) ? scope.entries : [];
  const scopePendingQuestions = questions.filter((question) => question?.scopePending).length;

  // hydration 投影后的理论状态（用于报告「App 打开后导出」会得到什么）。
  const hydrated = hydrateProjection(api, notebook);
  const hydratedStatus = countBy(hydrated.questions, (question) => question?.screenshotStatus);

  const pageImages = sourceImages.map((image) => ({
    id: image?.id,
    page: image?.page,
    relPath: image?.relPath,
    exists: questionImageExists(dataRoot, image?.relPath),
  }));

  return {
    id: notebook.id,
    name: notebook.name,
    subject: notebook.subject,
    customSubject: notebook.customSubject,
    kind: notebook.kind,
    updatedAt: notebook.updatedAt,
    questions: questions.length,
    withImage: questions.filter((question) => String(question?.image ?? '').trim()).length,
    withImageFile: questions.filter((question) => questionImageExists(dataRoot, question?.image)).length,
    withTrace: traced.length,
    traceComplete: traceComplete.length,
    traceCompleteRate: questions.length > 0 ? Number((traceComplete.length / questions.length).toFixed(4)) : 0,
    traceQuestionIdMatches: questions.filter((question) => question?.trace && question.trace.questionId === question.id).length,
    screenshotStatusRaw: screenshotStatus,
    screenshotStatusHydrated: hydratedStatus,
    cropStatus,
    selection,
    formulaItems,
    knowledgeFormula,
    sourceImages: sourceImages.length,
    sourceImagesMissing: pageImages.filter((image) => !image.exists).length,
    highlights: highlights.length,
    highlightImages: highlights.filter((highlight) => questionImageExists(dataRoot, highlight?.image)).length,
    sections: Array.isArray(notebook.sections) ? notebook.sections.length : 0,
    hasScope: Boolean(scope),
    scopeGroups: scopeGroups.length,
    scopePendingGroups: scopeGroups.filter((group) => group?.resolution === 'pending').length,
    scopeEntries: scopeEntries.length,
    scopeUnresolved: toCount(scope?.unresolvedCount),
    scopeSource: scope?.source ?? null,
    scopePendingQuestions,
    expectedImageRefs: expectedImageRefs(notebook, dataRoot),
    sourceTextScan: {
      dollarCount,
      dollarFields: dollarFields.map((item) => ({ where: item.where, snippet: clip(item.value, 120) })),
      underscoreBlankFields: underscoreBlankFields.map((item) => ({ where: item.where, snippet: clip(item.value, 120) })),
    },
  };
}

/** 收集 notebook 里所有会进入 Word 的文本字段（用于判断残留是否来自源文本）。 */
function collectTextValues(notebook) {
  const fields = [];
  const push = (where, value) => {
    if (typeof value === 'string' && value.trim()) fields.push({ where, value });
  };
  for (const question of notebook.questions ?? []) {
    const tag = `题 ${question?.number ?? question?.id ?? '?'}`;
    push(`${tag}.original`, question?.original);
    (question?.options ?? []).forEach((option, index) => push(`${tag}.options[${index}]`, option));
    push(`${tag}.answer`, question?.answer);
    push(`${tag}.analysis`, question?.analysis);
    push(`${tag}.source`, question?.source);
    (question?.steps ?? []).forEach((step, index) => {
      push(`${tag}.steps[${index}].title`, step?.title);
      push(`${tag}.steps[${index}].explanation`, step?.explanation);
    });
    (question?.knowledgePoints ?? []).forEach((point, index) => {
      push(`${tag}.knowledgePoints[${index}].name`, point?.name);
      push(`${tag}.knowledgePoints[${index}].explanation`, point?.explanation);
      push(`${tag}.knowledgePoints[${index}].formula`, point?.formula);
    });
    (question?.formulas ?? []).forEach((formula, index) => {
      push(`${tag}.formulas[${index}].name`, formula?.name);
      push(`${tag}.formulas[${index}].latex`, formula?.latex);
      push(`${tag}.formulas[${index}].usage`, formula?.usage);
    });
  }
  for (const section of notebook.sections ?? []) {
    push(`小节「${section?.heading ?? ''}」.heading`, section?.heading);
    (section?.items ?? []).forEach((item, index) => {
      push(`小节「${section?.heading ?? ''}」.items[${index}].content`, item?.content);
      push(`小节「${section?.heading ?? ''}」.items[${index}].latex`, item?.latex);
    });
  }
  for (const highlight of notebook.highlights ?? []) {
    push('画书.text', highlight?.text);
    push('画书.note', highlight?.note);
  }
  return fields;
}

function clip(value, maxLength) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/* ================================================================== */
/* 导出 + docx 校验                                                       */
/* ================================================================== */

async function exportAndVerify(api, notebook, label, dataRoot, outDir) {
  resetDir(outDir);
  const startedAt = Date.now();
  let result;
  try {
    result = await api.exportNotebookWord(notebook, { dataRoot, outDir });
  } catch (error) {
    return {
      label,
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error),
      durationMs: Date.now() - startedAt,
    };
  }
  const durationMs = Date.now() - startedAt;
  const math = result.math ?? null;
  const screenshots = result.screenshots ?? null;
  const expected = math
    ? { formulas: math.formulas, rendered: math.rendered, degraded: math.degraded, issues: math.issues, expectAppendix: math.issues > 0 }
    : undefined;
  const verification = api.verifyDocxFile(result.path, expected);

  let visibleText = '';
  try {
    visibleText = docxVisibleText(api, result.path);
  } catch (error) {
    visibleText = `（读取正文失败：${String(error)}）`;
  }

  const statusNoticeMatches = [...visibleText.matchAll(/截图状态：([^\s·]+)（?/g)].map((match) => match[1]);
  const statusNoticeCounts = countBy(statusNoticeMatches, (item) => item);
  const middleDotSamples = [...visibleText.matchAll(/[^\s]{0,16}·[^\s]{0,16}/g)].map((match) => match[0]).slice(0, 6);
  const currencySamples = [...visibleText.matchAll(/\$[\d.,]+\s*(?:million|billion|thousand)?/g)].map((match) => match[0]).slice(0, 6);
  const textChecks = {
    // 英文填空线：源文本里的连续下划线应原样保留为正文，而不是被当公式降级
    underscoreBlankRuns: (visibleText.match(/_{2,}/g) ?? []).length,
    // 货币 $：正文里的字面美元符号数量（docx-verify 的新 currencyDollars 只从正文口径计）
    currencyDollarOccurrences: (visibleText.match(/\$[\d.,]/g) ?? []).length,
    currencySamples,
    // 标题里的间隔号（如 `Unit 2 · CONVERSATION 2`）应保留为正文
    middleDotCount: (visibleText.match(/·/g) ?? []).length,
    middleDotSamples,
  };

  const mathCheckPath = `${result.path}.math-check.json`;
  let mathCheck = null;
  if (fs.existsSync(mathCheckPath)) {
    try {
      const parsed = readJson(mathCheckPath);
      mathCheck = {
        schema: parsed.schema,
        math: parsed.math,
        expectation: parsed.expectation,
        verification: parsed.verification
          ? {
              ok: parsed.verification.ok,
              oMath: parsed.verification.oMath,
              inline: parsed.verification.inline,
              display: parsed.verification.display,
              issues: parsed.verification.issues,
            }
          : null,
        mathIssueDetails: Array.isArray(parsed.math?.issues)
          ? parsed.math.issues.map((issue) => ({
              stage: issue?.stage,
              ownerType: issue?.owner?.type ?? null,
              field: issue?.owner?.field ?? null,
              questionId: issue?.owner?.questionId ?? null,
              itemId: issue?.owner?.itemId ?? null,
              raw: clip(issue?.raw, 160),
              reason: clip(issue?.reason, 240),
            }))
          : [],
      };
    } catch (error) {
      mathCheck = { error: `解析 math-check.json 失败：${String(error)}` };
    }
  }

  const issues = Array.isArray(verification.issues) ? verification.issues : [];
  const structuralNoMath = issues.filter((issue) => /没有任何 Word 原生公式/.test(issue));
  const realIssues = issues.filter((issue) => !/没有任何 Word 原生公式/.test(issue));

  return {
    label,
    ok: true,
    durationMs,
    path: result.path,
    filename: result.filename,
    bytes: result.bytes,
    math,
    screenshots,
    mathCheckPath,
    mathCheck,
    verification,
    verificationClassification: { structuralNoMath, realIssues },
    appendix: {
      trace: visibleText.includes('题目与原图溯源'),
      math: visibleText.includes('公式转换异常'),
    },
    textChecks,
    warningMarkCount: (visibleText.match(/⚠/g) ?? []).length,
    statusNoticeCounts,
    visibleTextLength: visibleText.length,
  };
}

/* ================================================================== */
/* Markdown 报告                                                         */
/* ================================================================== */

function pct(value) {
  return `${(value * 100).toFixed(2)}%`;
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'n/a';
  return `${bytes} B（${(bytes / 1024).toFixed(1)} KiB）`;
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function buildMarkdown(report) {
  const lines = [];
  lines.push('# ATLAS v1.4 真实数据导出验收报告（只读 03-数据）');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- Node：${report.node}；平台：${report.platform}`);
  lines.push(`- 数据根：\`${report.dataRoot}\`（**只读**）`);
  lines.push(`- 导出脚本：\`scripts/verify-real-data.mjs\``);
  const verdictText =
    report.summary.verdict === 'PASS'
      ? 'PASS（全部验收项通过）'
      : report.summary.verdict === 'CORE_PASS_OPEN_ISSUES'
        ? `核心验收 PASS（数据只读 + 4 本导出/校验成功），存在 ${report.summary.openFindingCount} 条待 Track D 修复后复验的开放问题（见第 6 节）`
        : 'FAIL（存在未通过项，见下文）';
  lines.push(`- 结论：**${verdictText}**`);
  lines.push(`- 报告状态：\`${report.summary.status ?? 'FINAL'}\`${report.summary.status === 'PENDING_MATH_FIX' ? '（Track D 修复后需重跑本脚本、更新最终结论）' : ''}`);
  if (report.sourceHashes?.changedDuringRun?.length > 0) {
    lines.push(`- ⚠ **本次运行期间生产源码被并发修改**：${report.sourceHashes.changedDuringRun.join('、')}；结果只对应打包时刻的源码，需在代码冻结后重跑。`);
  } else {
    lines.push(`- 源码版本：运行前后 ${SOURCE_FILES.length} 个关键文件 sha256 完全一致（见 JSON sourceHashes）。`);
  }
  lines.push('');
  lines.push('## 1. 数据只读校验（导出前后快照）');
  lines.push('');
  const snap = report.dataSnapshot;
  lines.push(`- 快照范围：\`${snap.root}\` 下全部文件（含 notebooks / backups / 图像 / JSON / SVG / .bak）`);
  lines.push(`- 导出前：${snap.before.fileCount} 个文件，${snap.before.totalBytes} 字节`);
  lines.push(`- 导出后：${snap.after.fileCount} 个文件，${snap.after.totalBytes} 字节`);
  lines.push(`- 新增：${snap.diff.added.length}；删除：${snap.diff.removed.length}；内容变化：${snap.diff.changed.length}；仅 mtime 变化：${snap.diff.mtimeOnly.length}`);
  lines.push(`- **结论：${snap.diff.identical ? '03-数据 导出前后逐文件 sha256 完全一致，用户数据未被修改' : '检测到 03-数据 变化，详见 real-data-report.json 的 dataSnapshot.diff'}**`);
  if (snap.diff.changed.length > 0) {
    lines.push('');
    lines.push('| 被修改文件 | 前字节 | 后字节 | 前 sha256 | 后 sha256 |');
    lines.push('| --- | ---: | ---: | --- | --- |');
    for (const item of snap.diff.changed.slice(0, 30)) {
      lines.push(`| \`${escapeCell(item.rel)}\` | ${item.before.bytes} | ${item.after.bytes} | \`${item.before.sha256.slice(0, 16)}…\` | \`${item.after.sha256.slice(0, 16)}…\` |`);
    }
  }
  lines.push('');
  lines.push('## 2. 每本 notebook 数据侧关键数字');
  lines.push('');
  lines.push('| notebook | 学科/类型 | 题目数 | 有图题 | 有图文件存在 | trace 完整 | trace 完整率 | 截图状态(raw) | cropStatus | scope/pending | 来源图 | 画书 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: | ---: |');
  for (const item of report.notebooks) {
    const stats = item.rawStats;
    const statusText = Object.entries(stats.screenshotStatusRaw).map(([key, count]) => `${key}:${count}`).join(', ') || '（无字段）';
    const cropText = Object.entries(stats.cropStatus).map(([key, count]) => `${key}:${count}`).join(', ') || '—';
    const scopeText = stats.hasScope ? `${stats.scopeGroups} 组 / pending ${stats.scopePendingGroups} / 未决 ${stats.scopeUnresolved}` : '无 scope';
    lines.push(
      `| ${escapeCell(stats.name)} (\`${String(stats.id).slice(0, 8)}…\`) | ${escapeCell(stats.subject)}/${escapeCell(stats.kind)} | ${stats.questions} | ${stats.withImage} | ${stats.withImageFile} | ${stats.traceComplete}/${stats.questions} | ${pct(stats.traceCompleteRate)} | ${escapeCell(statusText)} | ${escapeCell(cropText)} | ${escapeCell(scopeText)} | ${stats.sourceImages} | ${stats.highlights} |`,
    );
  }
  lines.push('');
  lines.push('> 原始 `notebook.json` 全部是 1.3.0 时代数据：没有 `trace` / `screenshotStatus` / `scope` 字段（trace 完整率 0%）。');
  lines.push('> App 打开笔记时由 `notebooks.ts hydrateLegacyTraceData()` 在内存中从 `cropStatus` 推导 trace/状态（不写回），本报告用只读内存投影复刻该行为，见第 4 节。');
  lines.push('');

  const renderExportTable = (variantTitle, key) => {
    lines.push(`## 3. 导出结果（${variantTitle}）`);
    lines.push('');
    lines.push('| notebook | 题目 | oMath | display/inline | `$` 残留 | LaTeX 残留 | Unicode 残留 | ⚠ 降级 | 「公式转换异常」附录 | 「题目与原图溯源」附录 | media | drawings | 文件大小 | 耗时 |');
    lines.push('| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | ---: |');
    for (const item of report.notebooks) {
      const exp = item.exports[key];
      if (!exp || !exp.ok) {
        lines.push(`| ${escapeCell(item.rawStats.name)} | - | - | - | - | - | - | - | - | - | - | - | - | 失败：${escapeCell(exp?.error ?? '未执行').slice(0, 80)} |`);
        continue;
      }
      const v = exp.verification;
      lines.push(
        `| ${escapeCell(item.rawStats.name)} | ${item.rawStats.questions} | ${v.oMath} | ${v.display} / ${v.inline} | ${v.strayDelimiters} | ${v.latexLeaks} | ${v.unicodeMath} | ${v.degradedMarkers} | ${exp.appendix.math ? '有' : '无'} | ${exp.appendix.trace ? '有' : '无'} | ${v.media} | ${v.drawings} | ${fmtBytes(exp.bytes)} | ${exp.durationMs} ms |`,
      );
    }
    lines.push('');
    lines.push('| notebook | math.formulas | math.rendered | math.degraded | math.issues | screenshots total/matched/recovered/pageFallback/pendingReview/notFound | 校验 ok | 校验 issues |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- | --- | --- |');
    for (const item of report.notebooks) {
      const exp = item.exports[key];
      if (!exp || !exp.ok) {
        lines.push(`| ${escapeCell(item.rawStats.name)} | - | - | - | - | - | - | ${escapeCell(exp?.error ?? '未执行').slice(0, 100)} |`);
        continue;
      }
      const m = exp.math ?? {};
      const s = exp.screenshots ?? {};
      lines.push(
        `| ${escapeCell(item.rawStats.name)} | ${m.formulas ?? 'n/a'} | ${m.rendered ?? 'n/a'} | ${m.degraded ?? 'n/a'} | ${m.issues ?? 'n/a'} | ${s.total ?? 0}/${s.matched ?? 0}/${s.recovered ?? 0}/${s.pageFallback ?? 0}/${s.pendingReview ?? 0}/${s.notFound ?? 0} | ${exp.verification.ok ? 'ok' : 'FAIL'} | ${escapeCell((exp.verification.issues ?? []).join('；') || '无').slice(0, 240)} |`,
      );
    }
    lines.push('');
  };
  renderExportTable('raw：磁盘原始 JSON，不做 hydration', 'raw');
  renderExportTable('hydrated：App 打开后（内存 hydration 投影，不写回）', 'hydrated');

  lines.push('### 3.3 图片引用构成（drawings）核对');
  lines.push('');
  lines.push('| notebook | 题目主图 | 出处截图（sourceImage） | 画书图 | 数据推导应嵌入 | DOCX drawings | 一致 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const item of report.notebooks) {
    const refs = item.rawStats.expectedImageRefs;
    const drawings = item.exports.raw?.verification?.drawings ?? null;
    lines.push(
      `| ${escapeCell(item.rawStats.name)} | ${refs.questionImages} | ${refs.questionSourceImages} | ${refs.highlightImages} | ${refs.total} | ${drawings ?? 'n/a'} | ${drawings === refs.total ? '✓' : '✗'} |`,
    );
  }
  lines.push('');
  lines.push('> 说明：微积分 176 = 题目图 84 + 画书图 90 + 2 道题的 `sourceImage`（出处截图，与 `question.image` 不同时才追加，见 `export-word.ts` L1170-1174）；英语阅读 166 = 78 + 85 + 3；听力 162 = 63 + 99 + 0；管理学 21 = 0 + 21 + 0。这是正常构成，不是异常。');
  lines.push('');

  lines.push('## 4. 微积分 oMath 核对（D 报告 2040）');
  lines.push('');
  const calc = report.crossChecks.calculusOMath;
  lines.push(`- 本次 raw 导出：\`ExportResult.math.rendered=${calc.rendered}\`，docx \`oMath=${calc.oMath}\`，\`formulas=${calc.formulas}\`，\`degraded=${calc.degraded}\`。`);
  lines.push(`- D/Track 报告声称：\`oMath=2040\`；1.3.0 冻结源码基线：\`2022\`（D 报告 +18）。`);
  lines.push(`- 差异：${calc.diffFromClaim === 0 ? '**0（与 2040 一致）**' : `**${calc.diffFromClaim > 0 ? '+' : ''}${calc.diffFromClaim}（与 2040 不一致）**`}`);
  if (calc.reasons.length > 0) {
    lines.push(`- 差异原因：`);
    for (const reason of calc.reasons) lines.push(`  - ${reason}`);
  }
  lines.push('');
  lines.push(`- 1.3.0 冻结源码对照导出（见 verification-summary 回归节）：oMath=${calc.frozen13OMath ?? 'n/a'}，v1.4 - 1.3.0 = ${calc.frozen13Delta ?? 'n/a'}`);
  lines.push('');
  lines.push('## 4b. Track D 缺陷修复复验（真实数据）');
  lines.push('');
  const recheck = report.defectRecheck ?? {};
  lines.push('| 缺陷 | 复验证据 | 期望 | 结论 |');
  lines.push('| --- | --- | --- | --- |');
  const addRow = (name, evidence, expectation, ok) => {
    lines.push(`| ${escapeCell(name)} | ${escapeCell(evidence)} | ${escapeCell(expectation)} | ${ok ? '✓ PASS' : '✗ FAIL'} |`);
  };
  if (recheck.defect1_englishBlankUnderscore) {
    const r = recheck.defect1_englishBlankUnderscore;
    addRow('缺陷 1：英文填空线被当公式', `formulas=${r.formulas}，degraded=${r.degraded}，⚠=${r.warningMarks}，公式附录=${r.appendixMath ? '有' : '无'}，docx 正文填空线 ${r.underscoreBlankRunsInDocx} 处，ok=${r.ok}`, r.expectation, r.ok);
  }
  if (recheck.defect2_currencyDollar) {
    const r = recheck.defect2_currencyDollar;
    addRow('缺陷 2：货币 $ 被当残留定界符', `strayDelimiters=${r.strayDelimiters}，currencyDollars=${r.currencyDollars}，正文 $ 出现 ${r.currencyDollarOccurrencesInDocx} 处（样例 ${JSON.stringify(r.currencySamples.slice(0, 2))}），ok=${r.ok}`, r.expectation, r.ok);
  }
  if (Array.isArray(recheck.defect3_noFormulaDocs)) {
    const evidence = recheck.defect3_noFormulaDocs.map((item) => `${item.notebook}: oMath=${item.oMath}, ok=${item.ok}`).join('；');
    const ok = recheck.defect3_noFormulaDocs.every((item) => item.ok === true);
    addRow('缺陷 3：无公式文档误报 ok=false', evidence, '无公式文档 verifyDocxFile ok=true', ok);
  }
  if (recheck.defect5_unicodeResidue) {
    const evidence = recheck.defect5_unicodeResidue.map((item) => `${item.notebook}: unicodeMath=${item.unicodeMath}, warnings=${item.warnings.length}, ok=${item.ok}`).join('；');
    const ok = recheck.defect5_unicodeResidue.every((item) => item.ok === true);
    addRow('缺陷 5：正文 Unicode √/²/³', evidence, 'Unicode 残留只进 warnings，不阻断 ok', ok);
  }
  if (recheck.defect6_titleMiddleDot) {
    const r = recheck.defect6_titleMiddleDot;
    addRow('缺陷 6：标题间隔号被转 OMML', `oMath=${r.oMath}，正文含 · ${r.middleDotCountInDocx} 处（样例 ${JSON.stringify(r.middleDotSamples.slice(0, 2))}），ok=${r.ok}`, r.expectation, r.ok);
  }
  lines.push('');
  lines.push(`- **缺陷 1/2/3/5/6 复验总判定：${recheck.allVerified ? 'PASS（全部修复且无回归）' : 'FAIL（存在未通过项）'}**`);
  lines.push('');
  lines.push('## 5. 截图状态说明（raw vs hydrated）');
  lines.push('');
  lines.push('| notebook | raw screenshotStatus | hydrated screenshotStatus（推导） | hydrated ExportResult.screenshots |');
  lines.push('| --- | --- | --- | --- |');
  for (const item of report.notebooks) {
    const swapped = item.rawStats;
    const exp = item.exports.hydrated;
    const s = exp?.screenshots;
    const hydratedText = Object.entries(swapped.screenshotStatusHydrated).map(([key, count]) => `${key}:${count}`).join(', ') || '（无）';
    const rawText = Object.entries(swapped.screenshotStatusRaw).map(([key, count]) => `${key}:${count}`).join(', ') || '（无字段）';
    const screenshotText = s ? `total=${s.total}, matched=${s.matched}, recovered=${s.recovered}, pageFallback=${s.pageFallback}, pendingReview=${s.pendingReview}, notFound=${s.notFound}${s.reportPath ? `, report=${s.reportPath}` : ''}` : '（未导出）';
    lines.push(`| ${escapeCell(item.rawStats.name)} | ${escapeCell(rawText)} | ${escapeCell(hydratedText)} | ${escapeCell(screenshotText)} |`);
  }
  lines.push('');
  lines.push('## 6. 异常 / 开放问题 / 已知限制');
  lines.push('');
  lines.push('### 6.1 导出/校验异常（必须处理）');
  lines.push('');
  if (report.anomalies.length === 0) lines.push('- 无导出崩溃、无数据写回、无「无法用源文本字面 $ 解释」的残留。');
  for (const item of report.anomalies) lines.push(`- ${item}`);
  lines.push('');
  lines.push(`### 6.2 非理科公式误伤（${report.findings.length === 0 ? '已修复并通过复验' : '已上报 Track D，待修复后复验'}）`);
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('- 未发现非理科笔记本的公式误伤。');
  } else {
    lines.push('| 缺陷 | notebook | 证据 | 根因定位 |');
    lines.push('| --- | --- | --- | --- |');
    const seen = new Set();
    for (const finding of report.findings) {
      const key = `${finding.notebook}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let evidence = '';
      let rootCause = '';
      if (finding.degraded > 0) {
        evidence = `「${finding.notebook}」导出 ${finding.formulas} 条「公式」，rendered=${finding.rendered}，degraded=${finding.degraded}，文档出现 ${finding.degradedMarkers} 个 ⚠ 且含「公式转换异常」附录（${finding.mathIssueDetails.length} 条 issue）`;
        rootCause = '`shared/math.ts` 的 `looksLikeMathChunk()` 在英文散文判定之前命中 `/_/ && /[0-9A-Za-z)\\]}]/`（下标启发式），把含 `______` 填空的英文题干当公式；`wrapBareMath()` 包装后 `latexToMath` 抛 `_ needs an argument`，降级为 ⚠ 文本。';
      } else {
        evidence = `「${finding.notebook}」导出包含 ${finding.oMath} 个 oMath（非数学文本被转成 Word 原生公式）`;
        rootCause = '`looksLikeMathChunk()` 的强符号集合包含 `·`（U+00B7），`Unit 2 · CONVERSATION 2` 这类英文标题因此被判成公式并成功渲染为 OMML。';
      }
      lines.push(`| ${escapeCell(finding.title)} | ${escapeCell(finding.notebook)} | ${escapeCell(evidence)} | ${escapeCell(rootCause)} |`);
    }
  }
  lines.push('');
  lines.push('### 6.3 已知限制（非缺陷）');
  lines.push('');
  lines.push('- `docx-verify` 的「文档有正文文字但没有任何 Word 原生公式（oMath=0）」是面向数学文档的结构自检；英语/管理学等无公式文档会因此 `ok=false`，属校验口径限制（已作为缺陷 3 上报 Track D）。');
  lines.push('- 源文本中的字面 `$`（如听力选项 `$1.2 million` 货币符号）会被 `docx-verify` 计入 `strayDelimiters`，并非渲染残留（已作为缺陷 2 一并上报）。');
  lines.push('- 4 本真实 notebook 均为 1.3.0 时代数据，无 `trace`/`screenshotStatus`/`scope` 字段：raw 导出没有「题目与原图溯源」附录；App 打开后经内存 hydration 才会补 trace（hydrated 变体已覆盖）。');
  lines.push('- hydrated 变体中的 trace 由 `deriveLegacyTrace()` 从 `cropStatus` 推导（`verified→MATCHED`、`repaired/corrected→RECOVERED`、`unverified→PENDING_REVIEW`、`failed→NOT_FOUND`），不代表重新做过六阶段校验。');
  lines.push('');
  lines.push('## 7. 证据文件');
  lines.push('');
  lines.push('- `09-技术文档/验收v1.4/real-data-report.json`（本报告机器可读版，含逐文件校验结果与完整快照摘要）');
  lines.push('- `09-技术文档/验收v1.4/word/raw/*.docx` 与同名 `*.math-check.json`（raw 导出）');
  lines.push('- `09-技术文档/验收v1.4/word/hydrated/*.docx` 与同名 `*.math-check.json`（hydration 投影导出）');
  lines.push(`- \`09-技术文档/验收v1.4/.build/verify-real-data.cjs\`（esbuild 打包入口，便于复现）`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/* ================================================================== */
/* 主流程                                                               */
/* ================================================================== */

async function main() {
  const startedAt = Date.now();
  const sourceHashesBefore = hashSourceFiles();
  const anomalies = [];
  const findings = [];
  const crossChecks = {};

  if (NOTEBOOK_DIR_NAMES.length === 0) {
    throw new Error(`没有在 ${NOTEBOOKS_DIR} 找到任何 notebook.json`);
  }

  console.log(`[verify-real-data] 项目根：${ROOT}`);
  console.log(`[verify-real-data] 找到 ${NOTEBOOK_DIR_NAMES.length} 本 notebook：${NOTEBOOK_DIR_NAMES.join(', ')}`);
  console.log('[verify-real-data] 打包生产源码（export-word / docx-verify / question-trace）…');
  const api = await buildRealDataBundle();

  resetDir(WORD_RAW_DIR);
  resetDir(WORD_HYDRATED_DIR);

  console.log('[verify-real-data] 采集 03-数据 导出前快照…');
  const before = snapshotTree(path.join(DATA_ROOT, '03-数据'), 'before');
  console.log(`[verify-real-data]   ${before.fileCount} 个文件，${before.totalBytes} 字节`);

  const notebooks = [];
  for (const dirName of NOTEBOOK_DIR_NAMES) {
    const notebookPath = path.join(NOTEBOOKS_DIR, dirName, 'notebook.json');
    console.log(`\n[verify-real-data] ── ${dirName} ──`);
    const raw = readJson(notebookPath);
    const rawStats = analyzeNotebook(api, raw, DATA_ROOT);
    console.log(
      `[verify-real-data]   ${rawStats.name}：${rawStats.questions} 题，有图 ${rawStats.withImage}，trace ${rawStats.withTrace}，cropStatus=${JSON.stringify(rawStats.cropStatus)}`,
    );

    const hydrated = hydrateProjection(api, raw);
    const hydratedStats = analyzeNotebook(api, hydrated, DATA_ROOT);

    const rawExport = await exportAndVerify(api, raw, 'raw', DATA_ROOT, path.join(WORD_RAW_DIR, dirName));
    const hydratedExport = await exportAndVerify(api, hydrated, 'hydrated', DATA_ROOT, path.join(WORD_HYDRATED_DIR, dirName));

    for (const [variant, exported] of [['raw', rawExport], ['hydrated', hydratedExport]]) {
      if (!exported.ok) {
        anomalies.push(`[${rawStats.name}][${variant}] 导出异常：${String(exported.error).split('\n')[0]}`);
        continue;
      }
      const realIssues = exported.verificationClassification.realIssues;
      if (realIssues.length > 0) {
        anomalies.push(`[${rawStats.name}][${variant}] DOCX 校验未通过：${realIssues.join('；')}`);
      }
      const literalDollarCount = rawStats.sourceTextScan.dollarCount;
      const strayIsLiteralSource =
        exported.verification.strayDelimiters > 0 && exported.verification.strayDelimiters <= literalDollarCount;
      if (
        (exported.verification.strayDelimiters > 0 && !strayIsLiteralSource) ||
        exported.verification.latexLeaks > 0 ||
        exported.verification.unicodeMath > 0
      ) {
        anomalies.push(
          `[${rawStats.name}][${variant}] 文本残留（无法用源文本字面 $ 解释）：$=${exported.verification.strayDelimiters}（源字面 $=${literalDollarCount}），LaTeX=${exported.verification.latexLeaks}，Unicode=${exported.verification.unicodeMath}`,
        );
      }
      if (rawStats.kind !== 'stem' && exported.math && (exported.math.formulas > 0 || exported.math.degraded > 0 || exported.math.issues > 0)) {
        findings.push({
          notebook: rawStats.name,
          notebookId: rawStats.id,
          kind: rawStats.kind,
          subject: rawStats.subject,
          variant,
          severity: 'P2',
          title: '非理科笔记本中出现公式转换/降级（疑似误伤）',
          formulas: exported.math.formulas,
          rendered: exported.math.rendered,
          degraded: exported.math.degraded,
          issues: exported.math.issues,
          oMath: exported.verification.oMath,
          degradedMarkers: exported.verification.degradedMarkers,
          appendixMath: exported.appendix.math,
          strayDelimiters: exported.verification.strayDelimiters,
          sourceLiteralDollarCount: literalDollarCount,
          mathIssueDetails: exported.mathCheck?.mathIssueDetails ?? [],
        });
      }
      const drawings = exported.verification.drawings;
      if (drawings !== rawStats.expectedImageRefs.total) {
        anomalies.push(
    `[${rawStats.name}][${variant}] 正文嵌入图片数 ${drawings} ≠ 数据推导可读图片数 ${rawStats.expectedImageRefs.total}（题目主图 ${rawStats.expectedImageRefs.questionImages} + 出处截图 ${rawStats.expectedImageRefs.questionSourceImages} + 封面 Logo 1；页眉 Logo 在 header；画书已取消）`,
        );
      }
      console.log(
        `[verify-real-data]   ${variant}: oMath=${exported.verification.oMath} display=${exported.verification.display} inline=${exported.verification.inline} ` +
          `残留 $=${exported.verification.strayDelimiters}/LaTeX=${exported.verification.latexLeaks}/Unicode=${exported.verification.unicodeMath}, ` +
          `⚠=${exported.verification.degradedMarkers}, 溯源附录=${exported.appendix.trace ? '有' : '无'}, ${exported.bytes} B`,
      );
    }

    notebooks.push({
      dir: dirName,
      notebookPath,
      rawStats,
      hydratedStats,
      exports: { raw: rawExport, hydrated: hydratedExport },
    });
  }

  /* ---------------- 非理科误伤：按 notebook 聚合去重（raw/hydrated 各记一条） ---------------- */
  for (const finding of findings) {
    const detail = finding.mathIssueDetails.length > 0
      ? `；问题明细：${finding.mathIssueDetails
          .slice(0, 3)
          .map((issue) => `${issue.ownerType}/${issue.field}「${issue.raw.slice(0, 40)}」`)
          .join(' | ')}${finding.mathIssueDetails.length > 3 ? ` 等 ${finding.mathIssueDetails.length} 条` : ''}`
      : '';
    if (finding.degraded > 0) {
      console.log(
        `[verify-real-data]   ⚠ 非理科误伤：${finding.notebook}（${finding.variant}）formulas=${finding.formulas}, degraded=${finding.degraded}, issues=${finding.issues}${detail}`,
      );
    } else if (finding.oMath > 0) {
      console.log(
        `[verify-real-data]   ⚠ 非理科误伤：${finding.notebook}（${finding.variant}）oMath=${finding.oMath}，非数学文本被转成 Word 公式${detail}`,
      );
    }
  }

  /* ---------------- 微积分 oMath 核对 ---------------- */
  /* ---------------- Track D 缺陷修复复验（验收数字，逐条对应缺陷） ---------------- */
  const notebookByName = (needle) => notebooks.find((item) => String(item.rawStats.name).includes(needle));
  const englishReading = notebookByName('英语阅读');
  const englishListening = notebookByName('英语听力');
  const management = notebookByName('管理学');
  const defectRecheck = {
    defect1_englishBlankUnderscore: null,
    defect2_currencyDollar: null,
    defect3_noFormulaDocs: null,
    defect5_unicodeResidue: null,
    defect6_titleMiddleDot: null,
    allVerified: false,
  };
  if (englishReading?.exports.raw.ok) {
    const exp = englishReading.exports.raw;
    defectRecheck.defect1_englishBlankUnderscore = {
      notebook: englishReading.rawStats.name,
      variant: 'raw',
      formulas: exp.math?.formulas ?? null,
      rendered: exp.math?.rendered ?? null,
      degraded: exp.math?.degraded ?? null,
      issues: exp.math?.issues ?? null,
      warningMarks: exp.warningMarkCount,
      underscoreBlankRunsInDocx: exp.textChecks?.underscoreBlankRuns ?? null,
      appendixMath: exp.appendix.math,
      ok: exp.verification.ok,
      expectation: 'formulas=0 / degraded=0 / ⚠=0 / 无公式附录 / ok=true / 正文保留填空线（12 处）',
    };
  }
  if (englishListening?.exports.raw.ok) {
    const exp = englishListening.exports.raw;
    defectRecheck.defect2_currencyDollar = {
      notebook: englishListening.rawStats.name,
      variant: 'raw',
      strayDelimiters: exp.verification.strayDelimiters,
      currencyDollars: exp.verification.currencyDollars ?? null,
      currencyDollarOccurrencesInDocx: exp.textChecks?.currencyDollarOccurrences ?? null,
      currencySamples: exp.textChecks?.currencySamples ?? [],
      ok: exp.verification.ok,
      expectation: 'strayDelimiters=0 / currencyDollars=5 / 正文保留 $ / ok=true',
    };
  }
  const noFormulaDocs = [englishReading, management].filter((item) => item?.exports.raw.ok);
  if (noFormulaDocs.length === 2) {
    defectRecheck.defect3_noFormulaDocs = noFormulaDocs.map((item) => ({
      notebook: item.rawStats.name,
      oMath: item.exports.raw.verification.oMath,
      formulas: item.exports.raw.math?.formulas ?? null,
      ok: item.exports.raw.verification.ok,
      issues: item.exports.raw.verification.issues,
      structuralNoFormulaIssue: (item.exports.raw.verification.issues ?? []).some((issue) => /没有任何 Word 原生公式/.test(issue)),
    }));
  }
  defectRecheck.defect5_unicodeResidue = notebooks
    .filter((item) => item.exports.raw.ok)
    .map((item) => ({
      notebook: item.rawStats.name,
      unicodeMath: item.exports.raw.verification.unicodeMath,
      warnings: item.exports.raw.verification.warnings ?? [],
      ok: item.exports.raw.verification.ok,
    }));
  if (englishListening?.exports.raw.ok) {
    const exp = englishListening.exports.raw;
    defectRecheck.defect6_titleMiddleDot = {
      notebook: englishListening.rawStats.name,
      variant: 'raw',
      oMath: exp.verification.oMath,
      formulas: exp.math?.formulas ?? null,
      middleDotCountInDocx: exp.textChecks?.middleDotCount ?? null,
      middleDotSamples: exp.textChecks?.middleDotSamples ?? [],
      ok: exp.verification.ok,
      expectation: 'oMath=0 / 标题 `Unit 2 · CONVERSATION 2` 保持正文 / ok=true',
    };
  }
  defectRecheck.allVerified =
    defectRecheck.defect1_englishBlankUnderscore?.ok === true &&
    defectRecheck.defect2_currencyDollar?.ok === true &&
    Array.isArray(defectRecheck.defect3_noFormulaDocs) &&
    defectRecheck.defect3_noFormulaDocs.every((item) => item.ok === true) &&
    defectRecheck.defect5_unicodeResidue.every((item) => item.ok === true) &&
    defectRecheck.defect6_titleMiddleDot?.ok === true;

  /* ---------------- 微积分 oMath 核对 ---------------- */
  const calculus = notebooks.find((item) => /微积分/.test(String(item.rawStats.name)));
  if (calculus && calculus.exports.raw.ok) {
    const rendered = calculus.exports.raw.math?.rendered ?? null;
    const oMath = calculus.exports.raw.verification.oMath;
    const claim = 2040;
    const reasons = [];
    if (oMath !== claim) {
      if (rendered !== null && oMath === rendered) {
        reasons.push('DOCX oMath 与 ExportResult.math.rendered 完全一致，说明不是 DOCX 统计口径问题。');
      }
      if (calculus.exports.raw.math?.degraded > 0) {
        reasons.push(`存在 ${calculus.exports.raw.math.degraded} 条降级公式，oMath 会比 IR 公式总数少。`);
      }
      if (calculus.exports.raw.math?.issues > 0) {
        reasons.push(`存在 ${calculus.exports.raw.math.issues} 条 MathIssue（见「公式转换异常」附录）。`);
      }
      if (Math.abs(oMath - claim) < 100) {
        reasons.push('差异量级较小，可能是 D 报告统计时点/数据版本（notebook.json 修改时间 2026-12-07 16:15）不同。');
      }
    }
    crossChecks.calculusOMath = {
      claim,
      oMath,
      rendered,
      formulas: calculus.exports.raw.math?.formulas ?? null,
      degraded: calculus.exports.raw.math?.degraded ?? null,
      issues: calculus.exports.raw.math?.issues ?? null,
      diffFromClaim: oMath - claim,
      reasons,
      frozen13OMath: null,
      frozen13Delta: null,
    };

    // 若已跑过 verify-regression.mjs，把 1.3.0 冻结源码的 oMath 对照也写进本报告。
    const regressionReportPath = path.join(OUT_DIR, 'regression-report.json');
    if (fs.existsSync(regressionReportPath)) {
      try {
        const regression = readJson(regressionReportPath);
        const frozen = regression?.sections?.nonScienceBaseline?.calculus?.legacy130?.oMath ?? null;
        const regressionStale = Boolean(regression?.sourceHashes?.changedDuringRun?.length);
        crossChecks.calculusOMath.frozen13OMath = frozen;
        crossChecks.calculusOMath.frozen13Delta = frozen === null ? null : oMath - frozen;
        crossChecks.calculusOMath.regressionReportPath = regressionReportPath;
        crossChecks.calculusOMath.regressionRunStale = regressionStale;
        if (regressionStale) {
          anomalies.push('regression-report.json 是在生产源码并发修改期间生成的（sourceHashes.changedDuringRun 非空），其中 1.3.0 对照数据请在代码冻结后重跑确认。');
        }
      } catch (error) {
        anomalies.push(`读取 regression-report.json 失败：${String(error)}`);
      }
    }
  } else {
    anomalies.push('未找到或未能导出「微积分」notebook，无法核对 2040。');
  }

  console.log('\n[verify-real-data] 采集 03-数据 导出后快照…');
  const after = snapshotTree(path.join(DATA_ROOT, '03-数据'), 'after');
  const diff = diffSnapshots(before, after);
  console.log(
    `[verify-real-data] 只读校验：新增 ${diff.added.length}，删除 ${diff.removed.length}，变化 ${diff.changed.length}，mtime-only ${diff.mtimeOnly.length} → ${diff.identical ? 'PASS（完全一致）' : 'FAIL'}`,
  );
  if (!diff.identical) {
    anomalies.push(
      `03-数据 在导出期间被修改：added=${diff.added.length}, removed=${diff.removed.length}, changed=${diff.changed.length}。详见 JSON dataSnapshot.diff。`,
    );
  }

  const sourceHashesAfter = hashSourceFiles();
  const changedSources = Object.keys(sourceHashesBefore).filter((rel) => sourceHashesBefore[rel] !== sourceHashesAfter[rel]);
  if (changedSources.length > 0) {
    anomalies.push(
      `生产源码在本次真实数据验收期间被修改（${changedSources.join('、')}）：本报告对应打包时刻的源码，需在代码冻结后重跑。`,
    );
  }

  const failCount =
    notebooks.filter((item) => !item.exports.raw.ok).length +
    notebooks.filter((item) => !item.exports.hydrated.ok).length;
  const realIssueCount = notebooks.reduce((sum, item) => {
    let total = 0;
    for (const variant of ['raw', 'hydrated']) {
      const exported = item.exports[variant];
      if (exported?.ok) total += exported.verificationClassification.realIssues.length;
    }
    return sum + total;
  }, 0);
  const coreOk = failCount === 0 && diff.identical && anomalies.length === 0 && realIssueCount === 0;

  const report = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    dataRoot: DATA_ROOT,
    projectRoot: ROOT,
    durationMs: Date.now() - startedAt,
    sourceHashes: { before: sourceHashesBefore, after: sourceHashesAfter, changedDuringRun: changedSources },
    methodology: {
      raw: '直接读取磁盘 notebook.json（不调用 loadNotebook，不做 hydration，不写回）',
      hydrated:
        '内存中复刻 notebooks.ts hydrateLegacyTraceData()：deriveLegacyTrace(question, pageImage) 补 trace；用 trace.screenshot.status / screenshotStatusFromCropStatus(cropStatus) 补 screenshotStatus；missing cropStatus 时反向补；不落盘',
      dataReadOnly:
        '导出前后对 03-数据 全部文件做 size+sha256+mtime 快照并逐文件比较；导出只写 09-技术文档/验收v1.4/word',
      docxVerify: 'electron/lib/docx-verify.ts verifyDocxFile（与 scripts/verify-docx.mjs 同一实现）',
    },
    dataSnapshot: { root: path.join(DATA_ROOT, '03-数据'), before, after, diff },
    notebooks,
    crossChecks,
    defectRecheck,
    anomalies,
    findings,
    summary: {
      // 核心验收：数据只读 + 4 本 notebook 导出/校验/图片引用全部成功。
      // findings 是「非理科误伤」等已上报 Track D 的开放缺陷，需等 math 修复后复验；
      // 待修复期间 real-data-report 的最终结论保持「核心通过 / 开放问题待复验」。
      ok: coreOk,
      verdict: coreOk ? (findings.length > 0 ? 'CORE_PASS_OPEN_ISSUES' : 'PASS') : 'FAIL',
      notebooks: notebooks.length,
      exportRuns: notebooks.length * 2,
      failedExports: failCount,
      dataUnchanged: diff.identical,
      anomalyCount: anomalies.length,
      realIssueCount,
      openFindingCount: findings.length,
      openIssues: findings.map((finding) => `${finding.notebook}（${finding.variant}）：${finding.title}`),
      status: findings.length > 0 ? 'PENDING_MATH_FIX' : 'FINAL',
    },
  };

  writeJson(REPORT_JSON, report);
  fs.writeFileSync(REPORT_MD, buildMarkdown(report), 'utf8');
  console.log(`[verify-real-data] 报告：${REPORT_JSON}`);
  console.log(`[verify-real-data] 报告：${REPORT_MD}`);
  console.log(`[verify-real-data] 结论：${report.summary.ok ? 'PASS' : 'FAIL'}`);
  process.exitCode = report.summary.ok ? 0 : 1;
}

main().catch((error) => {
  console.error('[verify-real-data] 运行异常：', error);
  process.exitCode = 2;
});
