#!/usr/bin/env node
/**
 * ATLAS v1.5.4 · 用真实学习数据验证“立即学习并应用”UI（不调用模型 API）
 *
 * 用户已有 2 对“自动框→人工框”修正，验证：
 *  - 设置页显示学习就绪状态（2/3 对，可立即学习）；
 *  - 点击「立即学习并应用」后写入 05-配置/学习数据/激活校准.json；
 *  - 设置页变为“已激活”，显示学习到的偏移。
 *
 * 真实学习数据只读复制到隔离根，不修改 E:\ATLAS\05-配置。
 * 证据：09-技术文档/验收v1.5/learning-activate-evidence.json + 08-示例/预览/v1.5.4-立即学习并应用.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_ROOT = path.join(ROOT, '.learning-activate-root');
const APP_EXE = process.env.ATLAS_SMOKE_EXE || '';
const SOURCE_ELECTRON = 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const REAL_SETTINGS = 'E:\\ATLAS\\05-配置\\settings.json';
const REAL_LEARNING = 'E:\\ATLAS\\05-配置\\学习数据';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_FILE = 'E:\\ATLAS\\09-技术文档\\验收v1.5\\learning-activate-evidence.json';

function prepareRoot() {
  fs.rmSync(UI_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(UI_ROOT, '05-配置'), { recursive: true });
  fs.copyFileSync(REAL_SETTINGS, path.join(UI_ROOT, '05-配置', 'settings.json'));
  if (fs.existsSync(REAL_LEARNING)) {
    fs.cpSync(REAL_LEARNING, path.join(UI_ROOT, '05-配置', '学习数据'), { recursive: true });
  }
  // 复制学习样本涉及到的 notebook.json（只读），让“从历史框选补学”能匹配旧题目 bbox。
  const corrections = path.join(UI_ROOT, '05-配置', '学习数据', 'corrections.jsonl');
  if (fs.existsSync(corrections)) {
    const notebookIds = new Set();
    for (const line of fs.readFileSync(corrections, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const sample = JSON.parse(line);
        if (sample?.notebookId) notebookIds.add(String(sample.notebookId));
      } catch {
        /* ignore */
      }
    }
    for (const id of notebookIds) {
      const source = path.join('E:\\ATLAS\\03-数据', 'notebooks', id, 'notebook.json');
      if (!fs.existsSync(source)) continue;
      const target = path.join(UI_ROOT, '03-数据', 'notebooks', id, 'notebook.json');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }
  for (const rel of [
    'manifest.json',
    '示例图片/数学/math-01.jpg',
    '示例图片/数学/math-02.jpg',
    '示例图片/数学/math-03.jpg',
    '示例图片/英语/english-01.jpg',
    '示例图片/英语/english-02.jpg',
  ]) {
    const from = path.join('E:\\ATLAS\\08-示例', ...rel.split('/'));
    const to = path.join(UI_ROOT, '08-示例', ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

const checks = [];
const evidence = { generatedAt: null, checks, screenshots: {}, before: null, after: null };
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: String(detail) });
    console.log(`  PASS  ${name} — ${detail}`);
  } catch (error) {
    checks.push({ name, ok: false, detail: String(error) });
    console.error(`  FAIL  ${name} — ${String(error)}`);
  }
}

let app = null;
try {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  prepareRoot();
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
  evidence.before = await page.evaluate(() => window.atlas.learning.stats());
  evidence.app = await page.evaluate(() => window.atlas.app.info());
  const ready = (evidence.before.calibrations ?? []).find((row) => row.pairs >= 3 && !row.active);
  assert(ready, '历史框选补学后没有 3 对以上、未激活的校准候选');
  evidence.candidate = ready;
  evidence.backfill = {
    manualCropSamples: evidence.before.byAction?.['manual-crop'] ?? 0,
    calibrationPairs: ready.pairs,
  };

  await page.getByRole('button', { name: /设置/ }).first().click();
  await page.waitForSelector('.settings-page', { timeout: 20_000 });
  await check('learning.status-visible', async () => {
    const row = page.locator('.learning-calibration', { hasText: ready.notebookName ?? '' }).first();
    await row.waitFor({ timeout: 10_000 });
    const text = (await row.innerText()).replace(/\s+/g, ' ');
    assert(/可用于截图框校准的修正对 \d+\/3/.test(text), `就绪状态文案异常：${text}`);
    assert(
      /可立即用现有数据学习|已够自动学习阈值/.test(text),
      `缺少可学习提示：${text}`,
    );
    return text.slice(0, 120);
  });
  await check('learning.activate-button', async () => {
    const row = page.locator('.learning-calibration', { hasText: ready.notebookName ?? '' }).first();
    const button = row.getByRole('button', { name: /立即学习并应用/ });
    await button.waitFor({ timeout: 5_000 });
    evidence.screenshots.before = path.join(PREVIEW_DIR, 'v1.5.4-学习就绪.png');
    await page.screenshot({ path: evidence.screenshots.before });
    await button.click();
    await page.waitForTimeout(1200);
    return '点击立即学习并应用';
  });
  await check('learning.activated', async () => {
    const row = page.locator('.learning-calibration', { hasText: ready.notebookName ?? '' }).first();
    const text = (await row.innerText()).replace(/\s+/g, ' ');
    assert(/已激活/.test(text), `未显示已激活：${text}`);
    assert(/已学偏移/.test(text), `未显示学习到的偏移：${text}`);
    evidence.after = await page.evaluate(() => window.atlas.learning.stats());
    const active = (evidence.after.calibrations ?? []).find(
      (item) => item.notebookId === ready.notebookId,
    );
    assert(active?.active === true, 'learning.stats 未报告已激活');
    assert(active.activated?.samples >= 3, '激活样本数异常');
    return `已激活，样本 ${active.activated.samples} 对，dx=${active.activated.dx} dy=${active.activated.dy}`;
  });
  await check('learning.activation-file', async () => {
    const file = path.join(UI_ROOT, '05-配置', '学习数据', '激活校准.json');
    assert(fs.existsSync(file), '激活校准.json 未写入');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(parsed.entries && Object.keys(parsed.entries).length >= 1, '激活记录为空');
    return file;
  });
  evidence.screenshots.after = path.join(PREVIEW_DIR, 'v1.5.4-立即学习并应用.png');
  await page.screenshot({ path: evidence.screenshots.after });
} catch (error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  evidence.error = message;
  checks.push({ name: 'fatal', ok: false, detail: message });
  console.error('  FAIL  fatal —', message);
} finally {
  try {
    await app?.close();
  } catch {
    /* ignore */
  }
  fs.rmSync(UI_ROOT, { recursive: true, force: true });
  evidence.generatedAt = new Date().toISOString();
  evidence.totals = {
    passed: checks.filter((row) => row.ok).length,
    failed: checks.filter((row) => !row.ok).length,
  };
  fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });
  fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
}
