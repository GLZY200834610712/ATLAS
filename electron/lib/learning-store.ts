/**
 * ATLAS v1.5 · 本地人工修正学习库（主进程，追加写 JSONL）
 *
 * 用户在编辑器里手动框选区域、手动截图、确认范围、确认方向之后，主进程把一条
 * 「修正样本」追加到本地学习库：
 *
 *   <数据根>/05-配置/学习数据/corrections.jsonl     （UTF-8，每行一个 JSON）
 *
 * 这些样本有两个用途：
 * 1. learningStats / readLearningSamples：统计人工修正的分布与历史，供设置页展示、
 *    以后导出成训练数据；
 * 2. computeCropCalibration：从 manual-crop 样本里学习「修正前自动截图框 → 人工修正框」
 *    的偏移（dx/dy/dw/dh，归一化坐标），后续自动截图时把 bbox 平移/缩放一下，
 *    就能更贴近用户最终采用的框，减少来回手工修正。
 *
 * 设计约束：
 * - 只追加、不重写历史：并发写也不会互相覆盖，历史样本永久保留；
 * - 任何 I/O 失败只 console.warn，绝不让学习库拖垮用户的正常流程；
 * - 读取有窗口上限（默认文件末尾 5000 行），学习库无限增长也不会拖慢开销；
 * - 学习数据只属于 05-配置，绝不写 03-数据（题图 / 笔记数据目录）。
 *
 * 本模块只依赖 node 与 ./paths，可在纯 Node 测试环境（electron stub）下直接验证。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { dataPaths } from './paths';

/* ================================================================== */
/* 常量                                                                 */
/* ================================================================== */

/** 学习数据目录名（位于 05-配置 下）。 */
export const LEARNING_DIR_NAME = '学习数据';
/** 学习数据主文件名（追加写 JSONL）。 */
export const LEARNING_FILE_NAME = 'corrections.jsonl';
/** 允许的学习动作。 */
export const LEARNING_ACTIONS: readonly LearningAction[] = [
  'manual-regions',
  'manual-crop',
  'scope-confirmed',
  'orientation-confirmed',
];
/** 默认读取窗口：只读文件末尾这么多行，用于读取/统计/校准。 */
export const DEFAULT_READ_LIMIT = 5000;
/** 单条校准差值上限（归一化坐标）：超出视为异常样本，裁剪到该范围。 */
export const CALIBRATION_DELTA_LIMIT = 0.05;
/** 计算截图框校准默认需要的最少样本数。 */
export const MIN_CALIBRATION_SAMPLES = 3;

/** 单个样本最多保留的人工框数量（防止异常输入把 JSONL 撑爆）。 */
const MAX_REGIONS_PER_SAMPLE = 64;
/** 尾读单次块大小。 */
const TAIL_CHUNK_BYTES = 256 * 1024;
/** 尾读最多扫描的字节数（即使文件里没有换行也不会无限读）。 */
const MAX_TAIL_BYTES = 8 * 1024 * 1024;

/* ================================================================== */
/* 类型                                                                 */
/* ================================================================== */

/** 人工修正动作类型。 */
export type LearningAction = 'manual-regions' | 'manual-crop' | 'scope-confirmed' | 'orientation-confirmed';

/** 归一化 [x, y, w, h]。 */
export type LearningBBox = [number, number, number, number];

/** 一个归一化人工框。 */
export interface LearningRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 写入学习库的原始输入（由主进程各人工修正入口调用）。 */
export interface LearningInput {
  action: LearningAction;
  notebookId: string;
  notebookName?: string;
  subject?: string | null;
  kind?: string | null;
  bookName?: string | null;
  imageId?: string | null;
  page?: number | null;
  questionId?: string | null;
  questionNumber?: string | null;
  regions?: LearningRegion[];
  /** 人工修正后的截图框（归一化 [x,y,w,h]） */
  toBbox?: LearningBBox | null;
  /** 修正前自动截图框（归一化，用于计算校准） */
  fromBbox?: LearningBBox | null;
  detail?: string;
}

/** 落盘 / 读回后的完整样本（上下文可选字段为空时不写入文件）。 */
export interface LearningSample extends LearningInput {
  id: string;
  at: number;
  version: 1;
}

/** readLearningSamples 的过滤条件。 */
export interface LearningFilter {
  notebookId?: string;
  action?: LearningAction;
  /** 最多返回多少条；取窗口内最新的 N 条，仍按写入顺序（旧→新）返回。 */
  limit?: number;
}

/** 学习库统计（基于读取窗口，文件极大时只统计最近 DEFAULT_READ_LIMIT 条）。 */
export interface LearningStats {
  total: number;
  byAction: Record<string, number>;
  lastAt: number | null;
  notebooks: number;
}

/** 校准的作用域：本笔记优先，样本不足时回退同科目。 */
export type CalibrationScope = 'notebook' | 'subject';

/**
 * 截图框校准参数（归一化坐标，直接加到自动截图的 bbox 上即可）：
 *   calibrated = [x + dx, y + dy, w + dw, h + dh]
 * 其中 dw/dh 是宽高差值的校准量；应用后建议再 clamp 到 [0, 1]。
 */
export interface CropCalibration {
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  samples: number;
  scope: CalibrationScope;
}

/** v1.5.4：某本笔记的人工截图修正样本与校准就绪情况。 */
export interface CalibrationCandidate {
  notebookId: string;
  notebookName?: string;
  subject?: string;
  /** 同时带 fromBbox/toBbox、可用于校准的人工截图修正对数。 */
  pairs: number;
  /** 自动生效所需样本数（默认 3）。 */
  required: number;
  /** 是否已有“用户立即学习”激活的校准。 */
  active: boolean;
  /** 已激活的校准（若 active）。 */
  activated?: CropCalibration;
  /** 按默认阈值自动计算的校准（够 3 对才有）。 */
  automatic?: CropCalibration;
}

/* ================================================================== */
/* 存储位置                                                             */
/* ================================================================== */

/** 学习数据目录：<数据根>/05-配置/学习数据/。 */
export function learningDataDir(): string {
  return path.join(dataPaths().configDir, LEARNING_DIR_NAME);
}

/** 学习数据主文件：<数据根>/05-配置/学习数据/corrections.jsonl。 */
export function learningDataFile(): string {
  return path.join(learningDataDir(), LEARNING_FILE_NAME);
}

/** v1.5.4：用户手动“立即学习”后的激活校准记录。 */
export function learningActivationFile(): string {
  return path.join(learningDataDir(), '激活校准.json');
}

/* ================================================================== */
/* 小工具                                                               */
/* ================================================================== */

/** 学习库自身的问题只告警、不抛错，避免影响用户主流程。 */
function warn(message: string, error?: unknown): void {
  const detail = error === undefined ? '' : `：${error instanceof Error ? error.message : String(error)}`;
  console.warn(`[learning-store] ${message}${detail}`);
}

/** 归一化到 6 位小数，保证 JSONL 紧凑、校准结果稳定。 */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 有限数值（兼容数字字符串），否则 undefined。 */
function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** 非空字符串（自动 trim、限长），否则 undefined。 */
function text(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function normalizeAction(value: unknown): LearningAction | null {
  return typeof value === 'string' && (LEARNING_ACTIONS as readonly string[]).includes(value)
    ? (value as LearningAction)
    : null;
}

function normalizePage(value: unknown): number | undefined {
  const numeric = finiteNumber(value);
  if (numeric === undefined) return undefined;
  const page = Math.trunc(numeric);
  if (page < 0 || page > 100_000) return undefined;
  return page;
}

/** 归一化人工框列表：过滤非法/退化框，最多保留 MAX_REGIONS_PER_SAMPLE 个。 */
function normalizeRegionList(value: unknown): LearningRegion[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const rows: LearningRegion[] = [];
  for (const entry of value.slice(0, MAX_REGIONS_PER_SAMPLE)) {
    const raw = asObject(entry);
    if (!raw) continue;
    const x = finiteNumber(raw.x);
    const y = finiteNumber(raw.y);
    const w = finiteNumber(raw.w);
    const h = finiteNumber(raw.h);
    if (x === undefined || y === undefined || w === undefined || h === undefined) continue;
    if (w <= 0 || h <= 0) continue;
    rows.push({ x: round6(x), y: round6(y), w: round6(w), h: round6(h) });
  }
  return rows.length > 0 ? rows : undefined;
}

/** 归一化 [x, y, w, h]：必须是 4 个有限数且宽高为正，否则丢弃。 */
function normalizeBbox(value: unknown): LearningBBox | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const x = finiteNumber(value[0]);
  const y = finiteNumber(value[1]);
  const w = finiteNumber(value[2]);
  const h = finiteNumber(value[3]);
  if (x === undefined || y === undefined || w === undefined || h === undefined) return undefined;
  if (w <= 0 || h <= 0) return undefined;
  return [round6(x), round6(y), round6(w), round6(h)];
}

/* ================================================================== */
/* 序列化 / 反序列化（写入与读取共用同一套字段校验，保证格式一致）      */
/* ================================================================== */

/**
 * 把任意来源（写入输入 / JSONL 行）规范成 LearningSample。
 * 缺关键字段（version/id/at/action/notebookId）或版本不符时返回 null。
 */
function sanitizeSample(raw: unknown): LearningSample | null {
  const source = asObject(raw);
  if (!source) return null;
  if (source.version !== 1) return null;
  const action = normalizeAction(source.action);
  const id = text(source.id, 200);
  const notebookId = text(source.notebookId, 120);
  const at = finiteNumber(source.at);
  if (!action || !id || !notebookId || at === undefined || at < 0) return null;

  const sample: LearningSample = {
    id,
    at: Math.trunc(at),
    version: 1,
    action,
    notebookId,
  };

  const notebookName = text(source.notebookName, 200);
  if (notebookName) sample.notebookName = notebookName;
  const subject = text(source.subject, 80);
  if (subject) sample.subject = subject;
  const kind = text(source.kind, 80);
  if (kind) sample.kind = kind;
  const bookName = text(source.bookName, 200);
  if (bookName) sample.bookName = bookName;
  const imageId = text(source.imageId, 120);
  if (imageId) sample.imageId = imageId;
  const page = normalizePage(source.page);
  if (page !== undefined) sample.page = page;
  const questionId = text(source.questionId, 120);
  if (questionId) sample.questionId = questionId;
  const questionNumber = text(source.questionNumber, 80);
  if (questionNumber) sample.questionNumber = questionNumber;
  const regions = normalizeRegionList(source.regions);
  if (regions) sample.regions = regions;
  const toBbox = normalizeBbox(source.toBbox);
  if (toBbox) sample.toBbox = toBbox;
  const fromBbox = normalizeBbox(source.fromBbox);
  if (fromBbox) sample.fromBbox = fromBbox;
  const detail = text(source.detail, 4000);
  if (detail) sample.detail = detail;

  return sample;
}

/** 由调用方输入构造样本（未写入前返回，写入失败也返回，保证调用方拿到记录）。 */
function buildSample(input: LearningInput): LearningSample {
  const action = normalizeAction(input?.action);
  if (!action) throw new Error(`学习样本的 action 不合法：${String(input?.action)}`);
  const notebookId = text(input?.notebookId, 120);
  if (!notebookId) throw new Error('学习样本缺少 notebookId');

  const candidate: Record<string, unknown> = {
    id: randomUUID(),
    at: Date.now(),
    version: 1,
    action,
    notebookId,
    notebookName: input?.notebookName,
    subject: input?.subject,
    kind: input?.kind,
    bookName: input?.bookName,
    imageId: input?.imageId,
    page: input?.page,
    questionId: input?.questionId,
    questionNumber: input?.questionNumber,
    regions: input?.regions,
    toBbox: input?.toBbox,
    fromBbox: input?.fromBbox,
    detail: input?.detail,
  };
  const sample = sanitizeSample(candidate);
  if (!sample) throw new Error('学习样本字段校验失败');
  return sample;
}

/* ================================================================== */
/* 写入                                                                 */
/* ================================================================== */

/**
 * 追加一条学习样本。
 *
 * - 只追加一行 JSON，不重写历史，重复调用不会丢已有数据；
 * - 磁盘/权限失败时 console.warn 并返回构造好的样本，不向调用方抛错；
 * - 非法输入（未知 action / 缺 notebookId）属于调用方编程错误，会同步抛错。
 */
export function recordLearningSample(input: LearningInput): LearningSample {
  const sample = buildSample(input);
  try {
    fs.mkdirSync(learningDataDir(), { recursive: true });
    fs.appendFileSync(learningDataFile(), `${JSON.stringify(sample)}\n`, 'utf8');
  } catch (error) {
    warn('写入学习样本失败（已忽略，不影响主流程）', error);
  }
  return sample;
}

/* ================================================================== */
/* 读取                                                                 */
/* ================================================================== */

interface TailRead {
  text: string;
  /** true 表示文件头部被截掉（从中间某行开始），首行不可信。 */
  truncated: boolean;
}

/**
 * 从文件末尾读取文本，直到收集到 maxLines 个换行为止（或到达文件头/字节上限）。
 * 分块从后往前读 Buffer，最后统一 decode，避免 UTF-8 多字节字符被块边界切断。
 */
function readTailText(file: string, maxLines: number): TailRead {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size === 0) return { text: '', truncated: false };

  const chunks: Buffer[] = [];
  let position = stat.size;
  let newlines = 0;
  let consumed = 0;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(file, 'r');
    while (position > 0 && newlines <= maxLines && consumed < MAX_TAIL_BYTES) {
      const readSize = Math.min(TAIL_CHUNK_BYTES, position);
      position -= readSize;
      consumed += readSize;
      const buffer = Buffer.allocUnsafe(readSize);
      const read = fs.readSync(descriptor, buffer, 0, readSize, position);
      if (read <= 0) break;
      const slice = buffer.subarray(0, read);
      chunks.unshift(slice);
      for (let index = 0; index < slice.length; index += 1) {
        if (slice[index] === 0x0a) newlines += 1;
      }
    }
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        /* 关闭失败不影响读取结果 */
      }
    }
  }

  return {
    text: Buffer.concat(chunks).toString('utf8'),
    truncated: position > 0,
  };
}

/** 解析尾读文本：忽略空行 / 损坏 JSON / 缺字段行；返回按写入顺序（旧→新）的样本。 */
function parseSamplesFromTail(tail: TailRead, maxLines: number): LearningSample[] {
  const content = tail.text.replace(/^\uFEFF/, '');
  const lines = content.split('\n');
  // 被截断的首行可能是半条 JSON，直接丢弃；完整文件则不会丢。
  if (tail.truncated && lines.length > 0) lines.shift();

  const samples: LearningSample[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue; // 空行 / 只有 \r
    try {
      const sample = sanitizeSample(JSON.parse(trimmed) as unknown);
      if (sample) samples.push(sample);
      // 损坏 JSON / 缺字段：静默跳过，不影响其他有效样本。
    } catch {
      /* JSON.parse 失败：损坏行，忽略 */
    }
  }
  return samples.length > maxLines ? samples.slice(-maxLines) : samples;
}

/** 读取文件末尾窗口内的全部有效样本（内部用，文件不存在返回空数组）。 */
function readRecentSamples(maxLines: number): LearningSample[] {
  const windowLines = Math.max(1, Math.trunc(maxLines));
  const file = learningDataFile();
  try {
    if (!fs.existsSync(file)) return [];
    return parseSamplesFromTail(readTailText(file, windowLines), windowLines);
  } catch (error) {
    warn('读取学习样本失败（按空库处理）', error);
    return [];
  }
}

/**
 * 读取学习样本（按写入顺序，旧→新）。
 *
 * - 文件不存在返回 []；空行/损坏 JSON/缺字段行被忽略；
 * - 最多读取最近 DEFAULT_READ_LIMIT 条有效样本；
 * - filter.limit 表示取窗口内最新的 N 条，结果仍按时间升序返回。
 */
export function readLearningSamples(filter: LearningFilter = {}): LearningSample[] {
  let samples = readRecentSamples(DEFAULT_READ_LIMIT);
  const notebookId = text(filter?.notebookId, 120);
  if (notebookId) samples = samples.filter((sample) => sample.notebookId === notebookId);
  const action = normalizeAction(filter?.action);
  if (action) samples = samples.filter((sample) => sample.action === action);

  const limit = finiteNumber(filter?.limit);
  if (limit !== undefined && limit > 0) {
    const count = Math.trunc(limit);
    if (samples.length > count) samples = samples.slice(-count);
  }
  return samples;
}

/* ================================================================== */
/* 统计                                                                 */
/* ================================================================== */

/**
 * 学习库统计。
 * 注意：total/byAction/notebooks 都基于读取窗口（默认最近 DEFAULT_READ_LIMIT 条），
 * 文件超过窗口时它们是「最近窗口」的统计，不是全量历史。
 */
export function learningStats(): LearningStats {
  const samples = readRecentSamples(DEFAULT_READ_LIMIT);
  const byAction: Record<string, number> = {};
  for (const action of LEARNING_ACTIONS) byAction[action] = 0;

  const notebookIds = new Set<string>();
  let lastAt: number | null = null;
  for (const sample of samples) {
    byAction[sample.action] = (byAction[sample.action] ?? 0) + 1;
    notebookIds.add(sample.notebookId);
    if (lastAt === null || sample.at > lastAt) lastAt = sample.at;
  }

  return {
    total: samples.length,
    byAction,
    lastAt,
    notebooks: notebookIds.size,
  };
}

/* ================================================================== */
/* 校准                                                                 */
/* ================================================================== */

function hasBoxes(
  sample: LearningSample,
): sample is LearningSample & { fromBbox: LearningBBox; toBbox: LearningBBox } {
  return (
    Array.isArray(sample.fromBbox) &&
    sample.fromBbox.length === 4 &&
    Array.isArray(sample.toBbox) &&
    sample.toBbox.length === 4
  );
}

/** 单条差值裁剪到 ±CALIBRATION_DELTA_LIMIT，剔除偶发异常大偏移。 */
function clampDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(CALIBRATION_DELTA_LIMIT, Math.max(-CALIBRATION_DELTA_LIMIT, value));
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function normalizeMinSamples(value: unknown): number {
  const numeric = finiteNumber(value);
  if (numeric === undefined) return MIN_CALIBRATION_SAMPLES;
  return Math.max(1, Math.trunc(numeric));
}

/**
 * 从 manual-crop 样本计算本笔记的截图框校准（归一化 dx/dy/dw/dh 中位数）。
 *
 * 规则：
 * 1. 只统计 action === 'manual-crop' 且同时有 fromBbox / toBbox 的样本；
 * 2. 每条样本的 4 个差值先各自 clamp 到 ±CALIBRATION_DELTA_LIMIT（剔除异常样本）；
 * 3. 先按 notebookId 匹配，样本数达到 minSamples（默认 3）返回 scope='notebook'；
 * 4. 不足且 subject 非空时回退到同科目样本（可跨笔记），够数返回 scope='subject'；
 * 5. 仍不足返回 null（不强行给不可靠的校准）。
 *
 * 应用方式：calibrated = [x + dx, y + dy, w + dw, h + dh]，再 clamp 到 [0, 1]。
 */
export function computeCropCalibration(
  notebookId: string,
  options: { subject?: string | null; minSamples?: number } = {},
): CropCalibration | null {
  const minSamples = normalizeMinSamples(options?.minSamples);
  const manualCrops = readRecentSamples(DEFAULT_READ_LIMIT).filter(
    (sample) => sample.action === 'manual-crop' && hasBoxes(sample),
  );

  const targetNotebook = text(notebookId, 120);
  let scope: CalibrationScope = 'notebook';
  let pool = targetNotebook
    ? manualCrops.filter((sample) => sample.notebookId === targetNotebook)
    : [];

  if (pool.length < minSamples) {
    const subject = text(options?.subject, 80);
    if (!subject) return null;
    pool = manualCrops.filter((sample) => sample.subject === subject);
    scope = 'subject';
    if (pool.length < minSamples) return null;
  }

  const dx: number[] = [];
  const dy: number[] = [];
  const dw: number[] = [];
  const dh: number[] = [];
  for (const sample of pool) {
    if (!hasBoxes(sample)) continue;
    const from = sample.fromBbox;
    const to = sample.toBbox;
    dx.push(clampDelta(to[0] - from[0]));
    dy.push(clampDelta(to[1] - from[1]));
    dw.push(clampDelta(to[2] - from[2]));
    dh.push(clampDelta(to[3] - from[3]));
  }
  if (dx.length < minSamples) return null;

  return {
    dx: round6(median(dx)),
    dy: round6(median(dy)),
    dw: round6(median(dw)),
    dh: round6(median(dh)),
    samples: dx.length,
    scope,
  };
}

/* ================================================================== */
/* v1.5.4：学习就绪状态 / 用户手动激活                                   */
/* ================================================================== */

interface ActivationEntry {
  notebookId: string;
  notebookName?: string;
  subject?: string;
  activatedAt: number;
  minSamples: number;
  calibration: CropCalibration;
}

interface ActivationStore {
  version: 1;
  entries: Record<string, ActivationEntry>;
}

function readActivationStore(): ActivationStore {
  const file = learningActivationFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ActivationStore>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.entries !== 'object') {
      return { version: 1, entries: {} };
    }
    const entries: Record<string, ActivationEntry> = {};
    for (const [key, raw] of Object.entries(parsed.entries ?? {})) {
      const value = asObject(raw);
      if (!value) continue;
      const calibration = asObject(value.calibration);
      if (!calibration) continue;
      const dx = finiteNumber(calibration.dx);
      const dy = finiteNumber(calibration.dy);
      const dw = finiteNumber(calibration.dw);
      const dh = finiteNumber(calibration.dh);
      const samples = finiteNumber(calibration.samples);
      if ([dx, dy, dw, dh, samples].some((item) => item === undefined)) continue;
      entries[key] = {
        notebookId: text(value.notebookId, 120) ?? key,
        notebookName: text(value.notebookName, 200),
        subject: text(value.subject, 80),
        activatedAt: finiteNumber(value.activatedAt) ?? 0,
        minSamples: finiteNumber(value.minSamples) ?? MIN_CALIBRATION_SAMPLES,
        calibration: {
          dx: round6(dx as number),
          dy: round6(dy as number),
          dw: round6(dw as number),
          dh: round6(dh as number),
          samples: Math.max(1, Math.trunc(samples as number)),
          scope: calibration.scope === 'subject' ? 'subject' : 'notebook',
        },
      };
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

function writeActivationStore(store: ActivationStore): void {
  try {
    fs.mkdirSync(learningDataDir(), { recursive: true });
    fs.writeFileSync(learningActivationFile(), `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  } catch (error) {
    warn('写入激活校准失败', error);
  }
}

/** 列出所有有“人工截图修正对”的笔记，以及是否已够自动学习/已手动激活。 */
export function listCalibrationCandidates(): CalibrationCandidate[] {
  const samples = readRecentSamples(DEFAULT_READ_LIMIT).filter(
    (sample) => sample.action === 'manual-crop' && hasBoxes(sample),
  );
  const groups = new Map<string, LearningSample[]>();
  for (const sample of samples) {
    const list = groups.get(sample.notebookId) ?? [];
    list.push(sample);
    groups.set(sample.notebookId, list);
  }
  const activations = readActivationStore();
  const candidates: CalibrationCandidate[] = [];
  for (const [notebookId, group] of groups) {
    const first = group[0];
    const subject = first?.subject ?? undefined;
    const automatic = computeCropCalibration(notebookId, {
      subject,
      minSamples: MIN_CALIBRATION_SAMPLES,
    });
    const activated = activations.entries[notebookId]?.calibration;
    candidates.push({
      notebookId,
      notebookName: first?.notebookName,
      subject,
      pairs: group.length,
      required: MIN_CALIBRATION_SAMPLES,
      active: Boolean(activated),
      ...(activated ? { activated } : {}),
      ...(automatic ? { automatic } : {}),
    });
  }
  return candidates.sort((left, right) => right.pairs - left.pairs);
}

/**
 * 用户点击“立即学习”：即使样本不足默认阈值（≥2 对）也允许激活，
 * 把校准写入 05-配置/学习数据/激活校准.json，后续自动截图优先使用。
 */
export function activateCropCalibration(
  notebookId: string,
  options: { subject?: string | null; notebookName?: string; minSamples?: number } = {},
): CropCalibration | null {
  const target = text(notebookId, 120);
  if (!target) throw new Error('缺少笔记 ID');
  const minSamples = Math.max(2, normalizeMinSamples(options.minSamples ?? 2));
  const calibration = computeCropCalibration(target, {
    subject: options.subject ?? null,
    minSamples,
  });
  if (!calibration) return null;
  const store = readActivationStore();
  store.entries[target] = {
    notebookId: target,
    notebookName: text(options.notebookName, 200),
    subject: text(options.subject, 80),
    activatedAt: Date.now(),
    minSamples,
    calibration,
  };
  writeActivationStore(store);
  return calibration;
}

/** 读取用户手动激活的校准（未激活返回 null）。 */
export function getActivatedCropCalibration(notebookId: string): CropCalibration | null {
  const entry = readActivationStore().entries[text(notebookId, 120) ?? ''];
  return entry?.calibration ?? null;
}

/** 停用某本笔记的手动激活校准（恢复为默认阈值自动学习）。 */
export function deactivateCropCalibration(notebookId: string): boolean {
  const target = text(notebookId, 120);
  if (!target) return false;
  const store = readActivationStore();
  if (!store.entries[target]) return false;
  delete store.entries[target];
  writeActivationStore(store);
  return true;
}
