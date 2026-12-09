#!/usr/bin/env node
/**
 * ATLAS v1.5.3 · 批量框选识别 / 学习库 / 低风险截图批量确认 / 框选缩放 真机验证（不调用模型 API）
 *
 * 用户需求：
 *  1. 不要“改完一张就立即识别一张”，而是全部框选完后批量一次识别；
 *  2. 人工修正要进本地学习库，以后提升准确度；
 *  3. 重新框选要能放大、拖动；
 *  4. 很多截图待人工确认，改为先自动修/一次性批量确认低风险项。
 *
 * 证据：09-技术文档/验收v1.5/v153-features-evidence.json + 08-示例/预览/v1.5.3-*.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI_ROOT = path.join(ROOT, '.v153-feature-root');
const APP_EXE = process.env.ATLAS_SMOKE_EXE || '';
const SOURCE_ELECTRON = 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_FILE = 'E:\\ATLAS\\09-技术文档\\验收v1.5\\v153-features-evidence.json';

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
const evidence = { generatedAt: null, checks, screenshots: {}, error: null, learning: null, export: null };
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
  evidence.app = await page.evaluate(() => window.atlas.app.info());
  await page.evaluate(() => window.atlas.notebooks.importDemo());
  await page.reload();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card', { hasText: '高等数学' }).first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  await page.getByRole('button', { name: /^原图/ }).first().click();
  await page.waitForSelector('.thumb-card', { timeout: 20_000 });

  /** 在框选编辑器中画一个区域并保存。 */
  const markImage = async (index) => {
    const card = page.locator('.thumb-card').nth(index);
    await card.locator('button[title="框选区域"]').click();
    await page.waitForSelector('.region-canvas', { timeout: 15_000 });
    const box = await page.locator('.region-canvas').boundingBox();
    assert(box, '读不到框选画布');
    await page.mouse.move(box.x + box.width * 0.18, box.y + box.height * 0.22);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.55, { steps: 6 });
    await page.mouse.up();
    await page.getByRole('button', { name: /保存标注/ }).click();
    await page.waitForSelector('.region-canvas', { state: 'detached', timeout: 15_000 }).catch(() => null);
    await page.waitForTimeout(500);
  };

  await check('batch.two-images-marked', async () => {
    await markImage(0);
    await markImage(1);
    return '两张图片各保存了一次人工框选';
  });

  await check('batch.banner-appears', async () => {
    await page.waitForSelector('.batch-rerun-banner', { timeout: 10_000 });
    const text = (await page.locator('.batch-rerun-banner').innerText()).replace(/\s+/g, ' ');
    assert(/2 张图片的框选已修改/.test(text), `批量横幅文案异常：${text}`);
    const buttonText = await page.locator('.batch-rerun-banner .btn').innerText();
    assert(/批量重新识别（2 张）/.test(buttonText), `批量按钮异常：${buttonText}`);
    evidence.screenshots.batch = path.join(PREVIEW_DIR, 'v1.5.3-批量框选待识别.png');
    await page.screenshot({ path: evidence.screenshots.batch });
    return text.slice(0, 160);
  });

  await check('batch.not-auto-started', async () => {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    const tasks = list.tasks ?? [];
    assert(tasks.length === 0, `保存框选不应自动开任务，实际任务数 ${tasks.length}`);
    return '保存框选后任务数为 0（符合“先框完再批量识别”）';
  });

  await check('learning.samples-recorded', async () => {
    const stats = await page.evaluate(() => window.atlas.learning.stats());
    evidence.learning = stats;
    assert(stats.total >= 2, `学习样本数不足：${stats.total}`);
    assert((stats.byAction['manual-regions'] ?? 0) >= 2, 'manual-regions 样本不足');
    return `total=${stats.total}，manual-regions=${stats.byAction['manual-regions']}，file=${stats.file}`;
  });

  await check('learning.export', async () => {
    const result = await page.evaluate(() => window.atlas.learning.export());
    evidence.export = result;
    assert(fs.existsSync(result.path), '导出的学习数据文件不存在');
    const parsed = JSON.parse(fs.readFileSync(result.path, 'utf8'));
    assert(parsed.samples.length >= 2, `导出样本数不足：${parsed.samples.length}`);
    return `导出 ${parsed.samples.length} 条 → ${result.path}`;
  });

  // 设置页：学习数据卡片
  await page.getByRole('button', { name: /设置/ }).first().click();
  await page.waitForSelector('.settings-page', { timeout: 20_000 });
  await check('learning.settings-card', async () => {
    await page.waitForSelector('text=本机学习数据', { timeout: 10_000 });
    const body = (await page.locator('.settings-page').innerText()).replace(/\s+/g, ' ');
    assert(/本机学习数据/.test(body), '设置页缺少“本机学习数据”卡片');
    assert(new RegExp(`${evidence.learning.total} 条修正`).test(body), '设置页样本数与统计不一致');
    evidence.screenshots.learning = path.join(PREVIEW_DIR, 'v1.5.3-本机学习数据.png');
    await page.screenshot({ path: evidence.screenshots.learning });
    return `设置页显示 ${evidence.learning.total} 条修正，可导出`;
  });

  // 回到笔记页：构造一道低风险 PENDING_REVIEW 截图，验证一键批量确认
  await page.getByRole('button', { name: /笔记库/ }).first().click();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card', { hasText: '高等数学' }).first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  const notebookId = await page.evaluate(() => window.atlas.app.info ? null : null);
  void notebookId;
  const patched = await page.evaluate(async () => {
    const list = await window.atlas.notebooks.list();
    const target = list.find((row) => String(row.name).includes('高等数学'));
    if (!target) throw new Error('找不到示例笔记本');
    const notebook = await window.atlas.notebooks.get(target.id);
    const question = notebook.questions[0];
    if (!question) throw new Error('示例笔记本没有题目');
    question.screenshotStatus = 'PENDING_REVIEW';
    question.cropWarning = '读回检测到疑似截断（半个公式 / 半行字）';
    delete question.screenshotConfirmedAt;
    delete question.screenshotManual;
    question.trace = question.trace ?? {};
    question.trace.screenshot = {
      ...(question.trace.screenshot ?? {}),
      status: 'PENDING_REVIEW',
      validated: false,
      recovered: false,
      pageFallback: false,
      note: '通过：题号命中，题干相似度 1；提示：读回检测到疑似截断（半个公式 / 半行字）',
      validation: {
        passed: true,
        score: 0.98,
        note: '通过：题号命中，题干相似度 1；提示：读回检测到疑似截断（半个公式 / 半行字）',
        checkedAt: Date.now(),
        checks: {
          file: true,
          blank: true,
          number: true,
          stem: true,
          stemScore: 1,
          truncated: false,
          borderTruncated: false,
          borderInk: 1.1,
          crossQuestion: true,
          bbox: true,
          orientation: true,
          readback: true,
        },
      },
    };
    const updated = await window.atlas.notebooks.update(notebook);
    return {
      notebookId: updated.id,
      questionId: question.id,
      status: updated.questions[0].screenshotStatus,
    };
  });
  evidence.pendingFixture = patched;
  await page.reload();
  await page.waitForSelector('.notebook-card', { timeout: 20_000 });
  await page.locator('.notebook-card', { hasText: '高等数学' }).first().click();
  await page.waitForSelector('.notebook-page', { timeout: 20_000 });
  await page.waitForTimeout(500);
  await check('screenshot.low-risk-banner', async () => {
    const banner = page.locator('.v14-banner', { hasText: '原题截图需要人工确认' }).first();
    await banner.waitFor({ timeout: 10_000 });
    const button = banner.getByRole('button', { name: /确认 1 道低风险/ });
    await button.waitFor({ timeout: 5_000 });
    evidence.screenshots.lowRisk = path.join(PREVIEW_DIR, 'v1.5.3-低风险截图批量确认.png');
    await page.screenshot({ path: evidence.screenshots.lowRisk });
    return (await banner.innerText()).replace(/\s+/g, ' ').slice(0, 140);
  });
  await check('screenshot.source-locator', async () => {
    await page.getByRole('button', { name: '处理截图' }).first().click();
    await page.waitForSelector('.screenshot-confirm-sheet', { timeout: 10_000 });
    await page.waitForTimeout(700);
    const locator = page.locator('.screenshot-confirm__source-thumb').first();
    await locator.waitFor({ timeout: 10_000 });
    const boxes = await page.locator('.screenshot-confirm__source-box').count();
    evidence.screenshots.sourceLocator = path.join(
      PREVIEW_DIR,
      'v1.5.3-截图确认-来源定位.png',
    );
    await page.screenshot({ path: evidence.screenshots.sourceLocator });
    await locator.click();
    await page.waitForSelector('.image-viewer__highlight', { timeout: 10_000 });
    evidence.screenshots.sourceHighlight = path.join(
      PREVIEW_DIR,
      'v1.5.3-查看器-当前选取高亮.png',
    );
    await page.screenshot({ path: evidence.screenshots.sourceHighlight });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    if ((await page.locator('.screenshot-confirm-sheet').count()) > 0) {
      await page.locator('.screenshot-confirm-sheet .sheet__head .icon-btn').click();
    }
    await page.waitForTimeout(400);
    return `来源页定位缩略图 ${await page.locator('.screenshot-confirm__source').count()} 个，红框 ${boxes} 个；查看器高亮可见`;
  });
  await check('screenshot.low-risk-confirmed', async () => {
    const banner = page.locator('.v14-banner', { hasText: '原题截图需要人工确认' }).first();
    await banner.getByRole('button', { name: /确认 1 道低风险/ }).click();
    await page.waitForTimeout(1200);
    const notebook = await page.evaluate(async (id) => window.atlas.notebooks.get(id), patched.notebookId);
    const question = notebook.questions.find((row) => row.id === patched.questionId);
    assert(question.screenshotStatus === 'RECOVERED', `状态应为 RECOVERED，实际 ${question.screenshotStatus}`);
    assert(Boolean(question.screenshotConfirmedAt), '缺少人工确认时间');
    return `题 ${question.number} → RECOVERED（人工批量确认 ${new Date(question.screenshotConfirmedAt).toLocaleTimeString()}）`;
  });

  // 框选编辑器缩放/拖动控件
  await page.getByRole('button', { name: /^原图/ }).first().click();
  await page.waitForSelector('.thumb-card', { timeout: 20_000 });
  await page.locator('.thumb-card').first().locator('button[title="框选区域"]').click();
  await page.waitForSelector('.region-canvas', { timeout: 15_000 });
  await check('region-editor.zoom-controls', async () => {
    const toolbar = page.locator('.region-zoom-toolbar').first();
    await toolbar.waitFor({ timeout: 10_000 });
    const text = (await toolbar.innerText()).replace(/\s+/g, ' ');
    assert(/100%/.test(text), `缩放百分比未显示：${text}`);
    assert((await toolbar.getByTitle(/放大/).count()) > 0, '缺少放大按钮');
    assert((await toolbar.getByTitle(/缩小/).count()) > 0, '缺少缩小按钮');
    assert((await toolbar.getByTitle(/抓手|移动/).count()) > 0, '缺少抓手/移动按钮');
    const before = await page.locator('.region-canvas').evaluate((node) => getComputedStyle(node).transform);
    const box = await page.locator('.region-editor__stage').boundingBox();
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -240);
      await page.waitForTimeout(300);
    }
    const after = await page.locator('.region-canvas').evaluate((node) => getComputedStyle(node).transform);
    assert(before !== after, '滚轮缩放没有改变画布 transform');
    evidence.screenshots.zoom = path.join(PREVIEW_DIR, 'v1.5.3-重新框选-缩放拖动.png');
    await page.screenshot({ path: evidence.screenshots.zoom });
    return `缩放工具栏可用，滚轮后 transform 变化（${before} → ${after}）`;
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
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
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
}
