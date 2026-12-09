/**
 * ATLAS 测试基础设施 · 断言与 fixture 工具。
 *
 * ## 测试文件契约（v1.4 固定）
 * 每个 `tests/**\/*.test.ts`（或 `.test.mts` 不需要）默认导出异步函数：
 *
 * ```ts
 * import type { TestContext } from './helpers';
 *
 * export default async function run(t: TestContext): Promise<void> {
 *   t.section('基础断言');
 *   t.eq(1 + 1, 2, '一加一');
 *   t.ok(true, 'ok 示例');
 * }
 * ```
 *
 * - 断言失败只记录、不抛错，文件内后续用例继续执行；
 * - 测试文件可以 `import { t, fixturePath, loadNotebookFixture } from './helpers'`；
 * - 另外提供 `runTest(name, fn)` 注册式写法（按注册顺序执行，便于从旧脚本迁移），
 *   默认导出与 runTest 可以同时存在（默认导出先跑）。
 *
 * ## fixture 约定
 * fixture 根目录默认 `<project>/tests/fixtures`，可用 `ATLAS_FIXTURES` 覆盖；
 * 所有相对路径都相对 fixture 根目录（POSIX 风格），用 `fixturePath()` 解析。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/* ================================================================== */
/* 类型                                                                 */
/* ================================================================== */

export interface TestContext {
  /** 真值断言。 */
  ok(value: unknown, message?: string): boolean;
  /** 深比较断言（数组/对象按结构比较）。 */
  eq(actual: unknown, expected: unknown, message?: string): boolean;
  /** 不相等断言。 */
  neq(actual: unknown, expected: unknown, message?: string): boolean;
  /** 数值近似断言，默认 eps=1e-9。 */
  near(actual: number, expected: number, tolerance?: number, message?: string): boolean;
  /** 包含断言：字符串 includes；数组按深比较查找元素。 */
  contains(haystack: string | readonly unknown[], needle: unknown, message?: string): boolean;
  /** 断言同步函数抛错；expected 可传错误信息片段或正则。 */
  throws(fn: () => unknown, expected?: string | RegExp, message?: string): boolean;
  /** 断言异步函数 reject；expected 可传错误信息片段或正则。 */
  throwsAsync(fn: () => Promise<unknown>, expected?: string | RegExp, message?: string): Promise<boolean>;
  /** 进入一个用例分组（只影响失败信息里的分组名）。 */
  section(title: string): void;
  /** 记录一条非失败备注（会写进 test-report.json 的 notes）。 */
  note(message: string): void;
  /** 主动记一条失败。 */
  fail(message: string): void;
}

export interface TestFailure {
  section: string;
  message: string;
  actual?: string;
  expected?: string;
}

export interface DiffEntry {
  path: string;
  actual: unknown;
  expected: unknown;
}

export interface TestFileResult {
  file: string;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  sections: string[];
  notes: string[];
  failures: TestFailure[];
}

/* ================================================================== */
/* 内部状态                                                             */
/* ================================================================== */

interface RegisteredCase {
  name: string;
  fn: () => unknown | Promise<unknown>;
}

const state = {
  file: '',
  section: '默认',
  passed: 0,
  failed: 0,
  skipped: 0,
  startedAt: Date.now(),
  sections: [] as string[],
  notes: [] as string[],
  failures: [] as TestFailure[],
};

const registered: RegisteredCase[] = [];

function resetState(file: string): void {
  state.file = file;
  state.section = '默认';
  state.passed = 0;
  state.failed = 0;
  state.skipped = 0;
  state.startedAt = Date.now();
  state.sections = [];
  state.notes = [];
  state.failures = [];
}

/** 把任意值转成可读、限长的字符串，用于失败信息与报告。 */
export function show(value: unknown, maxLength = 900): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') {
    return value.length > maxLength ? `${value.slice(0, maxLength)}…(${value.length} chars)` : value;
  }
  if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return String(value);
    return json.length > maxLength ? `${json.slice(0, maxLength)}…(${json.length} chars)` : json;
  } catch {
    return String(value);
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function errorStack(error: unknown): string {
  if (error instanceof Error && error.stack) return error.stack;
  return errorText(error);
}

function recordFailure(message: string, extra: { actual?: string; expected?: string } = {}): void {
  state.failed += 1;
  state.failures.push({ section: state.section, message, ...extra });
}

/* ================================================================== */
/* 深比较                                                               */
/* ================================================================== */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function joinPath(base: string, key: string | number): string {
  if (typeof key === 'number') return `${base}[${key}]`;
  return base ? `${base}.${key}` : key;
}

/**
 * 逐层比较两个值，返回所有差异（路径 + 期望/实际）。
 * 用于 `t.eq` 和基线快照的差异报告。
 */
export function diffValues(actual: unknown, expected: unknown, base = ''): DiffEntry[] {
  const diffs: DiffEntry[] = [];

  const walk = (left: unknown, right: unknown, at: string): void => {
    if (Object.is(left, right)) return;
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) {
        diffs.push({ path: `${at}.length`, actual: left.length, expected: right.length });
      }
      const length = Math.max(left.length, right.length);
      for (let index = 0; index < length; index += 1) {
        walk(left[index], right[index], joinPath(at, index));
      }
      return;
    }
    if (isPlainObject(left) && isPlainObject(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) {
        const hasLeft = Object.prototype.hasOwnProperty.call(left, key);
        const hasRight = Object.prototype.hasOwnProperty.call(right, key);
        const nextPath = joinPath(at, key);
        if (!hasLeft || !hasRight) {
          diffs.push({ path: nextPath, actual: hasLeft ? left[key] : '<缺失>', expected: hasRight ? right[key] : '<缺失>' });
          continue;
        }
        walk(left[key], right[key], nextPath);
      }
      return;
    }
    diffs.push({ path: at || '(root)', actual: left, expected: right });
  };

  walk(actual, expected, base);
  return diffs;
}

/* ================================================================== */
/* 断言实现                                                             */
/* ================================================================== */

function failWithDiffs(message: string, diffs: DiffEntry[]): void {
  const first = diffs[0];
  const detail = first
    ? `；首个差异 @ ${first.path}：期望 ${show(first.expected, 400)}，实际 ${show(first.actual, 400)}`
    : '';
  recordFailure(`${message}${detail}`, {
    expected: show(diffs.map((d) => ({ path: d.path, expected: d.expected })), 1600),
    actual: show(diffs.map((d) => ({ path: d.path, actual: d.actual })), 1600),
  });
}

/** 内部：`t` 的实现。 */
const contextImpl: TestContext = {
  ok(value: unknown, message = '期望真值'): boolean {
    if (value) {
      state.passed += 1;
      return true;
    }
    recordFailure(`${message}：实际为 ${show(value)}`);
    return false;
  },

  eq(actual: unknown, expected: unknown, message = '值不相等'): boolean {
    const diffs = diffValues(actual, expected);
    if (diffs.length === 0) {
      state.passed += 1;
      return true;
    }
    failWithDiffs(message, diffs);
    return false;
  },

  neq(actual: unknown, expected: unknown, message = '值不应相等'): boolean {
    if (diffValues(actual, expected).length !== 0) {
      state.passed += 1;
      return true;
    }
    recordFailure(`${message}：两者相等（${show(actual)}）`);
    return false;
  },

  near(actual: number, expected: number, tolerance = 1e-9, message = '数值不近似'): boolean {
    if (Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= Math.abs(tolerance)) {
      state.passed += 1;
      return true;
    }
    recordFailure(`${message}：期望 ${show(expected)} ± ${show(tolerance)}，实际 ${show(actual)}`);
    return false;
  },

  contains(haystack: string | readonly unknown[], needle: unknown, message = '不包含期望内容'): boolean {
    let found = false;
    if (typeof haystack === 'string') {
      found = haystack.includes(String(needle));
    } else if (Array.isArray(haystack)) {
      found = haystack.some((item) => diffValues(item, needle).length === 0);
    }
    if (found) {
      state.passed += 1;
      return true;
    }
    recordFailure(`${message}：在 ${show(haystack, 300)} 中找不到 ${show(needle, 300)}`);
    return false;
  },

  throws(fn: () => unknown, expected?: string | RegExp, message = '期望抛出异常'): boolean {
    try {
      fn();
    } catch (error) {
      const text = errorText(error);
      if (expected instanceof RegExp ? expected.test(text) : expected ? text.includes(expected) : true) {
        state.passed += 1;
        return true;
      }
      recordFailure(`${message}：抛出的异常信息不匹配：${text}`);
      return false;
    }
    recordFailure(`${message}：函数没有抛出异常`);
    return false;
  },

  async throwsAsync(fn: () => Promise<unknown>, expected?: string | RegExp, message = '期望 Promise 被拒绝'): Promise<boolean> {
    try {
      await fn();
    } catch (error) {
      const text = errorText(error);
      if (expected instanceof RegExp ? expected.test(text) : expected ? text.includes(expected) : true) {
        state.passed += 1;
        return true;
      }
      recordFailure(`${message}：拒绝原因不匹配：${text}`);
      return false;
    }
    recordFailure(`${message}：Promise 正常 resolve 了`);
    return false;
  },

  section(title: string): void {
    state.section = title;
    if (!state.sections.includes(title)) state.sections.push(title);
  },

  note(message: string): void {
    state.notes.push(message);
  },

  fail(message: string): void {
    recordFailure(message);
  },
};

/** 测试上下文。默认导出 `run(t)` 会收到同一个对象；也可以直接 import 使用。 */
export const t: TestContext = contextImpl;

/** 注册式用例：按注册顺序执行。默认导出是首选方式，此 API 仅为兼容/迁移保留。 */
export function runTest(name: string, fn: () => unknown | Promise<unknown>): void {
  registered.push({ name, fn });
}

/* ================================================================== */
/* 运行器钩子（仅 test-all.mjs 生成的入口调用）                          */
/* ================================================================== */

export function __beginTestFile(file: string): void {
  resetState(file);
}

export async function __runRegistered(): Promise<void> {
  for (const item of registered) {
    contextImpl.section(item.name);
    try {
      await item.fn();
    } catch (error) {
      recordFailure(`用例「${item.name}」抛出异常：${errorText(error)}`, { actual: errorStack(error) });
    }
  }
}

export function __recordCrash(error: unknown): void {
  recordFailure(`测试文件抛出未捕获异常：${errorText(error)}`, { actual: errorStack(error) });
}

export function __finishTestFile(): void {
  const result: TestFileResult = {
    file: state.file,
    passed: state.passed,
    failed: state.failed,
    skipped: state.skipped,
    durationMs: Date.now() - state.startedAt,
    sections: [...state.sections],
    notes: [...state.notes],
    failures: [...state.failures],
  };

  const resultPath = process.env.ATLAS_TEST_RESULT_FILE;
  if (resultPath) {
    try {
      fs.mkdirSync(path.dirname(resultPath), { recursive: true });
      fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    } catch (error) {
      console.error(`[helpers] 无法写入测试结果文件 ${resultPath}: ${errorText(error)}`);
    }
  }

  for (const failure of state.failures) {
    console.log(`  FAIL [${failure.section}] ${failure.message}`);
  }
  for (const note of state.notes) {
    console.log(`  NOTE ${note}`);
  }

  const status = state.failed === 0 ? 'PASS' : 'FAIL';
  console.log(
    `[${status}] ${state.file || '(unknown test file)'} — ${state.passed} passed, ${state.failed} failed, ${state.skipped} skipped (${result.durationMs} ms)`,
  );
  console.log(`__ATLAS_TEST_RESULT__${JSON.stringify({ file: state.file, passed: state.passed, failed: state.failed, durationMs: result.durationMs })}`);

  process.exitCode = state.failed > 0 ? 1 : 0;
}

/* ================================================================== */
/* fixture 路径与读取                                                    */
/* ================================================================== */

/** 项目根目录：优先 ATLAS_TEST_ROOT（运行器注入），否则用当前工作目录。 */
export function testRoot(): string {
  return process.env.ATLAS_TEST_ROOT ? path.resolve(process.env.ATLAS_TEST_ROOT) : process.cwd();
}

/** fixture 根目录（tests/fixtures），可用 ATLAS_FIXTURES 覆盖。 */
export function fixturesRoot(): string {
  const fromEnv = process.env.ATLAS_FIXTURES;
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(testRoot(), 'tests', 'fixtures');
}

/** 把相对 fixture 根的 POSIX 路径解析成绝对路径。 */
export function fixturePath(...segments: string[]): string {
  return path.join(fixturesRoot(), ...segments.flatMap((segment) => segment.split('/').filter(Boolean)));
}

export function fixtureExists(...segments: string[]): boolean {
  return fs.existsSync(fixturePath(...segments));
}

export function readFixtureText(...segments: string[]): string {
  return fs.readFileSync(fixturePath(...segments), 'utf8');
}

export function readFixtureBuffer(...segments: string[]): Buffer {
  return fs.readFileSync(fixturePath(...segments));
}

export function readFixtureJson<T = unknown>(...segments: string[]): T {
  return JSON.parse(readFixtureText(...segments)) as T;
}

/** 最小 dataRoot（tests/fixtures/data），notebook 里的 relPath 相对于它。 */
export function fixtureDataRoot(): string {
  return fixturePath('data');
}

/** 读取 notebooks/<name>.json（可省略 .json 后缀）。 */
export function loadNotebookFixture<T = unknown>(name: string): T {
  const file = name.endsWith('.json') ? name : `${name}.json`;
  return readFixtureJson<T>('notebooks', file);
}

/* ================================================================== */
/* 临时目录                                                             */
/* ================================================================== */

/** 在系统临时目录创建独立目录（不要往仓库里写临时产物）。 */
export function makeTempDir(prefix = 'atlas-test-'): string {
  return fs.mkdtempSync(path.join(osTempRoot(), prefix));
}

function osTempRoot(): string {
  return process.env.TEMP || process.env.TMP || process.env.TMPDIR || process.cwd();
}

/** 删除 makeTempDir 创建的目录；安全限制：只删系统临时目录内的路径。 */
export function removeTempDir(target: string): void {
  const resolved = path.resolve(target);
  const tempRoot = path.resolve(osTempRoot());
  if (resolved === tempRoot || !resolved.startsWith(tempRoot + path.sep)) {
    throw new Error(`拒绝删除非临时目录：${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

/** 写 JSON 文件（自动创建父目录，末尾换行）。 */
export function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** 文件 SHA256（小写十六进制）。 */
export function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 目录总字节数（递归）。 */
export function directorySize(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

/* ================================================================== */
/* DOCX / ZIP 解析（纯 Node，不依赖额外包）                              */
/* ================================================================== */

/**
 * 读取 zip（DOCX 就是 zip）的中央目录，返回「文件名 → 解压后 Buffer」。
 * 只支持 store / deflate 两种压缩方式，足够读 docx。
 */
export function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let eocd = -1;
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/DOCX：找不到 EOCD');

  const total = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`ZIP 中央目录损坏（第 ${index} 项）`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const local = localOffset;
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`ZIP 本地头损坏：${name}`);
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`不支持的 ZIP 压缩方式 ${method}（${name}）`);
    if (data.length !== uncompressedSize) throw new Error(`ZIP 解压大小不符：${name}`);
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 读取 DOCX 里某个 XML part 的文本（默认 word/document.xml）。 */
export function readDocxXml(docxBuffer: Buffer, part = 'word/document.xml'): string {
  const entries = readZipEntries(docxBuffer);
  const data = entries.get(part);
  if (!data) throw new Error(`DOCX 里没有 ${part}；实际 parts: ${[...entries.keys()].join(', ')}`);
  return data.toString('utf8');
}

/** 解码 XML 实体。 */
export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 拼接 `<w:t>` 文本节点的可见文本（Word 正文文字）。 */
export function docxVisibleText(xml: string): string {
  const chunks: string[] = [];
  const pattern = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) chunks.push(decodeXmlEntities(match[1]));
  return chunks.join('');
}

/** 统计正则匹配次数（自动补 g 标记）。 */
export function countMatches(source: string, pattern: RegExp): number {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const matcher = new RegExp(pattern.source, flags);
  let count = 0;
  while (matcher.exec(source) !== null) count += 1;
  return count;
}

/**
 * 从 JPEG / PNG 文件头解析尺寸（纯 Node，不依赖 Electron）。
 * 解析失败返回 null；用于 fixture 自检与需要图片尺寸的测试。
 */
export function readImageHeaderSize(buffer: Buffer): { width: number; height: number; type: 'jpeg' | 'png' } | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 <= buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = buffer[offset + 1];
      while (marker === 0xff && offset + 2 < buffer.length) {
        offset += 1;
        marker = buffer[offset + 1];
      }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 > buffer.length) return null;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) return null;
      const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isStartOfFrame) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        return width > 0 && height > 0 ? { width, height, type: 'jpeg' } : null;
      }
      offset += 2 + length;
    }
    return null;
  }
  if (buffer.length >= 24 && buffer.toString('ascii', 12, 16) === 'IHDR') {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height, type: 'png' } : null;
  }
  return null;
}

/* ================================================================== */
/* fixture manifest 读取（方向 / 灰度 / EXIF / notebook）                */
/* ================================================================== */

export interface OrientationFixtureEntry {
  file: string;
  pageId: string;
  kind: string;
  category: 'rotation' | 'lowres' | 'lowlight' | 'tilt' | string;
  trueRotation: number;
  expectedAppliedRotation: number;
  width: number;
  height: number;
  landscapeContent?: boolean;
  uprightFile?: string;
  tiltDegrees?: number;
  note?: string;
}

export interface OrientationManifest {
  schema: number;
  /** trueRotation：把正立原页顺时针旋转多少度得到该文件；expectedAppliedRotation：转回正立需要的顺时针角度。 */
  semantics?: Record<string, string>;
  pages: Array<Record<string, unknown>>;
  entries: OrientationFixtureEntry[];
  realPages?: Array<Record<string, unknown>>;
}

export interface GrayFixtureEntry {
  file: string;
  width: number;
  height: number;
  /** 相对正立原图的顺时针旋转角。 */
  rotation: number;
  expectedAppliedRotation?: number;
  category: string;
  longEdge: number;
  source?: string;
  kind?: string;
  note?: string;
}

export interface GrayManifest {
  schema: number;
  format?: Record<string, unknown>;
  entries: GrayFixtureEntry[];
}

export interface ExifFixtureEntry {
  file: string;
  exifOrientation: number;
  description: string;
  mirror: boolean;
  /** 标准 EXIF 语义下，把存储像素顺时针旋转多少度后视觉为正。 */
  displayRotationClockwise: number;
  width: number;
  height: number;
}

export interface ExifManifest {
  schema: number;
  entries: ExifFixtureEntry[];
  extras?: Array<Record<string, unknown>>;
}

export function orientationManifest(): OrientationManifest {
  return readFixtureJson<OrientationManifest>('orientation', 'manifest.json');
}

export function grayManifest(): GrayManifest {
  return readFixtureJson<GrayManifest>('gray', 'manifest.json');
}

export function exifManifest(): ExifManifest {
  return readFixtureJson<ExifManifest>('exif', 'manifest.json');
}

/**
 * 读取一份 `.gray` 原始灰度数据：8-bit、行优先、长度必须等于 width*height。
 * 返回 Uint8Array（便于直接喂给纯函数方向算法）。
 */
export function loadGrayFixture(entry: Pick<GrayFixtureEntry, 'file' | 'width' | 'height'>): Uint8Array {
  const buffer = fs.readFileSync(fixturePath(entry.file));
  const expected = entry.width * entry.height;
  if (buffer.length !== expected) {
    throw new Error(`灰度数据大小不符：${entry.file} 期望 ${expected} 字节，实际 ${buffer.length}`);
  }
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** 读取方向测试集里某一条对应的 JPG（用于人工核对/未来解码测试）。 */
export function readOrientationJpg(entry: Pick<OrientationFixtureEntry, 'file'>): Buffer {
  return fs.readFileSync(fixturePath(entry.file));
}

/*
 * 注意：真正的「加载测试文件并调用默认导出」由 scripts/test-all.mjs 生成的
 * 入口完成；本模块只负责断言收集、fixture 工具和结果输出。
 */
