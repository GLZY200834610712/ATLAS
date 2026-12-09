#!/usr/bin/env node
/**
 * ATLAS v1.4.1 · 「标记范围待确认 → 查看原图 → 手动框选 → 重新识别这一张」真机冒烟。
 *
 * 用法：node scripts/smoke-scope-rerun.mjs
 *
 * 做什么：
 *   1. 在隔离数据根 `.rerun-root` 启动打包版 ATLAS（真实 Electron 窗口），导入示例笔记；
 *   2. 关闭后往示例数学笔记里注入一个「pending 标记范围」题组，再重新启动；
 *   3. UI 流程：范围横幅 → 选择小题弹窗 → 查看原图并框选重识 → 旋转 90° → 拖拽画框
 *      → 点「确定并重新识别这张」；
 *   4. 验证：旋转后预览立即刷新（naturalWidth/Height 互换、?v= 变化、media 响应 no-store）、
 *      框选已保存、无 API Key 时给出可读提示且不会破坏数据；
 *   5. 到「原图」页点开预览，确认看到的是旋转后的标准图；
 *   6. 证据写到 `E:\ATLAS\09-技术文档\验收v1.5\scope-rerun-smoke.json`，截图写到预览目录。
 *
 * 约束：不修改生产源码；不调用真实 API；真实用户数据完全隔离。
 */

import fs from 'node:fs';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = path.resolve(HERE, '..');
const WORK_ROOT = path.join(ROOT, '.rerun-root');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const DEMO_SRC = 'E:\\ATLAS\\08-示例';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const REPORT_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const MATH_NAME = '高等数学 · 导数与立体几何';

const checks = [];
function check(id, ok, detail, data) {
  checks.push({ id, ok: Boolean(ok), detail: String(detail ?? ''), at: Date.now(), ...(data !== undefined ? { data } : {}) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`);
  return Boolean(ok);
}
function fatal(id, error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  return check(id, false, message.slice(0, 4000));
}

function prepareRoot() {
  fs.rmSync(WORK_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(WORK_ROOT, '03-数据'), { recursive: true });
  fs.mkdirSync(path.join(WORK_ROOT, '04-输出'), { recursive: true });
  fs.mkdirSync(path.join(WORK_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(WORK_ROOT, '06-日志'), { recursive: true });
  fs.mkdirSync(path.join(WORK_ROOT, '07-下载'), { recursive: true });
  fs.cpSync(DEMO_SRC, path.join(WORK_ROOT, '08-示例'), { recursive: true });
  const settings = {
    version: 1,
    api: {
      provider: 'deepseek',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      visionModel: 'deepseek-flash',
      temperature: 0.15,
      maxTokens: 16384,
      jsonMode: true,
      concurrency: 3,
      timeoutSec: 180,
    },
    appearance: { theme: 'light', reduceMotion: true },
    secret: { apiKeyEnc: null, apiKeyTail: '', plain: false, apiKeyFallback: '' },
    onboardingDone: true,
  };
  fs.writeFileSync(path.join(WORK_ROOT, '05-配置', 'settings.json'), JSON.stringify(settings, null, 2), 'utf8');
}

function launchEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.ATLAS_HOME = WORK_ROOT;
  return env;
}

async function launch() {
  const app = await electron.launch({ executablePath: APP_EXE, env: launchEnv(), timeout: 120000 });
  const page = await app.firstWindow({ timeout: 60000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1800);
  return { app, page };
}

function findNotebookJsonByName(name) {
  const base = path.join(WORK_ROOT, '03-数据', 'notebooks');
  for (const dir of fs.readdirSync(base)) {
    const file = path.join(base, dir, 'notebook.json');
    if (!fs.existsSync(file)) continue;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw.name === name) return { file, dir, raw };
  }
  return null;
}

function injectPendingScope() {
  const found = findNotebookJsonByName(MATH_NAME);
  if (!found) throw new Error('找不到示例数学笔记');
  const { file, raw } = found;
  const question = (raw.questions ?? []).find((row) => row.sourceImageId && row.bbox);
  if (!question) throw new Error('示例笔记里没有带 bbox 的题目');
  question.scopePending = true;
  question.number = '1.13';
  question.parentNumber = '1.13';
  question.selection = 'UNCERTAIN';
  question.selectionReason = 'parent-uncertain';
  question.answer = '';
  question.steps = [];
  question.knowledgePoints = [];
  question.formulas = [];
  question.analysis = '标记范围待确认，尚未生成解析：请先确认这道题要执行的子题。';
  raw.scope = {
    createdAt: Date.now(),
    questionFilter: 'marked_only',
    groups: [
      {
        id: 'group-smoke-pending',
        parentQuestionId: question.id,
        parentNumber: '1.13',
        page: question.page ?? null,
        sourceImageId: question.sourceImageId,
        bbox: question.bbox,
        subparts: [
          { label: '1', state: 'UNCERTAIN', questionId: null, bbox: null, reason: 'smoke' },
          { label: '2', state: 'UNCERTAIN', questionId: null, bbox: null, reason: 'smoke' },
        ],
        resolution: 'pending',
        evidence: '真机冒烟：标记范围不确定',
      },
    ],
    entries: [
      { questionId: question.id, number: '1.13', state: 'UNCERTAIN', reason: 'parent-uncertain' },
    ],
    unresolvedCount: 1,
    source: 'auto',
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');
  return { notebookId: found.dir, questionId: question.id, imageId: question.sourceImageId };
}

async function clickTab(page, label) {
  await page.evaluate((text) => {
    const buttons = [...document.querySelectorAll('.content-tabs-row button')];
    const target = buttons.find((button) => (button.textContent ?? '').includes(text));
    target?.click();
  }, label);
  await page.waitForTimeout(350);
}

async function main() {
  const result = {
    generatedAt: new Date().toISOString(),
    workRoot: WORK_ROOT,
    appExe: APP_EXE,
    version: null,
    notebookId: null,
    imageId: null,
    rotation: null,
    drawing: null,
    analyzeError: null,
    cacheHeaders: null,
    preview: null,
    screenshots: {},
    checks,
  };
  prepareRoot();

  // 1) 首次启动：导入示例笔记
  {
    const { app, page } = await launch();
    try {
      const info = await page.evaluate(() => window.atlas.app.info());
      result.version = info.version;
      check(
        'app-version',
        ['1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.5.2', '1.5.3', '1.5.4', '1.5.5', '1.6.0', '1.6.3'].includes(info.version),
        `app.info.version=${info.version}`,
      );
      const demo = await page.evaluate(() => window.atlas.notebooks.importDemo());
      const listed = await page.evaluate(() => window.atlas.notebooks.list());
      check(
        'demo-import',
        Boolean(demo?.id) && listed.length === 2,
        `导入示例笔记（IPC 返回 ${demo?.name ?? 'null'}，列表 ${listed.length} 本）`,
      );
    } finally {
      await app.close();
    }
  }

  // 2) 注入 pending 范围题组，重新启动
  const injected = injectPendingScope();
  result.notebookId = injected.notebookId;
  result.imageId = injected.imageId;

  const { app, page } = await launch();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));

  try {
    // 打开数学笔记
    await page.locator('.notebook-card').filter({ hasText: MATH_NAME }).first().click();
    await page.waitForSelector('.notebook-title', { timeout: 20000 });
    await page.waitForTimeout(600);

    const banner = page.locator('.v14-banner', { hasText: '标记范围不确定' }).first();
    check('banner-visible', (await banner.count()) > 0, '范围不确定横幅出现');

    await page.getByRole('button', { name: '选择小题' }).click();
    await page.waitForSelector('.v14-scope-sheet', { timeout: 10000 });
    check('scope-dialog', true, '范围确认弹窗已打开');
    const viewButton = page.getByRole('button', { name: /查看原图并框选重识/ }).first();
    check('scope-dialog-view-button', (await viewButton.count()) > 0, '弹窗中提供「查看原图并框选重识」');
    await viewButton.click();
    await page.waitForSelector('.v14-scope-image-tool', { timeout: 15000 });
    check('image-tool-open', true, '框选重识工具已打开');

    // 标准图应已加载；记录旋转前尺寸
    const before = await page.evaluate(() => {
      const img = document.querySelector('.v14-scope-image-canvas img');
      return {
        src: img?.getAttribute('src') ?? '',
        width: img?.naturalWidth ?? 0,
        height: img?.naturalHeight ?? 0,
        guideCount: document.querySelectorAll('.v14-guide-box').length,
      };
    });
    check('image-loaded', before.width > 0 && before.height > 0, `标准图已加载 ${before.width}×${before.height}`);
    check('guide-box', before.guideCount > 0, `系统估计范围引导框 ${before.guideCount} 个`);

    // 旋转 90°
    await page.locator('.v14-scope-image-tool').getByRole('button', { name: /向右 90°/ }).click();
    await page.waitForTimeout(2600);
    const afterRotate = await page.evaluate(() => {
      const img = document.querySelector('.v14-scope-image-canvas img');
      return {
        src: img?.getAttribute('src') ?? '',
        width: img?.naturalWidth ?? 0,
        height: img?.naturalHeight ?? 0,
      };
    });
    const notebookAfterRotate = await page.evaluate((id) => window.atlas.notebooks.get(id), injected.notebookId);
    const rotatedImage = notebookAfterRotate.sourceImages.find((row) => row.id === injected.imageId);
    result.rotation = {
      before: { width: before.width, height: before.height, src: before.src },
      after: { width: afterRotate.width, height: afterRotate.height, src: afterRotate.src },
      appliedRotation: rotatedImage?.orientation?.appliedRotation ?? null,
    };
    check(
      'rotate-applied',
      rotatedImage?.orientation?.appliedRotation === 90,
      `rotation.appliedRotation=${rotatedImage?.orientation?.appliedRotation}`,
    );
    check(
      'rotate-preview-refreshed',
      afterRotate.src !== before.src &&
        afterRotate.width === before.height &&
        afterRotate.height === before.width,
      `预览刷新：${before.width}×${before.height} → ${afterRotate.width}×${afterRotate.height}，src ${afterRotate.src !== before.src ? '已变化' : '未变化'}`,
    );

    // media 响应必须 no-store，避免旋转后点开旧缓存
    const cacheHeaders = await page.evaluate(async (relPath) => {
      const url = `atlas://media/${String(relPath).replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`;
      const response = await fetch(url);
      return {
        status: response.status,
        cacheControl: response.headers.get('cache-control'),
        pragma: response.headers.get('pragma'),
      };
    }, rotatedImage?.relPath ?? '');
    result.cacheHeaders = cacheHeaders;
    check(
      'media-no-store',
      /no-store/i.test(cacheHeaders.cacheControl ?? ''),
      `media Cache-Control=${cacheHeaders.cacheControl}`,
    );

    // 画框
    const canvas = page.locator('.v14-scope-image-canvas').first();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('找不到图片画布');
    const startX = box.x + box.width * 0.24;
    const startY = box.y + box.height * 0.18;
    const endX = box.x + box.width * 0.72;
    const endY = box.y + box.height * 0.48;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(endX, endY, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    const boxCount = await page.locator('.v14-scope-image-canvas .region-box.is-static').count();
    result.drawing = { boxCount, box: { startX, startY, endX, endY } };
    check('draw-region', boxCount === 1, `拖拽画出 ${boxCount} 个框`);
    result.screenshots.tool = path.join(PREVIEW_DIR, 'v1.5-范围确认-框选重识.png');
    await page.screenshot({ path: result.screenshots.tool, fullPage: false });

    // v1.5.3：默认保存框选加入批量队列；旧单张立即识别入口保留为「仅识别这一张」。
    const saveButton = page.getByRole('button', { name: /保存框选（加入批量识别）/ }).first();
    const recognizeOneButton = page.getByRole('button', { name: /仅识别这一张/ }).first();
    check('batch-save-button', (await saveButton.count()) > 0, '存在「保存框选（加入批量识别）」按钮');
    check('recognize-one-button', (await recognizeOneButton.count()) > 0, '保留「仅识别这一张」旧入口');
    // 隔离根没有 API Key：单张识别预期给出可读错误，但框选先保存。
    await recognizeOneButton.click();
    await page.waitForTimeout(2200);
    const toastText = await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].map((row) => row.textContent ?? '').join('\n'),
    );
    const notebookAfterConfirm = await page.evaluate((id) => window.atlas.notebooks.get(id), injected.notebookId);
    const savedImage = notebookAfterConfirm.sourceImages.find((row) => row.id === injected.imageId);
    result.analyzeError = {
      toast: toastText.slice(0, 500),
      regions: savedImage?.regions?.length ?? 0,
      pendingStillThere: (notebookAfterConfirm.scope?.groups ?? []).some((group) => group.resolution === 'pending'),
    };
    check(
      'analyze-error-readable',
      /API Key|重新识别失败|模型/.test(toastText),
      `无 Key 时提示：${toastText.split('\n')[0].slice(0, 120)}`,
    );
    check('drawn-region-saved', (savedImage?.regions?.length ?? 0) === 1, `已保存 ${savedImage?.regions?.length ?? 0} 个框`);
    check('pending-preserved-on-failure', result.analyzeError.pendingStillThere, '无 Key 失败时不破坏待确认数据');

    // 关闭工具和弹窗，去原图页点开预览
    await page.locator('.v14-scope-image-tool .icon-btn').first().click();
    await page.waitForTimeout(300);
    if (await page.locator('.v14-scope-sheet').count()) {
      await page.locator('.v14-scope-sheet .icon-btn').first().click();
      await page.waitForTimeout(300);
    }
    await clickTab(page, '原图');
    const imageIndex = await page.evaluate(
      async ({ notebookId, imageId }) => {
        const notebook = await window.atlas.notebooks.get(notebookId);
        return notebook.sourceImages.findIndex((row) => row.id === imageId);
      },
      { notebookId: injected.notebookId, imageId: injected.imageId },
    );
    await page.locator('.thumb-card__media').nth(imageIndex).click();
    // v1.5：原图页点击照片先打开「全局图片查看器」（中央大图，可缩放拖动）；
    // 这里验证看到的就是旋转后的标准图，而不是浏览器缓存的旧图。
    await page.waitForSelector('.image-viewer__img', { timeout: 15000 });
    await page.waitForTimeout(700);
    const preview = await page.evaluate(() => {
      const img = document.querySelector('.image-viewer__img');
      return { width: img?.naturalWidth ?? 0, height: img?.naturalHeight ?? 0 };
    });
    const notebookForPreview = await page.evaluate((id) => window.atlas.notebooks.get(id), injected.notebookId);
    const previewImage = notebookForPreview.sourceImages.find((row) => row.id === injected.imageId);
    result.preview = {
      natural: preview,
      standard: { width: previewImage?.width, height: previewImage?.height },
    };
    check(
      'preview-after-rotation',
      preview.width === previewImage?.width && preview.height === previewImage?.height,
      `原图页点开预览=${preview.width}×${preview.height}，标准图=${previewImage?.width}×${previewImage?.height}`,
    );
    result.screenshots.preview = path.join(PREVIEW_DIR, 'v1.5-旋转后点开预览.png');
    await page.screenshot({ path: result.screenshots.preview, fullPage: false });
    // 原有「框选与划线」入口仍必须正常工作（v1.5 未破坏旧入口）。
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page
      .locator('.thumb-card')
      .nth(imageIndex)
      .locator('.thumb-card__bar .icon-btn')
      .first()
      .click();
    const regionEditorOpened = await page
      .waitForSelector('.region-canvas img', { timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    check('region-editor-still-opens', regionEditorOpened, '原图页「框选」仍打开框选编辑器');
    await page.mouse.click(6, 6);
    await page.waitForTimeout(300);

    check('console-errors', consoleErrors.length === 0, `console/page errors=${consoleErrors.length}`, consoleErrors.slice(0, 8));
    result.consoleErrors = consoleErrors;
  } catch (error) {
    fatal('smoke-scope-rerun', error);
  } finally {
    await app.close();
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const failed = checks.filter((row) => !row.ok);
    result.ok = failed.length === 0;
    result.summary = { total: checks.length, passed: checks.length - failed.length, failed: failed.length };
    fs.writeFileSync(path.join(REPORT_DIR, 'scope-rerun-smoke.json'), JSON.stringify(result, null, 2), 'utf8');
    console.log(`\n结果：${result.summary.passed}/${result.summary.total} PASS，${result.summary.failed} FAIL`);
    process.exitCode = result.ok ? 0 : 1;
  }
}

await main();


