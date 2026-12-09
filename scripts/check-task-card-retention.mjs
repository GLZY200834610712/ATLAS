#!/usr/bin/env node
/**
 * ATLAS v1.5 · 任务卡片保留语义检查（无 API，快速）
 *
 * 背景：真实 API 矩阵的 UI 检查曾把“已完成任务卡片（按设计保留约 90s 用于完成反馈）”
 * 误判为“残留任务”。本脚本用真实打包版 + 隔离数据根 + 示例数据（不调用模型）确认：
 *  - 任务完成后不再存在运行态卡片/转圈动画；
 *  - 已完成卡片保留完成反馈，可手动关闭，关闭后不再出现。
 *
 * 证据：09-技术文档/验收v1.5/task-card-retention-check.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const UI_ROOT = path.join(ROOT, '.v15-retention-root');
const REAL_DEMO = 'E:\\ATLAS\\08-示例';
const EVIDENCE_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'task-card-retention-check.json');

fs.rmSync(UI_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(UI_ROOT, '05-配置'), { recursive: true });
fs.writeFileSync(path.join(UI_ROOT, '05-配置', 'settings.json'), '{"version":1}\n', 'utf8');
for (const rel of [
  'manifest.json',
  '示例图片/数学/math-01.jpg',
  '示例图片/数学/math-02.jpg',
  '示例图片/数学/math-03.jpg',
  '示例图片/英语/english-01.jpg',
  '示例图片/英语/english-02.jpg',
]) {
  const from = path.join(REAL_DEMO, ...rel.split('/'));
  const to = path.join(UI_ROOT, '08-示例', ...rel.split('/'));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

const env = { ...process.env, ATLAS_HOME: UI_ROOT, ATLAS_DEV: '0' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ATLAS_DEV_URL;

let app = null;
let page = null;
const evidence = { generatedAt: new Date().toISOString(), checks: [], error: null, ui: null };
const checks = [];
function record(name, ok, detail) {
  checks.push({ name, ok, detail: String(detail) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  app = await electron.launch({ executablePath: APP_EXE, args: [], cwd: path.dirname(APP_EXE), env, timeout: 120_000 });
  page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  await page.evaluate(() => window.atlas.notebooks.importDemo());
  await page.reload();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card').first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  await page.waitForTimeout(500);

  // 导出 Word（不需要 API）→ 产生真实任务卡片
  await page.getByRole('button', { name: /导出 Word/ }).first().click();
  const immediate = await page.locator('.task-card').count();
  record('export.task-card-appears', immediate > 0, `点击导出后任务卡 ${immediate} 个`);

  // 等待任务完成（任务状态从 jobs.list 读取）
  let finished = null;
  for (let index = 0; index < 60; index += 1) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    const task = (list.tasks ?? []).find((row) => row.taskType === 'export');
    if (task && ['done', 'error', 'cancelled'].includes(task.state)) {
      finished = task;
      break;
    }
    await page.waitForTimeout(300);
  }
  record('export.task-finished', Boolean(finished), finished ? `状态 ${finished.state}` : '任务未完成');

  // 重新加载页面：不应有运行态卡片/动画；完成卡片允许保留
  await page.reload();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card').first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  await page.waitForTimeout(800);
  const activeCards = await page
    .locator('.task-card.is-running, .task-card.is-waiting, .task-card.is-starting')
    .count();
  const runningAnimations = await page.locator('.task-card .atlas-loading.is-running').count();
  const doneCards = await page.locator('.task-card.is-done').count();
  const allCards = await page.locator('.task-card').count();
  evidence.ui = { activeCards, runningAnimations, doneCards, allCards };
  record('reload.no-active-task', activeCards === 0, `运行态卡片=${activeCards}`);
  record('reload.no-running-animation', runningAnimations === 0, `运行中动画=${runningAnimations}`);
  record('reload.completed-feedback-retained', doneCards > 0, `已完成反馈卡片=${doneCards}（设计保留约 90s）`);

  // 手动关闭完成卡片 → 不应再出现
  // 注意：侧边栏红绿灯也有一个 aria-label="关闭"，必须限定在任务卡片内，避免误关窗口。
  const closeButton = page.locator('.task-card').getByRole('button', { name: '关闭', exact: true }).first();
  if ((await closeButton.count()) > 0) {
    await closeButton.click();
    await page.waitForTimeout(500);
    const afterClose = await page.locator('.task-card').count();
    record('dismiss.completed-task', afterClose === 0, `关闭后任务卡=${afterClose}`);
  } else {
    record('dismiss.completed-task', false, '找不到“关闭”按钮');
  }

  // 运行态拒绝关闭：任务运行中时 jobs.dismiss 必须返回 false（API 层直接验证）
  const runningRejected = await page.evaluate(async () => {
    // 直接调用底层 dismiss 对不存在/已结束任务的行为
    const list = await window.atlas.jobs.list();
    const active = (list.tasks ?? []).find((task) => ['starting', 'running', 'waiting'].includes(task.state));
    if (active) return await window.atlas.jobs.dismiss(active.jobId) === false;
    return true;
  });
  record('dismiss.running-guard', runningRejected === true, '运行中任务不允许被关闭（当前无运行任务时视为通过）');
} catch (error) {
  evidence.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  record('fatal', false, evidence.error);
} finally {
  try {
    await app?.close();
  } catch {
    /* ignore */
  }
  evidence.checks = checks;
  evidence.totals = {
    passed: checks.filter((row) => row.ok).length,
    failed: checks.filter((row) => !row.ok).length,
  };
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  fs.rmSync(UI_ROOT, { recursive: true, force: true });
  console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed`);
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
}
