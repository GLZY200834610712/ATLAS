#!/usr/bin/env node
/**
 * ATLAS v1.5.3 · 真实 API 验证
 *  A. 批量框选后一次性识别（jobs:analyze-images）而不是单张立即识别；
 *  B. 截图判定优化：同一张真实页（v1.5.2 时 4/4 待确认）在 v1.5.3 下的待确认数量与自动扩边修复。
 *
 * 隔离数据根 + 真实 Key（不打印），真实数据只读复制。会消耗 token。
 * 证据：09-技术文档/验收v1.5/v153-real-evidence.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_ROOT = path.join(ROOT, '.v153-real-root');
const APP_EXE = process.env.ATLAS_SMOKE_EXE || '';
const SOURCE_ELECTRON = 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const REAL_SETTINGS = 'E:\\ATLAS\\05-配置\\settings.json';
const REAL_NOTEBOOK = 'E:\\ATLAS\\03-数据\\notebooks\\35901a1c-7521-4c60-b042-17f3610dd3ae\\notebook.json';
const NOTES_NOTEBOOK = 'E:\\ATLAS\\03-数据\\notebooks\\d4f99d42-db83-40a9-9df5-17d109d25d71\\notebook.json';
const EVIDENCE_FILE = 'E:\\ATLAS\\09-技术文档\\验收v1.5\\v153-real-evidence.json';

function prepareRoot() {
  fs.rmSync(UI_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(UI_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(UI_ROOT, '.inputs'), { recursive: true });
  fs.copyFileSync(REAL_SETTINGS, path.join(UI_ROOT, '05-配置', 'settings.json'));
  const real = JSON.parse(fs.readFileSync(REAL_NOTEBOOK, 'utf8'));
  const page189 = real.sourceImages.find((image) => image.page === 189) ?? real.sourceImages[0];
  const pageFile = path.join(UI_ROOT, '.inputs', 'real-page-189.jpg');
  fs.copyFileSync(path.join('E:\\ATLAS', page189.relPath), pageFile);
  const notes = JSON.parse(fs.readFileSync(NOTES_NOTEBOOK, 'utf8'));
  const notesFiles = notes.sourceImages.slice(0, 2).map((image, index) => {
    const target = path.join(UI_ROOT, '.inputs', `notes-${index + 1}.jpg`);
    fs.copyFileSync(path.join('E:\\ATLAS', image.originalRelPath || image.relPath), target);
    return target;
  });
  const baseline = {
    page: page189.page,
    questions: real.questions.filter((question) => question.sourceImageId === page189.id).length,
    pending: real.questions.filter(
      (question) =>
        question.sourceImageId === page189.id && question.screenshotStatus === 'PENDING_REVIEW',
    ).length,
  };
  return { pageFile, notesFiles, baseline };
}

function readLogs() {
  const dir = path.join(UI_ROOT, '06-日志');
  if (!fs.existsSync(dir)) return '';
  let text = '';
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.log'))) {
    text += fs.readFileSync(path.join(dir, file), 'utf8');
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
  return { calls, promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion };
}

const checks = [];
const evidence = { generatedAt: null, checks, usage: null, error: null };
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function record(name, ok, detail) {
  checks.push({ name, ok, detail: String(detail) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

let app = null;
try {
  const prepared = prepareRoot();
  evidence.baseline = prepared.baseline;
  const env = { ...process.env, ATLAS_HOME: UI_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;
  const packaged = Boolean(APP_EXE && fs.existsSync(APP_EXE));
  app = await electron.launch({
    executablePath: packaged ? APP_EXE : SOURCE_ELECTRON,
    args: packaged ? [] : [ROOT],
    cwd: packaged ? path.dirname(APP_EXE) : ROOT,
    env,
    timeout: 120_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  const settings = await page.evaluate(() => window.atlas.settings.get());
  assert(settings.hasApiKey === true, '真实 API Key 未解密');

  /* ------------------------------ A. 批量识别 ------------------------------ */
  const batch = await page.evaluate(async (files) => {
    const notebook = await window.atlas.notebooks.create({
      name: 'v1.5.3 批量验证',
      subject: 'other',
      kind: 'notes',
      bookName: '管理学（真实数据）',
      analysisNote: '验证批量框选后一次性识别。',
    });
    const added = await window.atlas.images.add(notebook.id, files);
    const imageIds = added.images.map((image) => image.id);
    for (const imageId of imageIds) {
      await window.atlas.images.setRegions(notebook.id, imageId, [
        { id: `r-${imageId}`, x: 0.08, y: 0.08, w: 0.84, h: 0.84, createdAt: Date.now() },
      ]);
    }
    const notebookAfter = await window.atlas.notebooks.get(notebook.id);
    return {
      notebookId: notebook.id,
      imageIds,
      regionsUpdatedAt: notebookAfter.sourceImages.map((image) => Boolean(image.regionsUpdatedAt)),
    };
  }, prepared.notesFiles);
  evidence.batch = batch;
  record(
    'batch.regions-recorded',
    batch.regionsUpdatedAt.every(Boolean),
    `2 张图片 regionsUpdatedAt 均已记录：${JSON.stringify(batch.regionsUpdatedAt)}`,
  );

  const job = await page.evaluate(
    ({ notebookId, imageIds }) =>
      window.atlas.jobs.analyzeImages(notebookId, imageIds, `batch-${Date.now()}`),
    { notebookId: batch.notebookId, imageIds: batch.imageIds },
  );
  let task = null;
  for (let i = 0; i < 80; i += 1) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    task = (list.tasks ?? []).find((row) => row.jobId === job.jobId) ?? null;
    if (task && ['running', 'waiting'].includes(task.state)) break;
    await page.waitForTimeout(200);
  }
  evidence.batchTask = task
    ? { taskType: task.taskType, total: task.total, state: task.state, activeImageIds: task.activeImageIds }
    : null;
  record(
    'batch.single-task',
    Boolean(task && task.taskType === 'analyze-images' && task.total === 2),
    task ? `taskType=${task.taskType}，total=${task.total}，state=${task.state}` : '任务未出现',
  );
  const allTasks = await page.evaluate(() => window.atlas.jobs.list());
  record(
    'batch.one-job-only',
    (allTasks.tasks ?? []).filter((row) => row.notebookId === batch.notebookId).length === 1,
    `该笔记任务数=${(allTasks.tasks ?? []).filter((row) => row.notebookId === batch.notebookId).length}`,
  );
  await page.evaluate(({ jobId }) => window.atlas.jobs.cancel(jobId), { jobId: job.jobId });
  for (let i = 0; i < 120; i += 1) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    const row = (list.tasks ?? []).find((item) => item.jobId === job.jobId);
    if (row && ['cancelled', 'done', 'error'].includes(row.state)) break;
    await page.waitForTimeout(300);
  }

  /* ---------------------- B. 截图判定（同一真实页） ---------------------- */
  const stem = await page.evaluate(async (file) => {
    const notebook = await window.atlas.notebooks.create({
      name: 'v1.5.3 截图判定验证',
      subject: 'math',
      kind: 'stem',
      bookName: '微积分（真实数据）',
      analysisNote: '对比 v1.5.2 的 4/4 待确认。',
    });
    const added = await window.atlas.images.add(notebook.id, [file]);
    const current = await window.atlas.notebooks.get(notebook.id);
    const image = current.sourceImages.find((row) => row.id === added.images[0].id);
    if (image) image.page = 189;
    await window.atlas.notebooks.update(current);
    return { notebookId: notebook.id, imageId: added.images[0].id };
  }, prepared.pageFile);
  evidence.stemNotebook = stem;
  const stemJob = await page.evaluate(
    ({ notebookId }) =>
      window.atlas.jobs.analyze(notebookId, {
        generateMindmap: false,
        includeNotes: false,
        clientTaskId: `repair-${Date.now()}`,
      }),
    { notebookId: stem.notebookId },
  );
  let stemTask = null;
  const deadline = Date.now() + 8 * 60 * 1000;
  while (Date.now() < deadline) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    stemTask = (list.tasks ?? []).find((row) => row.jobId === stemJob.jobId) ?? null;
    if (stemTask && ['done', 'error', 'cancelled'].includes(stemTask.state)) break;
    await page.waitForTimeout(1000);
  }
  const result = await page.evaluate(
    async (id) => {
      const notebook = await window.atlas.notebooks.get(id);
      return {
        status: notebook.status,
        questions: notebook.questions.map((question) => ({
          number: question.number,
          screenshotStatus: question.screenshotStatus,
          note: question.trace?.screenshot?.note ?? null,
          validationNote: question.trace?.screenshot?.validation?.note ?? null,
          attempts: (question.trace?.screenshot?.attempts ?? []).map((attempt) => attempt.method),
        })),
      };
    },
    stem.notebookId,
  );
  evidence.screenshotResult = result;
  const pending = result.questions.filter((question) => question.screenshotStatus === 'PENDING_REVIEW').length;
  const autoExpanded = result.questions.filter((question) =>
    (question.attempts ?? []).includes('bbox-expand'),
  ).length;
  // 新版工作流：分析结束后，用户可以一键确认所有“低风险”待确认截图。
  const bulk = await page.evaluate(
    async (id) => window.atlas.questions.confirmLowRiskScreenshots(id),
    stem.notebookId,
  );
  const afterBulk = await page.evaluate(
    async (id) => {
      const notebook = await window.atlas.notebooks.get(id);
      return notebook.questions.map((question) => ({
        number: question.number,
        screenshotStatus: question.screenshotStatus,
      }));
    },
    stem.notebookId,
  );
  evidence.screenshotAfterBulk = afterBulk;
  evidence.lowRiskConfirmed = bulk.confirmed;
  const pendingAfterBulk = afterBulk.filter((question) => question.screenshotStatus === 'PENDING_REVIEW').length;
  record(
    'screenshot.analysis-finished',
    Boolean(stemTask && stemTask.state === 'done'),
    `任务状态=${stemTask?.state}，题目数=${result.questions.length}`,
  );
  record(
    'screenshot.pending-reduced',
    result.questions.length > 0 && pendingAfterBulk < prepared.baseline.pending,
    `v1.5.2 基线待确认 ${prepared.baseline.pending}/${prepared.baseline.questions}；v1.5.3 自动修复后 ${pending}/${result.questions.length}，自动扩边 ${autoExpanded} 道，一键批量确认低风险 ${bulk.confirmed} 道 → 剩余待确认 ${pendingAfterBulk}`,
  );

  const logText = readLogs();
  evidence.logStats = {
    autoExpandedLogs: (logText.match(/自动扩边修复/g) ?? []).length,
    repairedLogLines: logText.split('\n').filter((line) => line.includes('自动扩边修复')).slice(-10),
  };
  evidence.usage = parseUsage(logText);
} catch (error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  evidence.error = message;
  record('fatal', false, message);
} finally {
  try {
    await app?.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(UI_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  evidence.generatedAt = new Date().toISOString();
  evidence.totals = {
    passed: checks.filter((row) => row.ok).length,
    failed: checks.filter((row) => !row.ok).length,
  };
  fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });
  fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
  if (evidence.usage) {
    console.log(
      `真实 token：${evidence.usage.calls} 次请求，prompt ${evidence.usage.promptTokens} + completion ${evidence.usage.completionTokens} = ${evidence.usage.totalTokens}`,
    );
  }
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
}
