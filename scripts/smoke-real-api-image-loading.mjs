#!/usr/bin/env node
/**
 * ATLAS v1.5.1 · 真实 API 验证“正在识别的图片缩略图显示加载图标”
 *
 * 场景：
 *  1. 真实配置 + 隔离数据根；导入用户真实笔记中的 2 张图片（管理学，只读复制）；
 *  2. 打开笔记本「原图」页，启动真实识别；
 *  3. 轮询任务状态 activeImageIds 与界面 `.thumb-card.is-recognizing`：
 *     - 正在识别的缩略图必须出现加载图标/“识别中”标签；
 *     - 并发时多张同时显示；
 *     - 「原图」页签出现小 spinner；
 *     - 任务结束后加载状态全部消失；
 *  4. 截图为证，统计 token 消耗。
 *
 * 证据：09-技术文档/验收v1.5/image-loading-indicator-evidence.json + 08-示例/预览/v1.5-真实API-原图加载图标.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOADING_ROOT = path.join(ROOT, '.v15-loading-root');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const REAL_SETTINGS = 'E:\\ATLAS\\05-配置\\settings.json';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'image-loading-indicator-evidence.json');
const NOTES_NOTEBOOK = 'E:\\ATLAS\\03-数据\\notebooks\\d4f99d42-db83-40a9-9df5-17d109d25d71';

function prepareRoot() {
  fs.rmSync(LOADING_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(LOADING_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(LOADING_ROOT, '.inputs'), { recursive: true });
  fs.copyFileSync(REAL_SETTINGS, path.join(LOADING_ROOT, '05-配置', 'settings.json'));
  const notebook = JSON.parse(fs.readFileSync(path.join(NOTES_NOTEBOOK, 'notebook.json'), 'utf8'));
  const images = notebook.sourceImages.slice(0, 2);
  if (images.length < 2) throw new Error('真实数据不足 2 张图片');
  const files = images.map((image, index) => {
    const source = path.join('E:\\ATLAS', image.originalRelPath || image.relPath);
    const target = path.join(LOADING_ROOT, '.inputs', `notes-${index + 1}.jpg`);
    fs.copyFileSync(source, target);
    return { file: target, width: image.width, height: image.height };
  });
  return { files, notebookName: notebook.name };
}

function readLogs(dir) {
  if (!fs.existsSync(dir)) return '';
  let text = '';
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.log')).sort()) {
    text += fs.readFileSync(path.join(dir, name), 'utf8');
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
  return { calls, promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion, cacheHits: (text.match(/LLM 缓存命中：/g) ?? []).length };
}

const checks = [];
const evidence = { generatedAt: null, timeline: [], screenshots: {}, usage: null, checks, totals: null };
function record(name, ok, detail) {
  checks.push({ name, ok, detail: String(detail) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const { files } = prepareRoot();
  const env = { ...process.env, ATLAS_HOME: LOADING_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;

  let app = null;
  let page = null;
  try {
    app = await electron.launch({ executablePath: APP_EXE, args: [], cwd: path.dirname(APP_EXE), env, timeout: 120_000 });
    page = await app.firstWindow({ timeout: 60_000 });
    await page.waitForSelector('.app', { timeout: 30_000 });
    await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });

    const settings = await page.evaluate(() => window.atlas.settings.get());
    assert(settings.hasApiKey === true, '真实 API Key 未解密');

    const created = await page.evaluate(async (filePaths) => {
      const notebook = await window.atlas.notebooks.create({
        name: '矩阵-加载图标 · 真实笔记页',
        subject: 'other',
        kind: 'notes',
        bookName: '管理学（真实数据）',
        analysisNote: '验证原图页正在识别的图片显示加载图标。',
      });
      const added = await window.atlas.images.add(notebook.id, filePaths);
      return { notebookId: notebook.id, imageIds: added.images.map((image) => image.id) };
    }, files.map((row) => row.file));
    console.log(`[loading] notebook=${created.notebookId} images=${created.imageIds.join(',')}`);

    // 打开笔记本 → 原图页
    await page.reload();
    await page.waitForSelector('.app', { timeout: 30_000 });
    await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
    await page.waitForSelector('.notebook-card', { timeout: 20_000 });
    const card = page.locator('.notebook-card', { hasText: '矩阵-加载图标' }).first();
    assert((await card.count()) > 0, '笔记库中找不到测试笔记本');
    await card.click();
    await page.waitForSelector('.notebook-page', { timeout: 20_000 });
    await page.getByRole('button', { name: /^原图/ }).first().click();
    await page.waitForSelector('.thumb-card', { timeout: 20_000 });
    await page.waitForTimeout(500);
    const initialThumbs = await page.locator('.thumb-card').count();
    record('ui.thumbs-ready', initialThumbs >= 2, `原图页缩略图 ${initialThumbs} 张`);

    // 启动真实识别
    const job = await page.evaluate(
      ({ notebookId }) =>
        window.atlas.jobs.analyze(notebookId, {
          generateMindmap: false,
          includeNotes: true,
          clientTaskId: `loading-${Date.now()}`,
        }),
      { notebookId: created.notebookId },
    );

    const observedActiveIds = new Set();
    let maxActiveIds = 0;
    let maxDomBusy = 0;
    let sawTabSpinner = false;
    let screenshotTaken = false;
    const started = Date.now();
    let lastTask = null;
    const deadline = started + 8 * 60 * 1000;
    while (Date.now() < deadline) {
      const list = await page.evaluate(() => window.atlas.jobs.list());
      const task = (list.tasks ?? []).find((row) => row.jobId === job.jobId) ?? null;
      lastTask = task;
      const activeIds = task?.activeImageIds ?? [];
      for (const id of activeIds) observedActiveIds.add(id);
      maxActiveIds = Math.max(maxActiveIds, activeIds.length);
      const domBusy = await page.locator('.thumb-card.is-recognizing').count();
      const busyLabels = await page.locator('.thumb-card__busy-label').allInnerTexts();
      const tabSpinner = await page.locator('.tab-mini-spinner').count();
      maxDomBusy = Math.max(maxDomBusy, domBusy);
      if (tabSpinner > 0) sawTabSpinner = true;
      evidence.timeline.push({
        at: Date.now() - started,
        state: task?.state,
        stage: task?.stage,
        activeImageIds: activeIds,
        domBusy,
        busyLabels,
        tabSpinner,
      });
      if (!screenshotTaken && domBusy > 0) {
        screenshotTaken = true;
        evidence.screenshots.loading = path.join(PREVIEW_DIR, 'v1.5-真实API-原图加载图标.png');
        await page.screenshot({ path: evidence.screenshots.loading });
        console.log(`[loading] 已抓取加载中截图：domBusy=${domBusy} active=${JSON.stringify(activeIds)}`);
      }
      if (task && ['done', 'error', 'cancelled'].includes(task.state)) break;
      await page.waitForTimeout(250);
    }

    record(
      'task.finished',
      Boolean(lastTask && ['done', 'error', 'cancelled'].includes(lastTask.state)),
      `状态=${lastTask?.state ?? 'unknown'}：${lastTask?.error ?? ''}`,
    );
    record(
      'thumbnail.busy-visible',
      maxDomBusy > 0 && screenshotTaken,
      `界面显示加载图标的缩略图最高 ${maxDomBusy} 张，标签示例=${JSON.stringify(evidence.timeline.find((row) => row.domBusy > 0)?.busyLabels ?? [])}`,
    );
    record(
      'activeImageIds.reported',
      maxActiveIds > 0,
      `任务状态 activeImageIds 峰值=${maxActiveIds}，累计观察到 ${observedActiveIds.size} 张图片`,
    );
    record(
      'activeImageIds.concurrent',
      maxActiveIds >= 2 || observedActiveIds.size >= Math.min(2, created.imageIds.length),
      `并发/累计活跃图片=${maxActiveIds}/${observedActiveIds.size}（本次导入 ${created.imageIds.length} 张）`,
    );
    record('tab.spinner', sawTabSpinner, `「原图」页签 spinner 出现=${sawTabSpinner}`);
    // 等待完成后的 DOM 刷新
    await page.waitForTimeout(2000);
    const finalBusy = await page.locator('.thumb-card.is-recognizing').count();
    const finalLabels = await page.locator('.thumb-card__busy-label').count();
    const finalTask = await page.evaluate(() => window.atlas.jobs.list());
    const finalTaskRow = (finalTask.tasks ?? []).find((row) => row.jobId === job.jobId);
    record('thumbnail.busy-cleared', finalBusy === 0 && finalLabels === 0, `完成后加载状态：卡片=${finalBusy}，标签=${finalLabels}`);
    record(
      'task.activeImageIds-cleared',
      (finalTaskRow?.activeImageIds?.length ?? 0) === 0,
      `任务完成后 activeImageIds=${JSON.stringify(finalTaskRow?.activeImageIds ?? null)}`,
    );
    evidence.screenshots.done = path.join(PREVIEW_DIR, 'v1.5-真实API-原图加载完成.png');
    await page.screenshot({ path: evidence.screenshots.done });

    const logText = readLogs(path.join(LOADING_ROOT, '06-日志'));
    evidence.usage = parseUsage(logText);
    evidence.taskStats = logText.split('\n').filter((line) => line.includes('任务统计')).slice(-2);
    evidence.task = finalTaskRow ?? null;
  } catch (error) {
    record('fatal', false, error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : error);
    try {
      evidence.log = readLogs(path.join(LOADING_ROOT, '06-日志'));
    } catch {
      /* ignore */
    }
  } finally {
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
    evidence.generatedAt = new Date().toISOString();
    evidence.checks = checks;
    evidence.totals = {
      passed: checks.filter((row) => row.ok).length,
      failed: checks.filter((row) => !row.ok).length,
    };
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    fs.rmSync(LOADING_ROOT, { recursive: true, force: true });
    console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
    if (evidence.usage) {
      console.log(`真实 token：请求 ${evidence.usage.calls} 次，prompt ${evidence.usage.promptTokens} + completion ${evidence.usage.completionTokens} = ${evidence.usage.totalTokens}；缓存命中 ${evidence.usage.cacheHits}`);
    }
    console.log(`证据：${EVIDENCE_FILE}`);
    process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
  }
}

main().catch((error) => {
  console.error('[loading] 运行失败：', error);
  process.exitCode = 1;
});
