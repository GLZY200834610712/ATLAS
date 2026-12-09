#!/usr/bin/env node
/**
 * ATLAS v1.5.2 · 图片查看器（居中 + 方向校正复核）真机验证
 *
 * 用户反馈：
 *  1. 点击查看图片后位置偏移，不在屏幕正中；
 *  2. 想确认方向校正是否正常，但没有确认按钮、没有左右旋转按钮，
 *     也分不清当前显示的是校正后的标准图还是未校正的原图。
 *
 * 本脚本用隔离数据根 + 示例数据（不调用模型 API）验证：
 *  - 查看器初始、原始大小、旋转后图片中心始终位于舞台中心（误差 ≤2px）；
 *  - 明确标注「标准图（已方向校正…）」/「原图（未方向校正）」；
 *  - 向左/向右/180° 旋转按钮可用，旋转后标准图与方向记录更新；
 *  - 「方向正确，确认」写入 confirmedAt，按钮变为「方向已确认」。
 *
 * 证据：09-技术文档/验收v1.5/viewer-orientation-evidence.json + 08-示例/预览/v1.5.2-查看器-*.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_ROOT = path.join(ROOT, '.v15-viewer-root');
const APP_EXE =
  process.env.ATLAS_SMOKE_EXE || 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const PACKAGED = Boolean(process.env.ATLAS_SMOKE_EXE);
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'viewer-orientation-evidence.json');

fs.rmSync(UI_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(UI_ROOT, '05-配置'), { recursive: true });
fs.writeFileSync(path.join(UI_ROOT, '05-配置', 'settings.json'), '{"version":1}\n');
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
const env = { ...process.env, ATLAS_HOME: UI_ROOT, ATLAS_DEV: '0' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ATLAS_DEV_URL;

const checks = [];
const evidence = { generatedAt: null, app: null, checks, screenshots: {}, error: null, measure: {} };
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

async function measure(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x),
        y: Math.round(r.y),
        w: Math.round(r.width),
        h: Math.round(r.height),
        cx: Math.round(r.x + r.width / 2),
        cy: Math.round(r.y + r.height / 2),
      };
    };
    return {
      stage: rect('.image-viewer__stage'),
      img: rect('.image-viewer__img'),
      labels: {
        source: document.querySelector('.image-viewer__source')?.textContent ?? null,
        orientation: document.querySelector('.image-viewer__orientation-line')?.textContent ?? null,
        confirm: document.querySelector('.image-viewer__confirm')?.textContent?.trim() ?? null,
        rotateLeft: Boolean(document.querySelector('[aria-label="向左旋转 90 度"]')),
        rotateRight: Boolean(document.querySelector('[aria-label="向右旋转 90 度"]')),
        rotate180: Boolean(document.querySelector('[aria-label="旋转 180 度"]')),
        zoom: document.querySelector('.image-viewer__zoom')?.textContent?.trim() ?? null,
      },
    };
  });
}

function centerDiff(data) {
  if (!data.stage || !data.img) return 999;
  return Math.max(
    Math.abs(data.stage.cx - data.img.cx),
    Math.abs(data.stage.cy - data.img.cy),
  );
}

let app = null;
try {
  app = await electron.launch({
    executablePath: APP_EXE,
    args: PACKAGED ? [] : [ROOT],
    cwd: PACKAGED ? path.dirname(APP_EXE) : ROOT,
    env,
    timeout: 120_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  evidence.app = await page.evaluate(() => window.atlas.app.info());
  await page.evaluate(() => window.atlas.notebooks.importDemo());
  await page.reload();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card', { hasText: '高等数学' }).first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  await page.getByRole('button', { name: /^原图/ }).first().click();
  await page.waitForSelector('.thumb-card', { timeout: 20_000 });
  await page.locator('.thumb-card__media').first().click();
  await page.waitForSelector('.image-viewer__img', { timeout: 20_000 });
  await page.waitForTimeout(1000);

  const initial = await measure(page);
  evidence.measure.initial = initial;
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5.2-查看器-标准图.png') });
  evidence.screenshots.standard = path.join(PREVIEW_DIR, 'v1.5.2-查看器-标准图.png');

  await check('viewer.center-initial', () => {
    assert(initial.stage && initial.img, '缺少查看器内容');
    const diff = centerDiff(initial);
    assert(diff <= 2, `图片中心与舞台中心偏差 ${diff}px`);
    return `中心偏差 ${diff}px（stage ${initial.stage.cx},${initial.stage.cy} / img ${initial.img.cx},${initial.img.cy}）`;
  });
  await check('viewer.source-label', () => {
    assert(
      /^当前显示：标准图（已方向校正/.test(initial.labels.source ?? ''),
      `来源标注不明确：${initial.labels.source}`,
    );
    return initial.labels.source;
  });
  await check('viewer.orientation-info', () => {
    assert(
      Boolean(initial.labels.orientation && initial.labels.orientation.length > 0),
      '缺少方向检测信息',
    );
    return initial.labels.orientation;
  });
  await check('viewer.rotate-buttons', () => {
    assert(
      initial.labels.rotateLeft && initial.labels.rotateRight && initial.labels.rotate180,
      '缺少左/右/180° 旋转按钮',
    );
    return '左转 / 右转 / 180° 均存在';
  });
  await check('viewer.confirm-button', () => {
    assert(
      initial.labels.confirm === '方向正确，使用这张',
      `确认按钮异常：${initial.labels.confirm}`,
    );
    return initial.labels.confirm;
  });

  const toolbar = page.locator('.image-viewer__toolbar');
  // 原始大小 → 居中
  await toolbar.getByRole('button', { name: '原始大小', exact: true }).click();
  await page.waitForTimeout(500);
  const original = await measure(page);
  evidence.measure.originalSize = original;
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5.2-查看器-原始大小.png') });
  evidence.screenshots.originalSize = path.join(PREVIEW_DIR, 'v1.5.2-查看器-原始大小.png');
  await check('viewer.center-original-size', () => {
    const diff = centerDiff(original);
    assert(diff <= 2, `原始大小下中心偏差 ${diff}px`);
    return `中心偏差 ${diff}px，缩放 ${original.labels.zoom}`;
  });

  // 适应窗口 → 原图/标准图切换
  await toolbar.getByRole('button', { name: '适应窗口', exact: true }).click();
  await page.waitForTimeout(500);
  await toolbar.getByRole('button', { name: '标准图（已校正）', exact: true }).click();
  await page.waitForTimeout(800);
  const originalView = await measure(page);
  evidence.measure.originalView = originalView;
  await check('viewer.toggle-original-label', () => {
    assert(
      /^当前显示：原图（未方向校正）/.test(originalView.labels.source ?? ''),
      `原图标注异常：${originalView.labels.source}`,
    );
    return originalView.labels.source;
  });
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5.2-查看器-原图未校正.png') });
  evidence.screenshots.original = path.join(PREVIEW_DIR, 'v1.5.2-查看器-原图未校正.png');
  await toolbar.getByRole('button', { name: '原图（未校正）', exact: true }).click();
  await page.waitForTimeout(800);

  // 向右旋转 90°
  await toolbar.getByRole('button', { name: '向右旋转 90 度', exact: true }).click();
  await page.waitForTimeout(2500);
  const rotated = await measure(page);
  evidence.measure.rotated = rotated;
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5.2-查看器-旋转后.png') });
  evidence.screenshots.rotated = path.join(PREVIEW_DIR, 'v1.5.2-查看器-旋转后.png');
  await check('viewer.rotate-applied', () => {
    assert(/顺时针 90°/.test(rotated.labels.source ?? ''), `旋转后标注未更新：${rotated.labels.source}`);
    return rotated.labels.source;
  });
  await check('viewer.center-after-rotate', () => {
    const diff = centerDiff(rotated);
    assert(diff <= 2, `旋转后中心偏差 ${diff}px`);
    return `中心偏差 ${diff}px`;
  });

  // 手动旋转后按钮应明确变为“使用这个角度并重新识别”
  const rotatedConfirmLabel = await page
    .locator('.image-viewer__confirm')
    .innerText()
    .catch(() => '');
  await check('viewer.rotate-apply-label', () => {
    assert(
      rotatedConfirmLabel.includes('使用这个角度并重新识别'),
      `旋转后按钮文案异常：${rotatedConfirmLabel}`,
    );
    return rotatedConfirmLabel;
  });

  // 使用该角度（会尝试重新识别；无 API Key 时只保存角度）
  await page.locator('.image-viewer__confirm').click();
  await page.waitForTimeout(2000);
  const viewerGone = (await page.locator('.image-viewer').count()) === 0;
  const confirmed = viewerGone ? null : await measure(page);
  evidence.measure.confirmed = confirmed;
  evidence.viewerGoneAfterUse = viewerGone;
  const record = await page.evaluate(async () => {
    const list = await window.atlas.notebooks.list();
    const target = list.find((row) => row.name.includes('高等数学'));
    const notebook = await window.atlas.notebooks.get(target.id);
    const changed = notebook.sourceImages.find((image) => image.orientation?.confirmedAt);
    if (!changed) return null;
    return {
      id: changed.id,
      appliedRotation: changed.orientation?.appliedRotation,
      decision: changed.orientation?.decision,
      confirmedAt: changed.orientation?.confirmedAt,
      lastLog: changed.orientation?.log?.slice(-1),
    };
  });
  evidence.confirmRecord = record;
  await page.screenshot({ path: path.join(PREVIEW_DIR, 'v1.5.2-查看器-方向已确认.png') });
  evidence.screenshots.confirmed = path.join(PREVIEW_DIR, 'v1.5.2-查看器-方向已确认.png');
  await check('viewer.confirm-persisted', () => {
    assert(record && record.confirmedAt, '方向记录没有 confirmedAt');
    return `viewerGone=${viewerGone}，confirmedAt=${record.confirmedAt}，rotation=${record.appliedRotation}`;
  });
} catch (error) {
  evidence.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  checks.push({ name: 'fatal', ok: false, detail: evidence.error });
  console.error('  FAIL  fatal —', evidence.error);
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
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
}
