#!/usr/bin/env node
/**
 * 1.3.0 基线快照工具（一次性采集 + 审计/复核）。
 *
 * 背景：
 * - v1.4 各 track 并行修改 `shared/math.ts`、`normalize.ts`、`export-word.ts`；
 * - 基线必须反映 **1.3.0 未改动行为**，因此采集时从冻结快照
 *   `tests/fixtures/baseline/source-1.3.0/` 打包，而不是当前工作区源码；
 * - v1.4 Track D 按规则用 `--update-baseline` 把基线数字升级到 v1.4 后，
 *   「冻结源码重算」与「当前基线」**本来就会不一致**，这不是回归。
 *
 * 模式：
 *   node tests/tools/collect-baseline.mjs
 *       从冻结源码快照重新采集并覆盖 `tests/fixtures/baseline/*.json`
 *       （只应在 1.3.0 未改源码上做；v1.4 起请用 test-all.mjs --update-baseline）
 *
 *   node tests/tools/collect-baseline.mjs --verify
 *       只做「冻结源码哈希 + 基线文件元数据」自检：
 *       1) source-1.3.0/ 每个文件 sha256 与 snapshot.json 一致；
 *       2) baseline/*.json 存在、可解析、_meta 记录了来源/更新时间。
 *       不比较数字，因此 v1.4 升级后不会误报。退出码 0 表示自检通过。
 *
 *   node tests/tools/collect-baseline.mjs --compare-frozen
 *       从冻结源码重算并与当前基线数字逐项比较；v1.4 升级后可能不一致。
 *       默认只警告、退出码 0；加 `--strict` 时不一致退出码 1。
 *       用于在需要复核「当前基线数字是否来自 1.3.0」时手动运行。
 *
 * 采集逻辑与 `tests/baseline.test.ts` 共用 `tests/baseline-suite.ts`。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const TESTS_DIR = path.join(ROOT, 'tests');
const FIXTURES = path.join(TESTS_DIR, 'fixtures');
const FROZEN = path.join(FIXTURES, 'baseline', 'source-1.3.0');
const BASELINE_DIR = path.join(FIXTURES, 'baseline');
const BUILD_OUT = path.join(ROOT, '.test-build', 'baseline-collect.cjs');

const ARGS = new Set(process.argv.slice(2));
const VERIFY_ONLY = ARGS.has('--verify');
const COMPARE_FROZEN = ARGS.has('--compare-frozen');
const STRICT = ARGS.has('--strict');

const BASELINE_NAMES = ['word-baseline.json', 'math-baseline.json', 'normalize-baseline.json'];

const ENTRY = `
import * as suite from './baseline-suite';
import { exportNotebookWord, readImageSize } from './fixtures/baseline/source-1.3.0/electron/lib/export-word';
import { wrapBareMath, plainMathToLatex } from './fixtures/baseline/source-1.3.0/shared/math';
import { normalizeAnalysis, extractJson } from './fixtures/baseline/source-1.3.0/electron/lib/normalize';

export async function collect(fixturesRoot, meta) {
  const mods = { exportNotebookWord, readImageSize, wrapBareMath, plainMathToLatex, normalizeAnalysis, extractJson };
  return await suite.collectAll(mods, { fixturesRoot }, meta);
}
`;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function resolveFrozenFile(relPath) {
  const target = path.join(FROZEN, relPath);
  if (!fs.existsSync(target)) throw new Error(`冻结快照缺少文件：${target}`);
  return target;
}

/** 1) 冻结源码哈希自检（任何模式下都执行，这是基线可信的前提）。 */
function verifyFrozenSources() {
  if (!fs.existsSync(FROZEN)) {
    throw new Error(`找不到冻结快照目录：${FROZEN}\n  请从 atlas-1.3.0-基线 恢复 tests/fixtures/baseline/source-1.3.0/`);
  }
  const snapshot = readJson(path.join(FROZEN, 'snapshot.json'));
  const files = snapshot.files ?? [];
  if (files.length === 0) throw new Error('source-1.3.0/snapshot.json 没有 files 列表');
  for (const item of files) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(resolveFrozenFile(item.path))).digest('hex');
    if (actual.toUpperCase() !== String(item.sha256).toUpperCase()) {
      throw new Error(`冻结快照被修改：${item.path}\n  期望 ${item.sha256}\n  实际 ${actual}`);
    }
  }
  console.log(`[verify] 冻结快照哈希 OK：${files.length} 个文件，冻结于 ${snapshot.frozenAt ?? '(未知)'}`);
  return snapshot;
}

/** 2) 基线文件元数据自检（不比较数字，v1.4 升级后不会误报）。 */
function verifyBaselineMetadata() {
  let failed = 0;
  for (const name of BASELINE_NAMES) {
    const filePath = path.join(BASELINE_DIR, name);
    if (!fs.existsSync(filePath)) {
      console.error(`[verify] 缺少基线文件：tests/fixtures/baseline/${name}`);
      failed += 1;
      continue;
    }
    let data;
    try {
      data = readJson(filePath);
    } catch (error) {
      console.error(`[verify] 基线 JSON 解析失败：${name}（${String(error)}）`);
      failed += 1;
      continue;
    }
    const meta = data?._meta ?? {};
    const problems = [];
    if (!meta.version) problems.push('_meta.version 缺失');
    if (!meta.collectedAt) problems.push('_meta.collectedAt 缺失');
    if (!meta.source) problems.push('_meta.source 缺失');
    if (problems.length > 0) {
      console.error(`[verify] ${name} 元数据不完整：${problems.join('；')}`);
      failed += 1;
      continue;
    }
    const kind = meta.baselineKind ?? '(未标注)';
    const reason = meta.updateReason ? `；原因：${String(meta.updateReason).slice(0, 120)}` : '';
    console.log(
      `[verify] OK   ${name}：version=${meta.version} collectedAt=${meta.collectedAt} baselineKind=${kind}${reason}`,
    );
    console.log(
      `         冻结源=${meta.frozenSource ?? '(未标注)'}；更新人=${meta.updatedBy ?? '(未标注)'}`,
    );
  }
  if (failed > 0) {
    console.error(`[verify] ${failed} 个基线文件自检失败`);
    return false;
  }
  console.log('[verify] 基线文件元数据 OK（数字比对请用 tests/baseline.test.ts；--compare-frozen 仅用于审计）');
  return true;
}

async function buildCollectBundle() {
  fs.mkdirSync(path.dirname(BUILD_OUT), { recursive: true });
  await esbuild.build({
    stdin: {
      contents: ENTRY,
      resolveDir: TESTS_DIR,
      sourcefile: 'collect-baseline-entry.ts',
      loader: 'ts',
    },
    outfile: BUILD_OUT,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: 'inline',
    logLevel: 'warning',
    absWorkingDir: ROOT,
  });
  const require = createRequire(import.meta.url);
  const bundle = require(BUILD_OUT);
  if (typeof bundle.collect !== 'function') throw new Error('采集 bundle 没有导出 collect()');
  return bundle;
}

function stripMeta(value) {
  if (Array.isArray(value)) return value.map(stripMeta);
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === '_meta') continue;
      output[key] = stripMeta(child);
    }
    return output;
  }
  return value;
}

/** 从冻结源码重算，并与当前基线数字比较；返回不一致文件数。 */
async function compareFrozenNumbers(bundle, meta) {
  const collected = await bundle.collect(FIXTURES, meta);
  const targets = [
    ['word-baseline.json', collected.word],
    ['math-baseline.json', collected.math],
    ['normalize-baseline.json', collected.normalize],
  ];
  let mismatched = 0;
  for (const [name, data] of targets) {
    const filePath = path.join(BASELINE_DIR, name);
    if (!fs.existsSync(filePath)) {
      console.error(`[compare] 缺少基线文件：${name}`);
      mismatched += 1;
      continue;
    }
    const stored = readJson(filePath);
    const left = JSON.stringify(stripMeta(data), null, 2);
    const right = JSON.stringify(stripMeta(stored), null, 2);
    if (left === right) {
      console.log(`[compare] 一致   ${name}（当前基线与 1.3.0 冻结值相同）`);
      continue;
    }
    mismatched += 1;
    console.log(`[compare] 不一致 ${name}（若 v1.4 已按规则升级基线，这是预期）`);
    const leftLines = left.split('\n');
    const rightLines = right.split('\n');
    for (let index = 0; index < Math.max(leftLines.length, rightLines.length); index += 1) {
      if (leftLines[index] !== rightLines[index]) {
        console.log(`  首个差异行 ${index + 1}:`);
        console.log(`    冻结重算 ${JSON.stringify(leftLines[index]).slice(0, 300)}`);
        console.log(`    当前基线 ${JSON.stringify(rightLines[index]).slice(0, 300)}`);
        break;
      }
    }
  }
  return mismatched;
}

/** 采集并写入基线（只应在 1.3.0 未改源码时使用）。 */
async function collectAndWrite(bundle, meta) {
  const collected = await bundle.collect(FIXTURES, meta);
  const targets = [
    ['word-baseline.json', collected.word],
    ['math-baseline.json', collected.math],
    ['normalize-baseline.json', collected.normalize],
  ];
  fs.mkdirSync(BASELINE_DIR, { recursive: true });
  for (const [name, data] of targets) {
    fs.writeFileSync(path.join(BASELINE_DIR, name), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    console.log(`[collect-baseline] 写入 tests/fixtures/baseline/${name}`);
  }
  const word = collected.word?.docx ?? {};
  console.log('\n采集摘要：');
  console.log(`  version=${meta.version}  source=${meta.source}`);
  console.log(`  docx: bytes≈${word.bytesApprox} oMath=${word.oMath} oMathPara=${word.oMathPara} blipRefs=${word.blipRefs} mediaFiles=${word.mediaFiles}`);
  console.log(`  questions=${collected.word?.counts?.questions} steps=${collected.word?.counts?.steps} $残留=${collected.word?.residue?.dollar}`);
  console.log(`  math: ${collected.math?.summary?.total} 条表达式，wrap 生效 ${collected.math?.summary?.wrapChanged} 条`);
  console.log(`  normalize: questions=${collected.normalize?.summary?.questionCount}`);
}

async function main() {
  const snapshot = verifyFrozenSources();

  // --verify / --compare-frozen 都先做冻结哈希自检；--verify 不比较数字。
  if (VERIFY_ONLY && !COMPARE_FROZEN) {
    const ok = verifyBaselineMetadata();
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const pkg = readJson(path.join(ROOT, 'package.json'));
  const sourceHashes = Object.fromEntries((snapshot.files ?? []).map((item) => [item.path, item.sha256]));
  const meta = {
    version: String(pkg.version ?? 'unknown'),
    collectedAt: new Date().toISOString(),
    fixture: 'tests/fixtures/notebooks/math-fixture.json',
    dataRoot: 'tests/fixtures/data',
    source: 'tests/fixtures/baseline/source-1.3.0（1.3.0 冻结源码快照）',
    sourceHashes,
    node: process.version,
  };

  const bundle = await buildCollectBundle();

  if (COMPARE_FROZEN) {
    const mismatched = await compareFrozenNumbers(bundle, meta);
    if (mismatched === 0) {
      console.log('[compare] 全部基线数字与 1.3.0 冻结源码重算一致');
      process.exitCode = 0;
      return;
    }
    console.log(
      `[compare] ${mismatched} 个基线文件与冻结源码重算不一致。` +
        '若 v1.4 已按规则 --update-baseline 升级基线，这是预期；--strict 时退出码 1。',
    );
    process.exitCode = STRICT ? 1 : 0;
    return;
  }

  await collectAndWrite(bundle, meta);
}

main().catch((error) => {
  console.error('[collect-baseline] 失败：', error);
  process.exitCode = 1;
});
