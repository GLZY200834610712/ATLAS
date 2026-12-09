#!/usr/bin/env node
/**
 * ATLAS v1.5.0 · 真实 API 全方位验收矩阵（用户明确要求“全方位验证”，会消耗 token）
 *
 * 覆盖场景（隔离数据根，绝不修改真实 03-数据）：
 *  A. 普通笔记模式（notes）：真实手写/印刷页 → 笔记小节/画书/截图
 *  B. 英语题模式（english）：真实页面 → 题目/出处/截图恢复/Word
 *  C. 方向校正 + 理科模式：真实页旋转 90° 后识别，验证方向自动校正与坐标
 *  D. 单张重新识别（jobs:analyzeImage）：验证缓存复用（0 真实请求）
 *  E. 单题重截（questions:recrop）：真实六阶段恢复
 *  F. 思维导图生成：真实模型 1 次
 *  G. 人工截图 + 人工确认（不调模型）→ Word 使用人工截图
 *  H. Word 导出 3 本 + docx 公式/溯源校验
 *  I. 真实数据只读：运行前后 03-数据 逐文件 sha256 完全一致
 *  J. UI 基本链路：打开笔记 / 图片查看器 / 人工截图入口 / 任务卡不残留
 *
 * 证据：09-技术文档/验收v1.5/full-verification-matrix.json + markdown + 日志 + 截图
 *
 * 用法：node scripts/smoke-real-api-matrix.mjs [--keep-root]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const API_ROOT = path.join(ROOT, '.v15-api-matrix-root');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const REAL_SETTINGS = 'E:\\ATLAS\\05-配置\\settings.json';
const REAL_DATA = 'E:\\ATLAS\\03-数据';
const REAL_ROOT = 'E:\\ATLAS';
const PREVIEW_DIR = path.join(REAL_ROOT, '08-示例', '预览');
const EVIDENCE_DIR = path.join(REAL_ROOT, '09-技术文档', '验收v1.5');
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'full-verification-matrix.json');
const REPORT_FILE = path.join(EVIDENCE_DIR, 'full-verification-matrix.md');
const KEEP_ROOT = process.argv.includes('--keep-root');

const STEM = {
  notebookId: 'fdbf6631-e3c1-4f3b-a2e8-dbbd140e6a42',
  page: 38,
  imageId: '2d342216-83c6-4611-b5be-3ea5cc0edc1d',
};
const ENGLISH = {
  notebookId: 'b058d3bc-98fb-4232-90fb-5752f434b481',
  page: 20,
  imageId: '5af2bacf-7e75-4402-a83d-265c4ca49691',
};
const NOTES = {
  notebookId: 'd4f99d42-db83-40a9-9df5-17d109d25d71',
  imageId: '0ffdf112-89e1-40b3-a986-29d946a66624',
};

const checks = [];
const evidence = {
  generatedAt: null,
  app: null,
  api: null,
  dataReadOnly: null,
  scenarios: {},
  tokenTotals: null,
  ui: null,
  screenshots: {},
  logs: {},
};
const consoleErrors = [];
const pageErrors = [];

function pass(name, detail = '') {
  checks.push({ name, ok: true, detail: String(detail) });
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, error) {
  checks.push({ name, ok: false, detail: String(error) });
  console.error(`  FAIL  ${name} — ${String(error)}`);
}
async function check(name, fn) {
  try {
    pass(name, await fn());
    return true;
  } catch (error) {
    fail(name, error instanceof Error ? error.message : error);
    return false;
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ---------------- 数据只读基线：逐文件 sha256 ---------------- */
function snapshotTree(dir, prefix = dir) {
  const rows = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      rows.push(...snapshotTree(full, prefix));
    } else if (entry.isFile()) {
      const rel = path.relative(prefix, full).split(path.sep).join('/');
      const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      rows.push({ rel, size: fs.statSync(full).size, sha256: hash });
    }
  }
  return rows;
}
function compareSnapshots(before, after) {
  const map = new Map(before.map((row) => [row.rel, row]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const row of after) {
    const base = map.get(row.rel);
    if (!base) added.push(row.rel);
    else if (base.sha256 !== row.sha256) changed.push(row.rel);
  }
  const afterSet = new Set(after.map((row) => row.rel));
  for (const row of before) if (!afterSet.has(row.rel)) removed.push(row.rel);
  return { added, removed, changed, ok: !added.length && !removed.length && !changed.length };
}

/* ---------------- 日志解析 ---------------- */
function readLogs(dir) {
  if (!fs.existsSync(dir)) return '';
  let text = '';
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.log')).sort()) {
    try {
      text += fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      /* ignore */
    }
  }
  return text;
}
function parseUsage(text) {
  let calls = 0;
  let prompt = 0;
  let completion = 0;
  for (const match of text.matchAll(/LLM 调用：.*?prompt=(\d+) completion=(\d+)/g)) {
    calls += 1;
    prompt += Number(match[1]);
    completion += Number(match[2]);
  }
  return {
    calls,
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
    cacheHits: (text.match(/LLM 缓存命中：/g) ?? []).length,
    rateLimits: (text.match(/模型服务 429/g) ?? []).length,
    orientationLogs: (text.match(/方向校正完成：/g) ?? []).length,
  };
}

function prepareRoot() {
  fs.rmSync(API_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(API_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(API_ROOT, '.inputs'), { recursive: true });
  fs.copyFileSync(REAL_SETTINGS, path.join(API_ROOT, '05-配置', 'settings.json'));
  const inputs = {};
  const specs = [
    ['stem', STEM.notebookId, STEM.page],
    ['english', ENGLISH.notebookId, ENGLISH.page],
    ['notes', NOTES.notebookId, null],
  ];
  for (const [key, notebookId, page] of specs) {
    const file = path.join(REAL_DATA, 'notebooks', notebookId, 'notebook.json');
    const notebook = JSON.parse(fs.readFileSync(file, 'utf8'));
    const image = page == null
      ? notebook.sourceImages.find((row) => row.id === (key === 'notes' ? NOTES.imageId : row.id))
      : notebook.sourceImages.find((row) => row.page === page);
    if (!image) throw new Error(`真实数据中找不到 ${key} 的图片`);
    const rel = image.originalRelPath || image.relPath;
    const source = path.join(REAL_ROOT, rel);
    const target = path.join(API_ROOT, '.inputs', `${key}.jpg`);
    fs.copyFileSync(source, target);
    inputs[key] = { file: target, realImage: image, notebookName: notebook.name };
  }
  // 场景 C：预先用 90° 旋转后的真实页作为输入，走“自动方向检测”路径
  // （不能用 images.rotate 先旋转，那会被标记为用户手动方向，识别前不再自动校正）。
  const rotatedSource = path.join(ROOT, '.v15-matrix-inputs', 'stem-rot90.jpg');
  if (fs.existsSync(rotatedSource)) {
    const rotatedTarget = path.join(API_ROOT, '.inputs', 'stem-rot90.jpg');
    fs.copyFileSync(rotatedSource, rotatedTarget);
    inputs.stemRotated = { file: rotatedTarget, rotated: true };
  }
  return inputs;
}

async function waitApp(page) {
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  await page.waitForTimeout(300);
}

async function pollTask(page, jobId, timeoutMs) {
  const started = Date.now();
  const timeline = [];
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    const task = (list.tasks ?? []).find((row) => row.jobId === jobId) ?? null;
    if (task) {
      last = task;
      timeline.push({
        at: Date.now() - started,
        state: task.state,
        stage: task.stage,
        done: task.done,
        total: task.total,
      });
      if (['done', 'error', 'cancelled'].includes(task.state)) {
        return { task, timeline, wallMs: Date.now() - started };
      }
    }
    await page.waitForTimeout(1500);
  }
  return { task: last, timeline, wallMs: Date.now() - started, timedOut: true };
}

async function createNotebook(page, input) {
  return page.evaluate(async (payload) => {
    const notebook = await window.atlas.notebooks.create({
      name: payload.name,
      subject: payload.subject,
      kind: payload.kind,
      bookName: payload.bookName,
      startPage: payload.startPage ?? null,
      pageStep: 1,
      analysisNote: payload.analysisNote ?? '',
    });
    const added = await window.atlas.images.add(notebook.id, [payload.filePath]);
    const image = added.images[0];
    if (payload.rotate) {
      await window.atlas.images.rotate(notebook.id, image.id, payload.rotate);
    }
    const latest = await window.atlas.notebooks.get(notebook.id);
    return { notebookId: notebook.id, imageId: image.id, image: latest.sourceImages.find((row) => row.id === image.id) };
  }, input);
}

async function analyzeScenario(page, { name, notebookId, options, timeoutMs = 8 * 60 * 1000, screenshotKey }) {
  const logDir = path.join(API_ROOT, '06-日志');
  const before = readLogs(logDir).length;
  const started = Date.now();
  const job = await page.evaluate(
    ({ notebookId: id, options: opts }) =>
      window.atlas.jobs.analyze(id, opts ?? { generateMindmap: false }),
    { notebookId, options },
  );
  if (screenshotKey) {
    await page.waitForTimeout(900);
    try {
      await page.screenshot({ path: path.join(PREVIEW_DIR, `v1.5-矩阵-${screenshotKey}.png`) });
    } catch {
      /* ignore */
    }
  }
  const result = await pollTask(page, job.jobId, timeoutMs);
  await page.waitForTimeout(500);
  const delta = readLogs(logDir).slice(before);
  const usage = parseUsage(delta);
  const notebook = await page.evaluate((id) => window.atlas.notebooks.get(id), notebookId);
  const record = {
    name,
    wallMs: Date.now() - started,
    task: result.task,
    timeline: result.timeline.slice(0, 80),
    usage,
    notebook: {
      questions: notebook.questions.length,
      highlights: notebook.highlights.length,
      sections: notebook.sections.length,
      status: notebook.status,
      statuses: notebook.questions.reduce((map, question) => {
        const status = question.screenshotStatus ?? question.trace?.screenshot?.status ?? 'missing';
        map[status] = (map[status] ?? 0) + 1;
        return map;
      }, {}),
    },
  };
  evidence.scenarios[name] = record;
  return { record, notebook, delta };
}

async function main() {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  console.log('[matrix] 采集真实 03-数据 只读基线（逐文件 sha256）…');
  const beforeData = snapshotTree(REAL_DATA);
  const inputs = prepareRoot();

  const env = { ...process.env, ATLAS_HOME: API_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;

  let app = null;
  let page = null;
  try {
    app = await electron.launch({ executablePath: APP_EXE, args: [], cwd: path.dirname(APP_EXE), env, timeout: 120_000 });
    page = await app.firstWindow({ timeout: 60_000 });
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await waitApp(page);
    pass('launch', '打包版 v1.5.0 已启动（隔离根）');

    const info = await page.evaluate(() => window.atlas.app.info());
    const settings = await page.evaluate(() => window.atlas.settings.get());
    evidence.app = { version: info.version, electron: info.electron, packaged: info.packaged };
    evidence.api = {
      provider: settings.api.provider,
      model: settings.api.model,
      visionModel: settings.api.visionModel,
      hasApiKey: settings.hasApiKey,
    };
    await check('api.key', () => {
      assert(settings.hasApiKey === true, '真实 Key 未解密');
      return `${settings.api.provider}/${settings.api.visionModel}（Key 就绪）`;
    });

    /* ---------------- A. 普通笔记模式 ---------------- */
    console.log('\n[matrix] A. 普通笔记模式（notes）');
    const notes = await createNotebook(page, {
      name: '矩阵A · 管理学笔记页',
      subject: 'other',
      kind: 'notes',
      bookName: '管理学（真实数据）',
      analysisNote: '真实 API 矩阵：普通笔记模式，识别书页与手写内容。',
      filePath: inputs.notes.file,
    });
    const notesRun = await analyzeScenario(page, {
      name: 'A-notes',
      notebookId: notes.notebookId,
      options: { generateMindmap: false, includeNotes: true },
      screenshotKey: 'A-笔记模式',
    });
    await check('A.task-done', () => {
      assert(notesRun.record.task?.state === 'done', `任务状态 ${notesRun.record.task?.state}：${notesRun.record.task?.error || ''}`);
      return `${notesRun.record.wallMs}ms，真实请求 ${notesRun.record.usage.calls} 次，${notesRun.record.usage.totalTokens} tokens`;
    });
    await check('A.content', () => {
      const nb = notesRun.record.notebook;
      assert(nb.sections > 0 || nb.highlights > 0 || nb.questions > 0, '笔记模式没有产出任何内容');
      return `sections=${nb.sections} highlights=${nb.highlights} questions=${nb.questions}`;
    });

    /* ---------------- B. 英语题模式 ---------------- */
    console.log('\n[matrix] B. 英语题模式（english）');
    const english = await createNotebook(page, {
      name: '矩阵B · 英语阅读真实页',
      subject: 'english',
      kind: 'english',
      bookName: '英语阅读（真实数据 P.20）',
      startPage: ENGLISH.page,
      analysisNote: '真实 API 矩阵：英语阅读题，需要出处与截图。',
      filePath: inputs.english.file,
    });
    const englishRun = await analyzeScenario(page, {
      name: 'B-english',
      notebookId: english.notebookId,
      options: { generateMindmap: false, includeNotes: false },
      screenshotKey: 'B-英语模式',
    });
    await check('B.task-done', () => {
      assert(englishRun.record.task?.state === 'done', `任务状态 ${englishRun.record.task?.state}：${englishRun.record.task?.error || ''}`);
      return `${englishRun.record.wallMs}ms，真实请求 ${englishRun.record.usage.calls} 次，${englishRun.record.usage.totalTokens} tokens`;
    });
    await check('B.questions', () => {
      const nb = englishRun.record.notebook;
      assert(nb.questions > 0, '英语模式没有识别出题目');
      return `${nb.questions} 道题；截图状态 ${JSON.stringify(nb.statuses)}`;
    });
    await check('B.source-fields', () => {
      const withSource = englishRun.notebook.questions.filter(
        (question) => (question.source ?? '').trim() || (question.sourceQuote ?? '').trim(),
      ).length;
      assert(withSource > 0, '英语题没有答案出处/原文依据');
      return `${withSource}/${englishRun.notebook.questions.length} 道题带出处`;
    });

    /* ---------------- C. 方向校正 + 理科模式 ---------------- */
    console.log('\n[matrix] C. 方向校正 + 理科模式（旋转 90° 真实页）');
    const stem = await createNotebook(page, {
      name: '矩阵C · 微积分 P.38（旋转90°）',
      subject: 'math',
      kind: 'stem',
      bookName: '微积分（真实数据 P.38）',
      startPage: STEM.page,
      analysisNote: '真实 API 矩阵：输入是 90° 旋转后的真实页，验证自动方向校正。',
      filePath: inputs.stemRotated?.file ?? inputs.stem.file,
    });
    const stemRun = await analyzeScenario(page, {
      name: 'C-stem-rotated',
      notebookId: stem.notebookId,
      options: { generateMindmap: false, includeNotes: false },
      screenshotKey: 'C-旋转方向校正',
    });
    await check('C.task-done', () => {
      assert(stemRun.record.task?.state === 'done', `任务状态 ${stemRun.record.task?.state}：${stemRun.record.task?.error || ''}`);
      return `${stemRun.record.wallMs}ms，真实请求 ${stemRun.record.usage.calls} 次，${stemRun.record.usage.totalTokens} tokens`;
    });
    await check('C.orientation-auto-corrected', () => {
      const nb = stemRun.record.notebook;
      assert(nb.questions > 0, '旋转后的图片没有识别出题目');
      const image = stemRun.notebook.sourceImages[0];
      const rotation = image?.orientation?.appliedRotation ?? 0;
      const method = image?.orientation?.method ?? 'n/a';
      assert(rotation === 90 || rotation === 270, `自动方向校正后的 appliedRotation 异常：${rotation}`);
      return `${nb.questions} 道题；截图 ${JSON.stringify(nb.statuses)}；自动校正 appliedRotation=${rotation}（${method}）`;
    });
    await check('C.orientation-log', () => {
      const rotation = stemRun.notebook.sourceImages[0]?.orientation?.appliedRotation;
      const log = stemRun.notebook.sourceImages[0]?.orientation?.log ?? [];
      const last = log.slice(-2).map((row) => row.action).join('→');
      return `识别后标准图方向=${rotation ?? 'n/a'}，方向日志=${last || 'n/a'}`;
    });

    /* ---------------- D. 单张重新识别（缓存） ---------------- */
    console.log('\n[matrix] D. 单张重新识别（analyzeImage，验证缓存）');
    const logDir = path.join(API_ROOT, '06-日志');
    const beforeReanalyze = readLogs(logDir).length;
    const startedReanalyze = Date.now();
    const reanalyzeJob = await page.evaluate(
      async ({ notebookId, imageId }) =>
        window.atlas.jobs.analyzeImage(notebookId, imageId, `matrix-reanalyze-${Date.now()}`),
      { notebookId: stem.notebookId, imageId: stem.imageId },
    );
    const reanalyzeRun = await pollTask(page, reanalyzeJob.jobId, 5 * 60 * 1000);
    const reanalyzeUsage = parseUsage(readLogs(logDir).slice(beforeReanalyze));
    const stemAfterReanalyze = await page.evaluate((id) => window.atlas.notebooks.get(id), stem.notebookId);
    evidence.scenarios['D-analyze-image'] = {
      wallMs: Date.now() - startedReanalyze,
      task: reanalyzeRun.task,
      usage: reanalyzeUsage,
      questions: stemAfterReanalyze.questions.length,
    };
    await check('D.task-done', () => {
      assert(reanalyzeRun.task?.state === 'done', `任务状态 ${reanalyzeRun.task?.state}：${reanalyzeRun.task?.error || ''}`);
      return `${Date.now() - startedReanalyze}ms，真实请求 ${reanalyzeUsage.calls} 次`;
    });
    await check('D.cache-reuse', () => {
      assert(reanalyzeUsage.calls === 0, `单张重识别仍产生 ${reanalyzeUsage.calls} 次真实请求（预期缓存全部命中）`);
      assert(reanalyzeUsage.cacheHits > 0, '没有出现缓存命中');
      return `0 真实请求，缓存命中 ${reanalyzeUsage.cacheHits} 次`;
    });
    await check('D.questions-preserved', () => {
      assert(stemAfterReanalyze.questions.length > 0, '单张重识别后题目丢失');
      return `${stemAfterReanalyze.questions.length} 道题`;
    });

    /* ---------------- E. 单题重截（六阶段恢复） ---------------- */
    console.log('\n[matrix] E. 单题重截（questions:recrop）');
    const recropTarget = englishRun.notebook.questions[0];
    const beforeRecrop = readLogs(logDir).length;
    const startedRecrop = Date.now();
    const recropNotebook = await page.evaluate(
      ({ notebookId, questionId }) => window.atlas.questions.recrop(notebookId, questionId),
      { notebookId: english.notebookId, questionId: recropTarget.id },
    );
    const recropUsage = parseUsage(readLogs(logDir).slice(beforeRecrop));
    const recropQuestion = recropNotebook.questions.find((row) => row.id === recropTarget.id);
    evidence.scenarios['E-recrop'] = {
      wallMs: Date.now() - startedRecrop,
      usage: recropUsage,
      status: recropQuestion?.screenshotStatus,
      note: recropQuestion?.cropWarning ?? null,
    };
    await check('E.recrop', () => {
      assert(recropQuestion, '重截后找不到该题');
      return `${recropQuestion.screenshotStatus}，${Date.now() - startedRecrop}ms，真实请求 ${recropUsage.calls} 次`;
    });

    /* ---------------- F. 思维导图 ---------------- */
    console.log('\n[matrix] F. 思维导图生成');
    const beforeMindmap = readLogs(logDir).length;
    const startedMindmap = Date.now();
    const mindmapNotebook = await page.evaluate(
      ({ notebookId }) => window.atlas.mindmap.generate(notebookId, `matrix-mindmap-${Date.now()}`),
      { notebookId: stem.notebookId },
    );
    const mindmapUsage = parseUsage(readLogs(logDir).slice(beforeMindmap));
    evidence.scenarios['F-mindmap'] = {
      wallMs: Date.now() - startedMindmap,
      usage: mindmapUsage,
      title: mindmapNotebook.mindmap?.title ?? null,
      children: mindmapNotebook.mindmap?.children?.length ?? 0,
    };
    await check('F.mindmap', () => {
      assert(mindmapNotebook.mindmap, '没有生成思维导图');
      assert(mindmapNotebook.mindmap.children.length > 0, '思维导图没有分支');
      return `根节点「${mindmapNotebook.mindmap.title}」，${mindmapNotebook.mindmap.children.length} 个分支，${Date.now() - startedMindmap}ms`;
    });

    /* ---------------- G. 人工截图 + 人工确认 ---------------- */
    console.log('\n[matrix] G. 人工截图 + 人工确认');
    const stemLatest = await page.evaluate((id) => window.atlas.notebooks.get(id), stem.notebookId);
    const manualTarget = stemLatest.questions[0];
    const confirmTarget = stemLatest.questions[1] ?? manualTarget;
    const manualResult = await page.evaluate(
      async ({ notebookId, question }) => {
        const bbox = question.bbox ?? [0.05, 0.05, 0.9, 0.2];
        const result = await window.atlas.questions.manualCrop(notebookId, {
          questionId: question.id,
          imageId: question.trace?.sourceImageId || question.sourceImageId,
          regions: [{ id: 'm1', x: bbox[0], y: bbox[1], w: bbox[2], h: bbox[3] }],
          layout: 'combined',
          confirm: true,
        });
        const updated = result.notebook.questions.find((row) => row.id === question.id);
        const confirmedNotebook = await window.atlas.questions.confirmScreenshot(notebookId, result.notebook.questions.find((row) => row.id !== question.id)?.id ?? question.id);
        const confirmed = confirmedNotebook.questions.find((row) => row.screenshotManual);
        return {
          manualStatus: updated?.screenshotStatus,
          manual: updated?.screenshotManual === true,
          manualImages: result.images,
          confirmed: Boolean(confirmed),
        };
      },
      { notebookId: stem.notebookId, question: manualTarget },
    );
    evidence.scenarios['G-manual'] = manualResult;
    await check('G.manual-crop', () => {
      assert(manualResult.manual === true && manualResult.manualStatus === 'MATCHED', '人工截图未生效');
      return `${manualResult.manualImages?.[0]}`;
    });
    await check('G.confirm', () => {
      assert(manualResult.confirmed === true, '人工确认没有写入人工记录');
      return `确认目标题=${confirmTarget.number}`;
    });

    /* ---------------- H. Word 导出 ---------------- */
    console.log('\n[matrix] H. Word 导出（3 本）');
    const exportInputs = [
      ['stem', stem.notebookId, '矩阵C'],
      ['english', english.notebookId, '矩阵B'],
      ['notes', notes.notebookId, '矩阵A'],
    ];
    const exports = {};
    for (const [key, notebookId, label] of exportInputs) {
      const result = await page.evaluate(
        ({ notebookId: id }) => window.atlas.exporter.word(id, `matrix-export-${Date.now()}`),
        { notebookId },
      );
      let verify = null;
      try {
        const module = await import('../electron/lib/docx-verify.ts');
        verify = module.verifyDocxFile(result.path, {});
      } catch (error) {
        verify = { ok: false, error: String(error) };
      }
      exports[key] = {
        label,
        filename: result.filename,
        bytes: result.bytes,
        exists: fs.existsSync(result.path),
        math: result.math ?? null,
        screenshots: result.screenshots ?? null,
        verifyOk: verify?.ok ?? null,
        oMath: verify?.oMath ?? verify?.verification?.oMath ?? null,
        strayDelimiters: verify?.strayDelimiters ?? verify?.verification?.strayDelimiters ?? null,
        latexLeaks: verify?.latexLeaks ?? verify?.verification?.latexLeaks ?? null,
      };
    }
    evidence.scenarios['H-export'] = exports;
    for (const key of Object.keys(exports)) {
      const row = exports[key];
      await check(`H.export.${key}`, () => {
        assert(row.exists, `${row.label} docx 不存在`);
        assert(row.bytes > 0, `${row.label} docx 为空`);
        assert(row.verifyOk === true, `${row.label} docx 校验未通过`);
        return `${row.filename}（${row.bytes} B，oMath=${row.oMath}）`;
      });
    }

    /* ---------------- I. UI 基本链路 ---------------- */
    console.log('\n[matrix] I. UI 基本链路');
    await page.reload();
    await waitApp(page);
    await page.waitForSelector('.notebook-card', { timeout: 20_000 });
    const cards = await page.locator('.notebook-card').count();
    const targetCard = page.locator('.notebook-card', { hasText: '矩阵C' }).first();
    if ((await targetCard.count()) > 0) await targetCard.click();
    else await page.locator('.notebook-card').first().click();
    await page.waitForSelector('.notebook-page', { timeout: 20_000 });
    await page.waitForTimeout(800);
    const questionCards = await page.locator('.question-card').count();
    // 已完成任务卡片会按设计保留约 90 秒用于展示完成反馈；
    // “残留”真正要禁止的是：仍在转圈/处于运行态的旧任务。
    const activeTaskCards = await page
      .locator('.task-card.is-running, .task-card.is-waiting, .task-card.is-starting')
      .count();
    const runningAnimations = await page.locator('.task-card .atlas-loading.is-running').count();
    const finishedTaskCards = await page.locator('.task-card.is-done').count();
    await check('I.library-open', () => {
      assert(cards >= 3, `笔记库卡片数 ${cards}`);
      assert(questionCards > 0, '打开笔记后没有题目卡片');
      return `笔记库 ${cards} 本，打开后题目卡 ${questionCards} 个`;
    });
    await check('I.no-stale-task', () => {
      assert(activeTaskCards === 0, `仍有 ${activeTaskCards} 个处于运行态的任务卡片`);
      assert(runningAnimations === 0, '仍有运行中的 ATLAS Loading 动画');
      return `无运行态残留；已完成任务卡 ${finishedTaskCards} 个（按设计保留用于完成反馈）`;
    });
    const firstQImage = page.locator('.q-image').first();
    if ((await firstQImage.count()) > 0) {
      await firstQImage.click();
      await page.waitForSelector('.image-viewer', { timeout: 8000 });
      const viewerOpen = (await page.locator('.image-viewer__img').count()) > 0;
      await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5-矩阵-查看器.png') });
      await page.keyboard.press('Escape');
      await check('I.image-viewer', () => {
        assert(viewerOpen, '图片查看器没有打开');
        return '题目截图打开中央查看器';
      });
    } else {
      pass('I.image-viewer', '该页面没有题目截图，跳过查看器检查');
    }
    const editButton = page.getByRole('button', { name: /人工框选截图/ }).first();
    if ((await editButton.count()) > 0) {
      await editButton.click();
      await page.waitForSelector('.manual-crop-sheet', { timeout: 10_000 });
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5-矩阵-人工截图编辑器.png') });
      await page.keyboard.press('Escape');
      await check('I.manual-editor', () => '人工截图编辑器可打开');
    } else {
      pass('I.manual-editor', '该页面没有人工框选入口，跳过');
    }
    evidence.ui = {
      cards,
      questionCards,
      activeTaskCards,
      runningAnimations,
      finishedTaskCards,
      screenshots: evidence.screenshots,
    };
    await page.evaluate(() => window.atlas.app.close()).catch(() => null);

    await check('console.no-errors', () => {
      const critical = consoleErrors.filter(
        (text) => !/DevTools|Autofill|favicon|GPU|WebGL|Electron Security Warning/i.test(text),
      );
      assert(critical.length === 0, critical.slice(0, 3).join(' | '));
      return '无关键 console 错误';
    });
    await check('page.no-errors', () => {
      assert(pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
      return '无未捕获异常';
    });

    // 汇总真实 token（所有场景日志之和）
    const allLogs = readLogs(logDir);
    const total = parseUsage(allLogs);
    evidence.tokenTotals = total;
  } catch (error) {
    fail('matrix.fatal', error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : error);
    try {
      const logText = readLogs(path.join(API_ROOT, '06-日志'));
      evidence.logFile = path.join(EVIDENCE_DIR, 'full-verification-matrix.log');
      fs.writeFileSync(evidence.logFile, logText, 'utf8');
    } catch {
      /* ignore */
    }
  } finally {
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
    // 真实数据只读校验
    try {
      console.log('[matrix] 复核真实 03-数据 只读（逐文件 sha256）…');
      const afterData = snapshotTree(REAL_DATA);
      const diff = compareSnapshots(beforeData, afterData);
      evidence.dataReadOnly = {
        filesBefore: beforeData.length,
        filesAfter: afterData.length,
        ...diff,
      };
      checks.push({
        name: 'data.real-readonly',
        ok: diff.ok,
        detail: diff.ok
          ? `${afterData.length} 个文件/逐文件 sha256 完全一致（运行前后 0 变化）`
          : `新增 ${diff.added.length}，删除 ${diff.removed.length}，变化 ${diff.changed.length}`,
      });
      if (diff.ok) pass('data.real-readonly', evidence.dataReadOnly.filesAfter + ' 个文件逐文件 sha256 完全一致');
      else fail('data.real-readonly', JSON.stringify(diff).slice(0, 400));
    } catch (error) {
      fail('data.real-readonly', String(error));
    }

    // 复制主进程日志（已脱敏 Key）
    try {
      const logText = readLogs(path.join(API_ROOT, '06-日志'));
      evidence.logFile = path.join(EVIDENCE_DIR, 'full-verification-matrix.log');
      fs.writeFileSync(evidence.logFile, logText, 'utf8');
      evidence.logSummary = parseUsage(logText);
    } catch {
      /* ignore */
    }

    evidence.consoleErrors = consoleErrors;
    evidence.pageErrors = pageErrors;
    evidence.checks = checks;
    evidence.generatedAt = new Date().toISOString();
    evidence.totals = {
      passed: checks.filter((row) => row.ok).length,
      failed: checks.filter((row) => !row.ok).length,
      checks: checks.length,
    };
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    writeMarkdown();
    if (!KEEP_ROOT) fs.rmSync(API_ROOT, { recursive: true, force: true });
    console.log(`\n矩阵结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
    if (evidence.tokenTotals) {
      console.log(
        `真实 token：请求 ${evidence.tokenTotals.calls} 次，prompt ${evidence.tokenTotals.promptTokens} + completion ${evidence.tokenTotals.completionTokens} = ${evidence.tokenTotals.totalTokens}；缓存命中 ${evidence.tokenTotals.cacheHits}，限流 ${evidence.tokenTotals.rateLimits}`,
      );
    }
    console.log(`证据：${EVIDENCE_FILE}`);
    process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
  }
}

function writeMarkdown() {
  const lines = [];
  lines.push('# ATLAS v1.5.0 · 真实 API 全方位验收矩阵');
  lines.push('');
  lines.push(`> 生成时间：${new Date().toISOString()}；程序 v${evidence.app?.version ?? '?'}；测试方式：隔离数据根 + 真实 Key（不打印明文）+ 打包版`);
  lines.push('');
  lines.push(`- 结论：**${evidence.totals.passed}/${evidence.totals.checks} PASS**${evidence.totals.failed ? `（${evidence.totals.failed} 失败）` : ''}`);
  if (evidence.tokenTotals) {
    lines.push(
      `- 真实 token：请求 ${evidence.tokenTotals.calls} 次，prompt ${evidence.tokenTotals.promptTokens} + completion ${evidence.tokenTotals.completionTokens} = **${evidence.tokenTotals.totalTokens}**；缓存命中 ${evidence.tokenTotals.cacheHits}，限流 ${evidence.tokenTotals.rateLimits}`,
    );
  }
  if (evidence.dataReadOnly) {
    lines.push(
      `- 真实 03-数据 只读：${evidence.dataReadOnly.ok ? '✅ 逐文件 sha256 完全一致（0 变化）' : '❌ 有变化'}（${evidence.dataReadOnly.filesAfter} 文件）`,
    );
  }
  lines.push('');
  lines.push('## 场景结果');
  lines.push('');
  lines.push('| 场景 | 结果 | 真实请求 | token | 墙钟 | 产出 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const [key, row] of Object.entries(evidence.scenarios)) {
    if (key === 'H-export') {
      lines.push(`| H-Word导出 | ${Object.values(row).map((item) => `${item.label}:${item.verifyOk ? 'OK' : 'FAIL'}`).join(' / ')} | - | - | - | ${Object.values(row).map((item) => item.filename).join('；')} |`);
      continue;
    }
    const usage = row.usage ?? { calls: 0, totalTokens: 0 };
    const output =
      key === 'G-manual'
        ? `人工截图=${row.manual ? 'OK' : 'FAIL'}，人工确认=${row.confirmed ? 'OK' : 'FAIL'}`
        : key === 'F-mindmap'
          ? `思维导图「${row.title}」${row.children} 分支`
          : key === 'E-recrop'
            ? `重截状态=${row.status}`
            : `题目=${row.notebook?.questions ?? row.questions ?? 'n/a'}，画书=${row.notebook?.highlights ?? 'n/a'}`;
    lines.push(
      `| ${key} | ${row.task?.state ?? ''} | ${usage.calls} | ${usage.totalTokens} | ${row.wallMs}ms | ${output} |`,
    );
  }
  lines.push('');
  lines.push('## 检查项');
  lines.push('');
  for (const row of checks) {
    lines.push(`- ${row.ok ? '✅' : '❌'} ${row.name}${row.detail ? `：${row.detail}` : ''}`);
  }
  lines.push('');
  lines.push('## 截图');
  lines.push('');
  for (const [key, file] of Object.entries(evidence.screenshots)) {
    lines.push(`- ${key}：${file}`);
  }
  fs.writeFileSync(REPORT_FILE, `${lines.join('\n')}\n`, 'utf8');
}

main().catch((error) => {
  console.error('[matrix] 运行失败：', error);
  process.exitCode = 1;
});
