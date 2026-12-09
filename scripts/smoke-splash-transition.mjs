#!/usr/bin/env node
/**
 * ATLAS v1.6.0 · 开屏渐变背景 + 渐变进入主界面验证（无 API）
 *
 * 用户需求：
 *  - 开屏不再是纯白背景，要有渐变；
 *  - 开屏结束渐变进入主界面，而不是直接切换。
 *
 * 验证：
 *  - .splash 计算样式包含渐变，不是纯色白；
 *  - 退场期间 .app.is-revealing 与 .splash-seam 同时存在；
 *  - 退场中开屏透明度处于 0~1；结束后 splash/seam 清理干净；
 *  - 截图为证。
 *
 * 证据：09-技术文档/验收v1.5/splash-transition-evidence.json + 08-示例/预览/v1.6.0-开屏-*.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_ROOT = path.join(ROOT, '.splash-root');
const APP_EXE = process.env.ATLAS_SMOKE_EXE || '';
const SOURCE_ELECTRON = 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_FILE = 'E:\\ATLAS\\09-技术文档\\验收v1.5\\splash-transition-evidence.json';

function prepareRoot() {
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
}

const checks = [];
const evidence = { generatedAt: null, checks, screenshots: {}, error: null, styles: {} };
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
  await page.waitForSelector('.splash', { timeout: 30_000 });
  await page.waitForSelector('.splash.is-ready', { timeout: 30_000 });
  await page.waitForTimeout(350);

  await check('splash.gradient-background', async () => {
    const styles = await page.evaluate(() => {
      const splash = document.querySelector('.splash');
      if (!splash) return null;
      const computed = getComputedStyle(splash);
      return {
        backgroundImage: computed.backgroundImage,
        backgroundColor: computed.backgroundColor,
      };
    });
    evidence.styles.splash = styles;
    assert(styles, '找不到开屏元素');
    assert(/linear-gradient|radial-gradient/.test(styles.backgroundImage), '开屏背景没有渐变');
    assert(!/^rgb\(255,\s*255,\s*255\)$/.test(styles.backgroundColor ?? ''), '开屏背景仍是纯白');
    evidence.screenshots.splash = path.join(PREVIEW_DIR, 'v1.6.0-开屏-渐变背景.png');
    await page.screenshot({ path: evidence.screenshots.splash });
    return styles.backgroundImage.slice(0, 120);
  });

  await check('splash.transition-layer', async () => {
    await page.waitForSelector('.splash.is-leaving', { timeout: 10_000 });
    const state = await page.evaluate(() => ({
      appRevealing: Boolean(document.querySelector('.app.is-revealing')),
      seam: Boolean(document.querySelector('.splash-seam')),
      splashOpacity: Number(getComputedStyle(document.querySelector('.splash')).opacity),
      seamBackground: (() => {
        const seam = document.querySelector('.splash-seam');
        return seam ? getComputedStyle(seam).backgroundImage.slice(0, 100) : '';
      })(),
    }));
    evidence.transitionState = state;
    assert(state.appRevealing, '主界面缺少 is-revealing 渐入状态');
    assert(state.seam, '缺少开屏→主界面渐变接缝层');
    assert(state.splashOpacity > 0 && state.splashOpacity < 1, `退场开屏透明度异常：${state.splashOpacity}`);
    await page.waitForTimeout(320);
    evidence.screenshots.transition = path.join(PREVIEW_DIR, 'v1.6.0-开屏-渐变进入主界面.png');
    await page.screenshot({ path: evidence.screenshots.transition });
    return `app.is-revealing=${state.appRevealing}，seam=${state.seam}，opacity=${state.splashOpacity.toFixed(2)}`;
  });

  await check('splash.cleanup-and-main', async () => {
    await page.waitForSelector('.splash', { state: 'detached', timeout: 15_000 });
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => ({
      splash: Boolean(document.querySelector('.splash')),
      seam: Boolean(document.querySelector('.splash-seam')),
      app: Boolean(document.querySelector('.app')),
      revealing: Boolean(document.querySelector('.app.is-revealing')),
      opacity: document.querySelector('.app') ? getComputedStyle(document.querySelector('.app')).opacity : null,
    }));
    evidence.cleanupState = state;
    assert(!state.splash && !state.seam, '开屏或渐变接缝没有清理干净');
    assert(state.app && !state.revealing, '主界面没有回到正常状态');
    assert(Number(state.opacity) >= 0.99, `主界面透明度异常：${state.opacity}`);
    evidence.screenshots.main = path.join(PREVIEW_DIR, 'v1.6.0-开屏-进入主界面完成.png');
    await page.screenshot({ path: evidence.screenshots.main });
    return `splash/seam 已移除，app opacity=${state.opacity}`;
  });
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
