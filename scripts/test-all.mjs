#!/usr/bin/env node
/**
 * ATLAS 统一测试运行器（v1.4 Track E）。
 *
 * 用法：
 *   node scripts/test-all.mjs                     # 跑全部 tests/**\/*.test.ts
 *   node scripts/test-all.mjs --filter=orientation  # 只跑文件名/路径包含子串的测试
 *   node scripts/test-all.mjs --filter=math,trace   # 多个子串（命中任意一个）
 *   node scripts/test-all.mjs math                  # 位置参数等同于 --filter
 *   node scripts/test-all.mjs --update-baseline      # 允许基线测试重写 baseline JSON（谨慎）
 *
 * 工作流：
 *   1. 扫描 `tests/` 下所有 `*.test.ts`（跳过 fixtures/reports/stubs/node_modules）；
 *   2. 用 node_modules/esbuild 把「测试文件 + 默认导出调用入口」打包成 CJS 到 `.test-build/`；
 *      - electron → `tests/stubs/electron.ts`
 *      - `@shared/*` → `<root>/shared/*`，`@/*` → `<root>/src/*`
 *   3. 用当前 node 进程逐个运行 bundle（cwd=项目根目录）；
 *   4. 每个测试文件通过 `tests/helpers.ts` 的钩子把结果 JSON 写到 `.test-build/results/`；
 *   5. 汇总输出到终端与 `tests/reports/test-report.json`；有失败时退出码 1。
 *
 * 约定：测试文件 `export default async function run(t: TestContext)`。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TESTS_DIR = path.join(ROOT, 'tests');
const BUILD_DIR = path.join(ROOT, '.test-build');
const RESULTS_DIR = path.join(BUILD_DIR, 'results');
const REPORTS_DIR = path.join(TESTS_DIR, 'reports');
const REPORT_FILE = path.join(REPORTS_DIR, 'test-report.json');
const FIXTURES_DIR = path.join(TESTS_DIR, 'fixtures');
const ELECTRON_STUB = path.join(TESTS_DIR, 'stubs', 'electron.ts');

/** 不参与测试扫描的目录（fixtures 里也可能出现 .test.ts 示例，不要误跑）。 */
const SKIP_DIRS = new Set(['fixtures', 'reports', 'node_modules', '.tmp']);

/* ================================================================== */
/* 参数解析                                                             */
/* ================================================================== */

function parseArgs(argv) {
  const filters = [];
  let updateBaseline = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--update-baseline') {
      updateBaseline = true;
      continue;
    }
    if (arg.startsWith('--filter=')) {
      for (const part of arg.slice('--filter='.length).split(',')) {
        const trimmed = part.trim();
        if (trimmed) filters.push(trimmed);
      }
      continue;
    }
    if (arg.startsWith('--')) {
      console.warn(`[test-all] 忽略未知参数：${arg}`);
      continue;
    }
    filters.push(arg);
  }
  return { filters, updateBaseline, help };
}

function printHelp() {
  console.log(`ATLAS 测试运行器

用法：
  node scripts/test-all.mjs [--filter=<子串>[,<子串>...]] [--update-baseline]

说明：
  --filter  只运行相对路径包含任一子串的测试文件（大小写不敏感），多个用逗号分隔
  --update-baseline  设置 ATLAS_UPDATE_BASELINE=1，允许基线测试重写 tests/fixtures/baseline/
  位置参数  等同于 --filter

输出：
  tests/reports/test-report.json  机器可读报告
  .test-build/                    esbuild 打包产物与逐文件结果缓存`);
}

/* ================================================================== */
/* 测试文件发现                                                         */
/* ================================================================== */

function walk(dir, output = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, output);
    } else if (entry.isFile() && /\.test\.(ts|tsx|mts|cts)$/.test(entry.name)) {
      output.push(full);
    }
  }
  return output;
}

function discoverTestFiles(filters) {
  if (!fs.existsSync(TESTS_DIR)) return [];
  const files = walk(TESTS_DIR).sort((left, right) => left.localeCompare(right));
  if (filters.length === 0) return files;
  const lowered = filters.map((item) => item.toLowerCase());
  return files.filter((file) => {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/').toLowerCase();
    return lowered.some((needle) => rel.includes(needle));
  });
}

/* ================================================================== */
/* esbuild：别名解析 + 单文件打包                                        */
/* ================================================================== */

/** 解析无扩展名别名：@shared/math → shared/math.ts。 */
function resolvePathCandidate(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    `${basePath}.json`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 继续尝试下一个 */
    }
  }
  return basePath;
}

const aliasPlugin = {
  name: 'atlas-test-alias',
  setup(build) {
    build.onResolve({ filter: /^electron(\/|$)/ }, () => ({ path: ELECTRON_STUB }));
    build.onResolve({ filter: /^@shared(\/|$)/ }, (args) => {
      const rest = args.path.slice('@shared'.length).replace(/^\//, '');
      return { path: resolvePathCandidate(path.join(ROOT, 'shared', rest)) };
    });
    build.onResolve({ filter: /^@\// }, (args) => ({ path: resolvePathCandidate(path.join(ROOT, 'src', args.path.slice(2))) }));
  },
};

/** 生成入口：加载测试模块 → 调用默认导出 → 执行 runTest 注册用例 → 输出结果。 */
function entrySourceFor(testFile) {
  const rel = path.relative(TESTS_DIR, testFile).replace(/\\/g, '/');
  const relSpecifier = rel.startsWith('.') ? rel : `./${rel}`;
  const displayPath = `tests/${rel}`;
  return `
import * as helpers from './helpers';
import * as testModule from ${JSON.stringify(relSpecifier)};

async function atlasMain() {
  helpers.__beginTestFile(${JSON.stringify(displayPath)});
  try {
    const defaultRun = testModule ? testModule.default : undefined;
    if (typeof defaultRun === 'function') {
      await defaultRun(helpers.t);
    } else if (!testModule || Object.keys(testModule).length === 0) {
      helpers.__recordCrash(new Error('测试文件没有默认导出 run(t)，也没有顶层断言副作用'));
    }
    await helpers.__runRegistered();
  } catch (error) {
    helpers.__recordCrash(error);
  } finally {
    helpers.__finishTestFile();
  }
}

atlasMain();
`;
}

async function bundleTestFile(testFile) {
  const rel = path.relative(TESTS_DIR, testFile).replace(/\\/g, '/');
  const outfile = path.join(BUILD_DIR, rel.replace(/\.(test\.(?:ts|tsx|mts|cts))$/, '.test.cjs'));
  const buildResult = await esbuild.build({
    stdin: {
      contents: entrySourceFor(testFile),
      resolveDir: TESTS_DIR,
      sourcefile: 'atlas-test-entry.ts',
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: 'inline',
    logLevel: 'silent',
    absWorkingDir: ROOT,
    plugins: [aliasPlugin],
    loader: { '.node': 'file' },
    define: { 'process.env.NODE_ENV': '"test"' },
  });
  return { outfile, warnings: buildResult.warnings ?? [] };
}

/* ================================================================== */
/* 运行单个测试文件                                                     */
/* ================================================================== */

function runBundle(bundlePath, testFile, extraEnv) {
  const rel = path.relative(ROOT, testFile).replace(/\\/g, '/');
  const resultFile = path.join(RESULTS_DIR, `${rel.replace(/[\\/]/g, '__')}.json`);
  fs.rmSync(resultFile, { force: true });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  const child = spawnSync(process.execPath, [bundlePath], {
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...extraEnv,
      ATLAS_TEST_ROOT: ROOT,
      ATLAS_FIXTURES: FIXTURES_DIR,
      ATLAS_TEST_FILE: rel,
      ATLAS_TEST_RESULT_FILE: resultFile,
    },
  });

  let result = null;
  if (fs.existsSync(resultFile)) {
    try {
      result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    } catch (error) {
      result = null;
      console.error(`[test-all] 结果文件解析失败：${String(error)}`);
    }
  }
  if (!result) {
    result = {
      file: rel,
      passed: 0,
      failed: 1,
      skipped: 0,
      durationMs: 0,
      sections: [],
      notes: [],
      failures: [
        {
          section: 'runner',
          message: `测试进程没有产出结果（退出码 ${child.status ?? 'null'}，信号 ${child.signal ?? 'none'}）`,
        },
      ],
    };
  }
  return result;
}

/* ================================================================== */
/* 主流程                                                               */
/* ================================================================== */

function cleanBuildDir() {
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
}

function writeReport(report) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

function shortFile(rel) {
  return rel.replace(/^tests\//, '');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const startedAt = Date.now();
  const testFiles = discoverTestFiles(args.filters);
  console.log(`ATLAS 测试运行器 · node ${process.version} · 发现 ${testFiles.length} 个测试文件`);
  if (args.filters.length > 0) console.log(`  过滤：${args.filters.join(', ')}`);
  if (testFiles.length === 0) {
    const report = {
      schema: 1,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      filters: args.filters,
      ok: false,
      totals: { files: 0, passed: 0, failed: 0, skipped: 0, failedFiles: 0 },
      files: [],
      error: args.filters.length > 0 ? `没有匹配过滤条件 ${args.filters.join(',')} 的测试文件` : 'tests/ 下没有 *.test.ts',
    };
    writeReport(report);
    console.error(`[test-all] ${report.error}`);
    console.error(`[test-all] 项目根目录：${ROOT}`);
    process.exitCode = 1;
    return;
  }

  cleanBuildDir();

  const extraEnv = args.updateBaseline ? { ATLAS_UPDATE_BASELINE: '1' } : {};
  if (args.updateBaseline) console.log('  ATLAS_UPDATE_BASELINE=1（允许重写基线快照）');

  const fileResults = [];
  for (const testFile of testFiles) {
    const rel = path.relative(ROOT, testFile).replace(/\\/g, '/');
    process.stdout.write(`\n── ${shortFile(rel)} ─────────────────────────\n`);
    let bundle;
    try {
      bundle = await bundleTestFile(testFile);
    } catch (error) {
      const message = error && typeof error === 'object' && Array.isArray(error.errors)
        ? error.errors.map((item) => `${item.text}${item.location ? ` @ ${item.location.file}:${item.location.line}` : ''}`).join('; ')
        : String(error);
      console.log(`  FAIL [runner] esbuild 打包失败：${message}`);
      fileResults.push({
        file: rel,
        passed: 0,
        failed: 1,
        skipped: 0,
        durationMs: 0,
        sections: [],
        notes: [],
        failures: [{ section: 'runner', message: `esbuild 打包失败：${message}` }],
      });
      continue;
    }
    for (const warning of bundle.warnings) {
      const location = warning.location ? ` @ ${warning.location.file}:${warning.location.line}` : '';
      console.log(`  WARN [esbuild] ${warning.text}${location}`);
    }
    fileResults.push(runBundle(bundle.outfile, testFile, extraEnv));
  }

  const totals = {
    files: fileResults.length,
    passed: fileResults.reduce((sum, item) => sum + item.passed, 0),
    failed: fileResults.reduce((sum, item) => sum + item.failed, 0),
    skipped: fileResults.reduce((sum, item) => sum + item.skipped, 0),
    failedFiles: fileResults.filter((item) => item.failed > 0).length,
  };
  const report = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    filters: args.filters,
    updateBaseline: args.updateBaseline,
    ok: totals.failed === 0,
    totals,
    files: fileResults,
  };
  writeReport(report);

  console.log('\n════════════════════ 测试汇总 ════════════════════');
  for (const item of fileResults) {
    const status = item.failed === 0 ? 'PASS' : 'FAIL';
    console.log(`  ${status}  ${shortFile(item.file).padEnd(42)} ${String(item.passed).padStart(4)} passed  ${String(item.failed).padStart(3)} failed  ${item.durationMs} ms`);
  }
  console.log(
    `\n总计：${totals.files} 个文件，通过 ${totals.passed}，失败 ${totals.failed}，失败文件 ${totals.failedFiles}；耗时 ${report.durationMs} ms`,
  );
  console.log(`报告：${path.relative(ROOT, REPORT_FILE)}`);
  console.log(`结果：${report.ok ? 'OK' : 'FAILED'}`);
  process.exitCode = report.ok ? 0 : 1;
}

main().catch((error) => {
  console.error('[test-all] 运行器异常：', error);
  process.exitCode = 1;
});
