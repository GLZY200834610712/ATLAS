#!/usr/bin/env node
/**
 * ATLAS v1.4 · 打包产物真机 GUI 冒烟（Playwright + 已打包的 ATLAS.exe）
 *
 * 用法（工作目录 = 仓库根目录，Node 需 ≥ 22.18 以支持原生 TS 类型擦除）：
 *   node scripts/smoke-ui.mjs
 *
 * 做什么：
 *   1. 用隔离数据根 `.smoke-root` 启动 `E:\ATLAS\01-程序\ATLAS\ATLAS.exe`（真实 Electron 窗口）；
 *   2. 通过 `window.atlas` 真机验证 v1.4：app.info / importDemo / 手动旋转坐标一致性 /
 *      调试报告重建 / Word 导出（含 DOCX 原生公式校验）；
 *   3. v1.4 Track A 补充：EXIF 1..8 裸机导入行为（重点 6/3/8 不能被解码器重复旋转）；
 *   4. UI 冒烟：打开示例笔记本 →「笔记 / 题目 / 原图」tab 截图与 v1.4 新元素检查；
 *   5. 证据写入 `E:\ATLAS\09-技术文档\验收v1.5\ui-smoke-evidence.json`，截图写入
 *      `E:\ATLAS\08-示例\预览\`，退出码 = 是否有 FAIL。
 *
 * 约束：
 *   - 不修改任何生产源码；只读源码里的纯函数（shared/coords、electron/lib/exif、docx-verify）；
 *   - 必须在隔离数据根启动，绝不触碰真实用户数据（脚本会先清理 .smoke-root 下的运行数据）；
 *   - 不调用任何需要 API Key 的接口（识别 / 重识别 / recrop / resolveScope / autoOrient）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

// 生产代码里的纯函数（只读 import，用于独立计算期望值 / 校验产物）
import { readImageHeaderFromFile } from '../electron/lib/exif.ts';
import { rotateRect } from '../shared/coords.ts';
import { verifyDocxFile } from '../electron/lib/docx-verify.ts';

/* ------------------------------------------------------------------ */
/* 常量与路径                                                           */
/* ------------------------------------------------------------------ */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SMOKE_ROOT = path.join(ROOT, '.smoke-root');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const APP_ASAR = 'E:\\ATLAS\\01-程序\\ATLAS\\resources\\app.asar';
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const REPORT_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const EXIF_DIR = path.join(ROOT, 'tests', 'fixtures', 'exif');
const ARTIFACT_DIR = path.join(SMOKE_ROOT, '.smoke-artifacts');
const EVIDENCE_FILE = path.join(REPORT_DIR, 'ui-smoke-evidence.json');
const SHOT_NOTES = path.join(PREVIEW_DIR, 'v1.5-冒烟-笔记页.png');
const SHOT_QUESTIONS = path.join(PREVIEW_DIR, 'v1.5-冒烟-题目页.png');
const SHOT_IMAGES = path.join(PREVIEW_DIR, 'v1.5-冒烟-原图页.png');

const STATUS_ENUM = ['MATCHED', 'RECOVERED', 'PAGE_FALLBACK', 'PENDING_REVIEW', 'NOT_FOUND'];
const MATH_NOTEBOOK_NAME = '高等数学 · 导数与立体几何';
const ENGLISH_NOTEBOOK_NAME = '高中英语 · Unit 3 阅读与语法';

/* ------------------------------------------------------------------ */
/* 结果收集                                                             */
/* ------------------------------------------------------------------ */

const checks = [];
let currentSection = '准备';
const consoleErrors = [];
const consoleWarnings = [];
const pageErrors = [];
const requestFailures = [];
let mainStdout = '';
let mainStderr = '';
const evidence = {
  generatedAt: null,
  executable: APP_EXE,
  smokeRoot: SMOKE_ROOT,
  appInfo: null,
  demo: null,
  rotation: null,
  debugReport: null,
  docx: null,
  exif: null,
  ui: null,
  console: null,
  process: null,
  screenshots: {},
  artifacts: {},
};
const startedAt = Date.now();
const logLines = [];

function section(name) {
  currentSection = name;
  log(`\n—— ${name} ——`);
}

function log(message) {
  const line = String(message);
  logLines.push(line);
  console.log(line);
}

function check(id, ok, detail, data) {
  const entry = { section: currentSection, id, ok: Boolean(ok), detail: String(detail ?? ''), at: Date.now() };
  if (data !== undefined) entry.data = data;
  checks.push(entry);
  log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`);
  return Boolean(ok);
}

function pass(id, detail, data) {
  return check(id, true, detail, data);
}

function fail(id, detail, data) {
  return check(id, false, detail, data);
}

function fatal(id, error) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  return fail(id, message.slice(0, 4000));
}

/* ------------------------------------------------------------------ */
/* 文件 / 数据工具                                                       */
/* ------------------------------------------------------------------ */

function relToAbs(relPath) {
  if (!relPath) return '';
  return path.join(SMOKE_ROOT, ...String(relPath).split('/'));
}

function relExists(relPath) {
  if (!relPath) return false;
  const abs = relToAbs(relPath);
  try {
    return fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size > 0;
  } catch {
    return false;
  }
}

function fileSha(absPath) {
  try {
    if (!fs.existsSync(absPath)) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function fileBytes(absPath) {
  try {
    return fs.statSync(absPath).size;
  } catch {
    return null;
  }
}

function imageSize(absPath) {
  try {
    const header = readImageHeaderFromFile(absPath);
    if (!header || header.format !== 'jpeg' || !header.width || !header.height) return null;
    return { width: header.width, height: header.height };
  } catch {
    return null;
  }
}

function writeArtifact(name, value) {
  try {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    const file = path.join(ARTIFACT_DIR, name);
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    return file;
  } catch {
    return null;
  }
}

function bboxClose(actual, expected, tolerance = 1e-6) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length < 4 || expected.length < 4) return false;
  for (let index = 0; index < 4; index += 1) {
    const a = Number(actual[index]);
    const b = Number(expected[index]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > tolerance) return false;
  }
  return true;
}

function f4(values) {
  return Array.isArray(values) ? values.slice(0, 4).map((v) => Number(Number(v).toFixed(6))) : values;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetIsolatedData() {
  const rootResolved = path.resolve(SMOKE_ROOT);
  if (!rootResolved.endsWith(`${path.sep}.smoke-root`)) {
    throw new Error(`拒绝清理：隔离根路径异常 ${rootResolved}`);
  }
  fs.mkdirSync(SMOKE_ROOT, { recursive: true });
  for (const rel of ['03-数据', '04-输出', '06-日志', '07-下载', '05-配置/运行时数据', '.smoke-artifacts']) {
    const abs = path.resolve(path.join(SMOKE_ROOT, rel));
    if (!abs.startsWith(rootResolved + path.sep)) throw new Error(`拒绝清理越界路径：${abs}`);
    fs.rmSync(abs, { recursive: true, force: true });
  }
  // 示例图片必须存在，否则 importDemo 会失败
  for (const rel of [
    '08-示例/示例图片/数学/math-01.jpg',
    '08-示例/示例图片/数学/math-02.jpg',
    '08-示例/示例图片/数学/math-03.jpg',
    '08-示例/示例图片/英语/english-01.jpg',
    '08-示例/示例图片/英语/english-02.jpg',
    '05-配置/settings.json',
  ]) {
    const abs = path.join(SMOKE_ROOT, ...rel.split('/'));
    if (!fs.existsSync(abs)) throw new Error(`隔离数据根缺少文件：${abs}（请先准备 .smoke-root）`);
  }
}

/** 从隔离根读 notebook.json（用于验证 IPC 返回值确实落盘）。 */
function readNotebookJson(notebookId) {
  const file = path.join(SMOKE_ROOT, '03-数据', 'notebooks', notebookId, 'notebook.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 取某 notebook 里题目截图状态统计（与 exporter 的 screenshot 汇总口径一致）。 */
function screenshotCounts(notebook) {
  const counts = { total: 0, matched: 0, recovered: 0, pageFallback: 0, pendingReview: 0, notFound: 0 };
  for (const question of notebook?.questions ?? []) {
    counts.total += 1;
    const status =
      question.screenshotStatus ??
      question.trace?.screenshot?.status ??
      ({ verified: 'MATCHED', corrected: 'RECOVERED', repaired: 'RECOVERED', unverified: 'PENDING_REVIEW', failed: 'NOT_FOUND' })[
        question.cropStatus
      ];
    if (status === 'MATCHED') counts.matched += 1;
    else if (status === 'RECOVERED') counts.recovered += 1;
    else if (status === 'PAGE_FALLBACK') counts.pageFallback += 1;
    else if (status === 'PENDING_REVIEW') counts.pendingReview += 1;
    else if (status === 'NOT_FOUND') counts.notFound += 1;
  }
  return counts;
}

function shortQuestionId(questionId) {
  const compact = String(questionId || '').replace(/[^a-zA-Z0-9]/g, '');
  return (compact.slice(-6) || 'unknown').toUpperCase();
}

/**
 * EXIF fixture 的四角颜色块（见 scripts/make-fixtures.py）：
 * 左上红、右上蓝、左下绿、右下黄；旋转后像素颜色位置可精确预测。
 */
const CORNER_PALETTE = {
  red: [210, 40, 40],
  blue: [30, 80, 200],
  green: [30, 160, 80],
  yellow: [235, 175, 35],
};

/**
 * 真机像素级方向校验：用打包版主进程的 nativeImage 读标准图，
 * 按「存储图像四角色块中心 → 顺时针旋转 rotation」的期望位置取色，
 * 验证标准图内容确实被转正且只转了一次（不是仅尺寸互换）。
 */
async function samplePixelOrientation(appRef, filePath, stored, rotation) {
  const width = stored.width;
  const height = stored.height;
  const storedPoints = {
    red: [32, 32],
    blue: [width - 32, 32],
    green: [32, height - 32],
    yellow: [width - 32, height - 32],
  };
  const mapPoint = (x, y) => {
    if (rotation === 90) return [height - 1 - y, x];
    if (rotation === 180) return [width - 1 - x, height - 1 - y];
    if (rotation === 270) return [y, width - 1 - x];
    return [x, y];
  };
  const points = Object.entries(storedPoints).map(([name, [x, y]]) => {
    const [nextX, nextY] = mapPoint(x, y);
    return { name, x: Math.round(nextX), y: Math.round(nextY) };
  });
  const sampled = await appRef.evaluate(({ nativeImage }, args) => {
    const image = nativeImage.createFromPath(args.filePath);
    if (image.isEmpty()) return null;
    const size = image.getSize();
    const bitmap = image.toBitmap();
    const at = (x, y) => {
      const xx = Math.max(0, Math.min(size.width - 1, x));
      const yy = Math.max(0, Math.min(size.height - 1, y));
      const index = (yy * size.width + xx) * 4;
      return [bitmap[index], bitmap[index + 1], bitmap[index + 2]];
    };
    return { size, pixels: args.points.map((point) => ({ name: point.name, bgra: at(point.x, point.y) })) };
  }, { filePath, points });
  if (!sampled) return { ok: false, reason: 'nativeImage 无法解码标准图', size: null, pixels: [] };
  const classify = (rgb) => {
    let best = null;
    let bestDistance = Infinity;
    for (const [name, reference] of Object.entries(CORNER_PALETTE)) {
      const distance =
        (rgb[0] - reference[0]) ** 2 + (rgb[1] - reference[1]) ** 2 + (rgb[2] - reference[2]) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = name;
      }
    }
    return { name: best, distance: Math.round(Math.sqrt(bestDistance)) };
  };
  // nativeImage.toBitmap() 的通道顺序在不同平台/版本可能是 BGRA 或 RGBA，两种都尝试。
  const interpretations = {
    BGRA: (pixel) => [pixel.bgra[2], pixel.bgra[1], pixel.bgra[0]],
    RGBA: (pixel) => [pixel.bgra[0], pixel.bgra[1], pixel.bgra[2]],
  };
  let bestPass = null;
  const pixelRows = [];
  for (const [order, toRgb] of Object.entries(interpretations)) {
    const rows = sampled.pixels.map((pixel) => {
      const rgb = toRgb(pixel);
      return { expected: pixel.name, rgb, ...classify(rgb) };
    });
    const matched = rows.filter((row) => row.name === row.expected).length;
    pixelRows.push({ order, matched, rows });
    if (!bestPass || matched > bestPass.matched) bestPass = { order, matched, rows };
  }
  return {
    ok:
      bestPass.matched === Object.keys(CORNER_PALETTE).length &&
      sampled.size?.width === (rotation === 90 || rotation === 270 ? stored.height : stored.width) &&
      sampled.size?.height === (rotation === 90 || rotation === 270 ? stored.width : stored.height),
    size: sampled.size,
    channelOrder: bestPass.order,
    matched: bestPass.matched,
    expectedCount: Object.keys(CORNER_PALETTE).length,
    pixels: bestPass.rows,
  };
}

/* ------------------------------------------------------------------ */
/* Playwright / IPC 工具                                                */
/* ------------------------------------------------------------------ */

async function callApi(page, fn, arg) {
  return page.evaluate(fn, arg);
}

async function callApiWithLabel(page, label, fn, arg) {
  try {
    const value = await callApi(page, fn, arg);
    return { ok: true, value };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message, label };
  }
}

/* ------------------------------------------------------------------ */
/* 主流程                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  resetIsolatedData();

  section('0. 打包产物预检');
  const exeStat = fs.existsSync(APP_EXE) ? fs.statSync(APP_EXE) : null;
  const asarStat = fs.existsSync(APP_ASAR) ? fs.statSync(APP_ASAR) : null;
  check('package.exe.exists', Boolean(exeStat) && exeStat.size > 50_000_000, `ATLAS.exe ${exeStat ? exeStat.size : 0} bytes, mtime=${exeStat?.mtime?.toISOString?.() ?? 'n/a'}`);
  check('package.asar.exists', Boolean(asarStat) && asarStat.size > 1_000_000, `resources/app.asar ${asarStat ? asarStat.size : 0} bytes, mtime=${asarStat?.mtime?.toISOString?.() ?? 'n/a'}`);
  let packagedVersion = null;
  let asarMainSha = null;
  let asarMainIntegrity = null;
  try {
    const buffer = fs.readFileSync(APP_ASAR);
    const headerPickleSize = buffer.readUInt32LE(4);
    const jsonLength = buffer.readUInt32LE(12);
    const header = JSON.parse(buffer.subarray(16, 16 + jsonLength).toString('utf8'));
    // 数据区起点 = 8（pickle 前两段）+ header pickle 长度；不能用 16+jsonLength（差 1 字节）。
    const dataStart = 8 + headerPickleSize;
    const entry = header.files['package.json'];
    const pkg = JSON.parse(
      buffer.subarray(dataStart + Number(entry.offset), dataStart + Number(entry.offset) + entry.size).toString('utf8'),
    );
    packagedVersion = pkg.version;
    const mainEntry = header.files['main.cjs'];
    if (mainEntry) {
      const mainBuffer = buffer.subarray(dataStart + Number(mainEntry.offset), dataStart + Number(mainEntry.offset) + mainEntry.size);
      asarMainSha = crypto.createHash('sha256').update(mainBuffer).digest('hex');
      asarMainIntegrity = mainEntry.integrity?.hash ?? null;
    }
  } catch (error) {
    packagedVersion = `解析失败：${String(error)}`;
  }
  check(
    'package.asar.version',
    ['1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.5.2', '1.5.3', '1.5.4', '1.5.5', '1.6.0', '1.6.3'].includes(packagedVersion),
    `asar 内 package.json version=${packagedVersion}`,
  );
  const buildMainAbs = path.join(ROOT, 'build', 'main.cjs');
  const buildMainSha = fileSha(buildMainAbs);
  check(
    'package.asar-main-matches-build',
    Boolean(asarMainSha) && asarMainSha === buildMainSha && asarMainSha === asarMainIntegrity,
    `asar 内 main.cjs sha=${asarMainSha?.slice(0, 16)}…，build/main.cjs sha=${buildMainSha?.slice(0, 16)}…，asar integrity=${asarMainIntegrity?.slice(0, 16)}…（三者应一致）`,
  );
  const sourceDirs = ['electron', 'shared', 'src'].map((dir) => path.join(ROOT, dir));
  let newestSourceMtime = 0;
  let newestSourceFile = '';
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) {
        const stat = fs.statSync(abs);
        if (stat.mtimeMs > newestSourceMtime) {
          newestSourceMtime = stat.mtimeMs;
          newestSourceFile = path.relative(ROOT, abs);
        }
      }
    }
  };
  for (const dir of sourceDirs) if (fs.existsSync(dir)) walk(dir);
  const buildMtime = fs.existsSync(buildMainAbs) ? fs.statSync(buildMainAbs).mtimeMs : 0;
  const distMtime = fs.existsSync(path.join(ROOT, 'dist', 'index.html')) ? fs.statSync(path.join(ROOT, 'dist', 'index.html')).mtimeMs : 0;
  check(
    'package.build-newer-than-source',
    buildMtime >= newestSourceMtime && distMtime >= newestSourceMtime,
    `最新源码=${newestSourceFile}@${new Date(newestSourceMtime).toISOString()}；build/main.cjs@${new Date(buildMtime).toISOString()}；dist/index.html@${new Date(distMtime).toISOString()}（冻结后打包，build/dist 均应晚于源码）`,
  );
  evidence.package = {
    exe: { path: APP_EXE, bytes: exeStat?.size ?? null, mtime: exeStat?.mtime?.toISOString?.() ?? null, sha256: fileSha(APP_EXE) },
    asar: { path: APP_ASAR, bytes: asarStat?.size ?? null, mtime: asarStat?.mtime?.toISOString?.() ?? null, sha256: fileSha(APP_ASAR) },
    asarMainSha,
    buildMainSha,
    buildMainMtime: new Date(buildMtime).toISOString(),
    distMtime: new Date(distMtime).toISOString(),
    newestSource: { file: newestSourceFile, mtime: new Date(newestSourceMtime).toISOString() },
    packagedVersion,
  };

  section('1. 启动真实 Electron 窗口（隔离数据根）');
  const childEnv = { ...process.env, ATLAS_HOME: SMOKE_ROOT };
  // DSH 运行环境自带 ELECTRON_RUN_AS_NODE=1，会让打包后的 exe 以纯 Node 模式启动，必须剔除。
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.NODE_OPTIONS;
  delete childEnv.NODE_USE_ENV_PROXY;
  delete childEnv.DSH_NODE_EXECUTABLE;

  let app = null;
  let page = null;
  try {
    app = await electron.launch({
      executablePath: APP_EXE,
      args: [],
      cwd: path.dirname(APP_EXE),
      env: childEnv,
      timeout: 120_000,
    });
    pass('launch.process', `Electron 进程已启动 pid=${app.process().pid}`);
    app.process().stdout?.on('data', (chunk) => {
      mainStdout += String(chunk);
    });
    app.process().stderr?.on('data', (chunk) => {
      mainStderr += String(chunk);
    });

    page = await app.firstWindow({ timeout: 60_000 });
    page.setDefaultTimeout(20_000);
    page.on('console', (message) => {
      const entry = {
        type: message.type(),
        text: message.text().slice(0, 2000),
        location: message.location(),
      };
      if (message.type() === 'error') consoleErrors.push(entry);
      else if (message.type() === 'warning') consoleWarnings.push(entry);
    });
    page.on('pageerror', (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 4000)));
    page.on('requestfailed', (request) => {
      requestFailures.push({
        url: request.url().slice(0, 500),
        error: request.failure()?.errorText ?? '',
      });
    });

    pass('launch.window', `窗口已出现 url=${page.url()}`);
    // ready-to-show 是异步的：轮询主进程直到窗口真正显示（最多 10s），避免用创建瞬间的 show:false 误判。
    let windowInfo = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      windowInfo = await app.evaluate(async ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((win) => ({
          title: win.getTitle(),
          visible: win.isVisible(),
          bounds: win.getBounds(),
        })),
      );
      if (Array.isArray(windowInfo) && windowInfo.length === 1 && windowInfo[0].visible) break;
      await sleep(100);
    }
    check(
      'launch.window.visible',
      Array.isArray(windowInfo) && windowInfo.length === 1 && windowInfo[0].visible,
      `窗口数量=${windowInfo?.length}，visible=${windowInfo?.[0]?.visible}，bounds=${JSON.stringify(windowInfo?.[0]?.bounds)}`,
      windowInfo,
    );

    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('.page-title', { timeout: 60_000 });
    await page.waitForSelector('.splash', { state: 'detached', timeout: 25_000 }).catch(() => {});

    const info = await callApi(page, () => window.atlas.app.info());
    evidence.appInfo = info;
    check(
      'app.info.version',
      ['1.4.0', '1.4.1', '1.5.0', '1.5.1', '1.5.2', '1.5.3', '1.5.4', '1.5.5', '1.6.0', '1.6.3'].includes(info?.version),
      `version=${info?.version}`,
    );
    check('app.info.packaged', info?.packaged === true, `packaged=${info?.packaged}`);
    const dataRootResolved = path.resolve(String(info?.dataRoot ?? ''));
    check(
      'app.info.dataRoot',
      dataRootResolved.toLowerCase() === path.resolve(SMOKE_ROOT).toLowerCase(),
      `dataRoot=${info?.dataRoot}（期望 .smoke-root）`,
    );
    check(
      'app.info.electron',
      typeof info?.electron === 'string' && info.electron.startsWith('38.'),
      `electron=${info?.electron} chrome=${info?.chrome}`,
    );

    const shellText = await page.evaluate(() => document.body.innerText.slice(0, 4000));
    check(
      'ui.library.rendered',
      shellText.includes('笔记库') && shellText.includes('ATLAS'),
      `笔记库首屏已渲染（${shellText.length} chars）`,
    );
    check('console.no-errors.before-tests', consoleErrors.length === 0, `console error ${consoleErrors.length} 条`, consoleErrors.slice(0, 10));

    /* ---------------- 2. importDemo ---------------- */
    section('2. importDemo 示例笔记本');
    const demoCall = await callApiWithLabel(page, 'importDemo', () => window.atlas.notebooks.importDemo());
    if (!demoCall.ok) {
      fail('demo.importDemo', `importDemo 抛错：${demoCall.error}`);
    } else {
      const demoReturn = demoCall.value;
      evidence.demo = { importDemoReturn: demoReturn ? { id: demoReturn.id, name: demoReturn.name, kind: demoReturn.kind } : null };
      pass('demo.importDemo.return', `返回笔记本 name=${demoReturn?.name} id=${demoReturn?.id}`);
      const summaries = await callApi(page, () => window.atlas.notebooks.list());
      evidence.demo.summaries = summaries.map((row) => ({ id: row.id, name: row.name, subject: row.subject, kind: row.kind, stats: row.stats }));
      const names = summaries.map((row) => row.name);
      check(
        'demo.list.two-notebooks',
        summaries.length === 2 && names.includes(MATH_NOTEBOOK_NAME) && names.includes(ENGLISH_NOTEBOOK_NAME),
        `list() 返回 ${summaries.length} 本：${names.join(' / ')}`,
        names,
      );
      const mathSummary = summaries.find((row) => row.name === MATH_NOTEBOOK_NAME);
      const englishSummary = summaries.find((row) => row.name === ENGLISH_NOTEBOOK_NAME);
      check(
        'demo.subjects',
        mathSummary?.subject === 'math' && mathSummary?.kind === 'stem' && englishSummary?.subject === 'english' && englishSummary?.kind === 'english',
        `数学=${mathSummary?.subject}/${mathSummary?.kind}，英语=${englishSummary?.subject}/${englishSummary?.kind}`,
      );
      // IPC 约定：importDemo 只返回第一本（数学），UI 靠 list() 展示两本，这里如实记录。
      evidence.demo.ipcReturnsSingleNotebook = Boolean(demoReturn);
      const math = await callApi(page, (id) => window.atlas.notebooks.get(id), mathSummary.id);
      evidence.demo.mathStats = math.stats;
      evidence.demo.mathImageCount = math.sourceImages.length;
      evidence.demo.mathQuestionCount = math.questions.length;
      writeArtifact('math-notebook-imported.json', math);
      evidence.artifacts.mathNotebookImported = 'math-notebook-imported.json';

      check('demo.math.sourceImages>=3', math.sourceImages.length >= 3, `sourceImages=${math.sourceImages.length}`);

      // 每张图：原图/标准图落盘 + 尺寸 + 初始方向记录
      math.sourceImages.forEach((image, index) => {
        const originalAbs = relToAbs(image.originalRelPath);
        const standardAbs = relToAbs(image.relPath);
        const originalHeader = image.originalRelPath ? imageSize(originalAbs) : null;
        const standardHeader = imageSize(standardAbs);
        const record = image.orientation ?? null;
        const ok =
          relExists(image.originalRelPath) &&
          relExists(image.relPath) &&
          Number(image.originalWidth) > 0 &&
          Number(image.originalHeight) > 0 &&
          Number(image.width) > 0 &&
          Number(image.height) > 0 &&
          originalHeader?.width === image.originalWidth &&
          originalHeader?.height === image.originalHeight &&
          standardHeader?.width === image.width &&
          standardHeader?.height === image.height &&
          record?.appliedRotation === 0 &&
          record?.originalSize?.width === image.originalWidth &&
          record?.originalSize?.height === image.originalHeight &&
          record?.standardSize?.width === image.width &&
          record?.standardSize?.height === image.height;
        check(
          `demo.image[${index}].original-standard`,
          ok,
          `original=${image.originalRelPath} ${image.originalWidth}x${image.originalHeight}(header ${originalHeader?.width}x${originalHeader?.height})；` +
            `standard=${image.relPath} ${image.width}x${image.height}(header ${standardHeader?.width}x${standardHeader?.height})；` +
            `rotation=${record?.appliedRotation} exif=${record?.exifOrientation} method=${record?.method}`,
        );
        evidence.demo[`image${index}`] = {
          id: image.id,
          fileName: image.fileName,
          relPath: image.relPath,
          originalRelPath: image.originalRelPath,
          originalWidth: image.originalWidth,
          originalHeight: image.originalHeight,
          width: image.width,
          height: image.height,
          orientation: record
            ? {
                exifOrientation: record.exifOrientation,
                exifRotation: record.exifRotation,
                appliedRotation: record.appliedRotation,
                method: record.method,
                originalSize: record.originalSize,
                standardSize: record.standardSize,
              }
            : null,
        };
      });

      check('demo.math.questions>0', math.questions.length > 0, `questions=${math.questions.length}`);
      math.questions.forEach((question, index) => {
        const trace = question.trace ?? null;
        const status = question.screenshotStatus ?? trace?.screenshot?.status ?? null;
        const traceBboxOk = Array.isArray(trace?.bbox);
        const cropFileOk = relExists(question.image);
        const tracePathOk = relExists(trace?.screenshot?.path);
        const ok =
          trace?.questionId === question.id &&
          Boolean(question.sourceImageId) &&
          STATUS_ENUM.includes(status) &&
          traceBboxOk &&
          cropFileOk &&
          tracePathOk &&
          'cropStatus' in question &&
          trace?.screenshot?.status === question.screenshotStatus;
        check(
          `demo.question[${index}].trace`,
          ok,
          `#${question.number} id=${question.id} trace.questionId==id=${trace?.questionId === question.id} status=${status} ` +
            `cropStatus=${question.cropStatus ?? '(undefined)'} cropWarning=${question.cropWarning ?? '(undefined)'} ` +
            `imageExists=${cropFileOk} trace.pathExists=${tracePathOk} attempts=${trace?.screenshot?.attempts?.length ?? 0}`,
          {
            questionId: question.id,
            number: question.number,
            sourceImageId: question.sourceImageId,
            screenshotStatus: status,
            traceStatus: trace?.screenshot?.status,
            cropStatus: question.cropStatus,
            cropWarning: question.cropWarning ?? null,
            image: question.image,
            tracePath: trace?.screenshot?.path ?? null,
            traceBbox: trace?.bbox ?? null,
            traceScreenshotBbox: trace?.screenshot?.bbox ?? null,
          },
        );
      });

      /* ---------------- 3. 手动旋转 + 坐标一致性 ---------------- */
      section('3. 手动旋转 90° → 270° 的坐标/截图/原图一致性');
      const freshMath = await callApi(page, (id) => window.atlas.notebooks.get(id), mathSummary.id);
      const targetImage = freshMath.sourceImages.find((image) =>
        freshMath.questions.some((question) => question.sourceImageId === image.id && Array.isArray(question.bbox)),
      );
      if (!targetImage) {
        fail('rotate.target-image', '示例笔记里找不到“有题目的图片”，无法执行旋转验证');
      } else {
        const targetQuestions = freshMath.questions.filter((question) => question.sourceImageId === targetImage.id);
        const otherQuestions = freshMath.questions.filter((question) => question.sourceImageId !== targetImage.id);
        const originalAbs = relToAbs(targetImage.originalRelPath);
        const standardAbs = relToAbs(targetImage.relPath);
        const rotatedQuestions = targetQuestions.map((question) => {
          const cropAbs = relToAbs(question.image);
          return {
            id: question.id,
            number: question.number,
            bbox: f4(question.bbox),
            traceBbox: f4(question.trace?.bbox),
            shotBbox: f4(question.trace?.screenshot?.bbox),
            image: question.image,
            cropSha: fileSha(cropAbs),
            cropSize: imageSize(cropAbs),
          };
        });
        const before = {
          notebookId: freshMath.id,
          image: {
            id: targetImage.id,
            fileName: targetImage.fileName,
            width: targetImage.width,
            height: targetImage.height,
            originalWidth: targetImage.originalWidth,
            originalHeight: targetImage.originalHeight,
            originalRelPath: targetImage.originalRelPath,
            relPath: targetImage.relPath,
            appliedRotation: targetImage.orientation?.appliedRotation ?? 0,
            originalSha: fileSha(originalAbs),
            originalBytes: fileBytes(originalAbs),
            standardSha: fileSha(standardAbs),
            standardSize: imageSize(standardAbs),
          },
          questions: rotatedQuestions,
          others: otherQuestions.map((question) => ({ id: question.id, number: question.number, bbox: f4(question.bbox) })),
        };
        evidence.rotation = { before };
        writeArtifact('math-notebook-before-rotate.json', freshMath);

        const expected90 = rotatedQuestions.map((question) => ({
          id: question.id,
          number: question.number,
          bbox: rotateRect(question.bbox, 90),
        }));

        const rotate90 = await callApiWithLabel(page, 'rotate90', ([notebookId, imageId]) =>
          window.atlas.images.rotate(notebookId, imageId, 90), [freshMath.id, targetImage.id]);
        if (!rotate90.ok) {
          fail('rotate.90.call', `images.rotate(90) 抛错：${rotate90.error}`);
        } else {
          const nb90 = rotate90.value;
          writeArtifact('math-notebook-after-rotate90.json', nb90);
          const image90 = nb90.sourceImages.find((image) => image.id === targetImage.id);
          const record90 = image90?.orientation;
          evidence.rotation.after90 = {
            image: {
              width: image90?.width,
              height: image90?.height,
              appliedRotation: record90?.appliedRotation,
              userOverride: record90?.userOverride,
              method: record90?.method,
              decision: record90?.decision,
              standardSize: record90?.standardSize,
              originalSize: record90?.originalSize,
              originalSha: fileSha(originalAbs),
              originalBytes: fileBytes(originalAbs),
              standardSha: fileSha(standardAbs),
            },
            questions: nb90.questions
              .filter((question) => question.sourceImageId === targetImage.id)
              .map((question) => ({
                id: question.id,
                number: question.number,
                bbox: f4(question.bbox),
                traceBbox: f4(question.trace?.bbox),
                shotBbox: f4(question.trace?.screenshot?.bbox),
                status: question.screenshotStatus,
                cropStatus: question.cropStatus,
                image: question.image,
                cropSha: fileSha(relToAbs(question.image)),
                attempts: question.trace?.screenshot?.attempts ?? [],
              })),
          };
          check(
            'rotate.90.return',
            Array.isArray(nb90?.sourceImages) && nb90.sourceImages.length === freshMath.sourceImages.length,
            `返回 notebook，sourceImages=${nb90?.sourceImages?.length}`,
          );
          check(
            'rotate.90.orientation',
            record90?.appliedRotation === 90 && record90?.userOverride === true && record90?.method === 'user' && record90?.decision === 'auto',
            `appliedRotation=${record90?.appliedRotation} userOverride=${record90?.userOverride} method=${record90?.method} decision=${record90?.decision}`,
            record90,
          );
          check(
            'rotate.90.standard-size-swapped',
            image90?.width === before.image.height && image90?.height === before.image.width &&
              record90?.standardSize?.width === before.image.height && record90?.standardSize?.height === before.image.width,
            `标准图 ${before.image.width}x${before.image.height} → ${image90?.width}x${image90?.height}（期望 ${before.image.height}x${before.image.width}）`,
          );
          check(
            'rotate.90.original-untouched',
            relExists(targetImage.originalRelPath) &&
              fileSha(originalAbs) === before.image.originalSha &&
              fileBytes(originalAbs) === before.image.originalBytes &&
              image90?.originalWidth === before.image.originalWidth &&
              image90?.originalHeight === before.image.originalHeight &&
              image90?.originalRelPath === before.image.originalRelPath,
            `original sha 前=${before.image.originalSha?.slice(0, 16)}… 后=${fileSha(originalAbs)?.slice(0, 16)}…，bytes=${before.image.originalBytes}→${fileBytes(originalAbs)}`,
          );
          const standardHeader90 = imageSize(standardAbs);
          check(
            'rotate.90.standard-file',
            relExists(targetImage.relPath) &&
              fileSha(standardAbs) !== before.image.standardSha &&
              standardHeader90?.width === before.image.height &&
              standardHeader90?.height === before.image.width,
            `standard sha ${before.image.standardSha?.slice(0, 16)}… → ${fileSha(standardAbs)?.slice(0, 16)}…，header=${standardHeader90?.width}x${standardHeader90?.height}`,
          );

          const image90Questions = nb90.questions.filter((question) => question.sourceImageId === targetImage.id);
          for (const question of image90Questions) {
            const previous = rotatedQuestions.find((row) => row.id === question.id);
            const expected = expected90.find((row) => row.id === question.id);
            const cropAbs = relToAbs(question.image);
            const cropSize = imageSize(cropAbs);
            const manualAttempt = (question.trace?.screenshot?.attempts ?? []).find((attempt) => attempt.method === 'manual-rotate');
            const cropSwapped =
              previous?.cropSize && cropSize
                ? Math.abs(cropSize.width - previous.cropSize.height) <= 2 && Math.abs(cropSize.height - previous.cropSize.width) <= 2
                : false;
            check(
              `rotate.90.question[${question.number}].bbox`,
              bboxClose(question.bbox, expected?.bbox, 1e-6),
              `bbox ${JSON.stringify(previous?.bbox)} → ${JSON.stringify(f4(question.bbox))}；期望 ${JSON.stringify(f4(expected?.bbox))}`,
              { previous: previous?.bbox, expected: expected?.bbox, actual: f4(question.bbox) },
            );
            check(
              `rotate.90.question[${question.number}].trace-sync`,
              bboxClose(question.trace?.bbox, expected?.bbox, 1e-6) &&
                bboxClose(question.trace?.screenshot?.bbox, expected?.bbox, 1e-6) &&
                question.trace?.orientation === 90 &&
                question.trace?.standardWidth === before.image.height &&
                question.trace?.standardHeight === before.image.width,
              `trace.bbox=${JSON.stringify(f4(question.trace?.bbox))} shot.bbox=${JSON.stringify(f4(question.trace?.screenshot?.bbox))} ` +
                `trace.orientation=${question.trace?.orientation} standard=${question.trace?.standardWidth}x${question.trace?.standardHeight}`,
            );
            check(
              `rotate.90.question[${question.number}].screenshot-status`,
              question.screenshotStatus === 'RECOVERED' && question.cropStatus === 'corrected' && Boolean(manualAttempt) && manualAttempt?.ok === true,
              `screenshotStatus=${question.screenshotStatus} cropStatus=${question.cropStatus} manual-rotate attempt=${manualAttempt ? 'ok' : 'missing'} ` +
                `attempts=${(question.trace?.screenshot?.attempts ?? []).map((row) => row.method).join(',')}`,
              { attempts: question.trace?.screenshot?.attempts ?? [] },
            );
            check(
              `rotate.90.question[${question.number}].crop`,
              relExists(question.image) &&
                fileSha(cropAbs) !== previous?.cropSha &&
                cropSwapped,
              `crop ${previous?.image}(${previous?.cropSize?.width}x${previous?.cropSize?.height}) → ${question.image}(${cropSize?.width}x${cropSize?.height})，` +
                `sha ${previous?.cropSha?.slice(0, 12)}… → ${fileSha(cropAbs)?.slice(0, 12)}…`,
              { before: previous, after: { image: question.image, size: cropSize, sha: fileSha(cropAbs) } },
            );
          }

          // 未旋转图片下的题目坐标不应变化
          const othersOk = otherQuestions.every((question) => {
            const after = nb90.questions.find((row) => row.id === question.id);
            return bboxClose(after?.bbox, question.bbox, 1e-9);
          });
          check('rotate.90.other-images-untouched', othersOk, `${otherQuestions.length} 道其它图片题目 bbox 保持不变`);

          const disk90 = readNotebookJson(freshMath.id);
          const diskImage90 = disk90?.sourceImages?.find((image) => image.id === targetImage.id);
          const diskQuestions90 = (disk90?.questions ?? []).filter((question) => question.sourceImageId === targetImage.id);
          const diskOk90 =
            diskImage90?.orientation?.appliedRotation === 90 &&
            diskQuestions90.every((question) => {
              const expected = expected90.find((row) => row.id === question.id);
              return bboxClose(question.bbox, expected?.bbox, 1e-6);
            }) &&
            diskQuestions90.every((question) => (question.trace?.screenshot?.attempts ?? []).some((attempt) => attempt.method === 'manual-rotate'));
          check('rotate.90.notebook-json', diskOk90, `notebook.json 已落盘：appliedRotation=${diskImage90?.orientation?.appliedRotation}，题目 bbox/attempts 同步`, {
            appliedRotation: diskImage90?.orientation?.appliedRotation,
            questions: diskQuestions90.map((question) => ({ number: question.number, bbox: f4(question.bbox) })),
          });

          // ---- 270° 转回 0° ----
          const rotate270 = await callApiWithLabel(page, 'rotate270', ([notebookId, imageId]) =>
            window.atlas.images.rotate(notebookId, imageId, 270), [freshMath.id, targetImage.id]);
          if (!rotate270.ok) {
            fail('rotate.270.call', `images.rotate(270) 抛错：${rotate270.error}`);
          } else {
            const nb270 = rotate270.value;
            writeArtifact('math-notebook-after-rotate270.json', nb270);
            const image270 = nb270.sourceImages.find((image) => image.id === targetImage.id);
            const record270 = image270?.orientation;
            evidence.rotation.after270 = {
              image: {
                width: image270?.width,
                height: image270?.height,
                appliedRotation: record270?.appliedRotation,
                userOverride: record270?.userOverride,
                standardSize: record270?.standardSize,
                originalSha: fileSha(originalAbs),
                standardSha: fileSha(standardAbs),
                standardHeader: imageSize(standardAbs),
              },
              questions: nb270.questions
                .filter((question) => question.sourceImageId === targetImage.id)
                .map((question) => ({
                  id: question.id,
                  number: question.number,
                  bbox: f4(question.bbox),
                  traceBbox: f4(question.trace?.bbox),
                  shotBbox: f4(question.trace?.screenshot?.bbox),
                  status: question.screenshotStatus,
                  image: question.image,
                })),
            };
            check(
              'rotate.270.orientation',
              record270?.appliedRotation === 0,
              `appliedRotation=${record270?.appliedRotation}（期望回到 0）`,
            );
            check(
              'rotate.270.standard-restored',
              image270?.width === before.image.width && image270?.height === before.image.height &&
                imageSize(standardAbs)?.width === before.image.width && imageSize(standardAbs)?.height === before.image.height,
              `标准图恢复 ${image270?.width}x${image270?.height}（期望 ${before.image.width}x${before.image.height}）`,
            );
            check(
              'rotate.270.original-untouched',
              fileSha(originalAbs) === before.image.originalSha && fileBytes(originalAbs) === before.image.originalBytes,
              `original sha 前=${before.image.originalSha?.slice(0, 16)}… 后=${fileSha(originalAbs)?.slice(0, 16)}…`,
            );
            for (const question of nb270.questions.filter((row) => row.sourceImageId === targetImage.id)) {
              const previous = rotatedQuestions.find((row) => row.id === question.id);
              check(
                `rotate.270.question[${question.number}].bbox-restored`,
                bboxClose(question.bbox, previous?.bbox, 1e-6) &&
                  bboxClose(question.trace?.bbox, previous?.bbox, 1e-6) &&
                  bboxClose(question.trace?.screenshot?.bbox, previous?.bbox, 1e-6),
                `bbox=${JSON.stringify(f4(question.bbox))}（旋转前 ${JSON.stringify(previous?.bbox)}）`,
              );
              const attempts = question.trace?.screenshot?.attempts ?? [];
              check(
                `rotate.270.question[${question.number}].attempts`,
                attempts.filter((attempt) => attempt.method === 'manual-rotate').length >= 2 && question.screenshotStatus === 'RECOVERED',
                `manual-rotate attempts=${attempts.filter((attempt) => attempt.method === 'manual-rotate').length}，status=${question.screenshotStatus}`,
              );
            }
            const disk270 = readNotebookJson(freshMath.id);
            const diskImage270 = disk270?.sourceImages?.find((image) => image.id === targetImage.id);
            const diskOk270 =
              diskImage270?.orientation?.appliedRotation === 0 &&
              disk270.questions
                .filter((question) => question.sourceImageId === targetImage.id)
                .every((question) => {
                  const previous = rotatedQuestions.find((row) => row.id === question.id);
                  return bboxClose(question.bbox, previous?.bbox, 1e-6);
                });
            check('rotate.270.notebook-json', diskOk270, `notebook.json 已落盘：appliedRotation=${diskImage270?.orientation?.appliedRotation}，bbox 恢复原值`);
          }
        }
      }

      /* ---------------- 4. 调试报告重建 ---------------- */
      section('4. validation.rebuildDebug 调试报告');
      const debugMath = await callApi(page, (id) => window.atlas.notebooks.get(id), mathSummary.id);
      const debugImage =
        debugMath.sourceImages.find((image) => debugMath.questions.some((question) => question.sourceImageId === image.id)) ??
        debugMath.sourceImages[0];
      const debugImageQuestions = debugMath.questions.filter((question) => question.sourceImageId === debugImage.id);
      const debugCall = await callApiWithLabel(page, 'rebuildDebug', ([notebookId, imageId]) =>
        window.atlas.validation.rebuildDebug(notebookId, imageId), [debugMath.id, debugImage.id]);
      if (!debugCall.ok) {
        fail('debug.rebuildDebug.call', `validation.rebuildDebug 抛错：${debugCall.error}`);
      } else {
        const result = debugCall.value ?? {};
        evidence.debugReport = { result, imageId: debugImage.id };
        const previewAbs = relToAbs(result.previewRel);
        const reportAbs = relToAbs(result.reportRel);
        const svg = relExists(result.previewRel) ? fs.readFileSync(previewAbs, 'utf8') : '';
        const reportJson = relExists(result.reportRel) ? JSON.parse(fs.readFileSync(reportAbs, 'utf8')) : null;
        const firstQuestion = debugImageQuestions[0];
        const shortId = firstQuestion ? shortQuestionId(firstQuestion.id) : '';
        check(
          'debug.rebuildDebug.files',
          relExists(result.reportRel) && relExists(result.previewRel),
          `reportRel=${result.reportRel}；previewRel=${result.previewRel}；directoryRel=${result.directoryRel}`,
          result,
        );
        const svgChecks = [
          { name: 'question-number', ok: firstQuestion ? svg.includes(`· ${firstQuestion.number} ·`) || svg.includes(`${firstQuestion.number} ·`) : false },
          { name: 'status', ok: STATUS_ENUM.some((status) => svg.includes(status)) && svg.includes('校验状态：') },
          { name: 'question_id-short', ok: Boolean(shortId) && svg.includes(shortId) },
        ];
        check(
          'debug.rebuildDebug.svg-content',
          svgChecks.every((row) => row.ok),
          `SVG 文本：题号=${svgChecks[0].ok} 状态=${svgChecks[1].ok} question_id 短码 ${shortId}=${svgChecks[2].ok}，长度=${svg.length}`,
          svgChecks,
        );
        const reportQuestions = reportJson?.images?.flatMap?.((image) => image.questions ?? []) ?? [];
        check(
          'debug.rebuildDebug.report-json',
          Boolean(reportJson) &&
            reportJson.version === '1.4.0' &&
            reportJson.notebookId === debugMath.id &&
            reportQuestions.length === debugImageQuestions.length &&
            reportQuestions.every((row) => STATUS_ENUM.includes(row.screenshotStatus) && row.questionId && row.shortId),
          `report JSON：version=${reportJson?.version} images=${reportJson?.images?.length} questions=${reportQuestions.length}`,
        );
      }

      /* ---------------- 5. Word 导出 + DOCX 校验 ---------------- */
      section('5. exporter.word 导出与 DOCX 原生公式校验');
      const exportNotebook = await callApi(page, (id) => window.atlas.notebooks.get(id), mathSummary.id);
      writeArtifact('math-notebook-before-export.json', exportNotebook);
      const expectedCounts = screenshotCounts(exportNotebook);
      const wordCall = await callApiWithLabel(page, 'exportWord', (id) => window.atlas.exporter.word(id), mathSummary.id);
      if (!wordCall.ok) {
        fail('word.export.call', `exporter.word 抛错：${wordCall.error}`);
      } else {
        const result = wordCall.value;
        const docxAbs = result?.path ?? '';
        evidence.docx = { exportResult: result, expectedCounts, verify: null, cli: null };
        check('word.export.result', Boolean(result?.path) && Boolean(result?.filename), `path=${result?.path} filename=${result?.filename}`);
        check(
          'word.export.file',
          fs.existsSync(docxAbs) && fs.statSync(docxAbs).size === result.bytes && result.bytes > 10_000,
          `文件存在，bytes=${result?.bytes}（stat=${fileBytes(docxAbs)}）`,
        );
        check(
          'word.export.math-summary',
          Number(result?.math?.formulas) > 0 &&
            Number(result?.math?.rendered) > 0 &&
            Number(result?.math?.rendered) === Number(result?.math?.formulas) &&
            result?.math?.degraded === 0,
          `math=${JSON.stringify(result?.math)}`,
          result?.math,
        );
        const shots = result?.screenshots ?? null;
        const shotsOk =
          shots &&
          shots.total === expectedCounts.total &&
          shots.matched === expectedCounts.matched &&
          shots.recovered === expectedCounts.recovered &&
          shots.pageFallback === expectedCounts.pageFallback &&
          shots.pendingReview === expectedCounts.pendingReview &&
          shots.notFound === expectedCounts.notFound;
        check(
          'word.export.screenshots-summary',
          Boolean(shotsOk) && Number(shots.total) > 0,
          `screenshots=${JSON.stringify(shots)}；notebook 统计=${JSON.stringify(expectedCounts)}`,
          { actual: shots, expected: expectedCounts },
        );

        const expectAppendix = Number(result?.math?.issues ?? 0) > 0;
        // 显式严格口径（failOnUnicodeResidue: true）：会把正文里的 √ / ² 等富文本字符也算 issue（仅用于对照记录）。
        const strictVerify = verifyDocxFile(docxAbs, { ...(result?.math ?? {}), expectAppendix, failOnUnicodeResidue: true });
        // 验收口径（PLAN v1.4 / lead 要求）：oMath>0、$ 与 LaTeX 残留 0、math.degraded===0。
        // Unicode 字符属于正文富文本（示例题目/步骤原文里本来就有 √、²、³），不是公式降级失败。
        const verify = verifyDocxFile(docxAbs, {
          ...(result?.math ?? {}),
          expectAppendix,
          failOnUnicodeResidue: false,
        });
        const toEvidence = (row) => ({
          ok: row.ok,
          oMath: row.oMath,
          inline: row.inline,
          display: row.display,
          strayDelimiters: row.strayDelimiters,
          currencyDollars: row.currencyDollars,
          latexLeaks: row.latexLeaks,
          unicodeMath: row.unicodeMath,
          unicodeSamples: row.unicodeSamples?.slice(0, 10) ?? [],
          degradedMarkers: row.degradedMarkers,
          appendixPresent: row.appendixPresent,
          mathAppendixPresent: row.mathAppendixPresent,
          traceAppendixPresent: row.traceAppendixPresent,
          media: row.media,
          drawings: row.drawings,
          issues: row.issues,
          warnings: row.warnings,
        });
        evidence.docx.verify = toEvidence(verify);
        evidence.docx.verifyStrict = toEvidence(strictVerify);
        check(
          'docx.verify.required',
          verify.ok === true &&
            verify.oMath > 0 &&
            verify.strayDelimiters === 0 &&
            verify.latexLeaks === 0 &&
            verify.mathAppendixPresent === false &&
            result?.math?.degraded === 0,
          `verifyDocxFile(验收口径) ok=${verify.ok}，oMath=${verify.oMath}，$ 残留=${verify.strayDelimiters}，LaTeX 残留=${verify.latexLeaks}，` +
            `math.degraded=${result?.math?.degraded}，降级标记=${verify.degradedMarkers}，issues=${JSON.stringify(verify.issues).slice(0, 400)}，warnings=${JSON.stringify(verify.warnings ?? []).slice(0, 400)}`,
        );
        check(
          'docx.verify.oMath-matches-ir',
          verify.oMath === result?.math?.rendered && verify.oMath > 0,
          `DOCX 原生公式 oMath=${verify.oMath} === ExportResult.math.rendered=${result?.math?.rendered}（inline=${verify.inline} display=${verify.display}）`,
        );
        check(
          'docx.verify.trace-appendix',
          verify.traceAppendixPresent === true && verify.latexLeaks === 0,
          `溯源附录存在=${verify.traceAppendixPresent}；其中的 question_id/PENDING_REVIEW 标识符不再被误判为 LaTeX（latexLeaks=${verify.latexLeaks}）`,
        );
        check(
          'docx.verify.unicode-prose-info',
          strictVerify.unicodeSamples.length > 0 &&
            strictVerify.unicodeSamples.every((sample) => !sample.includes('$') && !sample.includes('\\frac')) &&
            (strictVerify.ok === false
              ? (strictVerify.issues ?? []).some((issue) => issue.includes('Unicode'))
              : true),
          `Unicode 富文本字符=${strictVerify.unicodeMath}（√/²/³，来自正文；样例=${JSON.stringify(strictVerify.unicodeSamples?.slice(0, 2))}）；` +
            `严格口径(failOnUnicodeResidue=true) ok=${strictVerify.ok}，默认口径 ok=${verify.ok}（warning 不阻断）`,
        );
        evidence.docx.path = docxAbs;
      }

      /* ---------------- 6. EXIF 真机导入（Track A 风险点） ---------------- */
      section('6. EXIF 真机导入（orientation 1..8 + 无方向/非法/截断）');
      const manifest = JSON.parse(fs.readFileSync(path.join(EXIF_DIR, 'manifest.json'), 'utf8'));
      const manifestByTag = new Map();
      for (const entry of manifest.entries ?? []) manifestByTag.set(entry.exifOrientation, entry);
      const extrasByFile = new Map();
      for (const entry of manifest.extras ?? []) extrasByFile.set(path.basename(entry.file), entry);

      const createCall = await callApiWithLabel(page, 'createExifNotebook', () =>
        window.atlas.notebooks.create({ name: 'smoke-exif', subject: 'math', kind: 'stem' }));
      if (!createCall.ok) {
        fail('exif.create-notebook', `notebooks.create 抛错：${createCall.error}`);
      } else {
        const exifNotebook = createCall.value;
        evidence.exif = { notebookId: exifNotebook.id, entries: [], extras: [] };
        check('exif.create-notebook', Boolean(exifNotebook?.id), `创建 smoke-exif 笔记本 id=${exifNotebook?.id}`);

        for (const tag of [1, 2, 3, 4, 5, 6, 7, 8]) {
          const entry = manifestByTag.get(tag);
          const fixture = path.join(EXIF_DIR, path.basename(entry.file));
          const stored = imageSize(fixture);
          const expectedRotation = Number(entry.displayRotationClockwise);
          const expectedSize =
            expectedRotation === 90 || expectedRotation === 270
              ? { width: stored.height, height: stored.width }
              : { width: stored.width, height: stored.height };
          const addCall = await callApiWithLabel(page, `addExif${tag}`, ([notebookId, filePath]) =>
            window.atlas.images.add(notebookId, [filePath]), [exifNotebook.id, fixture]);
          if (!addCall.ok) {
            fail(`exif.${tag}.import`, `images.add 抛错：${addCall.error}`);
            evidence.exif.entries.push({ tag, file: entry.file, ok: false, error: addCall.error });
            continue;
          }
          const added = addCall.value;
          const image = added.images?.[0];
          const record = image?.orientation ?? null;
          const originalAbs = relToAbs(image?.originalRelPath);
          const standardAbs = relToAbs(image?.relPath);
          const originalHeader = image?.originalRelPath ? imageSize(originalAbs) : null;
          const standardHeader = imageSize(standardAbs);
          const logActions = (record?.log ?? []).map((row) => row.action);
          const expectedMethod = expectedRotation === 0 ? 'none' : 'exif';
          // 无需旋转的 tag（1/2）：不应出现 decoder-exif；需要旋转的 tag：必须 exif-bake 且无 decoder-exif。
          const singleRotation =
            expectedRotation === 0
              ? !logActions.includes('decoder-exif')
              : logActions.includes('exif-bake') && !logActions.includes('decoder-exif');
          const sizeOk =
            image?.width === expectedSize.width &&
            image?.height === expectedSize.height &&
            image?.originalWidth === expectedSize.width &&
            image?.originalHeight === expectedSize.height &&
            standardHeader?.width === expectedSize.width &&
            standardHeader?.height === expectedSize.height &&
            originalHeader?.width === expectedSize.width &&
            originalHeader?.height === expectedSize.height;
          const noDoubleRotation = expectedRotation === 90 || expectedRotation === 270
            ? image?.width === stored.height && image?.height === stored.width && image?.width !== stored.width
            : image?.width === stored.width && image?.height === stored.height;
          const recordOk =
            record?.exifOrientation === tag &&
            record?.exifRotation === expectedRotation &&
            record?.appliedRotation === 0 &&
            record?.method === expectedMethod &&
            record?.userOverride === false;
          const filesOk = relExists(image?.originalRelPath) && relExists(image?.relPath);
          evidence.exif.entries.push({
            tag,
            file: entry.file,
            mirror: Boolean(entry.mirror),
            description: entry.description,
            stored: { stored, expectedRotation, expectedSize },
            actual: image
              ? {
                  width: image.width,
                  height: image.height,
                  originalWidth: image.originalWidth,
                  originalHeight: image.originalHeight,
                  orientation: record
                    ? {
                        exifOrientation: record.exifOrientation,
                        exifRotation: record.exifRotation,
                        appliedRotation: record.appliedRotation,
                        method: record.method,
                        originalSize: record.originalSize,
                        standardSize: record.standardSize,
                        userOverride: record.userOverride,
                        decision: record.decision,
                      }
                    : null,
                  logActions,
                  originalHeader,
                  standardHeader,
                }
              : null,
            ok: Boolean(recordOk && sizeOk && singleRotation && noDoubleRotation && filesOk),
          });
          check(
            `exif.${tag}.record`,
            recordOk,
            `EXIF=${record?.exifOrientation} exifRotation=${record?.exifRotation}（期望 ${expectedRotation}）appliedRotation=${record?.appliedRotation} ` +
              `method=${record?.method}（期望 ${expectedMethod}）` +
              (entry.mirror ? '；该 tag 含镜像语义，产品按“只旋转不镜像”设计，像素校验只验旋转部分' : ''),
            record,
          );
          check(
            `exif.${tag}.standard-size`,
            sizeOk,
            `存储像素 ${stored?.width}x${stored?.height} → 标准图 ${image?.width}x${image?.height}（期望 ${expectedSize.width}x${expectedSize.height}）；` +
              `original=${image?.originalWidth}x${image?.originalHeight}(header ${originalHeader?.width}x${originalHeader?.height})；` +
              `标准图 header=${standardHeader?.width}x${standardHeader?.height}`,
          );
          check(
            `exif.${tag}.single-rotation`,
            singleRotation && noDoubleRotation,
            `orientation log=[${logActions.join(',')}]（期望 ${expectedRotation === 0 ? '无 decoder-exif（无需旋转）' : '含 exif-bake 且无 decoder-exif'}）；` +
              `${
                expectedRotation === 90 || expectedRotation === 270
                  ? '宽高已互换（只旋转一次）'
                  : expectedRotation === 180
                    ? '180° 不换宽高（只旋转一次）'
                    : '无需旋转，宽高不变'
              }`,
            { logActions, stored, actual: image ? { width: image.width, height: image.height } : null },
          );
          check(`exif.${tag}.files`, filesOk, `original=${image?.originalRelPath}，standard=${image?.relPath}`);
          // Track A 风险点：不仅尺寸要对，像素内容方向也要对（用四角色块做像素级验证）。
          const pixelResult = await samplePixelOrientation(app, standardAbs, stored, expectedRotation);
          const entryData = evidence.exif.entries[evidence.exif.entries.length - 1];
          if (entryData) entryData.pixelOrientation = pixelResult;
          check(
            `exif.${tag}.pixel-orientation`,
            pixelResult.ok === true,
            `标准图 ${pixelResult.size?.width}x${pixelResult.size?.height} 四角色块期望颜色命中 ${pixelResult.matched}/${pixelResult.expectedCount}` +
              `（通道=${pixelResult.channelOrder}，明细=${JSON.stringify(pixelResult.pixels?.map((row) => `${row.expected}->${row.name}${row.expected === row.name ? '' : '(WRONG)'}@${row.rgb?.join(',')}`))}）`,
            pixelResult,
          );
        }

        // 无 EXIF / 非法 tag：必须成功导入、exifOrientation=null、尺寸正常。
        for (const fileName of ['exif-no-orientation.jpg', 'exif-invalid-tag.jpg']) {
          const fixture = path.join(EXIF_DIR, fileName);
          const extraMeta = extrasByFile.get(fileName) ?? {};
          const stored = imageSize(fixture);
          const addCall = await callApiWithLabel(page, `addExifExtra-${fileName}`, ([notebookId, filePath]) =>
            window.atlas.images.add(notebookId, [filePath]), [exifNotebook.id, fixture]);
          if (!addCall.ok) {
            fail(`exif.extra.${fileName}`, `images.add 抛错（要求必须成功导入）：${addCall.error}`);
            evidence.exif.extras.push({ file: fileName, ok: false, error: addCall.error });
            continue;
          }
          const image = addCall.value.images?.[0];
          const record = image?.orientation ?? null;
          const originalHeader = image?.originalRelPath ? imageSize(relToAbs(image.originalRelPath)) : null;
          const standardHeader = imageSize(relToAbs(image?.relPath));
          const ok =
            record?.exifOrientation === null &&
            Number(image?.width) > 0 &&
            Number(image?.height) > 0 &&
            Number(image?.originalWidth) > 0 &&
            Number(image?.originalHeight) > 0 &&
            relExists(image?.originalRelPath) &&
            relExists(image?.relPath) &&
            standardHeader?.width === image?.width &&
            standardHeader?.height === image?.height;
          evidence.exif.extras.push({
            file: fileName,
            expected: extraMeta,
            stored,
            actual: image
              ? { width: image.width, height: image.height, orientation: record, originalHeader, standardHeader }
              : null,
            ok: Boolean(ok),
          });
          check(
            `exif.extra.${fileName}`,
            ok,
            `导入成功 exifOrientation=${record?.exifOrientation}（期望 null）尺寸=${image?.width}x${image?.height}，` +
              `original=${image?.originalWidth}x${image?.originalHeight}，文件存在=${relExists(image?.originalRelPath) && relExists(image?.relPath)}；` +
              `fixture 存储像素=${stored?.width}x${stored?.height}`,
          );
        }

        // 截断 JPEG（680 字节，无扫描数据）：先记录“fixture 本身不可解码”的根因，再验证失败路径不留脏数据。
        const truncatedPath = path.join(EXIF_DIR, 'exif-truncated.jpg');
        const nativeProbe = await app.evaluate(({ nativeImage }, filePath) => {
          const image = nativeImage.createFromPath(filePath);
          return { empty: image.isEmpty(), size: image.getSize() };
        }, truncatedPath);
        check(
          'exif.truncated.fixture-undecodable',
          nativeProbe?.empty === true,
          `打包版 Electron nativeImage.createFromPath(exif-truncated.jpg) → empty=${nativeProbe?.empty}，size=${JSON.stringify(nativeProbe?.size)}；` +
            '说明 680 字节截断 JPEG 本身就是不可解码文件（不是导入逻辑主动转坏）',
          nativeProbe,
        );
        const countBeforeTruncated = (await callApi(page, (id) => window.atlas.notebooks.get(id), exifNotebook.id)).sourceImages.length;
        const truncatedCall = await callApiWithLabel(page, 'addExifTruncated', ([notebookId, filePath]) =>
          window.atlas.images.add(notebookId, [filePath]), [exifNotebook.id, truncatedPath]);
        const countAfterTruncated = (await callApi(page, (id) => window.atlas.notebooks.get(id), exifNotebook.id)).sourceImages.length;
        evidence.exif.truncated = {
          nativeProbe,
          singleImport: { ok: truncatedCall.ok, error: truncatedCall.error ?? null },
          imageCountBefore: countBeforeTruncated,
          imageCountAfter: countAfterTruncated,
        };
        // lead 裁决（2026-12-07）：fixture 本身不可解码时，产品「友好拒绝 + 批量不中断 + 不写脏数据」即为 PASS，
        // 不再要求「必须成功导入」。这里同时断言拒绝有可读错误信息、且笔记数据完全未被污染。
        const truncatedError = String(truncatedCall.error ?? '');
        check(
          'exif.extra.exif-truncated.graceful-reject',
          truncatedCall.ok === false &&
            truncatedError.includes('无法读取这张图片') &&
            countAfterTruncated === countBeforeTruncated,
          `单张截断图导入被友好拒绝：错误「${truncatedError}」；` +
            `笔记无脏数据（sourceImages ${countBeforeTruncated}→${countAfterTruncated}）。根因：fixture 为 680 字节不可解码 JPEG（见上一项）`,
          evidence.exif.truncated,
        );
        // 设计行为：批量导入时单张损坏不应中断整批 —— 有效图应成功、损坏图进 errors。
        const batchFiles = [path.join(EXIF_DIR, 'exif-orientation-01.jpg'), truncatedPath];
        const batchCall = await callApiWithLabel(page, 'addBatchWithTruncated', ([notebookId, files]) =>
          window.atlas.images.add(notebookId, files), [exifNotebook.id, batchFiles]);
        const notebookAfterBatch = await callApi(page, (id) => window.atlas.notebooks.get(id), exifNotebook.id);
        evidence.exif.truncated.batch = batchCall.ok
          ? {
              imported: batchCall.value.images?.length ?? 0,
              errors: batchCall.value.errors ?? [],
              imageCount: notebookAfterBatch.sourceImages.length,
            }
          : { error: batchCall.error };
        check(
          'exif.truncated.batch-graceful',
          batchCall.ok === true &&
            batchCall.value.images?.length === 1 &&
            (batchCall.value.errors ?? []).length === 1 &&
            String(batchCall.value.errors?.[0] ?? '').includes('exif-truncated.jpg') &&
            notebookAfterBatch.sourceImages.length === countAfterTruncated + 1,
          `批量导入 [有效图, 截断图]：成功 ${batchCall.value?.images?.length ?? 0} 张、errors=${JSON.stringify(batchCall.value?.errors ?? batchCall.error)}，` +
            `sourceImages=${countAfterTruncated}→${notebookAfterBatch.sourceImages.length}（有效图正常入库，损坏图不产生脏数据）`,
        );
      }

      /* ---------------- 7. UI 冒烟 ---------------- */
      section('7. UI 冒烟（笔记 / 题目 / 原图）');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.page-title', { timeout: 60_000 });
      await page.waitForSelector('.splash', { state: 'detached', timeout: 25_000 }).catch(() => {});
      await page.waitForSelector('.notebook-card', { timeout: 30_000 });
      const cardCount = await page.locator('.notebook-card').count();
      const pageErrorsBeforeUi = pageErrors.length;
      check('ui.library.cards', cardCount >= 3, `笔记库卡片数=${cardCount}（示例 2 本 + smoke-exif 1 本）`);

      const mathCard = page.locator('.notebook-card').filter({ hasText: '高等数学' }).first();
      await mathCard.click();
      await page.waitForSelector('.content-tabs-row', { timeout: 30_000 });
      await page.waitForSelector('.note-card', { timeout: 30_000 });
      await page.waitForTimeout(400);
      const notesInfo = {
        noteCards: await page.locator('.note-card').count(),
        headings: await page.locator('.note-heading').allInnerTexts(),
        tabs: await page.locator('.segmented__item').allInnerTexts(),
      };
      await page.screenshot({ path: SHOT_NOTES });
      evidence.screenshots.notes = SHOT_NOTES;
      check('ui.notebook.notes', notesInfo.noteCards > 0, `笔记页 note-card=${notesInfo.noteCards}，tabs=${JSON.stringify(notesInfo.tabs)}`);
      check(
        'ui.notebook.tabs.v14',
        notesInfo.tabs.some((text) => text.includes('题目')) && notesInfo.tabs.some((text) => text.includes('原图')) && notesInfo.tabs.some((text) => text.includes('思维导图')),
        `tabs=${JSON.stringify(notesInfo.tabs)}`,
      );

      await page.locator('.segmented__item').filter({ hasText: '题目' }).first().click();
      await page.waitForSelector('.question-card', { timeout: 20_000 });
      await page.waitForTimeout(400);
      const questionUi = {
        cards: await page.locator('.question-card').count(),
        shotChips: await page.locator('.v14-shot-chip').count(),
        body: (await page.evaluate(() => document.body.innerText)).slice(0, 6000),
      };
      const expectedQuestionCount = exportNotebook.questions.length;
      const expectedStatusCount = exportNotebook.questions.filter((question) => question.screenshotStatus || question.trace?.screenshot?.status || question.cropStatus).length;
      await page.screenshot({ path: SHOT_QUESTIONS });
      evidence.screenshots.questions = SHOT_QUESTIONS;
      evidence.ui = { cardCount, notesInfo, questionUi: { cards: questionUi.cards, shotChips: questionUi.shotChips }, tabs: notesInfo.tabs };
      check(
        'ui.questions.cards',
        questionUi.cards === expectedQuestionCount,
        `题目页 question-card=${questionUi.cards}（notebook questions=${expectedQuestionCount}）`,
      );
      check(
        'ui.questions.v14-shot-chip',
        questionUi.shotChips === expectedStatusCount && questionUi.shotChips > 0,
        `截图状态 chip=${questionUi.shotChips}（有状态题目=${expectedStatusCount}），含「待核对」=${questionUi.body.includes('待核对')}，「自动恢复」=${questionUi.body.includes('自动恢复')}`,
      );
      check(
        'ui.questions.no-crash',
        questionUi.cards > 0 && pageErrors.length === pageErrorsBeforeUi,
        `题目页渲染正常，新增 pageerror=${pageErrors.length - pageErrorsBeforeUi}`,
      );

      await page.locator('.segmented__item').filter({ hasText: '原图' }).first().click();
      await page.waitForSelector('.thumb-card', { timeout: 20_000 });
      await page.waitForTimeout(400);
      const imageUi = {
        thumbs: await page.locator('.thumb-card').count(),
        orientChips: await page.locator('.v14-thumb-orient__chip').count(),
        orientLabels: await page.locator('.v14-thumb-orient__chip').allInnerTexts(),
        banner: await page.locator('.v14-banner--info').count(),
        scopeBanner: await page
          .locator('.v14-banner--info', { hasText: '标记范围不确定' })
          .count(),
        screenshotBanner: await page
          .locator('.v14-banner--info', { hasText: '原题截图需要人工确认' })
          .count(),
      };
      await page.screenshot({ path: SHOT_IMAGES });
      evidence.screenshots.images = SHOT_IMAGES;
      evidence.ui.imageUi = imageUi;
      check(
        'ui.images.thumbs',
        imageUi.thumbs === exportNotebook.sourceImages.length,
        `原图页 thumb-card=${imageUi.thumbs}（sourceImages=${exportNotebook.sourceImages.length}）`,
      );
      check(
        'ui.images.orientation-chip',
        imageUi.orientChips === exportNotebook.sourceImages.length && imageUi.orientChips > 0,
        `方向 chip=${imageUi.orientChips}，labels=${JSON.stringify(imageUi.orientLabels)}`,
      );
      const pendingScopeApplicable = Array.isArray(exportNotebook.scope?.groups) && exportNotebook.scope.groups.some((group) => group.resolution === 'pending');
      const pendingBannerOk = pendingScopeApplicable ? imageUi.scopeBanner > 0 : imageUi.scopeBanner === 0;
      check(
        'ui.images.pending-banner',
        pendingBannerOk,
        pendingScopeApplicable
          ? `有待确认范围，scopeBanner=${imageUi.scopeBanner}（应出现待确认横幅）`
          : '本数据无待确认标记范围（scopeBanner=0，N/A）',
      );
      // v1.5 新增：截图不确定的人工确认横幅（与标记范围横幅相互独立）。
      const screenshotConsultExpected = (exportNotebook.questions ?? []).some((question) => {
        const status = question.screenshotStatus ?? question.trace?.screenshot?.status;
        const manual = question.trace?.screenshot?.manual;
        return (
          ['PAGE_FALLBACK', 'PENDING_REVIEW', 'NOT_FOUND'].includes(status) &&
          !(manual && ['confirm', 'editor', 'skip'].includes(manual.source))
        );
      });
      check(
        'ui.images.screenshot-confirm-banner',
        screenshotConsultExpected ? imageUi.screenshotBanner > 0 : imageUi.screenshotBanner === 0,
        `截图待确认=${screenshotConsultExpected}，screenshotBanner=${imageUi.screenshotBanner}`,
      );
      check(
        'ui.console.no-errors',
        consoleErrors.length === 0,
        `UI 操作后 console error=${consoleErrors.length}，pageerror=${pageErrors.length}，requestfailed=${requestFailures.length}`,
        { consoleErrors, pageErrors, requestFailures: requestFailures.slice(0, 20) },
      );

      /* ---------------- 8. 关闭 ---------------- */
      section('8. 关闭窗口 / 进程退出');
      evidence.process = { stderrTail: '', stdoutTail: '' };
    }
  } catch (error) {
    fatal('fatal', error);
    if (page) {
      try {
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'fatal.png') });
        evidence.artifacts.fatalScreenshot = path.join(ARTIFACT_DIR, 'fatal.png');
      } catch {
        /* ignore */
      }
    }
  } finally {
    const appRef = app;
    const startedClose = Date.now();
    if (appRef) {
      try {
        const exitInfoPromise = new Promise((resolve) => {
          const proc = appRef.process();
          if (!proc || proc.exitCode !== null) {
            resolve({ code: proc?.exitCode ?? null, signal: proc?.signalCode ?? null });
            return;
          }
          proc.once('exit', (code, signal) => resolve({ code, signal }));
          setTimeout(() => resolve({ code: proc.exitCode, signal: proc.signalCode, timeout: true }), 15_000);
        });
        await appRef.close();
        const exitInfo = await exitInfoPromise;
        check(
          'app.close.exit',
          exitInfo.code === 0 && exitInfo.timeout !== true,
          `electronApp.close() 完成，退出码=${exitInfo.code} signal=${exitInfo.signal ?? 'null'} 用时=${Date.now() - startedClose}ms`,
          exitInfo,
        );
      } catch (error) {
        fail('app.close.exit', `关闭失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      fail('app.close.exit', '应用未成功启动，无法关闭');
    }
  }

  /* ---------------- 9. 关闭后的离线校验（CLI） ---------------- */
  section('9. verify-docx.mjs CLI 校验');
  const docxPath = evidence.docx?.path;
  if (docxPath && fs.existsSync(docxPath)) {
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-docx.mjs'), docxPath], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env },
    });
    let parsed = null;
    try {
      parsed = JSON.parse(cli.stdout);
    } catch {
      parsed = null;
    }
    evidence.docx.cli = {
      status: cli.status,
      signal: cli.signal,
      ok: parsed?.ok ?? null,
      oMath: parsed?.oMath ?? null,
      strayDelimiters: parsed?.strayDelimiters ?? null,
      latexLeaks: parsed?.latexLeaks ?? null,
      unicodeMath: parsed?.unicodeMath ?? null,
      stderr: (cli.stderr ?? '').slice(0, 2000),
    };
    check(
      'docx.cli.runs',
      (cli.status === 0 || cli.status === 1) && parsed !== null,
      `node scripts/verify-docx.mjs 正常执行：exit=${cli.status}，ok=${parsed?.ok}，输出 JSON 可解析`,
    );
    check(
      'docx.cli.required-metrics',
      parsed?.oMath > 0 && parsed?.strayDelimiters === 0 && parsed?.latexLeaks === 0,
      `CLI 输出：oMath=${parsed?.oMath}（>0），$ 残留=${parsed?.strayDelimiters}，LaTeX 残留=${parsed?.latexLeaks}（验收要求均为 0）；` +
        `Unicode 残留=${parsed?.unicodeMath}（正文富文本，见 docx.verify.unicode-prose-info）`,
    );
    check(
      'docx.cli.matches-export-ir',
      parsed?.oMath === evidence.docx?.exportResult?.math?.rendered,
      `CLI oMath=${parsed?.oMath} 与 ExportResult.math.rendered=${evidence.docx?.exportResult?.math?.rendered} 一致`,
    );
  } else {
    fail('docx.cli.runs', '没有可校验的 docx 路径（导出步骤失败）');
  }

  /* ---------------- 10. 主进程日志 / 控制台错误汇总 ---------------- */
  section('10. 控制台错误与主进程日志');
  try {
    const logDir = path.join(SMOKE_ROOT, '06-日志');
    const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((file) => file.endsWith('.log')) : [];
    let logText = '';
    for (const file of logFiles) logText += fs.readFileSync(path.join(logDir, file), 'utf8');
    evidence.process.logTail = logText.split('\n').slice(-120).join('\n');
    evidence.process.stderrTail = mainStderr.split('\n').slice(-120).join('\n');
    evidence.process.stdoutTail = mainStdout.split('\n').slice(-120).join('\n');
    check(
      'log.startup',
      /ATLAS 启动 v1\.6\.1/.test(logText),
      `主进程日志含启动版本行（日志文件 ${logFiles.length} 个）`,
    );
    check('log.rotate', /手动旋转：.*顺时针 90°/.test(logText) && /顺时针 270°/.test(logText), '主进程日志含手动旋转 90°/270° 记录');
    check('log.debug-report', logText.includes('调试报告已重建'), '主进程日志含调试报告重建记录');
    check('log.no-errors', !/\[ERROR\]/.test(logText), `日志中 ERROR 行数=${(logText.match(/\[ERROR\]/g) ?? []).length}`);
    check('log.no-warn-crash', !/未捕获|uncaught/i.test(logText), '日志无未捕获异常');
  } catch (error) {
    fail('log.read', `读取日志失败：${String(error)}`);
  }
  evidence.console = {
    errors: consoleErrors,
    warnings: consoleWarnings.slice(0, 40),
    warningCount: consoleWarnings.length,
    pageErrors,
    requestFailures: requestFailures.slice(0, 40),
  };
  check(
    'console.final',
    consoleErrors.length === 0 && pageErrors.length === 0,
    `整场运行 console error=${consoleErrors.length}，pageerror=${pageErrors.length}，warning=${consoleWarnings.length}（警告已逐条记录在证据 JSON）`,
  );
  check('ui.screenshots', [SHOT_NOTES, SHOT_QUESTIONS].every((file) => fs.existsSync(file) && fs.statSync(file).size > 10_000),
    `笔记页=${SHOT_NOTES}（${fileBytes(SHOT_NOTES)} bytes）；题目页=${SHOT_QUESTIONS}（${fileBytes(SHOT_QUESTIONS)} bytes）；原图页=${SHOT_IMAGES}（${fileBytes(SHOT_IMAGES)} bytes）`,
    { notes: SHOT_NOTES, questions: SHOT_QUESTIONS, images: SHOT_IMAGES });

  /* ---------------- 11. 证据写入 ---------------- */
  const finishedAt = Date.now();
  evidence.generatedAt = new Date(startedAt).toISOString();
  evidence.finishedAt = new Date(finishedAt).toISOString();
  evidence.durationMs = finishedAt - startedAt;
  evidence.checks = checks;
  evidence.logLines = logLines.slice(-80);
  // 先写一次（此时 checks 还不含 evidence.written），补上写入结果后重写最终版，保证 summary 与 checks 一致。
  let writeError = null;
  try {
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  } catch (error) {
    writeError = error;
  }
  check(
    'evidence.written',
    writeError === null,
    writeError ? `写证据 JSON 失败：${String(writeError)}` : `证据 JSON 已写入 ${EVIDENCE_FILE}`,
  );
  const passed = checks.filter((row) => row.ok).length;
  const failed = checks.filter((row) => !row.ok).length;
  evidence.summary = { total: checks.length, passed, failed, result: failed === 0 ? 'PASS' : 'FAIL' };
  try {
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  } catch {
    /* 第一次写入已成功，最终重写失败不改变结论 */
  }

  console.log('\n==================== 冒烟汇总 ====================');
  for (const row of checks) {
    console.log(`${row.ok ? 'PASS' : 'FAIL'} [${row.section}] ${row.id} — ${row.detail}`);
  }
  console.log(`\n总计 ${checks.length} 项：PASS ${passed}，FAIL ${failed}；用时 ${((finishedAt - startedAt) / 1000).toFixed(1)}s`);
  console.log(`证据：${EVIDENCE_FILE}`);
  console.log(`截图：${SHOT_NOTES} / ${SHOT_QUESTIONS} / ${SHOT_IMAGES}`);
  if (failed > 0) {
    console.log('\n失败项：');
    for (const row of checks.filter((entry) => !entry.ok)) console.log(` - [${row.section}] ${row.id}: ${row.detail}`);
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error('冒烟脚本异常终止：', error);
  process.exitCode = 2;
});


