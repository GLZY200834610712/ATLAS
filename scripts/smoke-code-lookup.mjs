#!/usr/bin/env node
/** v1.6.3 题目识别码检索 + Word 识别码回查冒烟（无 API）。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP_EXE = process.env.ATLAS_SMOKE_EXE || 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const SMOKE_ROOT = path.join(ROOT, '.code-lookup-root');
const EVIDENCE = 'E:\\ATLAS\\09-技术文档\\验收v1.6\\code-lookup-evidence.json';
const SHOT = 'E:\\ATLAS\\08-示例\\预览\\v1.6.3-识别码检索.png';

fs.rmSync(SMOKE_ROOT, { recursive: true, force: true });
for (const rel of [
  'manifest.json',
  '示例图片/数学/math-01.jpg',
  '示例图片/数学/math-02.jpg',
  '示例图片/数学/math-03.jpg',
  '示例图片/英语/english-01.jpg',
  '示例图片/英语/english-02.jpg',
]) {
  const from = path.join('E:\\ATLAS\\08-示例', ...rel.split('/'));
  const to = path.join(SMOKE_ROOT, '08-示例', ...rel.split('/'));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
fs.mkdirSync(path.join(SMOKE_ROOT, '05-配置'), { recursive: true });

const evidence = { checks: [], screenshot: SHOT, generatedAt: null };
let app;
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
try {
  const env = { ...process.env, ATLAS_HOME: SMOKE_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;
  app = await electron.launch({ executablePath: APP_EXE, cwd: path.dirname(APP_EXE), env, timeout: 120_000 });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  const demo = await page.evaluate(() => window.atlas.notebooks.importDemo());
  const question = demo?.questions?.[0];
  assert(question?.id, 'demo 没有题目');
  const raw = question.id.replace(/[^0-9a-zA-Z]/g, '').toUpperCase().slice(0, 12);
  const code = `ATL-${raw}`;
  evidence.code = code;
  evidence.questionNumber = question.number;

  await page.getByRole('button', { name: '识别码检索' }).click();
  await page.waitForSelector('.lookup-card');
  await page.locator('.lookup-input input').fill(code.toLowerCase());
  await page.getByRole('button', { name: '查找' }).click();
  await page.waitForSelector('.lookup-result', { timeout: 15_000 });
  const resultText = await page.locator('.lookup-result').innerText();
  assert(resultText.includes(code), '结果没有显示识别码');
  assert(resultText.includes(String(question.number ?? '')), '结果没有显示题号');
  evidence.resultText = resultText.slice(0, 300);
  await page.screenshot({ path: SHOT });
  evidence.checks.push({ name: 'lookup.search', ok: true, detail: code });

  const solveButton = page.getByRole('button', { name: '重新解题' });
  assert(await solveButton.isVisible(), '识别码结果没有「重新解题」按钮');
  await solveButton.click();
  await page.waitForSelector('.manual-crop-sheet', { timeout: 15_000 });
  const editorText = await page.locator('.manual-crop-sheet').innerText();
  assert(editorText.includes('人工框选原题截图'), '重新解题没有打开无框选原图编辑器');
  const initialBoxes = await page.locator('.manual-crop-sheet .manual-crop-box').count();
  assert(initialBoxes === 0, `重新解题打开时不应带旧框（实际 ${initialBoxes} 个）`);
  assert(editorText.includes('还没有框'), '重新解题打开时缺少“还没有框”提示');
  evidence.checks.push({ name: 'lookup.crop-before-solve', ok: true, detail: '无旧框，等待用户重新框选' });
  await page.locator('.manual-crop-sheet').getByLabel('关闭').click();
  await page.getByRole('button', { name: '识别码检索' }).click();
  await page.waitForSelector('.lookup-card');
  await page.locator('.lookup-input input').fill(code);
  await page.getByRole('button', { name: '查找' }).click();
  await page.waitForSelector('.lookup-result', { timeout: 15_000 });

  await page.getByRole('button', { name: /打开题目并编辑/ }).click();
  await page.waitForSelector(`#question-${question.id}`, { timeout: 15_000 });
  await page.waitForTimeout(500);
  const editing = await page.locator('.app').innerText();
  assert(editing.includes('编辑模式'), '打开后没有进入编辑模式');
  evidence.checks.push({ name: 'lookup.open-edit', ok: true, detail: `#question-${question.id}` });
  console.log(`PASS 识别码查找：${code}，题号 ${question.number}`);
  console.log(`PASS 打开并进入编辑，截图：${SHOT}`);
} catch (error) {
  evidence.error = String(error);
  console.error('FAIL', error);
  process.exitCode = 1;
} finally {
  try { await app?.close(); } catch { /* ignore */ }
  fs.rmSync(SMOKE_ROOT, { recursive: true, force: true });
  evidence.generatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
}
