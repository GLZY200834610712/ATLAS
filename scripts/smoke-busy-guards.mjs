#!/usr/bin/env node
/**
 * ATLAS v1.5.2 · 识别进行中“禁止修改/重新识别”的提示与解锁验证（真实 API，小样本）
 *
 * 复现用户场景：任务还在识别时画框/重新识别 → 旧提示只有“这个笔记正在处理中”，
 * 用户误以为已经处理完。验证修复：
 *  - 所有相关 IPC 的报错都带真实进度（已完成 x/y 张、当前图片、阶段、下一步建议）；
 *  - 原图页「框选」编辑器顶部出现统一提示横幅，保存按钮禁用；
 *  - 任务取消/完成后，这些操作立即恢复可用。
 *
 * 为控制 token，只导入 2 张真实笔记页，检查完立即取消任务。
 * 证据：09-技术文档/验收v1.5/busy-guard-evidence.json + 08-示例/预览/v1.5.2-识别中禁止修改.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_ROOT = path.join(ROOT, '.v15-busy-root');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const SOURCE_ELECTRON = 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const REAL_SETTINGS = 'E:\\ATLAS\\05-配置\\settings.json';
const NOTES_NOTEBOOK = 'E:\\ATLAS\\03-数据\\notebooks\\d4f99d42-db83-40a9-9df5-17d109d25d71';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_FILE = 'E:\\ATLAS\\09-技术文档\\验收v1.5\\busy-guard-evidence.json';

function prepareRoot() {
  fs.rmSync(UI_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(UI_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(UI_ROOT, '.inputs'), { recursive: true });
  fs.copyFileSync(REAL_SETTINGS, path.join(UI_ROOT, '05-配置', 'settings.json'));
  const notebook = JSON.parse(fs.readFileSync(path.join(NOTES_NOTEBOOK, 'notebook.json'), 'utf8'));
  const files = notebook.sourceImages.slice(0, 2).map((image, index) => {
    const source = path.join('E:\\ATLAS', image.originalRelPath || image.relPath);
    const target = path.join(UI_ROOT, '.inputs', `busy-${index + 1}.jpg`);
    fs.copyFileSync(source, target);
    return target;
  });
  return files;
}

const checks = [];
const evidence = { generatedAt: null, checks, errors: {}, screenshots: {}, usage: null };
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function record(name, ok, detail) {
  checks.push({ name, ok, detail: String(detail) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

function readLogs(dir) {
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

let app = null;
try {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  const files = prepareRoot();
  const env = { ...process.env, ATLAS_HOME: UI_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;
  const packaged = process.env.ATLAS_SMOKE_EXE === APP_EXE && fs.existsSync(APP_EXE);
  const electronPath = packaged ? APP_EXE : SOURCE_ELECTRON;
  app = await electron.launch({
    executablePath: electronPath,
    args: packaged ? [] : [ROOT],
    cwd: packaged ? path.dirname(electronPath) : ROOT,
    env,
    timeout: 120_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  const settings = await page.evaluate(() => window.atlas.settings.get());
  assert(settings.hasApiKey === true, '真实 API Key 未解密');
  evidence.app = await page.evaluate(() => window.atlas.app.info());

  const created = await page.evaluate(async (filePaths) => {
    const notebook = await window.atlas.notebooks.create({
      name: '矩阵-识别中保护 · 真实笔记',
      subject: 'other',
      kind: 'notes',
      bookName: '管理学（真实数据）',
      analysisNote: '验证识别进行中的操作保护与进度提示。',
    });
    const added = await window.atlas.images.add(notebook.id, filePaths);
    return { notebookId: notebook.id, imageIds: added.images.map((image) => image.id) };
  }, files);
  evidence.notebookId = created.notebookId;
  evidence.imageIds = created.imageIds;

  const job = await page.evaluate(
    ({ notebookId }) =>
      window.atlas.jobs.analyze(notebookId, {
        generateMindmap: false,
        includeNotes: true,
        clientTaskId: `busy-${Date.now()}`,
      }),
    { notebookId: created.notebookId },
  );
  evidence.jobId = job.jobId;

  // 等任务进入“有图片在飞”的状态
  let task = null;
  for (let index = 0; index < 80; index += 1) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    task = (list.tasks ?? []).find((row) => row.jobId === job.jobId) ?? null;
    if (task && ['running', 'waiting'].includes(task.state) && (task.activeImageIds?.length ?? 0) > 0) break;
    await page.waitForTimeout(250);
  }
  evidence.taskWhileBusy = task ? { state: task.state, done: task.done, total: task.total, activeImageIds: task.activeImageIds } : null;
  record(
    'task.is-running',
    Boolean(task && ['running', 'waiting'].includes(task.state)),
    task ? `state=${task.state}，${task.done}/${task.total}，当前 ${task.activeImageIds?.length ?? 0} 张在飞` : '任务未运行',
  );

  // IPC 层：所有会改数据的操作都必须带进度提示拒绝
  const probes = await page.evaluate(
    async ({ notebookId, imageId }) => {
      const run = async (label, fn) => {
        try {
          await fn();
          return { label, ok: false, message: '没有报错（预期被拒绝）' };
        } catch (error) {
          return { label, ok: true, message: error instanceof Error ? error.message : String(error) };
        }
      };
      return [
        await run('analyzeImage', () =>
          window.atlas.jobs.analyzeImage(notebookId, imageId),
        ),
        await run('setRegions', () =>
          window.atlas.images.setRegions(notebookId, imageId, [
            { id: 'r1', x: 0.1, y: 0.1, w: 0.5, h: 0.3, createdAt: Date.now() },
          ]),
        ),
        await run('rotate', () => window.atlas.images.rotate(notebookId, imageId, 90)),
        await run('manualCrop', () =>
          window.atlas.questions.manualCrop(notebookId, {
            questionId: 'no-such-question',
            imageId,
            regions: [{ id: 'r1', x: 0.1, y: 0.1, w: 0.5, h: 0.3 }],
            layout: 'combined',
          }),
        ),
        await run('confirmScreenshot', () =>
          window.atlas.questions.confirmScreenshot(notebookId, 'no-such-question'),
        ),
      ];
    },
    { notebookId: created.notebookId, imageId: created.imageIds[0] },
  );
  evidence.probes = probes;
  for (const probe of probes) {
    record(
      `busy.${probe.label}`,
      probe.ok && /仍在识别中：已完成 \d+\/\d+ 张/.test(probe.message) && /请等任务完成/.test(probe.message),
      probe.message,
    );
  }

  // UI：打开原图页 → 框选编辑器 → 统一提示横幅 + 保存禁用
  await page.reload();
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card', { hasText: '矩阵-识别中保护' }).first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  await page.getByRole('button', { name: /^原图/ }).first().click();
  await page.waitForSelector('.thumb-card', { timeout: 20_000 });
  await page.locator('.thumb-card__bar .icon-btn').first().click();
  const editorOpened = await page
    .waitForSelector('.region-canvas', { timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  record('ui.region-editor-open', editorOpened, `框选编辑器打开=${editorOpened}`);
  if (editorOpened) {
    const bannerText = await page.locator('.busy-guard-banner').first().innerText().catch(() => '');
    const saveDisabled = await page
      .getByRole('button', { name: /保存标注/ })
      .first()
      .isDisabled()
      .catch(() => false);
    evidence.uiBanner = bannerText;
    record(
      'ui.busy-banner',
      /仍在识别中：已完成 \d+\/\d+ 张/.test(bannerText.replace(/\s+/g, ' ')),
      bannerText.replace(/\s+/g, ' ').slice(0, 200),
    );
    record('ui.save-disabled', saveDisabled, `保存标注按钮禁用=${saveDisabled}`);
    evidence.screenshots.busy = path.join(PREVIEW_DIR, 'v1.5.2-识别中禁止修改.png');
    await page.screenshot({ path: evidence.screenshots.busy });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    if ((await page.locator('.region-canvas').count()) > 0) {
      await page.mouse.click(6, 6);
      await page.waitForTimeout(300);
    }
  }

  // 取消任务 → 解锁
  await page.evaluate(({ jobId }) => window.atlas.jobs.cancel(jobId), { jobId: job.jobId });
  let after = null;
  for (let index = 0; index < 120; index += 1) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    after = (list.tasks ?? []).find((row) => row.jobId === job.jobId) ?? null;
    if (after && ['done', 'error', 'cancelled'].includes(after.state)) break;
    await page.waitForTimeout(500);
  }
  evidence.taskAfterCancel = after ? { state: after.state, done: after.done, total: after.total } : null;
  record('task.cancelled', after?.state === 'cancelled', `取消后状态=${after?.state}`);

  const unlocked = await page.evaluate(
    async ({ notebookId, imageId }) => {
      try {
        const notebook = await window.atlas.images.setRegions(notebookId, imageId, [
          { id: 'r-unlock', x: 0.1, y: 0.1, w: 0.5, h: 0.3, createdAt: Date.now() },
        ]);
        const image = notebook.sourceImages.find((row) => row.id === imageId);
        return { ok: true, regions: image?.regions?.length ?? 0 };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
    { notebookId: created.notebookId, imageId: created.imageIds[0] },
  );
  evidence.unlocked = unlocked;
  record('busy.unlocked-after-cancel', unlocked.ok === true && unlocked.regions === 1, JSON.stringify(unlocked));

  evidence.usage = parseUsage(readLogs(path.join(UI_ROOT, '06-日志')));
} catch (error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  record('fatal', false, message);
  evidence.errors.fatal = message;
} finally {
  try {
    await app?.close();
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
  fs.rmSync(UI_ROOT, { recursive: true, force: true });
  console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
  if (evidence.usage) {
    console.log(`真实 token：${evidence.usage.calls} 次请求，prompt ${evidence.usage.promptTokens} + completion ${evidence.usage.completionTokens} = ${evidence.usage.totalTokens}`);
  }
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
}
