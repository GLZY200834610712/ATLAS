#!/usr/bin/env node
/** ATLAS v1.6.3 品牌开屏静态验收：Logo 原图切分资源 + 五字母 + 宣言。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SOURCE_ELECTRON = 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const APP_EXE = process.env.ATLAS_SMOKE_EXE || '';
const PREVIEW = 'E:\\ATLAS\\08-示例\\预览\\v1.6.3-开屏-品牌构建.png';
const EVIDENCE = 'E:\\ATLAS\\09-技术文档\\验收v1.6\\splash-brand-evidence.json';

fs.rmSync(path.join(ROOT, '.splash-brand-root'), { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, '.splash-brand-root', '05-配置'), { recursive: true });
fs.writeFileSync(path.join(ROOT, '.splash-brand-root', '05-配置', 'settings.json'), '{"version":1}\n');

let app;
const evidence = { checks: [], screenshot: PREVIEW, generatedAt: null };
try {
  const packaged = Boolean(APP_EXE && fs.existsSync(APP_EXE));
  const env = { ...process.env, ATLAS_HOME: path.join(ROOT, '.splash-brand-root'), ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;
  app = await electron.launch({
    executablePath: packaged ? APP_EXE : SOURCE_ELECTRON,
    args: packaged ? [] : [ROOT],
    cwd: packaged ? path.dirname(APP_EXE) : ROOT,
    env,
    timeout: 120_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.splash.is-ready', { timeout: 30_000 });
  const animation = await page.evaluate(() => ({
    letterDelays: [...document.querySelectorAll('.brand-letter')].map(
      (element) => getComputedStyle(element).animationDelay,
    ),
    bookPaths: document.querySelectorAll('.brand-book-vector path').length,
  }));
  evidence.animation = animation;
  const expected = ['1.45s', '1.51s', '1.57s', '1.63s', '1.69s'];
  if (JSON.stringify(animation.letterDelays) !== JSON.stringify(expected)) {
    throw new Error(`字母动画顺序异常：${JSON.stringify(animation.letterDelays)}`);
  }
  if (animation.bookPaths !== 4) throw new Error(`书本矢量路径数异常：${animation.bookPaths}`);
  const state = await page.evaluate(() => ({
    book: document.querySelectorAll('.brand-book-vector path').length === 4,
    knowledge: Boolean(document.querySelector('.brand-knowledge-image')),
    letters: document.querySelectorAll('.brand-letter').length,
  }));
  evidence.state = state;
  if (!state.book) throw new Error('缺少书本图形');
  if (!state.knowledge) throw new Error('缺少知识连接结构');
  if (state.letters !== 5) throw new Error(`ATLAS 字母数异常：${state.letters}`);

  // 停在书本展开的中间帧，确保截图看到构造过程，而不是等动画结束。
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) {
      animation.pause();
      animation.currentTime = 180;
    }
  });
  evidence.buildFrame = 'E:\\ATLAS\\08-示例\\预览\\v1.6.3-开屏-书本构建中.png';
  await page.screenshot({ path: evidence.buildFrame });
  evidence.buildState = await page.evaluate(() => {
    const rect = document.querySelector('#book-outer-left rect');
    return {
      clipX: rect?.getAttribute('x'),
      clipWidth: rect?.getAttribute('width'),
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    };
  });
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) animation.play();
  });
  await page.waitForTimeout(1400);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(250);
  await page.screenshot({ path: PREVIEW });
  evidence.checks.push({ name: 'brand.assets', ok: true, detail: `book/knowledge/letters=${state.letters}` });
  evidence.checks.push({
    name: 'brand.animation-order',
    ok: true,
    detail: `letters=${animation.letterDelays.join(',')}；bookPaths=${animation.bookPaths}`,
  });
  console.log(`PASS 品牌开屏资源：${JSON.stringify(state)}`);
  console.log(`PASS 动画顺序：${animation.letterDelays.join(' → ')}`);
  console.log(`截图：${PREVIEW}`);
} catch (error) {
  evidence.error = String(error);
  console.error('FAIL', error);
  process.exitCode = 1;
} finally {
  try { await app?.close(); } catch { /* ignore */ }
  fs.rmSync(path.join(ROOT, '.splash-brand-root'), { recursive: true, force: true });
  evidence.generatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
}
