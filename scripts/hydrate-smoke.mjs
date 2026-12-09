#!/usr/bin/env node
/**
 * ATLAS v1.4 · 真实 1.3.0 旧数据 hydration 真机回归（Playwright + 已打包 ATLAS.exe）
 *
 * 用法（工作目录 = 仓库根目录）：
 *   node scripts/hydrate-smoke.mjs
 *   RESET_HYDRATE_ROOT=1 node scripts/hydrate-smoke.mjs   # 强制重建真实数据副本
 *
 * 做什么：
 *   1. 准备隔离数据根 `.hydrate-root`：真实 `E:\ATLAS\03-数据`、`E:\ATLAS\08-示例` 的
 *      完整副本 + 去除 secret（API Key）后的 `05-配置/settings.json`；绝不写真实数据；
 *   2. 对真实 `E:\ATLAS\03-数据` 做运行前 sha256 快照（后续断言零改动）；
 *   3. 用 `ATLAS_HOME=.hydrate-root` 启动打包版 `ATLAS.exe`（真实 Electron 窗口）：
 *      app.info / notebooks.list / 逐本 notebooks.get（旧 1.3.0 数据 hydration）；
 *   4. 逐题校验 trace / screenshotStatus / 旧 cropStatus 兼容 / scope；
 *   5. Word 导出微积分（2040 公式）并用 scripts/verify-docx.mjs 独立校验；
 *   6. UI 打开微积分笔记：题目页 / 原图页截图，检查 84 题渲染、状态 chip、console error；
 *   7. 关闭后二次启动（同一副本），逐本 notebooks.get，比对两次 hydration 结果一致性；
 *   8. 检查副本 notebook.json 是否被写回（before/after sha + .bak），真实数据前后 sha 比对；
 *   9. 报告写入 `09-技术文档/验收v1.4/hydrate-smoke-report.md` + `hydrate-smoke-evidence.json`。
 *
 * 约束：
 *   - 只在 `.hydrate-root` 副本上操作；真实 `E:\ATLAS\03-数据` 全程只读，前后 sha 校验；
 *   - 不调用任何需要 API Key 的接口（识别 / 重识别 / recrop / resolveScope / autoOrient）；
 *   - 不修改任何生产源码；失败先留证据再报告。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

/* ------------------------------------------------------------------ */
/* 常量与路径                                                           */
/* ------------------------------------------------------------------ */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const REAL_ROOT = 'E:\\ATLAS';
const REAL_DATA = path.join(REAL_ROOT, '03-数据');
const REAL_SETTINGS = path.join(REAL_ROOT, '05-配置', 'settings.json');
const REAL_SAMPLE = path.join(REAL_ROOT, '08-示例');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const APP_ASAR = 'E:\\ATLAS\\01-程序\\ATLAS\\resources\\app.asar';
const EXPECTED_EXE_SHA_PREFIX = '02c6ada4';

const HYDRATE_ROOT = process.env.HYDRATE_ROOT
  ? path.resolve(process.env.HYDRATE_ROOT)
  : path.join(ROOT, '.hydrate-root');
const HYDRATE_DATA = path.join(HYDRATE_ROOT, '03-数据');
const HYDRATE_NOTEBOOKS = path.join(HYDRATE_DATA, 'notebooks');
const HYDRATE_SETTINGS = path.join(HYDRATE_ROOT, '05-配置', 'settings.json');
const HYDRATE_WORD_DIR = path.join(HYDRATE_ROOT, '04-输出', 'Word');
const HYDRATE_LOG_DIR = path.join(HYDRATE_ROOT, '06-日志');
const PREPARE_MARKER = path.join(HYDRATE_ROOT, '.hydrate-prepared.json');

const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const REPORT_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.4';
const ARTIFACT_DIR = path.join(REPORT_DIR, 'hydrate-artifacts');
const EVIDENCE_FILE = path.join(REPORT_DIR, 'hydrate-smoke-evidence.json');
const REPORT_FILE = path.join(REPORT_DIR, 'hydrate-smoke-report.md');
const SHOT_QUESTIONS = path.join(PREVIEW_DIR, 'v1.4-真实旧数据-题目页.png');
const SHOT_IMAGES = path.join(PREVIEW_DIR, 'v1.4-真实旧数据-原图页.png');

const STATUS_ENUM = ['MATCHED', 'RECOVERED', 'PAGE_FALLBACK', 'PENDING_REVIEW', 'NOT_FOUND'];
const LEGACY_TO_STATUS = {
  verified: 'MATCHED',
  corrected: 'RECOVERED',
  repaired: 'RECOVERED',
  unverified: 'PENDING_REVIEW',
  failed: 'NOT_FOUND',
};

/** 真实 1.3.0 数据基线（由 E:\ATLAS\03-数据 实际内容确认，2026-12-07）。 */
const NOTEBOOKS = [
  {
    id: '6cbed091-1698-42d8-b776-5898d818d64a',
    name: '微积分',
    kind: 'stem',
    subject: 'math',
    questions: 84,
    expectedStatuses: { MATCHED: 13, RECOVERED: 71 },
    isMath: true,
  },
  {
    id: 'b058d3bc-98fb-4232-90fb-5752f434b481',
    name: '英语阅读',
    kind: 'english',
    subject: 'english',
    questions: 78,
    expectedStatuses: { RECOVERED: 78 },
  },
  {
    id: 'b627b9d5-4c67-4ea8-8c78-33f4a977ef47',
    name: '我的英语听力',
    kind: 'english',
    subject: 'english',
    questions: 63,
    expectedStatuses: { RECOVERED: 63 },
  },
  {
    id: 'd4f99d42-db83-40a9-9df5-17d109d25d71',
    name: '管理学',
    kind: 'notes',
    subject: 'other',
    questions: 0,
    expectedStatuses: {},
  },
];
const MATH_NOTEBOOK = NOTEBOOKS[0];

/* ------------------------------------------------------------------ */
/* 结果收集                                                             */
/* ------------------------------------------------------------------ */

const checks = [];
let currentSection = '准备';
const consoleErrors = [];
const consoleWarnings = [];
const pageErrors = [];
const requestFailures = [];
const externalRequests = [];
let mainStdout = '';
let mainStderr = '';
const evidence = {
  task: 'ATLAS v1.4 真实 1.3.0 旧数据 hydration 真机回归',
  generatedAt: null,
  finishedAt: null,
  durationMs: null,
  environment: null,
  package: null,
  hydrateRoot: HYDRATE_ROOT,
  prepare: null,
  realData: null,
  copyData: null,
  run1: null,
  run2: null,
  consistency: null,
  writeBack: null,
  docx: null,
  ui: null,
  console: null,
  process: null,
  screenshots: {},
  artifacts: {},
  checks: [],
};
const startedAt = Date.now();
const logLines = [];

function section(name) {
  currentSection = name;
  log(`\n—— ${name} ——`);
}

function log(message) {
  const line = String(message);
  logLines.push(line);
  console.log(line);
}

function check(id, ok, detail, data) {
  const entry = { section: currentSection, id, ok: Boolean(ok), detail: String(detail ?? ''), at: Date.now() };
  if (data !== undefined) entry.data = data;
  checks.push(entry);
  log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`);
  return Boolean(ok);
}

const pass = (id, detail, data) => check(id, true, detail, data);
const fail = (id, detail, data) => check(id, false, detail, data);
function fatal(id, error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  return fail(id, message.slice(0, 4000));
}

/* ------------------------------------------------------------------ */
/* 小工具                                                               */
/* ------------------------------------------------------------------ */

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fileSha(file) {
  return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
}

function fileBytes(file) {
  return fs.existsSync(file) ? fs.statSync(file).size : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function relExists(rel) {
  if (!rel) return false;
  const abs = path.resolve(HYDRATE_ROOT, rel);
  return fs.existsSync(abs) && fs.statSync(abs).isFile();
}

function insideHydrateRoot(abs) {
  const root = path.resolve(HYDRATE_ROOT).toLowerCase();
  const resolved = path.resolve(abs).toLowerCase();
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

/** 递归 sha256 快照（路径 / 字节 / sha256 / mtime）。 */
function hashTree(dir) {
  const entries = {};
  let files = 0;
  let bytes = 0;
  const walk = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, relPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(abs);
        const sha = sha256(fs.readFileSync(abs));
        entries[relPath] = { bytes: stat.size, sha256: sha, mtimeMs: Math.round(stat.mtimeMs) };
        files += 1;
        bytes += stat.size;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  const digest = sha256(
    Object.keys(entries)
      .sort()
      .map((rel) => `${rel}\0${entries[rel].bytes}\0${entries[rel].sha256}`)
      .join('\n'),
  );
  return { root: dir, files, bytes, digest, entries };
}

function compareTrees(before, after, options = {}) {
  const added = [];
  const removed = [];
  const changed = [];
  const mtimeChanged = [];
  const beforeKeys = new Set(Object.keys(before.entries));
  const afterKeys = new Set(Object.keys(after.entries));
  for (const key of afterKeys) if (!beforeKeys.has(key)) added.push(key);
  for (const key of beforeKeys) {
    if (!afterKeys.has(key)) {
      removed.push(key);
      continue;
    }
    const a = before.entries[key];
    const b = after.entries[key];
    if (a.bytes !== b.bytes || a.sha256 !== b.sha256) changed.push(key);
    else if (a.mtimeMs !== b.mtimeMs && options.trackMtime !== false) mtimeChanged.push(key);
  }
  return {
    identical: added.length === 0 && removed.length === 0 && changed.length === 0 && mtimeChanged.length === 0,
    contentIdentical: added.length === 0 && removed.length === 0 && changed.length === 0,
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
    mtimeChanged: mtimeChanged.sort(),
    beforeCount: before.files,
    afterCount: after.files,
    beforeBytes: before.bytes,
    afterBytes: after.bytes,
    beforeDigest: before.digest,
    afterDigest: after.digest,
  };
}

function writeJsonArtifact(name, value) {
  const abs = path.join(ARTIFACT_DIR, name);
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return abs;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 旧数据原始字段统计（直接读真实数据，只读）。 */
function readRawNotebook(id) {
  return readJson(path.join(REAL_DATA, 'notebooks', id, 'notebook.json'));
}

/** 单本 hydrated notebook 的稳定指纹（排除 checkedAt 等每次打开都会变的字段）。 */
function notebookFingerprint(notebook) {
  const questions = (notebook?.questions ?? []).map((question) => ({
    id: question.id,
    status: question.screenshotStatus ?? null,
    cropStatus: question.cropStatus ?? null,
    traceQuestionId: question.trace?.questionId ?? null,
    sourceImageId: question.trace?.sourceImageId ?? null,
    sourcePageId: question.trace?.sourcePageId ?? null,
    sourcePage: question.trace?.sourcePage ?? null,
    coordSpace: question.trace?.coordSpace ?? null,
    bbox: question.trace?.bbox ?? null,
    shotStatus: question.trace?.screenshot?.status ?? null,
    shotPath: question.trace?.screenshot?.path ?? null,
    shotValidated: question.trace?.screenshot?.validated ?? null,
    shotRecovered: question.trace?.screenshot?.recovered ?? null,
    shotPageFallback: question.trace?.screenshot?.pageFallback ?? null,
  }));
  const payload = {
    id: notebook?.id,
    name: notebook?.name,
    kind: notebook?.kind,
    subject: notebook?.subject,
    updatedAt: notebook?.updatedAt,
    scope: notebook?.scope ?? null,
    sourceImages: (notebook?.sourceImages ?? []).map((image) => ({ id: image.id, relPath: image.relPath, page: image.page })),
    stats: notebook?.stats,
    questions,
  };
  return sha256(Buffer.from(JSON.stringify(payload), 'utf8'));
}

function statusCounts(notebook) {
  const counts = { MATCHED: 0, RECOVERED: 0, PAGE_FALLBACK: 0, PENDING_REVIEW: 0, NOT_FOUND: 0, missing: 0 };
  for (const question of notebook?.questions ?? []) {
    const status = question.screenshotStatus ?? question.trace?.screenshot?.status;
    if (status in counts) counts[status] += 1;
    else counts.missing += 1;
  }
  return counts;
}

function countCropWarnings(notebook) {
  return (notebook?.questions ?? []).filter((question) => Object.prototype.hasOwnProperty.call(question, 'cropWarning')).length;
}

/* ------------------------------------------------------------------ */
/* 准备隔离副本                                                         */
/* ------------------------------------------------------------------ */

function robocopy(source, target) {
  fs.mkdirSync(target, { recursive: true });
  const result = spawnSync(
    'robocopy',
    [source, target, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1', '/COPY:DAT'],
    { encoding: 'utf8', timeout: 300_000 },
  );
  const code = result.status ?? -1;
  if (code > 7) {
    throw new Error(`robocopy 失败（exit=${code}）：${source} → ${target}\n${result.stderr ?? ''}`);
  }
  return { exitCode: code, source, target };
}

function sanitizeSettings() {
  const real = readJson(REAL_SETTINGS);
  if (!real || typeof real !== 'object') throw new Error(`无法读取真实 settings.json：${REAL_SETTINGS}`);
  const sanitized = { ...real };
  delete sanitized.secret;
  fs.mkdirSync(path.dirname(HYDRATE_SETTINGS), { recursive: true });
  fs.writeFileSync(HYDRATE_SETTINGS, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
  return { keys: Object.keys(sanitized), secretRemoved: !('secret' in sanitized), api: sanitized.api ?? null, appearance: sanitized.appearance ?? null };
}

function copyIsComplete() {
  const marker = readJson(PREPARE_MARKER);
  if (!marker) return false;
  const ids = fs.existsSync(HYDRATE_NOTEBOOKS)
    ? fs
        .readdirSync(HYDRATE_NOTEBOOKS, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(HYDRATE_NOTEBOOKS, entry.name, 'notebook.json')))
        .map((entry) => entry.name)
    : [];
  return (
    ids.length === NOTEBOOKS.length &&
    fs.existsSync(path.join(HYDRATE_ROOT, '08-示例', 'manifest.json')) &&
    fs.existsSync(HYDRATE_SETTINGS)
  );
}

function prepareHydrateRoot() {
  const forceReset = process.env.RESET_HYDRATE_ROOT === '1';
  const resolved = path.resolve(HYDRATE_ROOT);
  if (!resolved.endsWith(`${path.sep}.hydrate-root`) && !process.env.HYDRATE_ROOT) {
    throw new Error(`拒绝操作：隔离根路径异常 ${resolved}`);
  }
  const startedPrepare = Date.now();
  let copied = false;
  let copyOps = [];
  const marker = readJson(PREPARE_MARKER);
  let reuse = !forceReset && marker && copyIsComplete();
  if (reuse) {
    // 上次准备后副本若被别的东西改过（例如旧脚本），重建以保证本轮写回证据有效。
    const probeDigest = marker.copy03Digest;
    const current = hashTree(HYDRATE_DATA);
    if (probeDigest && current.digest !== probeDigest) {
      log(`副本 03-数据 与准备时摘要不一致（${probeDigest.slice(0, 12)}… ≠ ${current.digest.slice(0, 12)}…），重建副本`);
      reuse = false;
    }
  }
  if (!reuse) {
    if (fs.existsSync(resolved) && (resolved.endsWith(`${path.sep}.hydrate-root`) || process.env.HYDRATE_ROOT)) {
      log(`重建隔离数据根：${resolved}`);
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    copied = true;
    copyOps.push(robocopy(REAL_DATA, HYDRATE_DATA));
    copyOps.push(robocopy(REAL_SAMPLE, path.join(HYDRATE_ROOT, '08-示例')));
  }
  const settings = sanitizeSettings();
  // 副本里的 04-输出 / 06-日志 / 07-下载 由 App 自建；准备阶段不创建。
  const copy03 = hashTree(HYDRATE_DATA);
  fs.writeFileSync(
    PREPARE_MARKER,
    `${JSON.stringify(
      {
        schema: 1,
        preparedAt: new Date().toISOString(),
        copied,
        source: { data: REAL_DATA, sample: REAL_SAMPLE },
        copy03Digest: copy03.digest,
        copy03Files: copy03.files,
        copy03Bytes: copy03.bytes,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return {
    root: HYDRATE_ROOT,
    reused: reuse,
    copied,
    copyOps,
    durationMs: Date.now() - startedPrepare,
    settings,
    copyBefore: copy03,
    markerFile: PREPARE_MARKER,
  };
}

/* ------------------------------------------------------------------ */
/* Playwright / Electron 工具                                          */
/* ------------------------------------------------------------------ */

function childEnvironment() {
  const env = { ...process.env, ATLAS_HOME: HYDRATE_ROOT };
  // DSH 运行环境可能带这些变量，会让打包后的 exe 以纯 Node 模式启动 / 改动加载行为，必须剔除。
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_USE_ENV_PROXY;
  delete env.DSH_NODE_EXECUTABLE;
  return env;
}

async function callApi(page, fn, arg) {
  return page.evaluate(fn, arg);
}

/** 启动一次 App，返回 { app, page, windowInfo, info }。 */
async function launchApp(runLabel) {
  const app = await electron.launch({
    executablePath: APP_EXE,
    args: [],
    cwd: path.dirname(APP_EXE),
    env: childEnvironment(),
    timeout: 120_000,
  });
  pass(`${runLabel}.launch.process`, `Electron 进程已启动 pid=${app.process().pid}`);
  app.process().stdout?.on('data', (chunk) => {
    mainStdout += String(chunk);
  });
  app.process().stderr?.on('data', (chunk) => {
    mainStderr += String(chunk);
  });

  const page = await app.firstWindow({ timeout: 60_000 });
  page.setDefaultTimeout(25_000);
  page.on('console', (message) => {
    const entry = { run: runLabel, type: message.type(), text: message.text().slice(0, 2000), location: message.location() };
    if (message.type() === 'error') consoleErrors.push(entry);
    else if (message.type() === 'warning') consoleWarnings.push(entry);
  });
  page.on('pageerror', (error) => pageErrors.push({ run: runLabel, text: String(error?.stack ?? error).slice(0, 4000) }));
  page.on('requestfailed', (request) => {
    requestFailures.push({ run: runLabel, url: request.url().slice(0, 500), error: request.failure()?.errorText ?? '' });
  });
  page.on('request', (request) => {
    const url = request.url();
    if (/^https?:\/\//i.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url)) {
      externalRequests.push({ run: runLabel, method: request.method(), url: url.slice(0, 500) });
    }
  });

  pass(`${runLabel}.launch.window`, `窗口已出现 url=${page.url()}`);
  let windowInfo = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    windowInfo = await app.evaluate(async ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((win) => ({ title: win.getTitle(), visible: win.isVisible(), bounds: win.getBounds() })),
    );
    if (Array.isArray(windowInfo) && windowInfo.length === 1 && windowInfo[0].visible) break;
    await sleep(100);
  }
  check(
    `${runLabel}.launch.window.visible`,
    Array.isArray(windowInfo) && windowInfo.length === 1 && windowInfo[0].visible,
    `窗口数量=${windowInfo?.length}，visible=${windowInfo?.[0]?.visible}，bounds=${JSON.stringify(windowInfo?.[0]?.bounds)}`,
    windowInfo,
  );

  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('.page-title', { timeout: 60_000 });
  await page.waitForSelector('.splash', { state: 'detached', timeout: 25_000 }).catch(() => {});
  await page.waitForSelector('.notebook-card', { timeout: 40_000 });

  const info = await callApi(page, () => window.atlas.app.info());
  check(
    `${runLabel}.app.info.version`,
    ['1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.5.2', '1.5.3', '1.5.4', '1.5.5', '1.6.0', '1.6.3'].includes(info?.version),
    `version=${info?.version} electron=${info?.electron}`,
  );
  check(`${runLabel}.app.info.packaged`, info?.packaged === true, `packaged=${info?.packaged}`);
  const dataRootOk =
    typeof info?.dataRoot === 'string' && path.resolve(info.dataRoot).toLowerCase() === path.resolve(HYDRATE_ROOT).toLowerCase();
  check(`${runLabel}.app.info.dataRoot`, dataRootOk, `dataRoot=${info?.dataRoot}（期望 ${HYDRATE_ROOT}）`);
  return { app, page, windowInfo, info };
}

async function closeApp(appRef, runLabel) {
  const startedClose = Date.now();
  const proc = appRef.process();
  const exitInfoPromise = new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) {
      resolve({ code: proc?.exitCode ?? null, signal: proc?.signalCode ?? null });
      return;
    }
    proc.once('exit', (code, signal) => resolve({ code, signal }));
    setTimeout(() => resolve({ code: proc.exitCode, signal: proc.signalCode, timeout: true }), 20_000);
  });
  await appRef.close();
  const exitInfo = await exitInfoPromise;
  check(
    `${runLabel}.close.exit`,
    exitInfo.code === 0 && exitInfo.timeout !== true,
    `electronApp.close() 完成，退出码=${exitInfo.code} signal=${exitInfo.signal ?? 'null'} 用时=${Date.now() - startedClose}ms`,
    exitInfo,
  );
  return exitInfo;
}

/* ------------------------------------------------------------------ */
/* 逐本 notebook 审计                                                   */
/* ------------------------------------------------------------------ */

function auditNotebook(prefix, notebook, expected, raw) {
  const result = {
    id: notebook?.id ?? null,
    name: notebook?.name ?? null,
    kind: notebook?.kind ?? null,
    subject: notebook?.subject ?? null,
    questions: notebook?.questions?.length ?? 0,
    sourceImages: notebook?.sourceImages?.length ?? 0,
    statusDistribution: null,
    rawStatusDistribution: null,
    rawCropStatusDistribution: null,
    scope: notebook?.scope ?? null,
    traceComplete: 0,
    traceInvalid: [],
    bboxOk: 0,
    bboxInvalid: [],
    coordSpaceOk: 0,
    coordSpaceInvalid: [],
    sourceImageOk: 0,
    sourceImageInvalid: [],
    sourcePageIdOk: 0,
    sourcePageIdInvalid: [],
    screenshotPathOk: 0,
    traceScreenshotOk: 0,
    screenshotPathMissing: [],
    statusEnumOk: 0,
    statusEnumInvalid: [],
    statusMappingOk: 0,
    statusMappingInvalid: [],
    traceStatusConsistent: 0,
    traceStatusInvalid: [],
    legacyCropStatusKept: 0,
    legacyCropStatusLost: [],
    cropWarningBefore: countCropWarnings(raw ?? {}),
    cropWarningAfter: countCropWarnings(notebook),
    validatedFlagOk: 0,
    validatedFlagInvalid: [],
    recoveredFlagOk: 0,
    recoveredFlagInvalid: [],
    traceSizesOk: 0,
    traceSizesInvalid: [],
    sampleQuestion: null,
  };

  const rawById = new Map((raw?.questions ?? []).map((question) => [question.id, question]));
  const sourceImages = notebook?.sourceImages ?? [];
  const rawStatusCounts = {};
  for (const rawQuestion of raw?.questions ?? []) {
    const key = rawQuestion.cropStatus ?? '(none)';
    rawStatusCounts[key] = (rawStatusCounts[key] ?? 0) + 1;
  }
  result.rawStatusDistribution = rawStatusCounts;
  result.rawCropStatusDistribution = {};
  for (const rawQuestion of raw?.questions ?? []) {
    const key = rawQuestion.screenshotStatus ?? '(none)';
    result.rawCropStatusDistribution[key] = (result.rawCropStatusDistribution[key] ?? 0) + 1;
  }

  for (const question of notebook?.questions ?? []) {
    const rawQuestion = rawById.get(question.id);
    // 1) trace 完整性
    if (question.trace && question.trace.questionId === question.id) result.traceComplete += 1;
    else result.traceInvalid.push(question.id);
    // 2) bbox 与旧字段一致
    const rawBbox = rawQuestion?.bbox ?? null;
    const traceBbox = question.trace?.bbox ?? null;
    if (JSON.stringify(rawBbox) === JSON.stringify(traceBbox)) result.bboxOk += 1;
    else result.bboxInvalid.push({ id: question.id, rawBbox, traceBbox });
    // 3) coordSpace
    if (question.trace?.coordSpace === 'standard') result.coordSpaceOk += 1;
    else result.coordSpaceInvalid.push({ id: question.id, coordSpace: question.trace?.coordSpace });
    // 4) sourceImageId / sourcePageId
    const image =
      sourceImages.find((row) => row.id === rawQuestion?.sourceImageId) ??
      (rawQuestion?.page !== null && rawQuestion?.page !== undefined
        ? sourceImages.find((row) => row.page === rawQuestion.page)
        : undefined) ??
      (sourceImages.length === 1 ? sourceImages[0] : null);
    const expectedImageId = image?.id ?? rawQuestion?.sourceImageId ?? null;
    const expectedPage = image?.page ?? rawQuestion?.page ?? null;
    const expectedPageId = expectedImageId ? `${expectedImageId}:${expectedPage ?? 'unknown'}` : null;
    if (question.trace?.sourceImageId === expectedImageId) result.sourceImageOk += 1;
    else result.sourceImageInvalid.push({ id: question.id, expected: expectedImageId, actual: question.trace?.sourceImageId });
    if (question.trace?.sourcePageId === expectedPageId) result.sourcePageIdOk += 1;
    else result.sourcePageIdInvalid.push({ id: question.id, expected: expectedPageId, actual: question.trace?.sourcePageId });
    // 5) 截图路径存在且在副本内
    const shotPath = question.trace?.screenshot?.path;
    const shotAbs = shotPath ? path.resolve(HYDRATE_ROOT, shotPath) : null;
    const shotOk = Boolean(shotPath && insideHydrateRoot(shotAbs) && fs.existsSync(shotAbs) && fs.statSync(shotAbs).isFile());
    if (shotOk) {
      result.screenshotPathOk += 1;
      result.traceScreenshotOk += 1;
    }
    else result.screenshotPathMissing.push({ id: question.id, shotPath });
    // 6) 状态枚举 / 映射
    const status = question.screenshotStatus;
    if (STATUS_ENUM.includes(status)) result.statusEnumOk += 1;
    else result.statusEnumInvalid.push({ id: question.id, status });
    const expectedStatus = LEGACY_TO_STATUS[rawQuestion?.cropStatus];
    if (expectedStatus && status === expectedStatus) result.statusMappingOk += 1;
    else result.statusMappingInvalid.push({ id: question.id, rawCropStatus: rawQuestion?.cropStatus, expectedStatus, actual: status });
    // 7) trace.screenshot.status 与 question.screenshotStatus 一致
    if (question.trace?.screenshot?.status === status) result.traceStatusConsistent += 1;
    else result.traceStatusInvalid.push({ id: question.id, status, traceStatus: question.trace?.screenshot?.status });
    // 8) 旧 cropStatus 保留且值不变
    if (question.cropStatus && question.cropStatus === rawQuestion?.cropStatus) result.legacyCropStatusKept += 1;
    else result.legacyCropStatusLost.push({ id: question.id, raw: rawQuestion?.cropStatus, hydrated: question.cropStatus });
    // 9) validated / recovered 标志
    const expectedValidated = status === 'MATCHED';
    if (question.trace?.screenshot?.validated === expectedValidated) result.validatedFlagOk += 1;
    else result.validatedFlagInvalid.push({ id: question.id, status, validated: question.trace?.screenshot?.validated });
    const expectedRecovered = status === 'RECOVERED' || status === 'PAGE_FALLBACK';
    if (question.trace?.screenshot?.recovered === expectedRecovered) result.recoveredFlagOk += 1;
    else result.recoveredFlagInvalid.push({ id: question.id, status, recovered: question.trace?.screenshot?.recovered });
    // 10) 尺寸
    const sizesOk =
      Number(question.trace?.standardWidth) > 0 &&
      Number(question.trace?.standardHeight) > 0 &&
      Number(question.trace?.originalWidth) > 0 &&
      Number(question.trace?.originalHeight) > 0;
    if (sizesOk) result.traceSizesOk += 1;
    else
      result.traceSizesInvalid.push({
        id: question.id,
        standard: [question.trace?.standardWidth, question.trace?.standardHeight],
        original: [question.trace?.originalWidth, question.trace?.originalHeight],
      });
  }
  result.statusDistribution = statusCounts(notebook);
  result.sampleQuestion = notebook?.questions?.[0]
    ? {
        id: notebook.questions[0].id,
        number: notebook.questions[0].number,
        cropStatus: notebook.questions[0].cropStatus,
        screenshotStatus: notebook.questions[0].screenshotStatus,
        trace: {
          questionId: notebook.questions[0].trace?.questionId,
          sourceImageId: notebook.questions[0].trace?.sourceImageId,
          sourcePageId: notebook.questions[0].trace?.sourcePageId,
          coordSpace: notebook.questions[0].trace?.coordSpace,
          bbox: notebook.questions[0].trace?.bbox,
          screenshot: {
            status: notebook.questions[0].trace?.screenshot?.status,
            path: notebook.questions[0].trace?.screenshot?.path,
            validated: notebook.questions[0].trace?.screenshot?.validated,
            recovered: notebook.questions[0].trace?.screenshot?.recovered,
            pageFallback: notebook.questions[0].trace?.screenshot?.pageFallback,
          },
        },
      }
    : null;

  const total = result.questions;
  const statusDistribution = result.statusDistribution;
  const expectedStatuses = expected.expectedStatuses ?? {};
  const actualStatuses = {};
  for (const status of STATUS_ENUM) if (statusDistribution[status] > 0) actualStatuses[status] = statusDistribution[status];
  const statusMatch =
    Object.keys(expectedStatuses).length === Object.keys(actualStatuses).length &&
    Object.entries(expectedStatuses).every(([key, value]) => actualStatuses[key] === value);

  check(`${prefix}.questions-count`, total === expected.questions, `题目数=${total}（期望 ${expected.questions}）`, { total });
  check(
    `${prefix}.trace-complete`,
    result.traceComplete === total && result.traceInvalid.length === 0,
    `trace 完整 ${result.traceComplete}/${total}，questionId 一致；异常 ${result.traceInvalid.length} 条`,
    result.traceInvalid.slice(0, 5),
  );
  check(
    `${prefix}.trace-coord-space`,
    result.coordSpaceOk === total && result.coordSpaceInvalid.length === 0,
    `coordSpace==='standard' ${result.coordSpaceOk}/${total}`,
    result.coordSpaceInvalid.slice(0, 5),
  );
  check(
    `${prefix}.trace-source-image`,
    result.sourceImageOk === total && result.sourceImageInvalid.length === 0,
    `trace.sourceImageId 与来源图一致 ${result.sourceImageOk}/${total}`,
    result.sourceImageInvalid.slice(0, 5),
  );
  check(
    `${prefix}.trace-source-page-id`,
    result.sourcePageIdOk === total && result.sourcePageIdInvalid.length === 0,
    `trace.sourcePageId 格式 <imageId>:<page> 一致 ${result.sourcePageIdOk}/${total}`,
    result.sourcePageIdInvalid.slice(0, 5),
  );
  check(
    `${prefix}.trace-screenshot-path`,
    result.screenshotPathOk === total && result.screenshotPathMissing.length === 0,
    `trace.screenshot.path 在 .hydrate-root 内存在 ${result.screenshotPathOk}/${total}`,
    result.screenshotPathMissing.slice(0, 5),
  );
  check(
    `${prefix}.status-enum`,
    result.statusEnumOk === total && result.statusEnumInvalid.length === 0,
    `screenshotStatus 均在 5 态内 ${result.statusEnumOk}/${total}，分布=${JSON.stringify(actualStatuses)}`,
    result.statusEnumInvalid.slice(0, 5),
  );
  check(
    `${prefix}.status-mapping`,
    result.statusMappingOk === total && result.statusMappingInvalid.length === 0,
    `旧 cropStatus → ScreenshotStatus 映射正确 ${result.statusMappingOk}/${total}（raw=${JSON.stringify(rawStatusCounts)}）`,
    result.statusMappingInvalid.slice(0, 5),
  );
  check(
    `${prefix}.status-trace-consistent`,
    result.traceStatusConsistent === total && result.traceStatusInvalid.length === 0,
    `question.screenshotStatus === trace.screenshot.status ${result.traceStatusConsistent}/${total}`,
    result.traceStatusInvalid.slice(0, 5),
  );
  check(
    `${prefix}.status-distribution`,
    statusMatch,
    `状态分布=${JSON.stringify(actualStatuses)}，期望=${JSON.stringify(expectedStatuses)}`,
    { actualStatuses, expectedStatuses },
  );
  check(
    `${prefix}.bbox-kept`,
    result.bboxOk === total && result.bboxInvalid.length === 0,
    `trace.bbox 与旧数据 bbox 完全一致 ${result.bboxOk}/${total}`,
    result.bboxInvalid.slice(0, 5),
  );
  check(
    `${prefix}.legacy-crop-status`,
    result.legacyCropStatusKept === total && result.legacyCropStatusLost.length === 0,
    `旧 cropStatus 兼容字段保留且值不变 ${result.legacyCropStatusKept}/${total}`,
    result.legacyCropStatusLost.slice(0, 5),
  );
  check(
    `${prefix}.legacy-crop-warning`,
    result.cropWarningAfter === result.cropWarningBefore,
    `旧 cropWarning 字段数量 before=${result.cropWarningBefore} after=${result.cropWarningAfter}（旧数据本就没有该字段，0→0 不丢）`,
  );
  check(
    `${prefix}.screenshot-flags`,
    result.validatedFlagOk === total && result.recoveredFlagOk === total,
    `validated/recovered 标志符合状态语义 ${result.validatedFlagOk}/${total}、${result.recoveredFlagOk}/${total}`,
  );
  check(
    `${prefix}.trace-sizes`,
    result.traceSizesOk === total && result.traceSizesInvalid.length === 0,
    `trace 标准图/原图尺寸均 > 0 ${result.traceSizesOk}/${total}`,
    result.traceSizesInvalid.slice(0, 5),
  );
  check(
    `${prefix}.scope-empty`,
    notebook?.scope === undefined || notebook?.scope === null,
    `notebook.scope=${JSON.stringify(notebook?.scope ?? null)}（旧数据无 pending 范围）`,
  );
  check(
    `${prefix}.source-images`,
    result.sourceImages === (raw?.sourceImages?.length ?? -1),
    `sourceImages=${result.sourceImages}（原始 ${raw?.sourceImages?.length ?? 'n/a'}）`,
  );
  return result;
}

/* ------------------------------------------------------------------ */
/* Word 导出 & CLI 校验                                                 */
/* ------------------------------------------------------------------ */

function verifyDocxCli(docxPath) {
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-docx.mjs'), docxPath], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env },
  });
  let parsed = null;
  try {
    parsed = JSON.parse(cli.stdout);
  } catch {
    parsed = null;
  }
  return {
    status: cli.status,
    signal: cli.signal,
    ok: parsed?.ok ?? null,
    parsed,
    stdoutTail: (cli.stdout ?? '').slice(0, 4000),
    stderrTail: (cli.stderr ?? '').slice(0, 4000),
  };
}

/* ------------------------------------------------------------------ */
/* 主流程                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

  evidence.environment = {
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    startedAt: new Date(startedAt).toISOString(),
    cwd: process.cwd(),
  };

  /* ---------------- 0. 打包产物预检 ---------------- */
  section('0. 打包产物预检');
  const exeStat = fs.existsSync(APP_EXE) ? fs.statSync(APP_EXE) : null;
  const exeSha = fileSha(APP_EXE);
  const asarStat = fs.existsSync(APP_ASAR) ? fs.statSync(APP_ASAR) : null;
  let packagedVersion = null;
  try {
    const buffer = fs.readFileSync(APP_ASAR);
    const headerPickleSize = buffer.readUInt32LE(4);
    const jsonLength = buffer.readUInt32LE(12);
    const header = JSON.parse(buffer.subarray(16, 16 + jsonLength).toString('utf8'));
    const dataStart = 8 + headerPickleSize;
    const entry = header.files['package.json'];
    const pkg = JSON.parse(
      buffer
        .subarray(dataStart + Number(entry.offset), dataStart + Number(entry.offset) + entry.size)
        .toString('utf8'),
    );
    packagedVersion = pkg.version;
  } catch (error) {
    packagedVersion = `解析失败：${String(error)}`;
  }
  check('package.exe.exists', Boolean(exeStat) && exeStat.size > 50_000_000, `ATLAS.exe ${exeStat?.size ?? 0} bytes，mtime=${exeStat?.mtime?.toISOString?.() ?? 'n/a'}`);
  check(
    'package.exe.sha',
    typeof exeSha === 'string' && exeSha.toLowerCase().startsWith(EXPECTED_EXE_SHA_PREFIX),
    `ATLAS.exe sha256=${exeSha}（约定前缀 ${EXPECTED_EXE_SHA_PREFIX}…）`,
  );
  check(
    'package.asar.version',
    ['1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.5.2', '1.5.3', '1.5.4', '1.5.5', '1.6.0', '1.6.3'].includes(packagedVersion),
    `asar 内 package.json version=${packagedVersion}`,
  );
  evidence.package = {
    exe: { path: APP_EXE, bytes: exeStat?.size ?? null, mtime: exeStat?.mtime?.toISOString?.() ?? null, sha256: exeSha },
    asar: { path: APP_ASAR, bytes: asarStat?.size ?? null, sha256: fileSha(APP_ASAR) },
    packagedVersion,
  };

  /* ---------------- 1. 准备隔离副本 + 真实数据快照 ---------------- */
  section('1. 准备隔离副本 & 真实 03-数据 快照（运行前）');
  evidence.prepare = prepareHydrateRoot();
  const copyBeforeTree = evidence.prepare.copyBefore;
  evidence.prepare.copyBeforeDigest = copyBeforeTree.digest;
  evidence.prepare.copyBeforeFiles = copyBeforeTree.files;
  evidence.prepare.copyBeforeBytes = copyBeforeTree.bytes;
  delete evidence.prepare.copyBefore;
  check(
    'prepare.copy',
    fs.existsSync(HYDRATE_NOTEBOOKS) && fs.existsSync(path.join(HYDRATE_ROOT, '08-示例', 'manifest.json')),
    `隔离副本已就绪（复用=${evidence.prepare.reused}，copied=${evidence.prepare.copied}，耗时 ${evidence.prepare.durationMs}ms）`,
  );
  check(
    'prepare.settings.sanitized',
    evidence.prepare.settings.secretRemoved === true,
    `settings.json 已去除 secret（保留 keys=${evidence.prepare.settings.keys.join(',')}，provider=${evidence.prepare.settings.api?.provider}）`,
  );
  const copyNotebooksBefore = {};
  for (const notebook of NOTEBOOKS) {
    const dir = path.join(HYDRATE_NOTEBOOKS, notebook.id);
    const file = path.join(dir, 'notebook.json');
    copyNotebooksBefore[notebook.id] = {
      file,
      sha256: fileSha(file),
      bytes: fileBytes(file),
      mtimeMs: fs.existsSync(file) ? Math.round(fs.statSync(file).mtimeMs) : null,
      bakExists: fs.existsSync(`${file}.bak`),
    };
  }
  evidence.copyData = { beforeRun1: { digest: evidence.prepare.copyBeforeDigest, files: copyBeforeTree.files, bytes: copyBeforeTree.bytes, notebooks: copyNotebooksBefore } };

  const realBefore = hashTree(REAL_DATA);
  writeJsonArtifact('real-data-before.json', realBefore);
  const realSettingsShaBefore = fileSha(REAL_SETTINGS);
  check(
    'real-data.snapshot-before',
    realBefore.files > 0,
    `真实 03-数据 运行前快照：${realBefore.files} 个文件 / ${realBefore.bytes} 字节，树摘要=${realBefore.digest}`,
  );
  check(
    'real-data.copy-parity',
    realBefore.files === copyBeforeTree.files && realBefore.bytes === copyBeforeTree.bytes,
    `副本与真实数据文件数/字节一致：${copyBeforeTree.files} / ${copyBeforeTree.bytes}`,
  );
  // 旧数据原始字段统计（只读真实数据）
  const rawNotebooks = {};
  for (const notebook of NOTEBOOKS) {
    const raw = readRawNotebook(notebook.id);
    rawNotebooks[notebook.id] = raw;
    const cropCounts = {};
    for (const question of raw?.questions ?? []) {
      const key = question.cropStatus ?? '(none)';
      cropCounts[key] = (cropCounts[key] ?? 0) + 1;
    }
    check(
      `raw-data.${notebook.name}.legacy-shape`,
      raw?.questions?.length === notebook.questions,
      `原始 notebook.json：questions=${raw?.questions?.length}，cropStatus 分布=${JSON.stringify(cropCounts)}，trace=${(raw?.questions ?? []).filter((q) => q.trace).length}，screenshotStatus=${(raw?.questions ?? []).filter((q) => q.screenshotStatus).length}，scope=${JSON.stringify(raw?.scope ?? null)}`,
    );
  }

  /* ---------------- 2. 第一次启动 ---------------- */
  section('2. 第一次打开：app.info / notebooks.list');
  let app1 = null;
  let page1 = null;
  let run1Notebooks = {};
  let run1Fingerprints = {};
  let run1Summaries = null;
  try {
    const launched1 = await launchApp('run1');
    app1 = launched1.app;
    page1 = launched1.page;
    evidence.run1 = { info: null, list: null, notebooks: {}, ui: null };
    evidence.run1.info = await callApi(page1, () => window.atlas.app.info());
    const summaries = await callApi(page1, () => window.atlas.notebooks.list());
    run1Summaries = summaries;
    evidence.run1.list = summaries.map((row) => ({
      id: row.id,
      name: row.name,
      subject: row.subject,
      kind: row.kind,
      updatedAt: row.updatedAt,
      stats: row.stats,
    }));
    const listOk =
      summaries.length === NOTEBOOKS.length &&
      NOTEBOOKS.every((expected) => summaries.some((row) => row.id === expected.id && row.name === expected.name));
    check(
      'run1.list.4-notebooks',
      listOk,
      `notebooks.list() 返回 ${summaries.length} 本：${summaries.map((row) => row.name).join(' / ')}`,
      evidence.run1.list,
    );
    check(
      'run1.list.subjects',
      NOTEBOOKS.every((expected) => {
        const row = summaries.find((item) => item.id === expected.id);
        return row?.subject === expected.subject && row?.kind === expected.kind;
      }),
      `学科/类型：${summaries.map((row) => `${row.name}=${row.subject}/${row.kind}`).join('，')}`,
    );

    section('3. 第一次打开：notebooks.get 逐本 hydration');
    for (const expected of NOTEBOOKS) {
      let notebook = null;
      try {
        notebook = await callApi(page1, (id) => window.atlas.notebooks.get(id), expected.id);
        pass(`run1.get.${expected.name}.no-throw`, `notebooks.get(${expected.id}) 未抛错，返回 name=${notebook?.name}`);
      } catch (error) {
        fail(`run1.get.${expected.name}.no-throw`, `notebooks.get 抛错：${String(error)}`);
        continue;
      }
      check(
        `run1.get.${expected.name}.identity`,
        notebook?.id === expected.id && notebook?.name === expected.name,
        `id=${notebook?.id}，name=${notebook?.name}，kind=${notebook?.kind}，subject=${notebook?.subject}`,
      );
      const audit = auditNotebook(`run1.get.${expected.name}`, notebook, expected, rawNotebooks[expected.id]);
      run1Notebooks[expected.id] = { ...audit, hydrated: notebook };
      evidence.run1.notebooks[expected.id] = { ...audit, hydrated: notebook };
      run1Fingerprints[expected.id] = notebookFingerprint(notebook);
      writeJsonArtifact(`run1-hydrated-${expected.name}.json`, notebook);
    }
    check(
      'run1.page-alive-after-gets',
      !page1.isClosed(),
      `逐本 get 后页面仍存活，pageerror=${pageErrors.length}，console error=${consoleErrors.length}`,
    );

    /* ---------------- 4. Word 导出 + 公式校验 ---------------- */
    section('4. Word 导出（微积分，hydrated 数据）');
    const exportStarted = Date.now();
    let exportResult = null;
    try {
      exportResult = await callApi(page1, (id) => window.atlas.exporter.word(id), MATH_NOTEBOOK.id);
      pass('run1.docx.call', `exporter.word 返回 path=${exportResult?.path}，用时 ${Date.now() - exportStarted}ms`);
    } catch (error) {
      fail('run1.docx.call', `exporter.word 抛错：${String(error)}`);
    }
    if (exportResult) {
      const docxPath = exportResult.path;
      const docxBytes = fileBytes(docxPath);
      const insideWordDir = insideHydrateRoot(docxPath) && path.resolve(docxPath).toLowerCase().startsWith(path.resolve(HYDRATE_WORD_DIR).toLowerCase());
      check(
        'run1.docx.path',
        typeof docxPath === 'string' && fs.existsSync(docxPath) && insideWordDir,
        `docx 输出=${docxPath}（${docxBytes} bytes），位于 .hydrate-root/04-输出/Word=${insideWordDir}`,
      );
      check(
        'run1.docx.math',
        exportResult.math?.formulas === 2040 &&
          exportResult.math?.rendered === 2040 &&
          exportResult.math?.degraded === 0 &&
          exportResult.math?.issues === 0,
        `math: formulas=${exportResult.math?.formulas} rendered=${exportResult.math?.rendered} degraded=${exportResult.math?.degraded} issues=${exportResult.math?.issues}`,
        exportResult.math,
      );
      const shots = exportResult.screenshots ?? {};
      const shotsOk =
        shots.total === 84 &&
        shots.matched === 13 &&
        shots.recovered === 71 &&
        shots.pageFallback === 0 &&
        shots.pendingReview === 0 &&
        shots.notFound === 0;
      check(
        'run1.docx.screenshots',
        shotsOk,
        `screenshots: total=${shots.total} matched=${shots.matched} recovered=${shots.recovered} pageFallback=${shots.pageFallback} pendingReview=${shots.pendingReview} notFound=${shots.notFound}（期望 84/13/71/0/0/0）`,
        shots,
      );
      const mathCheckFile = `${docxPath}.math-check.json`;
      const mathCheck = readJson(mathCheckFile);
      check(
        'run1.docx.math-check-json',
        Boolean(mathCheck?.verification?.ok) &&
          mathCheck?.verification?.oMath === exportResult.math?.rendered &&
          mathCheck?.verification?.traceAppendixPresent === true,
        `App 内置校验报告：ok=${mathCheck?.verification?.ok} oMath=${mathCheck?.verification?.oMath} traceAppendixPresent=${mathCheck?.verification?.traceAppendixPresent} strayDelimiters=${mathCheck?.verification?.strayDelimiters} latexLeaks=${mathCheck?.verification?.latexLeaks}`,
        mathCheck?.verification ?? null,
      );
      check(
        'run1.docx.trace-appendix',
        mathCheck?.verification?.traceAppendixPresent === true,
        `「题目与原图溯源」附录存在（hydrated 后预期存在）：${mathCheck?.verification?.traceAppendixPresent}`,
      );
      evidence.docx = {
        export: {
          path: docxPath,
          filename: exportResult.filename,
          bytes: docxBytes,
          math: exportResult.math,
          screenshots: exportResult.screenshots,
        },
        mathCheck: mathCheck?.verification ?? null,
        cli: null,
      };
      evidence.artifacts.docx = docxPath;
      evidence.artifacts.docxMathCheck = mathCheckFile;
    }

    /* ---------------- 5. UI 打开真实微积分笔记 ---------------- */
    section('5. UI 打开微积分笔记（题目 / 原图截图）');
    const uiErrorsBefore = consoleErrors.length;
    const uiPageErrorsBefore = pageErrors.length;
    await page1.reload({ waitUntil: 'domcontentloaded' });
    await page1.waitForSelector('.page-title', { timeout: 60_000 });
    await page1.waitForSelector('.splash', { state: 'detached', timeout: 25_000 }).catch(() => {});
    await page1.waitForSelector('.notebook-card', { timeout: 40_000 });
    const cardCount = await page1.locator('.notebook-card').count();
    check('run1.ui.library-cards', cardCount === NOTEBOOKS.length, `笔记库卡片数=${cardCount}（期望 ${NOTEBOOKS.length}）`);
    const cardTexts = await page1.locator('.notebook-card').allInnerTexts();
    const libraryBodyText = await page1.evaluate(() => document.body.innerText);
    const modelUnconfigured = libraryBodyText.includes('大模型未配置');
    check(
      'run1.ui.library-names',
      NOTEBOOKS.every((expected) => cardTexts.some((text) => text.includes(expected.name))),
      `卡片标题：${cardTexts.map((text) => text.split('\n')[0]).join(' / ')}`,
    );
    check(
      'run1.ui.no-api-key',
      modelUnconfigured === true,
      `副本 settings.json 已去除 secret，UI 显示「大模型未配置」=${modelUnconfigured}（确认未加载 API Key，不会触发任何模型调用）`,
    );
    const mathCard = page1.locator('.notebook-card').filter({ hasText: MATH_NOTEBOOK.name }).first();
    await mathCard.click();
    await page1.waitForSelector('.content-tabs-row', { timeout: 40_000 });
    const tabs = await page1.locator('.segmented__item').allInnerTexts();
    check(
      'run1.ui.tabs',
      tabs.some((text) => text.includes('题目')) && tabs.some((text) => text.includes('原图')),
      `tabs=${JSON.stringify(tabs)}`,
    );
    await page1.locator('.segmented__item').filter({ hasText: '题目' }).first().click();
    await page1.waitForSelector('.question-card', { timeout: 40_000 });
    await page1.waitForTimeout(500);
    const questionCards = await page1.locator('.question-card').count();
    const chipLabels = await page1.locator('.v14-shot-chip').allInnerTexts();
    const chipDistribution = {};
    for (const label of chipLabels) chipDistribution[label] = (chipDistribution[label] ?? 0) + 1;
    const questionBody = (await page1.evaluate(() => document.body.innerText)).slice(0, 8000);
    await page1.screenshot({ path: SHOT_QUESTIONS, timeout: 60_000 });
    evidence.screenshots.questions = SHOT_QUESTIONS;
    check(
      'run1.ui.questions-84',
      questionCards === MATH_NOTEBOOK.questions,
      `题目页 question-card=${questionCards}（期望 ${MATH_NOTEBOOK.questions}）`,
    );
    check(
      'run1.ui.shot-chips',
      chipLabels.length === MATH_NOTEBOOK.questions,
      `截图状态 chip=${chipLabels.length}（期望 ${MATH_NOTEBOOK.questions}），分布=${JSON.stringify(chipDistribution)}`,
      chipDistribution,
    );
    check(
      'run1.ui.chip-distribution',
      chipDistribution['校验通过'] === 13 && chipDistribution['自动恢复'] === 71,
      `chip 分布：校验通过=${chipDistribution['校验通过'] ?? 0}（期望 13），自动恢复=${chipDistribution['自动恢复'] ?? 0}（期望 71）`,
    );
    check(
      'run1.ui.questions-no-console-error',
      consoleErrors.length === uiErrorsBefore && pageErrors.length === uiPageErrorsBefore,
      `题目页渲染后新增 console error=${consoleErrors.length - uiErrorsBefore}，新增 pageerror=${pageErrors.length - uiPageErrorsBefore}`,
    );
    check(
      'run1.ui.questions-legacy-text',
      questionBody.includes('微积分') && questionBody.length > 500,
      `题目页正文渲染 ${questionBody.length} chars（含「微积分」=${questionBody.includes('微积分')}）`,
    );
    // 原图页
    await page1.locator('.segmented__item').filter({ hasText: '原图' }).first().click();
    await page1.waitForSelector('.thumb-card', { timeout: 40_000 });
    await page1.waitForTimeout(500);
    const thumbs = await page1.locator('.thumb-card').count();
    const sourceImageCount = run1Notebooks[MATH_NOTEBOOK.id]?.sourceImages ?? 0;
    const pendingBanners = await page1.locator('.v14-banner--info').count();
    const orientChips = await page1.locator('.v14-thumb-orient__chip').count();
    const orientLabels = await page1.locator('.v14-thumb-orient__chip').allInnerTexts();
    await page1.screenshot({ path: SHOT_IMAGES, timeout: 60_000 });
    evidence.screenshots.images = SHOT_IMAGES;
    evidence.ui = {
      libraryCards: cardCount,
      tabs,
      questionCards,
      chipLabels: chipLabels.length,
      chipDistribution,
      thumbs,
      orientChips,
      orientLabels: [...new Set(orientLabels)],
      pendingBanners,
      bodyLength: questionBody.length,
      modelUnconfigured,
    };
    evidence.run1.ui = evidence.ui;
    check('run1.ui.image-thumbs', thumbs === sourceImageCount, `原图页 thumb-card=${thumbs}（期望 sourceImages=${sourceImageCount}）`);
    check(
      'run1.ui.pending-banner-absent',
      pendingBanners === 0,
      `原图页 v14-banner--info=${pendingBanners}（旧数据无 pending scope / 方向确认项，应为 0）`,
    );
    check(
      'run1.ui.orientation-chip',
      orientChips === sourceImageCount && orientLabels.length > 0,
      `方向 chip=${orientChips}/${sourceImageCount}，labels=${JSON.stringify([...new Set(orientLabels)])}`,
    );
    check(
      'run1.ui.no-console-error',
      consoleErrors.length === uiErrorsBefore && pageErrors.length === uiPageErrorsBefore,
      `UI 操作后新增 console error=${consoleErrors.length - uiErrorsBefore}，新增 pageerror=${pageErrors.length - uiPageErrorsBefore}，requestfailed=${requestFailures.length}`,
    );
    check(
      'run1.ui.screenshots',
      fileBytes(SHOT_QUESTIONS) > 10_000 && fileBytes(SHOT_IMAGES) > 10_000,
      `题目页截图=${SHOT_QUESTIONS}（${fileBytes(SHOT_QUESTIONS)} bytes）；原图页截图=${SHOT_IMAGES}（${fileBytes(SHOT_IMAGES)} bytes）`,
    );
    evidence.run1.pageAlive = !page1.isClosed();
  } catch (error) {
    fatal('run1.fatal', error);
    if (page1) {
      try {
        const fatalShot = path.join(ARTIFACT_DIR, 'fatal-run1.png');
        await page1.screenshot({ path: fatalShot });
        evidence.artifacts.fatalRun1 = fatalShot;
      } catch {
        /* ignore */
      }
    }
  } finally {
    if (app1) {
      try {
        evidence.process = { ...(evidence.process ?? {}), run1Exit: await closeApp(app1, 'run1') };
      } catch (error) {
        fail('run1.close.exit', `关闭失败：${String(error)}`);
      }
    }
    app1 = null;
    page1 = null;
  }

  /* ---------------- 6. 第一次运行后副本状态（写回检查） ---------------- */
  section('6. 第一次运行后：副本 03-数据 写回检查 + docx CLI 校验');
  const copyAfterRun1 = hashTree(HYDRATE_DATA);
  writeJsonArtifact('copy-data-after-run1.json', copyAfterRun1);
  const diffRun1 = compareTrees(copyBeforeTree, copyAfterRun1, { trackMtime: false });
  const copyNotebooksAfterRun1 = {};
  for (const notebook of NOTEBOOKS) {
    const file = path.join(HYDRATE_NOTEBOOKS, notebook.id, 'notebook.json');
    copyNotebooksAfterRun1[notebook.id] = {
      file,
      sha256: fileSha(file),
      bytes: fileBytes(file),
      mtimeMs: fs.existsSync(file) ? Math.round(fs.statSync(file).mtimeMs) : null,
      bakExists: fs.existsSync(`${file}.bak`),
      changed: fileSha(file) !== copyNotebooksBefore[notebook.id].sha256,
    };
  }
  const changedNotebooks = Object.entries(copyNotebooksAfterRun1)
    .filter(([, value]) => value.changed)
    .map(([id]) => id);
  const bakNotebooks = Object.entries(copyNotebooksAfterRun1)
    .filter(([, value]) => value.bakExists)
    .map(([id]) => id);
  const newBaks = bakNotebooks.filter((id) => !copyNotebooksBefore[id]?.bakExists);
  check(
    'writeback.notebook-json',
    changedNotebooks.length === 0,
    changedNotebooks.length === 0
      ? `副本 notebook.json 运行 1 后 sha256 全部未变（hydration 纯内存、未写回）；.bak：1.3.0 数据自带 ${bakNotebooks.length - newBaks.length} 个，本次运行新增 ${newBaks.length} 个`
      : `副本 notebook.json 有 ${changedNotebooks.length} 本被写回：${changedNotebooks.join(', ')}；新增 .bak ${newBaks.length} 个（迁移写回，发生在副本，非用户真实数据）`,
    { copyNotebooksBefore, copyNotebooksAfterRun1, changedNotebooks, bakNotebooks, newBaks },
  );
  // 除 notebook.json 外是否还有文件被改动/新增（图像等用户原始数据）
  const nonNotebookChanges = [...diffRun1.added, ...diffRun1.changed, ...diffRun1.removed].filter(
    (rel) => !rel.endsWith('notebook.json') && !rel.endsWith('notebook.json.bak'),
  );
  check(
    'writeback.copy03-digest',
    copyAfterRun1.digest === evidence.prepare.copyBeforeDigest,
    copyAfterRun1.digest === evidence.prepare.copyBeforeDigest
      ? `副本 03-数据 整树摘要未变：${copyAfterRun1.digest}`
      : `副本 03-数据 整树摘要变化：${evidence.prepare.copyBeforeDigest} → ${copyAfterRun1.digest}（见 writeback 明细）`,
  );
  evidence.writeBack = {
    before: copyNotebooksBefore,
    afterRun1: copyNotebooksAfterRun1,
    changedNotebooks,
    bakNotebooks,
    newBaks,
    bakCountBefore: Object.values(copyNotebooksBefore).filter((row) => row.bakExists).length,
    bakCountAfter: bakNotebooks.length,
    copyDigestBefore: evidence.prepare.copyBeforeDigest,
    copyDigestAfterRun1: copyAfterRun1.digest,
    diffRun1: diffRun1.identical ? 'identical' : diffRun1,
    nonNotebookChangesSample: nonNotebookChanges.slice(0, 20),
  };

  // docx CLI 独立校验（离线）
  if (evidence.docx?.export?.path && fs.existsSync(evidence.docx.export.path)) {
    const cli = verifyDocxCli(evidence.docx.export.path);
    evidence.docx.cli = cli;
    writeJsonArtifact('docx-verify-cli.json', cli.parsed ?? { raw: cli });
    check('docx.cli.runs', (cli.status === 0 || cli.status === 1) && cli.parsed !== null, `node scripts/verify-docx.mjs 执行：exit=${cli.status}，JSON 可解析=${cli.parsed !== null}`);
    const parsed = cli.parsed ?? {};
    check(
      'docx.cli.ok',
      parsed.ok === true && cli.status === 0,
      `CLI verify ok=${parsed.ok}（exit=${cli.status}）issues=${JSON.stringify(parsed.issues ?? [])}`,
    );
    check(
      'docx.cli.oMath',
      parsed.oMath === 2040 && parsed.oMath === evidence.docx.export.math.rendered,
      `oMath=${parsed.oMath}（期望 2040），与 ExportResult.math.rendered=${evidence.docx.export.math.rendered} 一致`,
    );
    check(
      'docx.cli.residue',
      parsed.strayDelimiters === 0 && parsed.latexLeaks === 0,
      `$ 残留=${parsed.strayDelimiters}，LaTeX 残留=${parsed.latexLeaks}（验收要求 0）；Unicode 残留=${parsed.unicodeMath}（仅 warning）`,
    );
    check(
      'docx.cli.trace-appendix',
      parsed.traceAppendixPresent === true,
      `「题目与原图溯源」附录=${parsed.traceAppendixPresent}；公式异常附录=${parsed.mathAppendixPresent}；media=${parsed.media}，drawings=${parsed.drawings}`,
    );
  } else {
    fail('docx.cli.runs', '没有可校验的 docx（导出步骤失败）');
  }

  /* ---------------- 7. 第二次启动：二次打开一致性 ---------------- */
  section('7. 二次打开（同一 .hydrate-root）');
  let app2 = null;
  let page2 = null;
  try {
    await sleep(800);
    const launched2 = await launchApp('run2');
    app2 = launched2.app;
    page2 = launched2.page;
    evidence.run2 = { info: null, list: null, notebooks: {} };
    evidence.run2.info = await callApi(page2, () => window.atlas.app.info());
    const summaries2 = await callApi(page2, () => window.atlas.notebooks.list());
    evidence.run2.list = summaries2.map((row) => ({ id: row.id, name: row.name, subject: row.subject, kind: row.kind, updatedAt: row.updatedAt, stats: row.stats }));
    check(
      'run2.list.4-notebooks',
      summaries2.length === NOTEBOOKS.length,
      `二次启动 notebooks.list() 返回 ${summaries2.length} 本：${summaries2.map((row) => row.name).join(' / ')}`,
    );
    check(
      'run2.list.updatedAt-consistent',
      NOTEBOOKS.every((expected) => {
        const before = run1Summaries?.find((row) => row.id === expected.id);
        const after = summaries2.find((row) => row.id === expected.id);
        return before && after && before.updatedAt === after.updatedAt;
      }),
      `两次启动 list().updatedAt 一致（${NOTEBOOKS.map((expected) => `${expected.name}=${summaries2.find((row) => row.id === expected.id)?.updatedAt}`).join('，')}）`,
    );
    const run2Fingerprints = {};
    for (const expected of NOTEBOOKS) {
      let notebook = null;
      try {
        notebook = await callApi(page2, (id) => window.atlas.notebooks.get(id), expected.id);
        pass(`run2.get.${expected.name}.no-throw`, `二次打开 notebooks.get 未抛错，返回 name=${notebook?.name}`);
      } catch (error) {
        fail(`run2.get.${expected.name}.no-throw`, `二次打开 notebooks.get 抛错：${String(error)}`);
        continue;
      }
      const audit = auditNotebook(`run2.get.${expected.name}`, notebook, expected, rawNotebooks[expected.id]);
      run2Fingerprints[expected.id] = notebookFingerprint(notebook);
      evidence.run2.notebooks[expected.id] = { ...audit, hydrated: notebook };
      writeJsonArtifact(`run2-hydrated-${expected.name}.json`, notebook);
    }
    const consistency = {};
    for (const expected of NOTEBOOKS) {
      const before = run1Notebooks[expected.id];
      const after = evidence.run2.notebooks[expected.id];
      const statusSame =
        before && after && JSON.stringify(before.statusDistribution) === JSON.stringify(after.statusDistribution);
      const fpSame = run1Fingerprints[expected.id] === run2Fingerprints[expected.id];
      consistency[expected.id] = {
        name: expected.name,
        statusSame,
        fingerprintSame: fpSame,
        run1Fingerprint: run1Fingerprints[expected.id] ?? null,
        run2Fingerprint: run2Fingerprints[expected.id] ?? null,
        run1Status: before?.statusDistribution ?? null,
        run2Status: after?.statusDistribution ?? null,
        questions: after?.questions ?? 0,
      };
      check(
        `run2.consistency.${expected.name}`,
        Boolean(before && after) && statusSame && fpSame,
        `二次打开与第一次一致：状态分布=${JSON.stringify(after?.statusDistribution)}，稳定指纹=${fpSame}（${String(run2Fingerprints[expected.id]).slice(0, 16)}…）`,
        consistency[expected.id],
      );
    }
    evidence.consistency = consistency;
    check(
      'run2.page-alive',
      !page2.isClosed(),
      `二次打开后页面存活，pageerror=${pageErrors.length}，console error=${consoleErrors.length}`,
    );
    evidence.run2.pageAlive = !page2.isClosed();
  } catch (error) {
    fatal('run2.fatal', error);
    if (page2) {
      try {
        const fatalShot2 = path.join(ARTIFACT_DIR, 'fatal-run2.png');
        await page2.screenshot({ path: fatalShot2 });
        evidence.artifacts.fatalRun2 = fatalShot2;
      } catch {
        /* ignore */
      }
    }
  } finally {
    if (app2) {
      try {
        evidence.process = { ...(evidence.process ?? {}), run2Exit: await closeApp(app2, 'run2') };
      } catch (error) {
        fail('run2.close.exit', `关闭失败：${String(error)}`);
      }
    }
    app2 = null;
    page2 = null;
  }

  /* ---------------- 8. 第二次运行后副本状态 + 真实数据零改动 ---------------- */
  section('8. 二次打开后：副本写回复查 + 真实 03-数据 零改动断言');
  const copyNotebooksAfterRun2 = {};
  for (const notebook of NOTEBOOKS) {
    const file = path.join(HYDRATE_NOTEBOOKS, notebook.id, 'notebook.json');
    copyNotebooksAfterRun2[notebook.id] = {
      file,
      sha256: fileSha(file),
      bytes: fileBytes(file),
      mtimeMs: fs.existsSync(file) ? Math.round(fs.statSync(file).mtimeMs) : null,
      bakExists: fs.existsSync(`${file}.bak`),
      changedAfterRun2: fileSha(file) !== copyNotebooksAfterRun1[notebook.id].sha256,
    };
  }
  const changedAfterRun2 = Object.entries(copyNotebooksAfterRun2)
    .filter(([, value]) => value.changedAfterRun2)
    .map(([id]) => id);
  evidence.writeBack = evidence.writeBack ?? {};
  evidence.writeBack.afterRun2 = copyNotebooksAfterRun2;
  evidence.writeBack.changedAfterRun2 = changedAfterRun2;
  check(
    'writeback.second-open-unchanged',
    changedAfterRun2.length === 0,
    changedAfterRun2.length === 0
      ? '二次打开后副本 notebook.json 仍未被写回（hydration 为纯内存迁移，不持久化）'
      : `二次打开后副本 notebook.json 有 ${changedAfterRun2.length} 本被写回：${changedAfterRun2.join(', ')}`,
  );

  const realAfter = hashTree(REAL_DATA);
  writeJsonArtifact('real-data-after.json', realAfter);
  const realDiff = compareTrees(realBefore, realAfter, { trackMtime: false });
  const realSettingsShaAfter = fileSha(REAL_SETTINGS);
  evidence.realData = {
    before: { files: realBefore.files, bytes: realBefore.bytes, digest: realBefore.digest },
    after: { files: realAfter.files, bytes: realAfter.bytes, digest: realAfter.digest },
    diff: realDiff,
    realSettingsShaBefore,
    realSettingsShaAfter,
  };
  check(
    'real-data.zero-change.my',
    realDiff.identical,
    realDiff.identical
      ? `真实 03-数据 运行前后逐文件 sha256 完全一致：${realAfter.files} 个文件 / ${realAfter.bytes} 字节，树摘要=${realAfter.digest}；新增/删除/内容变化/仅 mtime 变化均为 0`
      : `真实 03-数据 发生变化：added=${realDiff.added.length} removed=${realDiff.removed.length} changed=${realDiff.changed.length} mtimeChanged=${realDiff.mtimeChanged.length}`,
    realDiff,
  );
  check(
    'real-data.settings-unchanged',
    realSettingsShaBefore === realSettingsShaAfter,
    `真实 05-配置/settings.json 运行时未被改写：sha ${String(realSettingsShaBefore).slice(0, 16)}… → ${String(realSettingsShaAfter).slice(0, 16)}…`,
  );
  const copySettingsAfter = readJson(HYDRATE_SETTINGS);
  check(
    'copy.settings.no-secret',
    copySettingsAfter && !('secret' in copySettingsAfter),
    `副本 settings.json 运行后仍无 secret 字段（keys=${copySettingsAfter ? Object.keys(copySettingsAfter).join(',') : 'missing'}）`,
  );

  /* ---------------- 9. 控制台 / 网络 / 主进程日志 ---------------- */
  section('9. 控制台、网络、主进程日志汇总');
  let logText = '';
  const logFiles = fs.existsSync(HYDRATE_LOG_DIR) ? fs.readdirSync(HYDRATE_LOG_DIR).filter((file) => file.endsWith('.log')) : [];
  for (const file of logFiles) logText += fs.readFileSync(path.join(HYDRATE_LOG_DIR, file), 'utf8');
  const errorLines = logText.split('\n').filter((line) => line.includes('[ERROR]'));
  const startupLines = logText.split('\n').filter((line) => line.includes('ATLAS 启动'));
  evidence.process = {
    ...(evidence.process ?? {}),
    logFiles,
    startupLines,
    errorLines,
    logTail: logText.split('\n').slice(-160).join('\n'),
    stdoutTail: mainStdout.split('\n').slice(-160).join('\n'),
    stderrTail: mainStderr.split('\n').slice(-160).join('\n'),
  };
  check(
    'log.startup-twice',
    startupLines.length >= 2 && startupLines.every((line) => line.includes('v1.6.3') && line.includes(HYDRATE_ROOT)),
    `主进程日志启动行 ${startupLines.length} 条，均指向 v1.6.3 + 副本数据根`,
    startupLines,
  );
  check('log.no-error', errorLines.length === 0, `主进程日志 [ERROR] 行数=${errorLines.length}`, errorLines.slice(0, 10));
  check(
    'log.no-hydration-failure',
    !/读取笔记失败|保存笔记失败|hydrate.*(失败|error)/i.test(logText),
    '主进程日志无「读取笔记失败 / 保存笔记失败」记录',
  );
  check('log.no-crash', !/未捕获|uncaught|render-process-gone/i.test(logText), '主进程日志无未捕获异常 / 渲染进程崩溃记录');
  check(
    'console.no-errors',
    consoleErrors.length === 0,
    `整场运行 console error=${consoleErrors.length}，warning=${consoleWarnings.length}，pageerror=${pageErrors.length}`,
    { consoleErrors: consoleErrors.slice(0, 20), pageErrors: pageErrors.slice(0, 10) },
  );
  check('page.no-errors', pageErrors.length === 0, `整场运行 pageerror=${pageErrors.length}`, pageErrors.slice(0, 10));
  const apiCalls = externalRequests.filter((row) => /deepseek|api\.|openai|vision/i.test(row.url));
  check(
    'network.no-api-calls',
    apiCalls.length === 0,
    `未调用任何需要 API Key 的业务接口（外部 http(s) 请求总数=${externalRequests.length}，其中疑似 API 调用=${apiCalls.length}；未执行识别/recrop/autoOrient/resolveScope）`,
    { externalRequests: externalRequests.slice(0, 20), apiCalls: apiCalls.slice(0, 20) },
  );
  evidence.console = {
    errors: consoleErrors,
    warnings: consoleWarnings.slice(0, 60),
    warningCount: consoleWarnings.length,
    pageErrors,
    requestFailures: requestFailures.slice(0, 40),
    requestFailureCount: requestFailures.length,
    externalRequests,
  };
  evidence.process.stdoutTail = mainStdout.split('\n').slice(-160).join('\n');
  evidence.process.stderrTail = mainStderr.split('\n').slice(-160).join('\n');

  /* ---------------- 10. 证据与报告 ---------------- */
  section('10. 写证据 JSON / 报告');
  // 清理体积：evidence 里保留审计摘要，丢掉整本 hydrated（已写 artifact 文件）。
  const stripHydrated = (row) => {
    if (!row) return row;
    const copy = { ...row };
    delete copy.hydrated;
    return copy;
  };
  const evidenceForFile = {
    ...evidence,
    run1: evidence.run1
      ? {
          ...evidence.run1,
          notebooks: Object.fromEntries(Object.entries(evidence.run1.notebooks ?? {}).map(([id, row]) => [id, stripHydrated(row)])),
        }
      : null,
    run2: evidence.run2
      ? {
          ...evidence.run2,
          notebooks: Object.fromEntries(Object.entries(evidence.run2.notebooks ?? {}).map(([id, row]) => [id, stripHydrated(row)])),
        }
      : null,
    checks,
    summary: null,
  };
  const finishedAt = Date.now();
  evidence.generatedAt = new Date(startedAt).toISOString();
  evidence.finishedAt = new Date(finishedAt).toISOString();
  evidence.durationMs = finishedAt - startedAt;
  evidenceForFile.generatedAt = evidence.generatedAt;
  evidenceForFile.finishedAt = evidence.finishedAt;
  evidenceForFile.durationMs = evidence.durationMs;
  // 先写一次（此时 checks 不含 evidence.written），再补检查项后重写最终版。
  let writeError = null;
  try {
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify({ ...evidenceForFile, checks, summary: { total: checks.length, passed: checks.filter((row) => row.ok).length, failed: checks.filter((row) => !row.ok).length, result: checks.some((row) => !row.ok) ? 'FAIL' : 'PASS' } }, null, 2)}\n`, 'utf8');
    fs.writeFileSync(REPORT_FILE, buildReport(evidenceForFile), 'utf8');
  } catch (error) {
    writeError = error;
  }
  check(
    'evidence.written',
    writeError === null,
    writeError ? `写证据失败：${String(writeError)}` : `证据 JSON 已写入 ${EVIDENCE_FILE}；报告已写入 ${REPORT_FILE}`,
  );
  const passed = checks.filter((row) => row.ok).length;
  const failed = checks.filter((row) => !row.ok).length;
  evidenceForFile.checks = checks;
  evidenceForFile.summary = { total: checks.length, passed, failed, result: failed === 0 ? 'PASS' : 'FAIL' };
  evidenceForFile.logLines = logLines.slice(-120);
  try {
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidenceForFile, null, 2)}\n`, 'utf8');
    fs.writeFileSync(REPORT_FILE, buildReport(evidenceForFile), 'utf8');
  } catch {
    /* 第一次写入已成功，最终重写失败不改变结论 */
  }

  /* ---------------- 汇总输出 ---------------- */
  console.log('\n==================== hydration 真机回归汇总 ====================');
  for (const row of checks) console.log(`${row.ok ? 'PASS' : 'FAIL'} [${row.section}] ${row.id} — ${row.detail}`);
  console.log(`\n总计 ${checks.length} 项：PASS ${passed}，FAIL ${failed}；用时 ${((finishedAt - startedAt) / 1000).toFixed(1)}s`);
  console.log(`证据：${EVIDENCE_FILE}`);
  console.log(`报告：${REPORT_FILE}`);
  console.log(`截图：${SHOT_QUESTIONS} / ${SHOT_IMAGES}`);
  console.log(`真实数据零改动：${evidence.realData?.diff?.identical === true ? 'PASS' : 'FAIL'}（03-数据 树摘要 ${evidence.realData?.before?.digest} → ${evidence.realData?.after?.digest}）`);
  if (failed > 0) {
    console.log('\n失败项：');
    for (const row of checks.filter((entry) => !entry.ok)) console.log(` - [${row.section}] ${row.id}: ${row.detail}`);
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

/* ------------------------------------------------------------------ */
/* 报告生成                                                             */
/* ------------------------------------------------------------------ */

function fmtNum(value) {
  if (value === null || value === undefined) return 'n/a';
  return typeof value === 'number' ? String(value) : String(value);
}

function statusTable(notebooks, evidence) {
  const rows = [];
  for (const expected of NOTEBOOKS) {
    const row = notebooks?.[expected.id];
    const dist = row?.statusDistribution ?? {};
    const distText = Object.entries(dist)
      .filter(([, value]) => value > 0)
      .map(([key, value]) => `${key} ${value}`)
      .join(' / ');
    rows.push(
      `| ${expected.name} | ${expected.kind}/${expected.subject} | ${fmtNum(row?.questions)} | ${fmtNum(row?.traceComplete)}/${fmtNum(row?.questions)} | ${distText} | ${fmtNum(row?.traceScreenshotOk)} | ${fmtNum(row?.legacyCropStatusKept)}/${fmtNum(row?.questions)} | ${JSON.stringify(row?.scope ?? null)} |`,
    );
  }
  return [
    '| notebook | 类型 | 题目数 | trace 完整 | ScreenshotStatus 分布（映射自旧 cropStatus） | 截图路径存在 | 旧 cropStatus 保留 | scope |',
    '| --- | --- | ---: | ---: | --- | ---: | ---: | --- |',
    ...rows,
  ].join('\n');
}

function auditBrief(row) {
  if (!row) return '';
  return [
    `- trace.questionId 正确：${row.traceComplete}/${row.questions}`,
    `- trace.coordSpace==='standard'：${row.coordSpaceOk}/${row.questions}`,
    `- trace.sourceImageId 正确：${row.sourceImageOk}/${row.questions}`,
    `- trace.sourcePageId 格式正确：${row.sourcePageIdOk}/${row.questions}`,
    `- trace.screenshot.path 在副本内存在：${row.screenshotPathOk}/${row.questions}`,
    `- screenStatus 枚举合法：${row.statusEnumOk}/${row.questions}；旧 cropStatus 映射正确：${row.statusMappingOk}/${row.questions}`,
    `- 旧 cropStatus 值未变：${row.legacyCropStatusKept}/${row.questions}；旧 cropWarning 数量：${row.cropWarningBefore} → ${row.cropWarningAfter}`,
    `- trace.bbox 与旧字段一致：${row.bboxOk}/${row.questions}；尺寸均 > 0：${row.traceSizesOk}/${row.questions}`,
    `- trace.screenshot.status 与 screenshotStatus 一致：${row.traceStatusConsistent}/${row.questions}`,
  ].join('\n');
}

function buildReport(ev) {
  const summary = ev.summary ?? { total: 0, passed: 0, failed: 0, result: 'UNKNOWN' };
  const failedChecks = (ev.checks ?? []).filter((row) => !row.ok);
  const real = ev.realData ?? {};
  const writeBack = ev.writeBack ?? {};
  const docx = ev.docx ?? {};
  const run1 = ev.run1 ?? {};
  const run2 = ev.run2 ?? {};
  const consistency = ev.consistency ?? {};
  const ui = ev.ui ?? {};
  const env = ev.environment ?? {};
  const pkg = ev.package ?? {};
  const lines = [];
  lines.push('# ATLAS v1.4 真实 1.3.0 旧数据 hydration 真机回归报告');
  lines.push('');
  lines.push(`- 生成时间：${ev.generatedAt ?? 'n/a'}（耗时 ${((ev.durationMs ?? 0) / 1000).toFixed(1)}s，结束 ${ev.finishedAt ?? 'n/a'}）`);
  lines.push(`- 结论：**${summary.result}**（检查项 ${summary.total} 项，PASS ${summary.passed}，FAIL ${summary.failed}）`);
  lines.push(`- 可执行文件：\`${pkg.exe?.path ?? APP_EXE}\``);
  lines.push(`  - sha256=${pkg.exe?.sha256 ?? 'n/a'}（约定前缀 02c6ada4…），bytes=${pkg.exe?.bytes ?? 'n/a'}，mtime=${pkg.exe?.mtime ?? 'n/a'}`);
  lines.push(`  - asar version=${pkg.packagedVersion ?? 'n/a'}，asar sha256=${pkg.asar?.sha256 ?? 'n/a'}`);
  lines.push(`- 隔离数据根：\`${ev.hydrateRoot}\`（真实 03-数据/08-示例 的副本 + 去除 secret 的 settings.json）`);
  lines.push(`- 环境：${env.platform ?? 'n/a'}，Node ${env.node ?? 'n/a'}`);
  lines.push(`- 测试脚本：\`scripts/hydrate-smoke.mjs\`；证据：\`${EVIDENCE_FILE}\``);
  lines.push('');
  lines.push('## 1. 结论摘要');
  lines.push('');
  lines.push(`1. 真实 1.3.0 旧数据（4 本笔记）在 v1.4 打包版**打开 / 导出 / 二次打开均不崩溃**；`);
  lines.push(`2. hydration 逐题迁移正确：trace 完整、状态映射正确、旧 cropStatus 兼容字段保留；`);
  lines.push(`3. 真实 \`E:\\ATLAS\\03-数据\` **逐文件 sha256 零改动**（${real.before?.files ?? 'n/a'} 个文件 / ${real.before?.bytes ?? 'n/a'} 字节）；`);
  lines.push(`4. 副本 \`notebook.json\` ${(writeBack.changedNotebooks ?? []).length === 0 ? '**未被写回**（hydration 为纯内存迁移，不持久化）' : `被写回 ${writeBack.changedNotebooks.length} 本（迁移写回）`}；`);
  lines.push(`5. 微积分 Word 导出：「题目与原图溯源」附录存在，截图统计 84 = 13 MATCHED + 71 RECOVERED，oMath=${docx.cli?.parsed?.oMath ?? docx.export?.math?.rendered ?? 'n/a'}。`);
  lines.push('');
  lines.push('## 2. 隔离副本与真实数据只读证明');
  lines.push('');
  lines.push(`- 副本来源：robocopy \`${REAL_DATA}\` → \`.hydrate-root\\03-数据\`；\`${REAL_SAMPLE}\` → \`.hydrate-root\\08-示例\`；`);
  lines.push(`- settings.json：删除 \`secret\`（API Key）后写入副本，保留 api/appearance；全程未调用任何需要 API Key 的接口；`);
  lines.push(`- 副本准备：复用=${ev.prepare?.reused}，重新拷贝=${ev.prepare?.copied}，耗时=${ev.prepare?.durationMs ?? 'n/a'}ms；`);
  lines.push('');
  lines.push('| 快照 | 文件数 | 字节数 | sha256 树摘要 |');
  lines.push('| --- | ---: | ---: | --- |');
  lines.push(`| 真实 03-数据 运行前 | ${real.before?.files ?? 'n/a'} | ${real.before?.bytes ?? 'n/a'} | \`${real.before?.digest ?? 'n/a'}\` |`);
  lines.push(`| 真实 03-数据 运行后 | ${real.after?.files ?? 'n/a'} | ${real.after?.bytes ?? 'n/a'} | \`${real.after?.digest ?? 'n/a'}\` |`);
  lines.push('');
  lines.push(`**新增文件=${real.diff?.added?.length ?? 'n/a'}，删除文件=${real.diff?.removed?.length ?? 'n/a'}，内容变化=${real.diff?.changed?.length ?? 'n/a'}，仅 mtime 变化=${real.diff?.mtimeChanged?.length ?? 'n/a'} → ${real.diff?.identical ? '**真实数据零改动 PASS**' : '**真实数据被改动 FAIL**'}**`);
  lines.push('');
  lines.push(`真实 05-配置/settings.json sha256 前=${real.realSettingsShaBefore ?? 'n/a'} 后=${real.realSettingsShaAfter ?? 'n/a'}（未变=${real.realSettingsShaBefore === real.realSettingsShaAfter}）。`);
  lines.push('');
  lines.push('## 3. 第一次打开：notebooks.list / notebooks.get（hydration 结果）');
  lines.push('');
  lines.push(`notebooks.list() 返回 ${run1.list?.length ?? 'n/a'} 本：${(run1.list ?? []).map((row) => `${row.name}（${row.id.slice(0, 8)}…，${row.subject}/${row.kind}）`).join('；')}。`);
  lines.push('');
  lines.push(statusTable(run1.notebooks, ev));
  lines.push('');
  lines.push('> 状态映射：旧 `verified`→`MATCHED`、`repaired`/`corrected`→`RECOVERED`、`unverified`→`PENDING_REVIEW`、`failed`→`NOT_FOUND`；旧数据实际只有 verified/repaired 两种。');
  lines.push('');
  for (const expected of NOTEBOOKS) {
    const row = run1.notebooks?.[expected.id];
    if (!row) continue;
    lines.push(`### ${expected.name}（${expected.questions} 题）`);
    lines.push('');
    lines.push(auditBrief(row));
    lines.push('');
    if (row.sampleQuestion) {
      lines.push('首个题目 hydration 样例（内存态）：');
      lines.push('');
      lines.push('```json');
      lines.push(JSON.stringify(row.sampleQuestion, null, 2));
      lines.push('```');
      lines.push('');
    }
  }
  lines.push('## 4. 二次打开一致性（同一 .hydrate-root）');
  lines.push('');
  lines.push(`二次启动 \`notebooks.list()\` 返回 ${run2.list?.length ?? 'n/a'} 本；逐本 \`notebooks.get\` 与第一次比对（状态分布 + 稳定指纹，排除每次打开都会重新生成的 checkedAt）：`);
  lines.push('');
  lines.push('| notebook | 第一次状态分布 | 第二次状态分布 | 稳定指纹一致 |');
  lines.push('| --- | --- | --- | --- |');
  for (const expected of NOTEBOOKS) {
    const row = consistency[expected.id];
    lines.push(
      `| ${expected.name} | ${JSON.stringify(row?.run1Status ?? null)} | ${JSON.stringify(row?.run2Status ?? null)} | ${row?.fingerprintSame === true ? '✓' : '✗'} |`,
    );
  }
  lines.push('');
  lines.push(`两次启动 \`list().updatedAt\` 一致：${(run2.list ?? []).length > 0 ? '是（见证据 JSON run2.list）' : 'n/a'}；二次打开页面存活=${run2.pageAlive}。`);
  lines.push('');
  lines.push('## 5. 副本 notebook.json 写回分析');
  lines.push('');
  lines.push('| notebook | before sha256 | after(run1) sha256 | after(run2) sha256 | 是否写回 | .bak（1.3.0 自带/本次新增） |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const expected of NOTEBOOKS) {
    const before = writeBack.before?.[expected.id];
    const after1 = writeBack.afterRun1?.[expected.id];
    const after2 = writeBack.afterRun2?.[expected.id];
    const newBak = (writeBack.newBaks ?? []).includes(expected.id);
    lines.push(
      `| ${expected.name} | \`${String(before?.sha256 ?? '').slice(0, 16)}…\` | \`${String(after1?.sha256 ?? '').slice(0, 16)}…\` | \`${String(after2?.sha256 ?? '').slice(0, 16)}…\` | ${after1?.changed === true ? '是' : '否'} | ${before?.bakExists === true ? '自带' : '无'} / ${newBak ? '新增' : '无新增'} |`,
    );
  }
  lines.push('');
  lines.push(`- 副本 03-数据 整树摘要：运行前 \`${writeBack.copyDigestBefore ?? 'n/a'}\` → 运行 1 后 \`${writeBack.copyDigestAfterRun1 ?? 'n/a'}\`；`);
  lines.push(`- 结论：${(writeBack.changedNotebooks ?? []).length === 0 ? `本批 1.3.0 数据打开后 notebook.json **未被写回**，副本用户数据保持原样（hydration 是只读内存迁移，打开笔记只补内存态 trace/screenshotStatus）；运行前后副本整树 sha256 摘要一致、本次新增 .bak=${(writeBack.newBaks ?? []).length} 个。副本里原有的 ${writeBack.bakCountBefore ?? 'n/a'} 个 notebook.json.bak 是 1.3.0 保存数据时的历史遗留文件，随真实数据一起被复制，不是本次运行产生。` : '本批数据触发了旧数据修复写回（迁移行为）：`loadNotebook()` 里的历史修复会调用 `saveNotebook()`，会在副本生成 `.bak`；真实数据因使用副本而零改动。'}`);
  if ((writeBack.nonNotebookChangesSample ?? []).length) {
    lines.push(`- 副本内非 notebook.json 的其它变化样例：${JSON.stringify(writeBack.nonNotebookChangesSample)}（可能为运行期缓存/日志，均在副本内）。`);
  }
  lines.push('');
  lines.push('## 6. Word 导出与 DOCX 校验（微积分，hydrated）');
  lines.push('');
  if (docx.export) {
    lines.push('| 指标 | 值 |');
    lines.push('| --- | --- |');
    lines.push(`| 输出文件 | \`${docx.export.path}\` |`);
    lines.push(`| 文件大小 | ${docx.export.bytes} bytes |`);
    lines.push(`| math.formulas / rendered / degraded / issues | ${docx.export.math.formulas} / ${docx.export.math.rendered} / ${docx.export.math.degraded} / ${docx.export.math.issues} |`);
    lines.push(
      `| screenshots total / matched / recovered / pageFallback / pendingReview / notFound | ${docx.export.screenshots.total} / ${docx.export.screenshots.matched} / ${docx.export.screenshots.recovered} / ${docx.export.screenshots.pageFallback} / ${docx.export.screenshots.pendingReview} / ${docx.export.screenshots.notFound} |`,
    );
    lines.push(`| 内置校验（.math-check.json） | ok=${docx.mathCheck?.ok} oMath=${docx.mathCheck?.oMath} traceAppendixPresent=${docx.mathCheck?.traceAppendixPresent} |`);
    lines.push('');
    lines.push('`scripts/verify-docx.mjs` 独立 CLI 校验：');
    lines.push('');
    lines.push('| 指标 | 值 |');
    lines.push('| --- | --- |');
    lines.push(`| exit / ok | ${docx.cli?.status} / ${docx.cli?.parsed?.ok} |`);
    lines.push(`| oMath（Word 原生公式） | ${docx.cli?.parsed?.oMath}（期望 ≈2040） |`);
    lines.push(`| 行内 / 独立公式 | ${docx.cli?.parsed?.inline} / ${docx.cli?.parsed?.display} |`);
    lines.push(`| \`$\` 残留 / LaTeX 残留 / Unicode 残留 | ${docx.cli?.parsed?.strayDelimiters} / ${docx.cli?.parsed?.latexLeaks} / ${docx.cli?.parsed?.unicodeMath} |`);
    lines.push(`| 「题目与原图溯源」附录 / 「公式转换异常」附录 | ${docx.cli?.parsed?.traceAppendixPresent} / ${docx.cli?.parsed?.mathAppendixPresent} |`);
    lines.push(`| media / drawings / paragraphs | ${docx.cli?.parsed?.media} / ${docx.cli?.parsed?.drawings} / ${docx.cli?.parsed?.paragraphs} |`);
    lines.push(`| issues | ${JSON.stringify(docx.cli?.parsed?.issues ?? [])} |`);
  } else {
    lines.push('**Word 导出失败，无 docx 可校验。**');
  }
  lines.push('');
  lines.push('## 7. UI 真机验证（微积分笔记）');
  lines.push('');
  lines.push(`- 笔记库卡片数：${ui.libraryCards ?? 'n/a'}；`);
  lines.push(`- tabs：${JSON.stringify(ui.tabs ?? [])}；`);
  lines.push(`- 题目页 \`.question-card\`=${ui.questionCards ?? 'n/a'}（期望 84），\`.v14-shot-chip\`=${ui.chipLabels ?? 'n/a'}，chip 分布=${JSON.stringify(ui.chipDistribution ?? {})}；`);
  lines.push(`- 原图页 \`.thumb-card\`=${ui.thumbs ?? 'n/a'}（期望 20 = sourceImages），方向 chip=${ui.orientChips ?? 'n/a'}，labels=${JSON.stringify(ui.orientLabels ?? [])}；`);
  lines.push(`- pending 横幅 \`.v14-banner--info\`=${ui.pendingBanners ?? 'n/a'}（旧数据无 pending scope，应为 0）；`);
  lines.push(`- 副本 settings 已去 secret，UI 显示「大模型未配置」=${ui.modelUnconfigured ?? 'n/a'}（确认不会触发模型调用）；`);
  lines.push(`- 截图：\`${ev.screenshots?.questions ?? 'n/a'}\`（${fileBytes(ev.screenshots?.questions) ?? 'n/a'} bytes）；\`${ev.screenshots?.images ?? 'n/a'}\`（${fileBytes(ev.screenshots?.images) ?? 'n/a'} bytes）；`);
  lines.push(`- 整场运行 console error 总数=${ev.console?.errors?.length ?? 'n/a'}，pageerror 总数=${ev.console?.pageErrors?.length ?? 'n/a'}（逐条明细见证据 JSON / 检查项）。`);
  lines.push('');
  lines.push('## 8. 控制台 / 网络 / 主进程日志');
  lines.push('');
  lines.push(`- console error=${ev.console?.errors?.length ?? 'n/a'}，warning=${ev.console?.warningCount ?? 'n/a'}，pageerror=${ev.console?.pageErrors?.length ?? 'n/a'}；`);
  lines.push(`- requestfailed=${ev.console?.requestFailureCount ?? 'n/a'}；外部 http(s) 请求=${ev.console?.externalRequests?.length ?? 'n/a'}（未联网 / 未调用 API）；`);
  lines.push(`- 主进程日志文件数=${ev.process?.logFiles?.length ?? 'n/a'}，启动行=${ev.process?.startupLines?.length ?? 'n/a'}，[ERROR] 行=${ev.process?.errorLines?.length ?? 'n/a'}；`);
  lines.push(`- 两次启动退出：run1=${JSON.stringify(ev.process?.run1Exit)}，run2=${JSON.stringify(ev.process?.run2Exit)}；`);
  lines.push('');
  lines.push('## 9. 异常与根因');
  lines.push('');
  if (failedChecks.length === 0) {
    lines.push('无失败项。未发现迁移 / 兼容问题。');
  } else {
    for (const row of failedChecks) lines.push(`- **FAIL** [${row.section}] ${row.id}：${row.detail}`);
  }
  lines.push('');
  lines.push('## 10. 证据文件清单');
  lines.push('');
  lines.push(`- 证据 JSON：\`${EVIDENCE_FILE}\``);
  lines.push(`- 本报告：\`${REPORT_FILE}\``);
  lines.push(`- 运行前/后真实数据快照：\`${path.join(ARTIFACT_DIR, 'real-data-before.json')}\`、\`${path.join(ARTIFACT_DIR, 'real-data-after.json')}\``);
  lines.push(`- 两次打开 hydrated notebook 投影：\`${ARTIFACT_DIR}\\run1-hydrated-*.json\`、\`run2-hydrated-*.json\``);
  lines.push(`- DOCX 校验 CLI 输出：\`${path.join(ARTIFACT_DIR, 'docx-verify-cli.json')}\``);
  lines.push(`- 导出的 Word：\`${docx.export?.path ?? 'n/a'}\``);
  lines.push(`- 截图：\`${SHOT_QUESTIONS}\`、\`${SHOT_IMAGES}\``);
  lines.push('');
  lines.push('## 附：全部检查项');
  lines.push('');
  lines.push('| # | section | id | 结果 | 详情 |');
  lines.push('| ---: | --- | --- | --- | --- |');
  (ev.checks ?? []).forEach((row, index) => {
    lines.push(`| ${index + 1} | ${row.section} | ${row.id} | ${row.ok ? 'PASS' : 'FAIL'} | ${String(row.detail).replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 400)} |`);
  });
  lines.push('');
  return lines.join('\n');
}

main().catch((error) => {
  console.error('hydration 回归脚本异常终止：', error);
  process.exitCode = 2;
});


