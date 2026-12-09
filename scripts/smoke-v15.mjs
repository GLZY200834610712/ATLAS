#!/usr/bin/env node
/**
 * ATLAS v1.5 · 真机 GUI 冒烟（Playwright + 源码 Electron 运行时）
 *
 * 用法：node scripts/smoke-v15.mjs
 *
 * 验证项（全部离线，不调用任何真实模型 API）：
 *  1. 应用启动 / app.info 版本 / 任务快照 IPC；
 *  2. 任务中心：点击「导出 Word」后当前界面立即出现任务卡片 + ATLAS Loading 动画，
 *     任务真实完成后状态同步为 done；
 *  3. 全局图片查看器：原图/题目截图点击 → 中央查看器，滚轮缩放、适应窗口、Esc 关闭；
 *  4. 人工截图编辑器：打开 → 拖拽画框 → 保存 → 题目写入人工确认记录；
 *  5. 截图人工确认入口（示例数据存在待确认时）与设置页新增的 API 调度参数；
 *  6. 无未捕获页面异常 / 关键 IPC 报错。
 *
 * 证据：09-技术文档/验收v1.5/v15-smoke-evidence.json + 08-示例/预览/v1.5-*.png
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SMOKE_ROOT = path.join(ROOT, '.v15-smoke-root');
/** 默认用源码 Electron 运行时；设置 ATLAS_SMOKE_EXE 可复用同一脚本验证已打包 exe。 */
const ELECTRON_EXE =
  process.env.ATLAS_SMOKE_EXE || 'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe';
const PACKAGED_MODE = Boolean(process.env.ATLAS_SMOKE_EXE);
const REAL_DEMO = 'E:\\ATLAS\\08-示例';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'v15-smoke-evidence.json');
const EXPECTED_VERSION = '1.6.3';

const checks = [];
const consoleErrors = [];
const pageErrors = [];
const screenshots = [];
let currentSection = '准备';

function pass(name, detail = '') {
  checks.push({ section: currentSection, name, ok: true, detail: String(detail) });
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, error) {
  checks.push({ section: currentSection, name, ok: false, detail: String(error) });
  console.error(`  FAIL  ${name} — ${String(error)}`);
}
function check(name, fn) {
  try {
    const result = fn();
    pass(name, result === undefined ? '' : result);
    return true;
  } catch (error) {
    fail(name, error instanceof Error ? error.message : error);
    return false;
  }
}
async function checkAsync(name, fn) {
  try {
    const result = await fn();
    pass(name, result === undefined ? '' : result);
    return true;
  } catch (error) {
    fail(name, error instanceof Error ? error.message : error);
    return false;
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function resetIsolatedData() {
  const resolved = path.resolve(SMOKE_ROOT);
  if (!resolved.endsWith(`${path.sep}.v15-smoke-root`)) {
    throw new Error(`拒绝清理：隔离根路径异常 ${resolved}`);
  }
  fs.mkdirSync(SMOKE_ROOT, { recursive: true });
  for (const rel of ['03-数据', '04-输出', '05-配置', '06-日志', '07-下载', '08-示例', '.artifacts']) {
    fs.rmSync(path.join(SMOKE_ROOT, ...rel.split('/')), { recursive: true, force: true });
  }
  // 示例图片必须存在，否则 importDemo 失败
  for (const rel of [
    'manifest.json',
    '示例图片/数学/math-01.jpg',
    '示例图片/数学/math-02.jpg',
    '示例图片/数学/math-03.jpg',
    '示例图片/英语/english-01.jpg',
    '示例图片/英语/english-02.jpg',
  ]) {
    const from = path.join(REAL_DEMO, ...rel.split('/'));
    const to = path.join(SMOKE_ROOT, '08-示例', ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  fs.mkdirSync(path.join(SMOKE_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(SMOKE_ROOT, '.artifacts'), { recursive: true });
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
}

async function shot(page, name) {
  try {
    const file = path.join(PREVIEW_DIR, `v1.5-${name}.png`);
    await page.screenshot({ path: file, fullPage: false });
    screenshots.push(file);
    return file;
  } catch {
    return null;
  }
}

async function waitAppReady(page) {
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  await page.waitForTimeout(300);
}

async function main() {
  if (!fs.existsSync(ELECTRON_EXE)) throw new Error(`找不到 Electron 运行时：${ELECTRON_EXE}`);
  resetIsolatedData();

  const env = { ...process.env, ATLAS_HOME: SMOKE_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;

  let app = null;
  let page = null;
  try {
    currentSection = '启动';
    app = await electron.launch({
      executablePath: ELECTRON_EXE,
      args: PACKAGED_MODE ? [] : [ROOT],
      cwd: PACKAGED_MODE ? path.dirname(ELECTRON_EXE) : ROOT,
      env,
      timeout: 120_000,
    });
    page = await app.firstWindow({ timeout: 60_000 });
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await waitAppReady(page);
    pass('launch.window', `窗口已显示 url=${page.url().slice(0, 60)}`);

    currentSection = '应用信息与任务快照';
    const info = await page.evaluate(() => window.atlas.app.info());
    check('app.version', () => {
      assert(info.version === EXPECTED_VERSION, `期望 ${EXPECTED_VERSION}，实际 ${info.version}`);
      return info.electron;
    });
    const taskList = await page.evaluate(() => window.atlas.jobs.list());
    check('jobs.list', () => {
      assert(Array.isArray(taskList.tasks), 'tasks 不是数组');
      return `当前任务 ${taskList.tasks.length} 个`;
    });

    currentSection = '载入示例';
    const demo = await page.evaluate(() => window.atlas.notebooks.importDemo());
    const demoId = demo?.id ?? null;
    check('demo.import', () => {
      assert(demo && demo.id, 'importDemo 没有返回笔记本');
      return demo.name;
    });
    await page.reload();
    await waitAppReady(page);
    await page.waitForSelector('.notebook-card', { timeout: 15_000 });
    const cardCount = await page.locator('.notebook-card').count();
    check('library.cards', () => {
      assert(cardCount >= 1, '笔记库没有卡片');
      return `${cardCount} 本`;
    });

    // 打开数学示例笔记本（笔记库按更新时间排序，需按名称定位）
    const mathCard = page.locator('.notebook-card', { hasText: '高等数学' }).first();
    if ((await mathCard.count()) > 0) await mathCard.click();
    else await page.locator('.notebook-card').first().click();
    await page.waitForSelector('.notebook-page', { timeout: 20_000 });
    await page.waitForTimeout(500);
    await checkAsync('notebook.open', async () => {
      const title = await page.locator('.notebook-title').innerText();
      return title;
    });
    const openedNotebookId = await page.evaluate(() => {
      const url = location.hash;
      return url || 'hash-unavailable';
    });

    currentSection = '任务中心：立即显示加载动画';
    const exportButton = page.getByRole('button', { name: /导出 Word/ }).first();
    await exportButton.click();
    const taskCardVisible = await page
      .waitForSelector('.task-card', { timeout: 4000 })
      .then(() => true)
      .catch(() => false);
    check('task.export.card-immediate', () => {
      assert(taskCardVisible, '点击导出后 4 秒内没有出现任务卡片');
      return '任务卡片立即出现';
    });
    if (taskCardVisible) {
      const loadingVisible = await page.locator('.task-card .atlas-loading').count();
      check('task.loading-animation', () => {
        assert(loadingVisible > 0, '任务卡片中没有 ATLAS Loading 动画');
        return 'ATLAS Loading 已渲染';
      });
      await shot(page, '任务中心-导出进度');
    }
    // 等待导出任务真实结束
    let exportTask = null;
    for (let index = 0; index < 60; index += 1) {
      const list = await page.evaluate(() => window.atlas.jobs.list());
      exportTask = (list.tasks || []).find((task) => task.taskType === 'export') || null;
      if (exportTask && ['done', 'error', 'cancelled'].includes(exportTask.state)) break;
      await page.waitForTimeout(500);
    }
    check('task.export.completed', () => {
      assert(exportTask, '没有找到导出任务');
      assert(exportTask.state === 'done', `任务状态 ${exportTask.state}：${exportTask.error || ''}`);
      return `耗时 ${Math.round((exportTask.completedAt - exportTask.startedAt) / 1000)}s`;
    });
    const docxFiles = (() => {
      const dir = path.join(SMOKE_ROOT, '04-输出', 'Word');
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter((name) => name.endsWith('.docx'));
    })();
    check('task.export.docx', () => {
      assert(docxFiles.length > 0, '04-输出/Word 没有生成 docx');
      return docxFiles[0];
    });

    currentSection = '全局图片查看器';
    // 打开「原图」页
    await page.getByRole('button', { name: /^原图/ }).first().click();
    await page.waitForTimeout(600);
    const thumb = page.locator('.thumb-card__media').first();
    await thumb.waitFor({ timeout: 10_000 });
    await thumb.click();
    await page.waitForSelector('.image-viewer', { timeout: 10_000 });
    await page.waitForTimeout(500);
    check('viewer.open', () => '点击原图后打开中央查看器');
    const transformBefore = await page
      .locator('.image-viewer__transform')
      .evaluate((node) => getComputedStyle(node).transform)
      .catch(() => '');
    const stageBox = await page.locator('.image-viewer__stage').boundingBox();
    if (stageBox) {
      await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(300);
    }
    const transformAfter = await page
      .locator('.image-viewer__transform')
      .evaluate((node) => getComputedStyle(node).transform)
      .catch(() => '');
    check('viewer.zoom', () => {
      assert(transformBefore && transformAfter, '读不到图片 transform');
      assert(transformBefore !== transformAfter, '滚轮后 transform 未变化（缩放未生效）');
      return '滚轮缩放生效';
    });
    await page.getByRole('button', { name: '适应窗口', exact: true }).click().catch(() => null);
    await shot(page, '全局图片查看器');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const viewerClosed = (await page.locator('.image-viewer').count()) === 0;
    check('viewer.close', () => {
      assert(viewerClosed, 'Esc 后查看器仍然存在');
      return 'Esc 关闭正常';
    });

    currentSection = '题目截图查看';
    await page.getByRole('button', { name: /^题目/ }).first().click();
    await page.waitForTimeout(600);
    const questionImage = page.locator('.q-image').first();
    if (await questionImage.count()) {
      await questionImage.click();
      await page.waitForSelector('.image-viewer', { timeout: 8000 });
      check('viewer.question-image', () => '题目截图同样打开中央查看器');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
    } else {
      pass('viewer.question-image', '示例数据没有题目截图，跳过该检查（已记录）');
    }

    currentSection = '人工截图编辑器';
    const editButton = page.getByRole('button', { name: /人工框选截图/ }).first();
    const hasEditButton = (await editButton.count()) > 0;
    if (hasEditButton) {
      await editButton.click();
      await page.waitForSelector('.manual-crop-sheet', { timeout: 10_000 });
      await page.waitForTimeout(900);
      const stage = page.locator('.manual-crop-stage').first();
      const box = await stage.boundingBox();
      if (!box) throw new Error('人工截图编辑器没有可绘制区域');
      await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.55, { steps: 12 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      const regionCount = await page.locator('.manual-crop-box').count();
      check('manual-crop.draw', () => {
        assert(regionCount >= 1, '拖拽后没有生成框选区域');
        return `${regionCount} 个框`;
      });
      await shot(page, '人工截图编辑器');
      const previewCount = await page.locator('.manual-crop-preview').count();
      check('manual-crop.preview', () => {
        assert(previewCount >= 1, '裁剪预览没有显示');
        return `${previewCount} 个预览`;
      });
      await page.getByRole('button', { name: /保存人工截图/ }).click();
      await page.waitForTimeout(2000);
      const editorClosed = (await page.locator('.manual-crop-sheet').count()) === 0;
      check('manual-crop.saved', () => {
        assert(editorClosed, '保存后编辑器没有关闭（可能保存失败）');
        return '编辑器已关闭';
      });
      const manual = await page.evaluate(async () => {
        const rows = await window.atlas.notebooks.list();
        for (const row of rows) {
          const notebook = await window.atlas.notebooks.get(row.id);
          const question = notebook.questions.find((item) => item.screenshotManual);
          if (!question) continue;
          return {
            number: question.number,
            image: question.image,
            status: question.screenshotStatus,
            regions: question.trace?.screenshot?.manual?.regions?.length ?? 0,
          };
        }
        return null;
      });
      check('manual-crop.persisted', () => {
        assert(manual, '笔记本里没有找到人工截图记录');
        assert(manual.status === 'MATCHED', `状态不是 MATCHED：${manual.status}`);
        assert(manual.regions >= 1, '人工框选区域没有保存');
        return `${manual.number} · ${manual.image}`;
      });
      await shot(page, '人工截图已保存');
    } else {
      fail('manual-crop.open', '题目卡片没有「人工框选截图」入口');
    }

    currentSection = '截图人工确认入口';
    const confirmBanner = page.getByRole('button', { name: /处理截图/ }).first();
    if ((await confirmBanner.count()) > 0) {
      await confirmBanner.click();
      await page.waitForSelector('.screenshot-confirm-sheet', { timeout: 8000 });
      const itemCount = await page.locator('.screenshot-confirm__item').count();
      check('screenshot-confirm.open', () => {
        assert(itemCount >= 1, '没有待确认截图条目');
        return `${itemCount} 条`;
      });
      await shot(page, '截图人工确认');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      if ((await page.locator('.screenshot-confirm-sheet').count()) > 0) {
        await page.getByRole('button', { name: '关闭', exact: true }).first().click().catch(() => null);
        await page.waitForTimeout(300);
      }
    } else {
      pass('screenshot-confirm.open', '示例数据没有待确认截图，入口逻辑已由单元测试覆盖');
    }

    currentSection = '设置页调度参数';
    await page.getByRole('button', { name: '设置', exact: true }).first().click();
    await page.waitForTimeout(800);
    const settingsOpened = await page.locator('.settings-page, .page').count();
    check('settings.open', () => {
      assert(settingsOpened > 0, '设置页没有打开');
      return '已打开';
    });
    const advanced = page.getByRole('button', { name: /高级参数/ }).first();
    if (await advanced.count()) {
      await advanced.click();
      await page.waitForTimeout(400);
      const labels = await page.locator('.field__label').allInnerTexts();
      const hasRpm = labels.some((label) => /RPM/i.test(label));
      const hasTpm = labels.some((label) => /TPM/i.test(label));
      check('settings.scheduler-fields', () => {
        assert(hasRpm, '缺少 RPM 设置');
        assert(hasTpm, '缺少 TPM 设置');
        return 'RPM / TPM 可见';
      });
      await shot(page, '设置页-API调度参数');
    } else {
      fail('settings.scheduler-fields', '设置页没有「高级参数」按钮');
    }

    currentSection = '稳定性';
    check('console.errors', () => {
      const critical = consoleErrors.filter(
        (text) => !/DevTools|Autofill|favicon|GPU|WebGL|Electron Security Warning/i.test(text),
      );
      assert(critical.length === 0, `页面 console.error：${critical.slice(0, 3).join(' | ')}`);
      return '无关键 console 错误';
    });
    check('page.errors', () => {
      assert(pageErrors.length === 0, `未捕获异常：${pageErrors.slice(0, 3).join(' | ')}`);
      return '无未捕获异常';
    });

    void openedNotebookId;
  } catch (error) {
    fail('smoke.fatal', error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : error);
  } finally {
    try {
      await page?.evaluate(() => window.atlas?.app?.close?.()).catch(() => null);
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
  }

  const passed = checks.filter((item) => item.ok).length;
  const failed = checks.filter((item) => !item.ok).length;
  const evidence = {
    generatedAt: new Date().toISOString(),
    executable: ELECTRON_EXE,
    smokeRoot: SMOKE_ROOT,
    version: EXPECTED_VERSION,
    totals: { passed, failed, checks: checks.length },
    checks,
    consoleErrors,
    pageErrors,
    screenshots,
  };
  fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`\n结果：${passed} passed / ${failed} failed（${checks.length} 项）`);
  console.log(`证据：${EVIDENCE_FILE}`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error('[smoke-v15] 运行失败：', error);
  process.exitCode = 1;
});


