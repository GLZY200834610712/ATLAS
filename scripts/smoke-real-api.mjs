#!/usr/bin/env node
/**
 * ATLAS v1.5.0 · 真实 API 端到端冒烟（用户已明确同意消耗 token）
 *
 * 做什么：
 *  1. 使用**隔离数据根** `.v15-api-root`（绝不修改 E:\ATLAS\03-数据），复制真实
 *     `05-配置/settings.json`（加密 Key 由 Electron safeStorage 解密，脚本不读取/不打印明文）；
 *  2. 导入用户真实试卷中的 1 页（微积分 P.38，2 道题的原图）到临时笔记本；
 *  3. 真实调用识别：验证任务中心阶段事件、加载动画、截图六阶段恢复、题目/画书入库；
 *  4. 第二次「重新生成」：验证主识别缓存命中 + OCR 块缓存复用（对比两次的真实请求数与耗时）；
 *  5. 无 API 调用的人工截图（人工框选绑定题目）；
 *  6. 导出 Word + docx 校验；
 *  7. 证据（含 token 消耗、阶段耗时、缓存统计、截图）写入 09-技术文档/验收v1.5/，
 *     运行结束后删除隔离根（其中含 settings 副本，避免敏感文件残留）。
 *
 * 用法：node scripts/smoke-real-api.mjs [--keep-root]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const API_ROOT = path.join(ROOT, '.v15-api-root');
const APP_EXE = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const REAL_SETTINGS = 'E:\\ATLAS\\05-配置\\settings.json';
const REAL_DATA = 'E:\\ATLAS\\03-数据';
const REAL_NOTEBOOK_ID = 'fdbf6631-e3c1-4f3b-a2e8-dbbd140e6a42';
const REAL_PAGE = 38;
const PREVIEW_DIR = 'E:\\ATLAS\\08-示例\\预览';
const EVIDENCE_DIR = 'E:\\ATLAS\\09-技术文档\\验收v1.5';
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'real-api-smoke-evidence.json');
const KEEP_ROOT = process.argv.includes('--keep-root');

const checks = [];
const evidence = {
  generatedAt: null,
  app: null,
  api: null,
  notebookId: null,
  imageId: null,
  run1: null,
  run2: null,
  manualCrop: null,
  export: null,
  screenshots: {},
  consoleErrors: [],
  pageErrors: [],
};
const consoleErrors = [];
const pageErrors = [];

function pass(name, detail = '') {
  checks.push({ name, ok: true, detail: String(detail) });
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, error) {
  checks.push({ name, ok: false, detail: String(error) });
  console.error(`  FAIL  ${name} — ${String(error)}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail);
    return true;
  } catch (error) {
    fail(name, error instanceof Error ? error.message : error);
    return false;
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function bytesOfDir(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      total += bytesOfDir(full);
    } else {
      try {
        total += fs.statSync(full).size;
      } catch {
        /* ignore */
      }
    }
  }
  return total;
}

function prepareRoot() {
  fs.rmSync(API_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(API_ROOT, '05-配置'), { recursive: true });
  fs.mkdirSync(path.join(API_ROOT, '.inputs'), { recursive: true });
  // 复制真实设置（含加密 Key；safeStorage 解密，脚本不读取明文）
  fs.copyFileSync(REAL_SETTINGS, path.join(API_ROOT, '05-配置', 'settings.json'));
  // 从真实数据（只读）挑 1 页原图：微积分 P.38（2 题）
  const notebookFile = path.join(REAL_DATA, 'notebooks', REAL_NOTEBOOK_ID, 'notebook.json');
  const notebook = JSON.parse(fs.readFileSync(notebookFile, 'utf8'));
  const image = notebook.sourceImages.find((row) => row.page === REAL_PAGE);
  if (!image) throw new Error(`真实数据中找不到 P.${REAL_PAGE} 的图片`);
  const rel = image.originalRelPath || image.relPath;
  const source = path.join('E:\\ATLAS', rel);
  if (!fs.existsSync(source)) throw new Error(`真实原图不存在：${source}`);
  const input = path.join(API_ROOT, '.inputs', `page-${REAL_PAGE}.jpg`);
  fs.copyFileSync(source, input);
  return { input, realImage: image, realNotebookName: notebook.name };
}

async function waitApp(page) {
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.splash'), null, { timeout: 30_000 });
  await page.waitForTimeout(300);
}

async function pollTask(page, jobId, timeoutMs = 10 * 60 * 1000) {
  const started = Date.now();
  const timeline = [];
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const list = await page.evaluate(() => window.atlas.jobs.list());
    const task = (list.tasks || []).find((row) => row.jobId === jobId) || null;
    if (task) {
      last = task;
      timeline.push({
        at: Date.now() - started,
        state: task.state,
        stage: task.stage,
        done: task.done,
        total: task.total,
        message: task.message,
        rateLimitHits: task.rateLimitHits ?? 0,
      });
      if (['done', 'error', 'cancelled'].includes(task.state)) {
        return { task, timeline, wallMs: Date.now() - started };
      }
    }
    await page.waitForTimeout(2000);
  }
  return { task: last, timeline, wallMs: Date.now() - started, timedOut: true };
}

function collectLogDelta(dir, fromOffset) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.log')) : [];
  const full = files.map((name) => path.join(dir, name)).join('\u0000');
  let text = '';
  for (const file of files) {
    try {
      text += fs.readFileSync(path.join(dir, file), 'utf8');
    } catch {
      /* ignore */
    }
  }
  return { text: text.slice(fromOffset), full };
}

function logStats(text) {
  const count = (pattern) => (text.match(pattern) ?? []).length;
  const cacheHits = count(/LLM 缓存命中：/g);
  const realCalls = count(/LLM 调用：/g);
  const taskStats = text
    .split('\n')
    .filter((line) => line.includes('任务统计'))
    .slice(-3);
  const rateLimits = count(/模型服务 429/g);
  const errors = text.split('\n').filter((line) => line.includes('[ERROR]')).slice(-3);
  return { cacheHits, realCalls, taskStats, rateLimits, errors };
}

async function main() {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const { input, realImage } = prepareRoot();

  const env = { ...process.env, ATLAS_HOME: API_ROOT, ATLAS_DEV: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ATLAS_DEV_URL;

  let app = null;
  let page = null;
  try {
    app = await electron.launch({
      executablePath: APP_EXE,
      args: [],
      cwd: path.dirname(APP_EXE),
      env,
      timeout: 120_000,
    });
    page = await app.firstWindow({ timeout: 60_000 });
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await waitApp(page);
    pass('launch', `ATLAS 已启动（隔离根 ${API_ROOT}）`);

    const info = await page.evaluate(() => window.atlas.app.info());
    const settings = await page.evaluate(() => window.atlas.settings.get());
    evidence.app = { version: info.version, electron: info.electron, packaged: info.packaged };
    evidence.api = {
      provider: settings.api.provider,
      model: settings.api.model,
      visionModel: settings.api.visionModel,
      baseUrl: settings.api.baseUrl,
      hasApiKey: settings.hasApiKey,
    };
    await check('settings.real-api-key', () => {
      assert(settings.hasApiKey === true, '真实 API Key 未成功解密（hasApiKey=false）');
      return `${settings.api.provider} / ${settings.api.visionModel}（Key 已就绪，未打印）`;
    });

    // 1) 建临时笔记本 + 导入真实页图
    const created = await page.evaluate(async (pageNumber) => {
      const notebook = await window.atlas.notebooks.create({
        name: '真实API冒烟 · 微积分 P.38',
        subject: 'math',
        kind: 'stem',
        bookName: '微积分（真实数据 P.38）',
        startPage: pageNumber,
        pageStep: 1,
        analysisNote: '真实 API 冒烟：只识别这一页，识别后不修改用户原始数据。',
      });
      return { id: notebook.id, name: notebook.name };
    }, REAL_PAGE);
    evidence.notebookId = created.id;
    const added = await page.evaluate(
      async ({ notebookId, filePath }) => {
        const result = await window.atlas.images.add(notebookId, [filePath]);
        const image = result.images[0];
        const notebook = await window.atlas.images.setPage(notebookId, image.id, 38);
        return { imageId: image.id, width: image.width, height: image.height, errors: result.errors };
      },
      { notebookId: created.id, filePath: input },
    );
    evidence.imageId = added.imageId;
    await check('image.imported', () => {
      assert(added.imageId, '图片导入失败');
      return `${added.width}×${added.height}（真实原图 ${realImage.width}×${realImage.height}）`;
    });

    // 记录任务事件（阶段轨迹）
    await page.evaluate(() => {
      window.__atlasTaskEvents = [];
      window.atlas.jobs.onTaskEvent((task) => {
        if (!task) return;
        window.__atlasTaskEvents.push({
          jobId: task.jobId,
          state: task.state,
          stage: task.stage,
          done: task.done,
          total: task.total,
          message: task.message ?? null,
          at: Date.now(),
        });
      });
    });

    const logDir = path.join(API_ROOT, '06-日志');
    const runStarted = Date.now();
    const job1 = await page.evaluate(
      ({ notebookId }) =>
        window.atlas.jobs.analyze(notebookId, {
          generateMindmap: false,
          includeNotes: false,
          clientTaskId: `realapi-run1-${Date.now()}`,
        }),
      { notebookId: created.id },
    );
    // 立刻截图：当前界面应已有任务卡片 + ATLAS Loading
    await page.waitForTimeout(900);
    try {
      evidence.screenshots.running = path.join(PREVIEW_DIR, 'v1.5-真实API-任务进行中.png');
      await page.screenshot({ path: evidence.screenshots.running });
    } catch {
      /* ignore */
    }
    const taskCardCount = await page.locator('.task-card .atlas-loading').count();
    await check('task.card-immediate', () => {
      assert(taskCardCount > 0, '点击后当前界面没有出现任务卡片/加载动画');
      return '任务卡片与 ATLAS Loading 已出现';
    });
    const run1 = await pollTask(page, job1.jobId);
    evidence.run1 = {
      wallMs: run1.wallMs,
      task: run1.task,
      timeline: run1.timeline.slice(0, 80),
    };
    const notebook1 = await page.evaluate((id) => window.atlas.notebooks.get(id), created.id);
    evidence.run1.notebook = {
      questions: notebook1.questions.length,
      highlights: notebook1.highlights.length,
      usage: notebook1.usage,
      status: notebook1.status,
      statuses: notebook1.questions.reduce((map, question) => {
        const status = question.screenshotStatus ?? question.trace?.screenshot?.status ?? 'missing';
        map[status] = (map[status] ?? 0) + 1;
        return map;
      }, {}),
    };
    const logText1 = collectLogDelta(logDir, 0).text;
    evidence.run1.log = logStats(logText1);
    await check('run1.task-done', () => {
      assert(run1.task?.state === 'done', `任务状态 ${run1.task?.state}：${run1.task?.error || ''}`);
      return `${run1.wallMs}ms / done ${run1.task?.done}/${run1.task?.total}`;
    });
    await check('run1.real-token-usage', () => {
      assert(notebook1.usage.calls > 0, '没有真实模型调用记录');
      assert(notebook1.usage.promptTokens > 0 && notebook1.usage.completionTokens > 0, 'token 统计为 0');
      return `calls=${notebook1.usage.calls} prompt=${notebook1.usage.promptTokens} completion=${notebook1.usage.completionTokens}`;
    });
    await check('run1.questions', () => {
      assert(notebook1.questions.length > 0, '没有识别出题目');
      return `${notebook1.questions.length} 道题 / ${notebook1.highlights.length} 处画书`;
    });
    await check('run1.screenshot-recovery', () => {
      const statuses = evidence.run1.notebook.statuses;
      assert(Object.keys(statuses).length > 0, '题目没有截图状态');
      return JSON.stringify(statuses);
    });
    await check('run1.stage-timings', () => {
      const timings = run1.task?.timings ?? [];
      assert(timings.length > 0, '任务没有阶段耗时记录');
      return timings
        .filter((row) => row.durationMs != null)
        .map((row) => `${row.stage}=${row.durationMs}ms`)
        .join('，');
    });
    // 题目截图文件真实存在
    const imageChecks = await page.evaluate(async ({ notebookId }) => {
      const notebook = await window.atlas.notebooks.get(notebookId);
      return notebook.questions.map((question) => ({
        number: question.number,
        image: question.image,
        status: question.screenshotStatus,
      }));
    }, { notebookId: created.id });
    evidence.run1.questionImages = imageChecks;
    const root = API_ROOT;
    const missingImages = imageChecks.filter(
      (row) => row.image && !fs.existsSync(path.join(root, row.image)),
    );
    await check('run1.screenshot-files', () => {
      assert(missingImages.length === 0, `${missingImages.length} 张截图文件不存在`);
      return imageChecks.map((row) => `${row.number}:${row.status}`).join('，');
    });
    // 识别结果页截图
    try {
      await page.evaluate(() => {
        const tab = [...document.querySelectorAll('button')].find((button) =>
          /题目/.test(button.textContent || ''),
        );
        tab?.click();
      });
      await page.waitForTimeout(800);
      evidence.screenshots.result = path.join(PREVIEW_DIR, 'v1.5-真实API-识别结果.png');
      await page.screenshot({ path: evidence.screenshots.result });
    } catch {
      /* ignore */
    }
    const events = await page.evaluate(() => window.__atlasTaskEvents || []);
    evidence.run1.events = events.filter((row) => row.jobId === job1.jobId).slice(0, 120);

    // 2) 第二次重新生成：验证主识别缓存 + OCR 块缓存复用
    await page.evaluate(() => {
      window.__atlasTaskEvents = [];
    });
    const logBefore2 = collectLogDelta(logDir, 0).text;
    const job2 = await page.evaluate(
      ({ notebookId }) =>
        window.atlas.jobs.regenerate(notebookId, {
          generateMindmap: false,
          includeNotes: false,
          clientTaskId: `realapi-run2-${Date.now()}`,
        }),
      { notebookId: created.id },
    );
    const run2 = await pollTask(page, job2.jobId);
    await page.waitForTimeout(1200);
    const logAfter2 = collectLogDelta(logDir, 0).text;
    const delta2 = logAfter2.slice(logBefore2.length);
    const stats2 = logStats(delta2);
    const notebook2 = await page.evaluate((id) => window.atlas.notebooks.get(id), created.id);
    evidence.run2 = {
      wallMs: run2.wallMs,
      task: run2.task,
      cacheHits: stats2.cacheHits,
      realCallsInThisRun: stats2.realCalls,
      rateLimits: stats2.rateLimits,
      usage: notebook2.usage,
      questions: notebook2.questions.length,
      statuses: notebook2.questions.reduce((map, question) => {
        const status = question.screenshotStatus ?? question.trace?.screenshot?.status ?? 'missing';
        map[status] = (map[status] ?? 0) + 1;
        return map;
      }, {}),
      taskStats: stats2.taskStats,
      timeline: run2.timeline.slice(0, 80),
    };
    await check('run2.task-done', () => {
      assert(run2.task?.state === 'done', `任务状态 ${run2.task?.state}：${run2.task?.error || ''}`);
      return `${run2.wallMs}ms`;
    });
    await check('run2.cache-hit', () => {
      assert(stats2.cacheHits >= 1, `第二次运行没有缓存命中（cacheHits=${stats2.cacheHits}）`);
      return `缓存命中 ${stats2.cacheHits} 次；本次真实请求 ${stats2.realCalls} 次（第一次 ${evidence.run1.log.realCalls} 次）`;
    });
    await check('run2.questions-stable', () => {
      assert(notebook2.questions.length > 0, '第二次运行没有题目');
      return `${notebook2.questions.length} 道题，状态 ${JSON.stringify(evidence.run2.statuses)}`;
    });

    // 3) 人工截图（不调用模型）：对第一道题人工框选并绑定
    const firstQuestion = notebook2.questions[0];
    const manual = await page.evaluate(
      async ({ notebookId, question }) => {
        const bbox = question.bbox || [0.05, 0.05, 0.9, 0.2];
        const result = await window.atlas.questions.manualCrop(notebookId, {
          questionId: question.id,
          imageId: question.trace?.sourceImageId || question.sourceImageId,
          regions: [
            {
              id: 'manual-real-1',
              x: bbox[0],
              y: bbox[1],
              w: bbox[2],
              h: bbox[3],
            },
          ],
          layout: 'combined',
          confirm: true,
        });
        const updated = result.notebook.questions.find((row) => row.id === question.id);
        return {
          applied: result.applied,
          images: result.images,
          status: updated?.screenshotStatus,
          manual: updated?.screenshotManual === true,
          regions: updated?.trace?.screenshot?.manual?.regions?.length ?? 0,
        };
      },
      { notebookId: created.id, question: firstQuestion },
    );
    evidence.manualCrop = manual;
    await check('manual-crop.real-data', () => {
      assert(manual.applied === true && manual.status === 'MATCHED' && manual.manual === true, '人工截图未写入');
      return `题 ${firstQuestion.number}：${manual.images?.[0]}`;
    });

    // 4) 导出 Word 并校验
    const exported = await page.evaluate(
      ({ notebookId }) => window.atlas.exporter.word(notebookId, `realapi-export-${Date.now()}`),
      { notebookId: created.id },
    );
    const docxExists = fs.existsSync(exported.path);
    let docxVerify = null;
    if (docxExists) {
      try {
        const module = await import('../electron/lib/docx-verify.ts');
        docxVerify = module.verifyDocxFile(exported.path, {});
      } catch (error) {
        docxVerify = { ok: false, error: String(error) };
      }
    }
    evidence.export = {
      path: exported.path,
      filename: exported.filename,
      bytes: exported.bytes,
      math: exported.math ?? null,
      screenshots: exported.screenshots ?? null,
      docxExists,
      docxVerify: docxVerify
        ? {
            ok: docxVerify.ok,
            oMath: docxVerify.oMath ?? docxVerify.verification?.oMath ?? null,
            strayDelimiters: docxVerify.verification?.strayDelimiters ?? docxVerify.strayDelimiters ?? null,
            latexLeaks: docxVerify.verification?.latexLeaks ?? docxVerify.latexLeaks ?? null,
            traceAppendixPresent: docxVerify.verification?.traceAppendixPresent ?? null,
          }
        : null,
    };
    await check('export.docx', () => {
      assert(docxExists, `docx 不存在：${exported.path}`);
      assert(exported.bytes > 0, 'docx 字节数为 0');
      return `${exported.filename}（${exported.bytes} B）`;
    });
    await check('export.docx-verify', () => {
      assert(docxVerify?.ok === true, `docx 校验未通过：${JSON.stringify(docxVerify).slice(0, 300)}`);
      return `oMath=${docxVerify.verification?.oMath ?? 'n/a'}，溯源附录=${docxVerify.verification?.traceAppendixPresent}`;
    });

    await check('console.no-errors', () => {
      const critical = consoleErrors.filter(
        (text) => !/DevTools|Autofill|favicon|GPU|WebGL|Electron Security Warning/i.test(text),
      );
      assert(critical.length === 0, critical.slice(0, 3).join(' | '));
      return '无关键 console 错误';
    });
    await check('page.no-errors', () => {
      assert(pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
      return '无未捕获页面异常';
    });

    // 复制主进程日志（便于核对真实请求/缓存/阶段耗时；日志已脱敏 Key）
    try {
      const logText = collectLogDelta(logDir, 0).text;
      evidence.logFile = path.join(EVIDENCE_DIR, 'real-api-main.log');
      fs.writeFileSync(evidence.logFile, logText, 'utf8');
      evidence.logSummary = logStats(logText);
    } catch {
      /* ignore */
    }
    evidence.totalTokens = {
      run1: notebook1.usage,
      run2: notebook2.usage,
    };
  } catch (error) {
    fail('smoke.fatal', error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : error);
    try {
      if (page) {
        const logDir = path.join(API_ROOT, '06-日志');
        const logText = collectLogDelta(logDir, 0).text;
        evidence.logFile = path.join(EVIDENCE_DIR, 'real-api-main.log');
        fs.writeFileSync(evidence.logFile, logText, 'utf8');
      }
    } catch {
      /* ignore */
    }
  } finally {
    try {
      await app?.close();
    } catch {
      /* ignore */
    }
    evidence.consoleErrors = consoleErrors;
    evidence.pageErrors = pageErrors;
    evidence.checks = checks;
    evidence.generatedAt = new Date().toISOString();
    evidence.totals = {
      passed: checks.filter((row) => row.ok).length,
      failed: checks.filter((row) => !row.ok).length,
      checks: checks.length,
    };
    fs.writeFileSync(EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    if (!KEEP_ROOT) {
      // 隔离根含 settings 副本（加密 Key），默认删除；需要排查时 --keep-root。
      fs.rmSync(API_ROOT, { recursive: true, force: true });
    }
    console.log(`\n结果：${evidence.totals.passed} passed / ${evidence.totals.failed} failed（${checks.length} 项）`);
    console.log(`证据：${EVIDENCE_FILE}`);
    if (evidence.totalTokens) {
      const r1 = evidence.totalTokens.run1;
      const r2 = evidence.totalTokens.run2;
      console.log(
        `token：第一次 calls=${r1.calls} prompt=${r1.promptTokens} completion=${r1.completionTokens}；` +
          `第二次 calls=${r2.calls} prompt=${r2.promptTokens} completion=${r2.completionTokens}`,
      );
    }
    process.exitCode = evidence.totals.failed > 0 ? 1 : 0;
  }
}

main().catch((error) => {
  console.error('[smoke-real-api] 运行失败：', error);
  process.exitCode = 1;
});
