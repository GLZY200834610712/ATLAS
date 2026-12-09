/**
 * ATLAS v1.4 · Track B 题目溯源与六阶段截图恢复引擎
 *
 * 设计目标（PLAN §3）：
 *  - 对每道题按 6 个阶段依次尝试恢复原题截图，只有通过独立校验的截图才算 MATCHED/RECOVERED；
 *  - 每次尝试都写入 `ScreenshotAttempt[]`，失败原因可追溯；
 *  - 依赖全部注入（VisionAdapter / ImageOps），**本文件不 import electron**，可在纯 Node 中测试；
 *  - 生产实现（llm.chat + getApiSettings + nativeImage 裁剪）在 crop-audit.ts 中注入；
 *  - OCR 块按页缓存到 `03-数据/notebooks/<id>/cache/ocr-blocks-<imageId>.json`（生产实现注入文件缓存）；
 *  - 单页 VLM 调用数有上限（MAX_PAGE_VLM_CALLS），超限阶段直接记录原因并走整页兜底；
 *  - 绝不伪造精准匹配：无法确认时输出 PENDING_REVIEW / PAGE_FALLBACK；源图缺失才 NOT_FOUND。
 *
 * 六阶段：
 *  1. 原始坐标恢复：校验 bbox / 坐标系 / orientation 快照，必要时用 coords 旋转，复裁 + 读回校验；
 *     （保留 1.3.0 的「上下文截图带 tight/wide」策略）
 *  2. OCR 区域重组合：整页 OCR 块 → 找到题号块 → 合并题干/选项/公式块 → 扩 bbox；
 *  3. 文本锚点重定位：一次请求返回多题题号锚点，交叉验证防相似题错配；
 *  4. 页面布局再分析：栏/阅读顺序 + 相邻题边界；并用 1.3.0 的「整页横向扫描」作为兜底策略；
 *  5. 视觉区域重检测：请求完整题目区域 bbox，与文本证据交叉校验；
 *  6. 整页兜底：整页截图 + 估计区域框（由 ImageOps 画框），note 明确“非精准裁剪”。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  addRotation,
  expandRect,
  rotateRect,
  rectCenter,
  rectContainsPoint,
  unionRects,
} from '../../shared/coords';
import type {
  BBox,
  Confidence,
  QuestionItem,
  QuestionTrace,
  RotationAngle,
  ScreenshotAttempt,
  ScreenshotStatus,
  ScreenshotTrace,
  ScreenshotValidation,
  SubjectKind,
} from '../../shared/types';
import type { GrayImage } from './pagevision-core';
import {
  buildInkMask,
  detectColumns,
  isNearlyBlank,
  snapRectToTextGaps,
} from './pagevision-core';
import {
  analyzeNumbers,
  hasAssociationEvidence,
  expandNormalizedBBox,
  isPreciseValidation,
  MIN_CANDIDATE_BYTES,
  shouldAttemptTruncationRepair,
  validateQuestionCrop,
  validateWithoutReadback,
  type CropArtifact,
  type CropReadback,
  type ValidateOptions,
} from './trace-validate';

type BBoxTuple = [number, number, number, number];

/* ------------------------------------------------------------------ */
/* 常量（单页成本上限、缓存 TTL、读回批量）                              */
/* ------------------------------------------------------------------ */

/** 单页最多允许的视觉模型调用次数（含 OCR/锚点/布局/重检测/读回批次）。 */
export const MAX_PAGE_VLM_CALLS = 18;
/** 一次读回请求最多携带的候选截图数量（与 1.3.0 一致）。 */
export const READBACK_BATCH_SIZE = 4;
/** 单页最多生成的候选截图数量，防止极端页面失控。 */
export const MAX_CANDIDATES_PER_PAGE = 64;
/** 单题 attempts 最多保留条数（防止旧数据膨胀）。 */
export const MAX_ATTEMPTS_PER_QUESTION = 24;
/** OCR 块缓存有效期：7 天；过期重新识别（同一页多题复用）。 */
export const OCR_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 恢复报告文件名前缀：validation/recovery-<imageId>-<ts>.json。 */
export const RECOVERY_REPORT_PREFIX = 'recovery-';

/* ------------------------------------------------------------------ */
/* 视觉适配器 / 图片操作 接口（纯 Node 可注入）                           */
/* ------------------------------------------------------------------ */

/** 发给视觉模型的图片数据（与 images.ts 的 ModelImage 结构一致，但只依赖类型形状）。 */
export interface TraceImageData {
  base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
}

/** 整页 OCR 得到的一个文字块。 */
export interface OcrBlock {
  text: string;
  bbox: BBox;
  /** 是否是印刷题号块。 */
  isNumber: boolean;
  /** isNumber=true 时的题号（如 "1.09 (1)"）。 */
  number?: string | null;
}

export interface AnchorResult {
  /** 请求时携带的 questionId；模型可能不返回，靠 number 匹配。 */
  questionId?: string;
  number: string;
  bbox: BBox;
  confidence?: Confidence;
}

export interface LayoutEntry {
  number?: string | null;
  bbox: BBox;
  /** 阅读顺序（0 起，自上而下、先左栏后右栏）。 */
  order: number;
}

export interface LayoutResult {
  columns: BBox[];
  entries: LayoutEntry[];
}

export interface DetectRegionTarget {
  questionId: string;
  number: string;
  stem: string;
  options: number;
}

export interface DetectRegionResult {
  bbox: BBox | null;
  confidence?: Confidence;
  evidence?: string;
}

export interface ReadbackCandidateImage {
  key: string;
  base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
}

/** 视觉模型适配器：生产用 llm.chat + 现有 settings；测试用 fake。 */
export interface VisionAdapter {
  /** 阶段 2：整页文字块（题号/题干/选项/公式），同一页结果会被缓存。 */
  locateBlocks(page: TraceImageData): Promise<{ blocks: OcrBlock[] }>;
  /** 阶段 3：一次请求定位多道题的题号锚点。 */
  locateAnchors(
    page: TraceImageData,
    targets: Array<{ questionId: string; number: string; stem: string }>,
  ): Promise<{ anchors: AnchorResult[] }>;
  /** 阶段 4：页面布局（栏、阅读顺序、题目条目）。 */
  analyzeLayout(page: TraceImageData): Promise<LayoutResult>;
  /** 阶段 5：重新检测单题完整区域。 */
  detectRegion(page: TraceImageData, target: DetectRegionTarget): Promise<DetectRegionResult>;
  /** 批量读回：读出每张候选截图里的题号/题干/选项/截断迹象。 */
  readbackCandidates(candidates: ReadbackCandidateImage[]): Promise<Map<string, CropReadback>>;
}

/** 图片操作：生产注入 images.ts + nativeImage；测试注入合成实现。 */
export interface ImageOps {
  exists(relPath: string): boolean;
  dimensions(relPath: string): { width: number; height: number } | null;
  /** 整页（送模型用，通常压缩到 ≤1568）。 */
  pageImage(relPath: string): TraceImageData | null;
  /** 整页灰度（本地栏目/贴边吸附用）；不可用可返回 null。 */
  pageGray(relPath: string): GrayImage | null;
  /** 裁剪到内存（用于读回，不落盘）。 */
  cropBuffer(relPath: string, bbox: BBox): { base64: string; width: number; height: number } | null;
  /** 裁剪并解码成灰度（本地校验用）。 */
  cropGray(relPath: string, bbox: BBox): { width: number; height: number; gray: GrayImage } | null;
  /** 裁剪并落盘，返回相对数据根目录的路径。 */
  cropFile(relPath: string, bbox: BBox, cropId: string): string | null;
  /** 整页兜底：整页 + 估计区域框，返回新图片相对路径；没有画框能力可返回 null。 */
  pageFallback?(relPath: string, bbox: BBox | null, cropId: string): string | null;
}

/* ------------------------------------------------------------------ */
/* OCR 块缓存接口                                                        */
/* ------------------------------------------------------------------ */

export interface OcrBlockCacheRecord {
  blocks: OcrBlock[];
  createdAt: number;
}

export interface OcrBlockCache {
  read(imageId: string): OcrBlockCacheRecord | null;
  write(imageId: string, record: OcrBlockCacheRecord): void;
}

/** 内存缓存（测试 / 无文件系统时使用）。 */
export class MemoryOcrBlockCache implements OcrBlockCache {
  private readonly store = new Map<string, OcrBlockCacheRecord>();

  read(imageId: string): OcrBlockCacheRecord | null {
    return this.store.get(imageId) ?? null;
  }

  write(imageId: string, record: OcrBlockCacheRecord): void {
    this.store.set(imageId, record);
  }
}

/* ------------------------------------------------------------------ */
/* 输入 / 输出类型                                                       */
/* ------------------------------------------------------------------ */

/** 引擎看到的一张标准图。 */
export interface TracePageImage {
  id: string;
  relPath: string;
  page: number | null;
  /** 标准图像素尺寸（裁剪、bbox→像素换算的唯一基准）。 */
  standardWidth: number;
  standardHeight: number;
  /** 原图像素尺寸（EXIF 已烘焙）；旧数据没有原图时等于标准图。 */
  originalWidth: number;
  originalHeight: number;
  /** 当前标准图相对原图的顺时针旋转。 */
  orientation: RotationAngle;
  /** 旧数据没有单独原图。 */
  legacyOriginal?: boolean;
}

export interface TraceNotebookRef {
  id: string;
  kind: SubjectKind;
}

export interface TraceDeps {
  vision: VisionAdapter;
  imageOps: ImageOps;
  /** OCR 块缓存；不传则使用进程内内存缓存。 */
  ocrCache?: OcrBlockCache;
  /** 日志（生产注入 logger；测试可捕获）。 */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** 时钟注入（测试固定时间）。 */
  now?: () => number;
  /** 目录注入：cacheDir = OCR 块缓存目录；validationDir = 恢复报告目录。 */
  dirs?: {
    cacheDir?: string;
    validationDir?: string;
  };
}

export interface RecoveryOptions {
  /** 英语等题号重复科目：题号不作硬门槛，题干相似度为主证据。 */
  numberUnreliable?: boolean;
  /** 单页 VLM 调用上限，默认 MAX_PAGE_VLM_CALLS。 */
  maxVlmCalls?: number;
  /** 只执行到某个阶段（调试 / 单测用），默认 6。 */
  maxStage?: 1 | 2 | 3 | 4 | 5 | 6;
  /** 是否写恢复报告 JSON（默认 true；需要 deps.dirs.validationDir）。 */
  writeReport?: boolean;
  /** 是否在恢复报告中包含读回原文（默认 false，避免日志过大）。 */
  includeReadbackText?: boolean;
  /** 是否允许阶段 4b 的整页横向扫描（默认 true；调试/单测可关闭）。 */
  bandScan?: boolean;
}

export interface PageRecoveryInput {
  notebook: TraceNotebookRef;
  image: TracePageImage;
  questions: QuestionItem[];
  deps: TraceDeps;
  options?: RecoveryOptions;
}

export interface SingleQuestionRecoveryInput {
  notebook: TraceNotebookRef;
  image: TracePageImage;
  question: QuestionItem;
  deps: TraceDeps;
  options?: RecoveryOptions;
}

export interface QuestionRecovery {
  questionId: string;
  number: string;
  status: ScreenshotStatus;
  /** 最终成功/最终失败的阶段（1~6）。 */
  stage: 1 | 2 | 3 | 4 | 5 | 6;
  trace: QuestionTrace;
  cropRel: string | null;
  bbox: BBox | null;
  validation?: ScreenshotValidation;
  attempts: ScreenshotAttempt[];
  warning?: string;
}

export interface PageRecoveryStats {
  total: number;
  matched: number;
  recovered: number;
  pageFallback: number;
  pendingReview: number;
  notFound: number;
  /** 原题截图成功率 = (matched+recovered)/total。 */
  successRate: number;
  /** 自动恢复率 = recovered/(total-matched)（阶段 2~6 救回的比例）。 */
  recoveryRate: number;
  /** 整页兜底率。 */
  pageFallbackRate: number;
  /** 有截图（非 NOT_FOUND）比例。 */
  imageAttachRate: number;
  /** 溯源完整率：sourceImageId + bbox + 标准图尺寸 + 截图路径都齐全的比例。 */
  completenessRate: number;
}

export interface RecoveryReportQuestion {
  questionId: string;
  number: string;
  status: ScreenshotStatus;
  stage: 1 | 2 | 3 | 4 | 5 | 6;
  sourcePageId: string | null;
  bbox: BBox | null;
  cropRel: string | null;
  attempts: ScreenshotAttempt[];
  validation?: ScreenshotValidation;
  warning?: string;
  readbackText?: string;
}

export interface RecoveryReport {
  generatedAt: string;
  notebookId: string;
  imageId: string;
  imageRel: string;
  page: number | null;
  standardSize: { width: number; height: number };
  originalSize: { width: number; height: number };
  orientation: RotationAngle;
  numberUnreliable: boolean;
  calls: number;
  maxCalls: number;
  ocrCacheHit: boolean;
  stats: PageRecoveryStats;
  questions: RecoveryReportQuestion[];
}

export interface PageRecoveryResult {
  imageId: string;
  questions: QuestionRecovery[];
  stats: PageRecoveryStats;
  calls: number;
  maxCalls: number;
  ocrCacheHit: boolean;
  report: RecoveryReport;
  /** 恢复报告绝对路径（deps.dirs.validationDir 存在且 writeReport 时）。 */
  reportPath: string | null;
}

/* ------------------------------------------------------------------ */
/* 旧字段 / 旧状态映射 & hydration 推导                                  */
/* ------------------------------------------------------------------ */

/** 旧 cropStatus → 新 ScreenshotStatus（PLAN §3.1）。 */
export function screenshotStatusFromCropStatus(value: string | null | undefined): ScreenshotStatus | undefined {
  switch (value) {
    case 'verified':
      return 'MATCHED';
    case 'corrected':
    case 'repaired':
      return 'RECOVERED';
    case 'unverified':
      return 'PENDING_REVIEW';
    case 'failed':
      return 'NOT_FOUND';
    default:
      return undefined;
  }
}

/** 新 ScreenshotStatus → 旧 cropStatus（保持 UI / Word 旧逻辑兼容）。 */
export function cropStatusFromScreenshotStatus(
  status: ScreenshotStatus,
): NonNullable<QuestionItem['cropStatus']> {
  switch (status) {
    case 'MATCHED':
      return 'verified';
    case 'RECOVERED':
      return 'corrected';
    case 'PAGE_FALLBACK':
    case 'PENDING_REVIEW':
      return 'unverified';
    case 'NOT_FOUND':
      return 'failed';
    default:
      return 'unverified';
  }
}

/** 来源页面 ID：`<imageId>:<page>`，跨页题 / 双页书使用。 */
export function buildSourcePageId(imageId: string | null, page: number | null): string | null {
  if (!imageId) return null;
  return `${imageId}:${page ?? 'unknown'}`;
}

/** 旧数据 hydration：从现有字段推导 trace（不做任何模型调用）。 */
export function deriveLegacyTrace(
  question: QuestionItem,
  image: TracePageImage | null,
): QuestionTrace | null {
  const status =
    screenshotStatusFromCropStatus(question.cropStatus) ??
    (question.image ? 'PENDING_REVIEW' : 'NOT_FOUND');
  const bbox = Array.isArray(question.bbox) ? ([...question.bbox] as BBox) : null;
  const screenshotPath = question.image ?? null;
  const pageFallback = Boolean(image && screenshotPath === image.relPath);
  const validated = status === 'MATCHED';
  const recovered = status === 'RECOVERED' || status === 'PAGE_FALLBACK';
  const page = image?.page ?? question.page ?? null;
  return {
    questionId: question.id,
    sourceImageId: image?.id ?? question.sourceImageId ?? null,
    sourcePageId: buildSourcePageId(image?.id ?? question.sourceImageId ?? null, page),
    sourcePage: page,
    originalWidth: image?.originalWidth ?? image?.standardWidth ?? 0,
    originalHeight: image?.originalHeight ?? image?.standardHeight ?? 0,
    standardWidth: image?.standardWidth ?? 0,
    standardHeight: image?.standardHeight ?? 0,
    orientation: image?.orientation ?? 0,
    coordSpace: 'standard',
    bbox,
    recognitionConfidence: question.confidence ?? 'low',
    screenshot: {
      status,
      path: screenshotPath,
      bbox: pageFallback ? null : bbox,
      validated,
      recovered,
      pageFallback,
      attempts: [],
      note: question.cropWarning ?? '旧数据推导（未重新校验），请核对截图',
      checkedAt: Date.now(),
    },
  };
}

/* ------------------------------------------------------------------ */
/* 几何工具（保留 1.3.0 的有效策略）                                     */
/* ------------------------------------------------------------------ */

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

/** bbox 合法性（不含像素判断）。 */
function isValidBBox(bbox: BBox | null | undefined): bbox is BBox {
  if (!Array.isArray(bbox) || bbox.length < 4) return false;
  const [x, y, w, h] = bbox.map(Number);
  if (![x, y, w, h].every((value) => Number.isFinite(value))) return false;
  return w > 0.004 && h > 0.004 && x >= -0.002 && y >= -0.002 && x + w <= 1.002 && y + h <= 1.002;
}

/**
 * 模型返回的 bbox 可能是 0~1、百分比或像素；统一换算成 0~1。
 * 与 1.3.0 crop-audit 的 firstBox 行为一致。
 */
export function coerceBBox(value: unknown, width = 1000, height = 1400): BBox | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const nums = value.slice(0, 4).map((item) => Number(item));
  if (!nums.every((item) => Number.isFinite(item))) return null;
  let [x, y, w, h] = nums;
  if (nums.some((item) => item > 1.02)) {
    if (nums.every((item) => item <= 100.5)) {
      [x, y, w, h] = [x / 100, y / 100, w / 100, h / 100];
    } else {
      [x, y, w, h] = [x / Math.max(1, width), y / Math.max(1, height), w / Math.max(1, width), h / Math.max(1, height)];
    }
  }
  const left = clamp01(x);
  const top = clamp01(y);
  const boxWidth = Math.min(1 - left, Math.max(0.02, w));
  const boxHeight = Math.min(1 - top, Math.max(0.02, h));
  return [round4(left), round4(top), round4(boxWidth), round4(boxHeight)];
}

/**
 * 上下文截图带（1.3.0 策略）：围绕模型 bbox 上/下扩，保留整栏宽度。
 * 不再信任单次 bbox 的精准度，确保原题大概率在画面里。
 */
export function contextBandBBox(bbox: BBox, variant: 'tight' | 'wide', shiftY = 0): BBox {
  const [, y, , h] = bbox;
  const extraTop = variant === 'tight' ? 0.07 : 0.13;
  const extraBottom = variant === 'tight' ? 0.04 : 0.08;
  const minHeight = variant === 'tight' ? 0.14 : 0.26;
  const maxHeight = variant === 'tight' ? 0.36 : 0.52;
  const top = clamp01(y - extraTop + shiftY);
  const bottom = clamp01(y + h + extraBottom + shiftY);
  const height = Math.max(minHeight, Math.min(maxHeight, bottom - top));
  const clampedTop = clamp01(Math.min(top, 1 - height));
  return [0.03, round4(clampedTop), 0.94, round4(height)];
}

/** 整页横向扫描候选带（1.3.0 策略：重叠横带，步长 0.12、高 0.28）。 */
export function horizontalBandBBoxes(): BBox[] {
  const bandHeight = 0.28;
  const step = 0.12;
  const boxes: BBox[] = [];
  const seen = new Set<string>();
  for (let index = 0; index <= 12; index += 1) {
    const top = Math.min(index * step, 1 - bandHeight);
    const bbox: BBox = [0.03, round4(top), 0.94, bandHeight];
    const key = bbox.join(',');
    if (!seen.has(key)) {
      seen.add(key);
      boxes.push(bbox);
    }
    if (index * step >= 1 - bandHeight) break;
  }
  return boxes;
}

/** 最终兜底带：尽量大，保证原题大概率在画面里。 */
export function fallbackRegionBBox(bbox: BBox | null): BBox {
  if (!isValidBBox(bbox)) return [0.03, 0.32, 0.94, 0.34];
  const [, y, , h] = bbox;
  const top = clamp01(y - 0.12);
  const bottom = clamp01(y + h + 0.08);
  const height = Math.max(0.26, Math.min(0.5, bottom - top));
  const clampedTop = clamp01(Math.min(top, 1 - height));
  return [0.03, round4(clampedTop), 0.94, round4(height)];
}

/** 把 anchors 的题号锚点扩成一道题的截图区域：取同一栏、到下一个题号之前。 */
function regionFromAnchor(
  anchor: BBox,
  otherAnchors: BBox[],
  column: BBox | null,
): BBox {
  const columnLeft = column ? column[0] : 0.03;
  const columnRight = column ? column[0] + column[2] : 0.97;
  const top = clamp01(anchor[1] - 0.02);
  let bottom = clamp01(anchor[1] + anchor[3] + 0.3);
  for (const other of otherAnchors) {
    const otherCenter = rectCenter(other);
    if (otherCenter.x >= columnLeft && otherCenter.x <= columnRight) {
      const otherTop = other[1];
      if (otherTop > anchor[1] + anchor[3] * 0.5 && otherTop < bottom) bottom = clamp01(otherTop - 0.006);
    }
  }
  if (bottom <= top) bottom = clamp01(top + 0.14);
  const left = clamp01(columnLeft);
  const width = Math.max(0.2, Math.min(1 - left, columnRight - left));
  const height = Math.max(0.06, bottom - top);
  return [round4(left), round4(top), round4(width), round4(height)];
}

/** 从 OCR 块合并出题目区域：题号块 + 同栏、同题范围内的题干/选项/公式块。 */
function regionFromOcrBlocks(
  numberBlock: OcrBlock,
  blocks: OcrBlock[],
  column: BBox | null,
): BBox {
  const columnLeft = column ? column[0] : 0.02;
  const columnRight = column ? column[0] + column[2] : 0.98;
  const isInColumn = (block: OcrBlock): boolean => {
    const blockCenter = rectCenter(block.bbox);
    if (column) return blockCenter.x >= columnLeft - 0.02 && blockCenter.x <= columnRight + 0.02;
    // 没有栏目信息时按水平重叠判断
    const overlap = Math.min(numberBlock.bbox[0] + numberBlock.bbox[2], block.bbox[0] + block.bbox[2]) -
      Math.max(numberBlock.bbox[0], block.bbox[0]);
    return overlap > 0 || block.bbox[2] > 0.5;
  };
  const numberTop = numberBlock.bbox[1];
  const numberBottom = numberTop + numberBlock.bbox[3];
  // 题号下方（同一栏、0.45 页高内）的块：题干/选项/公式/其它题号。
  const belowBlocks = blocks.filter(
    (block) =>
      block !== numberBlock &&
      isInColumn(block) &&
      block.bbox[1] >= numberTop - 0.02 &&
      block.bbox[1] < numberTop + 0.45,
  );
  // 下一个「别的题号」是本题目区域的天然下边界。
  const boundaryCandidates = belowBlocks
    .filter((block) => block.isNumber && block.bbox[1] > numberTop + 0.005)
    .map((block) => block.bbox[1]);
  const boundary = boundaryCandidates.length
    ? Math.min(...boundaryCandidates)
    : Math.min(1, numberTop + 0.34);
  // 下边界之前开始的题干/选项块属于本题；若某个块（如题干公式）竖向跨过下一题号，
  // 仍把它完整纳入（真实双栏/多文本块页面里题号与题干可能错位）。
  const contentBlocks = belowBlocks.filter(
    (block) => !block.isNumber && block.bbox[1] < boundary - 0.002,
  );
  const contentBottom = contentBlocks.reduce(
    (bottom, block) => Math.max(bottom, block.bbox[1] + block.bbox[3]),
    numberBottom,
  );
  const top = clamp01(numberBlock.bbox[1] - 0.012);
  const bottom = clamp01(Math.max(boundary - 0.004, contentBottom + 0.008));
  const included: BBox[] = [numberBlock.bbox];
  for (const block of blocks) {
    if (block === numberBlock) continue;
    if (!isInColumn(block)) continue;
    const blockCenterY = block.bbox[1] + block.bbox[3] / 2;
    if (blockCenterY >= top - 0.01 && blockCenterY <= bottom + 0.02) included.push(block.bbox);
  }
  const merged = unionRects(included) ?? ([columnLeft, top, columnRight - columnLeft, 0.14] as BBox);
  const left = clamp01(Math.min(merged[0], columnLeft));
  const right = clamp01(Math.max(merged[0] + merged[2], columnLeft + 0.2));
  const width = Math.max(0.2, Math.min(1 - left, Math.max(right - left, 0.2)));
  const height = Math.max(0.06, Math.min(1 - Math.max(top, merged[1]), bottom - Math.min(top, merged[1])));
  return [round4(left), round4(Math.min(top, merged[1])), round4(width), round4(height)];
}

/** 用整页灰度图找 bbox 所属栏（没有栏目信息返回 null）。 */
function columnOf(bbox: BBox, pageGray: GrayImage | null): BBox | null {
  if (!pageGray) return null;
  const mask = buildInkMask(pageGray);
  const columns = detectColumns(mask, pageGray.width, pageGray.height);
  if (columns.length < 2) return null;
  const center = rectCenter(bbox);
  const x = center.x * pageGray.width;
  for (const column of columns) {
    if (x >= column.left && x <= column.right) {
      return [
        Number((column.left / pageGray.width).toFixed(4)),
        0,
        Number(((column.right - column.left) / pageGray.width).toFixed(4)),
        1,
      ];
    }
  }
  return null;
}

/** 标题/题干摘要（用于锚点请求和读回匹配）。 */
export function stemSnippet(question: QuestionItem, maxChars = 60): string {
  return String(question.original || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

/* ------------------------------------------------------------------ */
/* 内部状态                                                              */
/* ------------------------------------------------------------------ */

interface PreparedCandidate {
  key: string;
  bbox: BBox;
  base64: string;
  width: number;
  height: number;
  bytes: number;
  gray: GrayImage;
  /** 首次准备失败原因（若失败）。 */
  reason?: string;
}

interface CandidateFailure {
  key: string;
  bbox: BBox | null;
  reason: string;
}

interface QuestionState {
  question: QuestionItem;
  attempts: ScreenshotAttempt[];
  status: ScreenshotStatus | null;
  stage: 1 | 2 | 3 | 4 | 5 | 6 | null;
  cropRel: string | null;
  bbox: BBox | null;
  screenshotBbox: BBox | null;
  validation: ScreenshotValidation | null;
  note: string | null;
  /** 只有部分证据（题号或题干命中但不够精准）的候选，最终可作 PENDING_REVIEW。 */
  partial: {
    bbox: BBox;
    cropRel: string | null;
    validation: ScreenshotValidation;
    stage: 1 | 2 | 3 | 4 | 5 | 6;
  } | null;
  /** 最后一次可用的估计 bbox（阶段 6 画区域框用）。 */
  lastBbox: BBox | null;
  /** OCR 阶段找到的题号块 bbox（锚点交叉验证用）。 */
  ocrNumberBbox: BBox | null;
  /** 原始 bbox（坐标已转换到当前标准图坐标系）。 */
  originalBbox: BBox | null;
  /** 阶段 1 是否做过坐标系/方向转换。 */
  orientationConverted: boolean;
}

interface PageSession {
  input: PageRecoveryInput;
  deps: TraceDeps;
  now: () => number;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  maxCalls: number;
  maxStage: 1 | 2 | 3 | 4 | 5 | 6;
  calls: number;
  candidateCount: number;
  pageImage: TraceImageData | null;
  pageGray: GrayImage | null;
  pageImageTried: boolean;
  prepared: Map<string, PreparedCandidate>;
  failedCandidates: Map<string, CandidateFailure>;
  readback: Map<string, CropReadback>;
  ocrBlocks: OcrBlock[] | null;
  ocrCacheHit: boolean;
  states: QuestionState[];
}

/* ------------------------------------------------------------------ */
/* 引擎主入口                                                            */
/* ------------------------------------------------------------------ */

function pageSessionSetup(input: PageRecoveryInput): PageSession {
  const deps = input.deps;
  const options = input.options ?? {};
  return {
    input,
    deps,
    now: deps.now ?? (() => Date.now()),
    log: deps.log ?? (() => undefined),
    maxCalls: Math.max(1, options.maxVlmCalls ?? MAX_PAGE_VLM_CALLS),
    maxStage: options.maxStage ?? 6,
    calls: 0,
    candidateCount: 0,
    pageImage: null,
    pageGray: null,
    pageImageTried: false,
    prepared: new Map(),
    failedCandidates: new Map(),
    readback: new Map(),
    ocrBlocks: null,
    ocrCacheHit: false,
    states: [],
  };
}

function canCallVlm(session: PageSession, stage: number, questionCount = 1): boolean {
  if (session.calls < session.maxCalls) return true;
  session.log(
    'warn',
    `[trace] 第 ${stage} 阶段跳过：单页 VLM 调用已达上限 ${session.maxCalls}（${session.input.image.id}）`,
  );
  void questionCount;
  return false;
}

function getPageImage(session: PageSession): TraceImageData | null {
  if (!session.pageImageTried) {
    session.pageImageTried = true;
    session.pageImage = session.deps.imageOps.pageImage(session.input.image.relPath);
    if (!session.pageImage) {
      session.log('warn', `[trace] 整页图片读取失败：${session.input.image.relPath}`);
    }
  }
  return session.pageImage;
}

function getPageGray(session: PageSession): GrayImage | null {
  if (session.pageGray === null) {
    try {
      session.pageGray = session.deps.imageOps.pageGray(session.input.image.relPath) ?? null;
    } catch {
      session.pageGray = null;
    }
  }
  return session.pageGray;
}

function recordAttempt(
  session: PageSession,
  state: QuestionState,
  stage: 1 | 2 | 3 | 4 | 5 | 6,
  method: string,
  bbox: BBox | null,
  ok: boolean,
  reason?: string,
): void {
  const attempt: ScreenshotAttempt = {
    stage,
    method,
    bbox: bbox ? ([...bbox] as BBox) : undefined,
    ok,
    reason,
    at: session.now(),
  };
  state.attempts.push(attempt);
  if (state.attempts.length > MAX_ATTEMPTS_PER_QUESTION) {
    state.attempts = state.attempts.slice(-MAX_ATTEMPTS_PER_QUESTION);
  }
  if (bbox) state.lastBbox = [...bbox] as BBox;
  session.log(
    ok ? 'info' : 'warn',
    `[trace] 题 ${state.question.number} 阶段${stage}[${method}] ${ok ? '通过' : '失败'}${
      reason ? `：${reason}` : ''
    }`,
  );
}

/** 准备候选截图：裁剪到内存 + 解码灰度 + 空白预筛；失败缓存原因避免重复计算。 */
function prepareCandidate(
  session: PageSession,
  bbox: BBox,
  minBytes = MIN_CANDIDATE_BYTES,
): PreparedCandidate | null {
  const page = session.input.image;
  const key = bbox.join(',');
  const cached = session.prepared.get(key);
  if (cached) return cached;
  const failed = session.failedCandidates.get(key);
  if (failed) return null;
  const reject = (reason: string): null => {
    session.failedCandidates.set(key, { key, bbox, reason });
    return null;
  };
  if (session.candidateCount >= MAX_CANDIDATES_PER_PAGE) return reject('候选截图数量超过上限');
  const buffer = session.deps.imageOps.cropBuffer(page.relPath, bbox);
  if (!buffer) return reject('裁剪失败');
  const bytes = Math.ceil((buffer.base64.length * 3) / 4);
  if (bytes < minBytes) return reject(`裁剪图过小（${bytes} 字节）`);
  const grayResult = session.deps.imageOps.cropGray(page.relPath, bbox);
  if (!grayResult) return reject('裁剪图无法解码');
  if (isNearlyBlank(grayResult.gray).blank) return reject('裁剪图为空白');
  session.candidateCount += 1;
  const prepared: PreparedCandidate = {
    key,
    bbox: [...bbox] as BBox,
    base64: buffer.base64,
    width: buffer.width,
    height: buffer.height,
    bytes,
    gray: grayResult.gray,
  };
  session.prepared.set(key, prepared);
  return prepared;
}

/** 批量读回（≤4 张/次，计入 VLM 调用上限）。 */
async function readbackPrepared(
  session: PageSession,
  preparedList: PreparedCandidate[],
): Promise<boolean> {
  const pending = preparedList.filter((item) => !session.readback.has(item.key));
  for (let start = 0; start < pending.length; start += READBACK_BATCH_SIZE) {
    const batch = pending.slice(start, start + READBACK_BATCH_SIZE);
    if (!canCallVlm(session, 0, batch.length)) return false;
    session.calls += 1;
    try {
      const result = await session.deps.vision.readbackCandidates(
        batch.map((item) => ({
          key: item.key,
          base64: item.base64,
          mime: 'image/jpeg' as const,
          width: item.width,
          height: item.height,
        })),
      );
      for (const [key, value] of result) session.readback.set(key, value);
    } catch (error) {
      session.log('warn', `[trace] 截图读回失败：${String(error)}`);
    }
  }
  return true;
}

function candidateArtifact(prepared: PreparedCandidate, session: PageSession): CropArtifact {
  const page = session.input.image;
  return {
    path: `candidate:${prepared.key}`,
    bbox: prepared.bbox,
    width: prepared.width,
    height: prepared.height,
    sourceWidth: page.standardWidth,
    sourceHeight: page.standardHeight,
    gray: prepared.gray,
    exists: true,
    decodable: true,
    bytes: prepared.bytes,
  };
}

function validateOptions(session: PageSession, question: QuestionItem): ValidateOptions {
  const page = session.input.image;
  const numberUnreliable =
    session.input.options?.numberUnreliable === true || session.input.notebook.kind === 'english';
  return {
    kind: session.input.notebook.kind,
    numberUnreliable,
    expectedOptions: Array.isArray(question.options) ? question.options.length : 0,
    traceable: Boolean(page.id && page.standardWidth > 0 && page.standardHeight > 0),
    orientationOk: true,
  };
}

/**
 * 校验一个候选；通过精准校验 → 提交为最终截图并标记状态。
 * 只有部分证据 → 记为 partial（最终可转 PENDING_REVIEW）。
 * 返回 true 表示已成功提交精准截图。
 */
/**
 * v1.5.3：截图“疑似截断”自动修复。
 * 只在题号+题干都命中、仅截断提示未通过时尝试：向外扩边后本地复检，
 * 通过则作为 RECOVERED 落盘（不冒充 MATCHED），大幅减少无谓的人工确认。
 */
function tryTruncationRepair(
  session: PageSession,
  state: QuestionState,
  stage: 1 | 2 | 3 | 4 | 5 | 6,
  prepared: PreparedCandidate,
  validation: ScreenshotValidation,
  numberUnreliable: boolean,
): boolean {
  const question = state.question;
  const options = validateOptions(session, question);
  // 极薄/极窄的候选（例如 2% 高的横条）扩边后风险高，交给后续阶段的区域重检测，
  // 不做“扩边即接受”，避免把近似错误匹配静默当成成功。
  if (prepared.bbox[2] < 0.15 || prepared.bbox[3] < 0.035) return false;
  for (const pad of [0.012, 0.025, 0.04]) {
    const bbox = expandNormalizedBBox(prepared.bbox, pad);
    if (bbox.every((value, index) => Math.abs(value - prepared.bbox[index]) < 0.0001)) continue;
    const repaired = prepareCandidate(session, bbox);
    if (!repaired) continue;
    const local = validateWithoutReadback(question, candidateArtifact(repaired, session), options);
    const checks = local.checks;
    if (!local.passed || checks.truncated !== true || checks.bbox !== true) continue;
    const cropRel = session.deps.imageOps.cropFile(
      session.input.image.relPath,
      bbox,
      `q-${question.id}`,
    );
    if (!cropRel || !session.deps.imageOps.exists(cropRel)) continue;
    const originalChecks = validation.checks;
    const mergedChecks = {
      ...checks,
      readback: true,
      number: numberUnreliable ? true : originalChecks.number,
      stem: originalChecks.stem,
      stemScore: originalChecks.stemScore,
      crossQuestion: originalChecks.crossQuestion,
      options: originalChecks.options,
      optionsKnown: originalChecks.optionsKnown,
      figure: originalChecks.figure,
      otherNumberCount: originalChecks.otherNumberCount,
      truncated: checks.truncated,
      borderTruncated: checks.borderTruncated,
      borderInk: checks.borderInk,
    };
    state.status = 'RECOVERED';
    state.stage = stage;
    state.cropRel = cropRel;
    state.bbox = [...bbox] as BBox;
    state.screenshotBbox = [...bbox] as BBox;
    state.validation = {
      ...local,
      checks: mergedChecks,
      note: `原候选提示疑似截断；自动向外扩展 ${(pad * 100).toFixed(1)}% 后复检通过（${local.note}）`,
    };
    state.partial = null;
    state.note = `自动扩边修复：${validation.note ?? ''}`;
    recordAttempt(session, state, stage, 'bbox-expand', bbox, true, undefined);
    session.log(
      'info',
      `[trace] ${question.number} 截图疑似截断，自动扩边 ${(pad * 100).toFixed(1)}% 后通过`,
    );
    return true;
  }
  return false;
}

function evaluateCandidate(
  session: PageSession,
  state: QuestionState,
  stage: 1 | 2 | 3 | 4 | 5 | 6,
  method: string,
  prepared: PreparedCandidate,
  readback: CropReadback | null,
): boolean {
  const question = state.question;
  const validation = validateQuestionCrop(
    question,
    candidateArtifact(prepared, session),
    readback,
    validateOptions(session, question),
  );
  const numberUnreliable =
    session.input.options?.numberUnreliable === true || session.input.notebook.kind === 'english';
  if (isPreciseValidation(validation, { numberUnreliable })) {
    // 精准校验通过才真正落盘
    const cropId = `q-${question.id}`;
    const cropRel = session.deps.imageOps.cropFile(session.input.image.relPath, prepared.bbox, cropId);
    if (!cropRel || !session.deps.imageOps.exists(cropRel)) {
      recordAttempt(session, state, stage, method, prepared.bbox, false, '截图落盘失败');
      return false;
    }
    state.status = stage === 1 ? 'MATCHED' : 'RECOVERED';
    state.stage = stage;
    state.cropRel = cropRel;
    state.bbox = [...prepared.bbox] as BBox;
    state.screenshotBbox = [...prepared.bbox] as BBox;
    state.validation = validation;
    state.partial = null;
    state.note =
      stage === 1
        ? `原始坐标校验通过：${validation.note ?? ''}`
        : `阶段${stage}恢复通过：${validation.note ?? ''}`;
    recordAttempt(session, state, stage, method, prepared.bbox, true, undefined);
    return true;
  }
  if (
    shouldAttemptTruncationRepair(validation, { numberUnreliable }) &&
    tryTruncationRepair(session, state, stage, prepared, validation, numberUnreliable)
  ) {
    return true;
  }
  recordAttempt(
    session,
    state,
    stage,
    method,
    prepared.bbox,
    false,
    validation.note ?? '校验未通过',
  );
  if (hasAssociationEvidence(validation, { numberUnreliable }) && !state.partial) {
    state.partial = {
      bbox: [...prepared.bbox] as BBox,
      cropRel: null,
      validation,
      stage,
    };
  }
  return false;
}

function pendingQuestionStates(session: PageSession): QuestionState[] {
  return session.states.filter((state) => !state.status);
}

/* ------------------------------------------------------------------ */
/* 阶段 1：原始坐标恢复                                                  */
/* ------------------------------------------------------------------ */

function normalizeStage1BBox(session: PageSession, state: QuestionState): void {
  const page = session.input.image;
  const question = state.question;
  const trace = question.trace;
  let bbox = isValidBBox(question.bbox)
    ? ([...question.bbox] as BBox)
    : isValidBBox(trace?.bbox)
      ? ([...trace.bbox] as BBox)
      : null;
  if (!bbox) {
    state.originalBbox = null;
    return;
  }
  const snapshot = trace?.orientation ?? page.orientation;
  const coordSpace = trace?.coordSpace ?? 'standard';
  if (coordSpace !== 'standard') {
    // 旧数据 bbox 在原图坐标系：按当前 appliedRotation 转回标准图。
    bbox = rotateRect(bbox, page.orientation) as BBox;
    state.orientationConverted = true;
  } else if (snapshot !== page.orientation) {
    // orientation 快照与当前标准图不一致：按差值顺时针旋转 bbox（必须走 coords.ts）。
    const delta = addRotation(page.orientation, -snapshot);
    if (delta !== 0 && isValidBBox(bbox)) {
      bbox = rotateRect(bbox, delta) as BBox;
      state.orientationConverted = true;
    }
  }
  state.originalBbox = bbox;
}

async function runStage1(session: PageSession): Promise<void> {
  const stage = 1 as const;
  const questionStates = session.states;
  if (!questionStates.length) return;

  // 1) 归一化 bbox 与方向快照（不一致时用 coords.ts 转换，不手写旋转公式）
  for (const state of questionStates) normalizeStage1BBox(session, state);

  // 2) 生成上下文截图候选（1.3.0 策略：先 tight，未通过再 wide；带小题优先 wide）
  //    分两轮读回：同一候选只读一次，同页多题共享；只有第一轮未通过的题才进入第二轮。
  const variantsOf = new Map<QuestionState, Array<{ method: string; bbox: BBox }>>();
  for (const state of questionStates) {
    if (!state.originalBbox) {
      variantsOf.set(state, []);
      recordAttempt(session, state, stage, 'original-bbox', null, false, '模型没有给出题目 bbox');
      continue;
    }
    const subpart = /[(（]\s*\d+\s*[)）]/.test(state.question.number);
    const variants: Array<{ method: string; bbox: BBox }> = subpart
      ? [
          { method: 'context-wide', bbox: contextBandBBox(state.originalBbox, 'wide') },
          { method: 'context-tight', bbox: contextBandBBox(state.originalBbox, 'tight') },
        ]
      : [
          { method: 'context-tight', bbox: contextBandBBox(state.originalBbox, 'tight') },
          { method: 'context-wide', bbox: contextBandBBox(state.originalBbox, 'wide') },
        ];
    const seen = new Set<string>();
    variantsOf.set(
      state,
      variants.filter((variant) => {
        const key = variant.bbox.join(',');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    );
  }

  for (let wave = 0; wave < 2; wave += 1) {
    const waveStates = questionStates.filter(
      (state) => !state.status && (variantsOf.get(state)?.length ?? 0) > wave,
    );
    if (!waveStates.length) break;
    const wavePrepared: PreparedCandidate[] = [];
    const preparedByState = new Map<QuestionState, { prepared: PreparedCandidate; method: string }>();
    for (const state of waveStates) {
      const variant = (variantsOf.get(state) ?? [])[wave];
      if (!variant) continue;
      const prepared = prepareCandidate(session, variant.bbox);
      if (!prepared) {
        const failure = session.failedCandidates.get(variant.bbox.join(','));
        recordAttempt(session, state, stage, variant.method, variant.bbox, false, failure?.reason ?? '候选生成失败');
        continue;
      }
      preparedByState.set(state, { prepared, method: variant.method });
      wavePrepared.push(prepared);
    }
    await readbackPrepared(session, wavePrepared);
    for (const [state, item] of preparedByState) {
      if (state.status) continue;
      const readback = session.readback.get(item.prepared.key) ?? null;
      if (!readback) {
        recordAttempt(session, state, stage, item.method, item.prepared.bbox, false, '读回缺失');
        continue;
      }
      const method = state.orientationConverted ? 'orientation-converted' : item.method;
      evaluateCandidate(session, state, stage, method, item.prepared, readback);
    }
  }
  for (const state of questionStates) {
    if (!state.status && state.attempts.some((attempt) => attempt.stage === stage)) {
      session.log('warn', `[trace] ${state.question.number} 原始坐标校验未通过，进入 OCR 重组合`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 阶段 2：OCR 区域重组合                                                */
/* ------------------------------------------------------------------ */

async function ensureOcrBlocks(session: PageSession): Promise<OcrBlock[]> {
  if (session.ocrBlocks) return session.ocrBlocks;
  const imageId = session.input.image.id;
  const cache = session.deps.ocrCache ?? new MemoryOcrBlockCache();
  const cached = cache.read(imageId);
  if (cached && cached.blocks.length && session.now() - cached.createdAt <= OCR_CACHE_TTL_MS) {
    session.ocrBlocks = cached.blocks;
    session.ocrCacheHit = true;
    session.log('info', `[trace] 命中页面 OCR 块缓存：${imageId}（${cached.blocks.length} 块）`);
    return cached.blocks;
  }
  const pageImage = getPageImage(session);
  if (!pageImage || !canCallVlm(session, 2)) return [];
  session.calls += 1;
  try {
    const result = await session.deps.vision.locateBlocks(pageImage);
    const blocks = Array.isArray(result.blocks)
      ? result.blocks
          .filter((block) => block && Array.isArray(block.bbox) && block.bbox.length >= 4)
          .map((block) => ({
            text: String(block.text ?? '').slice(0, 400),
            bbox: coerceBBox(block.bbox, session.input.image.standardWidth, session.input.image.standardHeight) as BBox,
            isNumber: Boolean(block.isNumber),
            number: block.number ?? null,
          }))
          .filter((block) => Boolean(block.bbox))
      : [];
    session.ocrBlocks = blocks;
    cache.write(imageId, { blocks, createdAt: session.now() });
    session.log('info', `[trace] 页面 OCR 块：${blocks.length} 块（${imageId}）`);
    return blocks;
  } catch (error) {
    session.log('warn', `[trace] 页面 OCR 失败：${String(error)}`);
    return [];
  }
}

function findNumberBlock(blocks: OcrBlock[], number: string): OcrBlock | null {
  let best: OcrBlock | null = null;
  for (const block of blocks) {
    if (!block.isNumber && !block.number) continue;
    const label = String(block.number ?? block.text ?? '');
    if (analyzeNumbers(number, [label]).matched) {
      if (!best || block.bbox[1] < best.bbox[1]) best = block;
    }
  }
  return best;
}

async function runStage2(session: PageSession): Promise<void> {
  const stage = 2 as const;
  const pending = pendingQuestionStates(session);
  if (!pending.length) return;
  if (session.maxStage < 2) {
    for (const state of pending) {
      recordAttempt(session, state, stage, 'ocr-blocks', null, false, '配置只允许执行到阶段1');
    }
    return;
  }
  const blocks = await ensureOcrBlocks(session);
  if (!blocks.length) {
    for (const state of pending) {
      recordAttempt(session, state, stage, 'ocr-blocks', state.originalBbox, false, '页面 OCR 无文字块');
    }
    return;
  }
  const gray = getPageGray(session);
  const preparedByState = new Map<QuestionState, PreparedCandidate[]>();
  for (const state of pending) {
    const numberBlock = findNumberBlock(blocks, state.question.number);
    if (!numberBlock) {
      recordAttempt(session, state, stage, 'ocr-number-block', null, false, 'OCR 块里没有本题题号');
      continue;
    }
    state.ocrNumberBbox = [...numberBlock.bbox] as BBox;
    const column = columnOf(numberBlock.bbox, gray);
    let bbox = regionFromOcrBlocks(numberBlock, blocks, column);
    if (gray) {
      try {
        bbox = snapRectToTextGaps(buildInkMask(gray), gray.width, gray.height, bbox) as BBox;
      } catch {
        /* 吸附失败保留原框 */
      }
    }
    const prepared = prepareCandidate(session, bbox);
    if (!prepared) {
      const failure = session.failedCandidates.get(bbox.join(','));
      recordAttempt(session, state, stage, 'ocr-merge', bbox, false, failure?.reason ?? 'OCR 合并候选生成失败');
      continue;
    }
    preparedByState.set(state, [prepared]);
  }
  const allPrepared = [...new Set([...preparedByState.values()].flat())];
  await readbackPrepared(session, allPrepared);
  for (const [state, list] of preparedByState) {
    if (state.status) continue;
    for (const prepared of list) {
      const readback = session.readback.get(prepared.key) ?? null;
      if (!readback) {
        recordAttempt(session, state, stage, 'ocr-merge', prepared.bbox, false, '读回缺失');
        continue;
      }
      if (evaluateCandidate(session, state, stage, 'ocr-merge', prepared, readback)) break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 阶段 3：文本锚点重定位                                                */
/* ------------------------------------------------------------------ */

async function runStage3(session: PageSession): Promise<void> {
  const stage = 3 as const;
  const pending = pendingQuestionStates(session);
  if (!pending.length) return;
  if (session.maxStage < 3) {
    for (const state of pending) recordAttempt(session, state, stage, 'text-anchors', null, false, '配置只允许执行到阶段2');
    return;
  }
  const pageImage = getPageImage(session);
  if (!pageImage) {
    for (const state of pending) recordAttempt(session, state, stage, 'text-anchors', null, false, '整页图片不可用');
    return;
  }
  if (!canCallVlm(session, 3)) {
    for (const state of pending) recordAttempt(session, state, stage, 'text-anchors', null, false, 'VLM 调用预算耗尽');
    return;
  }
  session.calls += 1;
  let anchors: AnchorResult[] = [];
  try {
    const result = await session.deps.vision.locateAnchors(
      pageImage,
      pending.map((state) => ({
        questionId: state.question.id,
        number: state.question.number,
        stem: stemSnippet(state.question, 80),
      })),
    );
    anchors = Array.isArray(result.anchors) ? result.anchors : [];
  } catch (error) {
    session.log('warn', `[trace] 题号锚点定位失败：${String(error)}`);
    for (const state of pending) {
      recordAttempt(session, state, stage, 'text-anchors', null, false, '锚点请求失败');
    }
    return;
  }
  // 归一化锚点 bbox + 交叉验证（相似题、重复锚点）
  const normalized: Array<{ questionId?: string; number: string; bbox: BBox; confidence?: Confidence }> = [];
  for (const anchor of anchors) {
    const bbox = coerceBBox(anchor.bbox, session.input.image.standardWidth, session.input.image.standardHeight);
    if (!bbox) continue;
    normalized.push({ questionId: anchor.questionId, number: String(anchor.number ?? ''), bbox, confidence: anchor.confidence });
  }
  const bboxKeyOf = (bbox: BBox): string => bbox.map((value) => value.toFixed(3)).join(',');
  const duplicateBoxKeys = new Set<string>();
  const boxKeyCounts = new Map<string, number>();
  for (const anchor of normalized) {
    const key = bboxKeyOf(anchor.bbox);
    boxKeyCounts.set(key, (boxKeyCounts.get(key) ?? 0) + 1);
    if ((boxKeyCounts.get(key) ?? 0) > 1) duplicateBoxKeys.add(key);
  }
  // 同一题号被模型返回多个锚点（英语题号重复 / 相似题）时判歧义（见下方 byNumber.length 检查），
  // 绝不在多个锚点里“按顺序挑第一个”去关联截图。
  const gray = getPageGray(session);
  const preparedByState = new Map<QuestionState, PreparedCandidate[]>();
  for (const state of pending) {
    // 关联优先级：questionId 精确命中 > 题号命中；禁止按顺序/文本模糊匹配。
    const byId = normalized.find((anchor) => anchor.questionId === state.question.id);
    const byNumber = normalized.filter(
      (anchor) =>
        anchor.questionId === undefined && analyzeNumbers(state.question.number, [anchor.number]).matched,
    );
    if (!byId && byNumber.length > 1) {
      recordAttempt(
        session,
        state,
        stage,
        'text-anchors',
        null,
        false,
        `同题号返回 ${byNumber.length} 个锚点，判定歧义`,
      );
      continue;
    }
    const anchor = byId ?? byNumber[0];
    if (!anchor) {
      recordAttempt(session, state, stage, 'text-anchors', null, false, '没有本题题号锚点');
      continue;
    }
    if (duplicateBoxKeys.has(bboxKeyOf(anchor.bbox))) {
      recordAttempt(session, state, stage, 'text-anchors', anchor.bbox, false, '多个题目命中同一锚点，判定歧义');
      continue;
    }
    // 与阶段 2 的 OCR 题号块交叉验证：竖向偏差过大说明可能是相似题错配。
    if (state.ocrNumberBbox) {
      const yDiff = Math.abs(anchor.bbox[1] - state.ocrNumberBbox[1]);
      if (yDiff > 0.25) {
        recordAttempt(session, state, stage, 'text-anchors', anchor.bbox, false, `锚点与 OCR 题号块竖向偏差过大（${yDiff.toFixed(2)}）`);
        continue;
      }
    }
    const otherAnchors = normalized.filter((item) => item !== anchor).map((item) => item.bbox);
    const column = columnOf(anchor.bbox, gray);
    const bbox = regionFromAnchor(anchor.bbox, otherAnchors, column);
    const prepared = prepareCandidate(session, bbox);
    if (!prepared) {
      const failure = session.failedCandidates.get(bbox.join(','));
      recordAttempt(session, state, stage, 'text-anchors', bbox, false, failure?.reason ?? '锚点区域候选生成失败');
      continue;
    }
    preparedByState.set(state, [prepared]);
  }
  const allPrepared = [...new Set([...preparedByState.values()].flat())];
  await readbackPrepared(session, allPrepared);
  for (const [state, list] of preparedByState) {
    if (state.status) continue;
    for (const prepared of list) {
      const readback = session.readback.get(prepared.key) ?? null;
      if (!readback) {
        recordAttempt(session, state, stage, 'text-anchors', prepared.bbox, false, '读回缺失');
        continue;
      }
      if (evaluateCandidate(session, state, stage, 'text-anchors', prepared, readback)) break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 阶段 4：页面布局再分析 + 整页横向扫描                                  */
/* ------------------------------------------------------------------ */

async function runStage4(session: PageSession): Promise<void> {
  const stage = 4 as const;
  let pending = pendingQuestionStates(session);
  if (!pending.length) return;
  if (session.maxStage < 4) {
    for (const state of pending) recordAttempt(session, state, stage, 'layout-analysis', null, false, '配置只允许执行到阶段3');
    return;
  }
  const pageImage = getPageImage(session);
  const gray = getPageGray(session);
  // 4a) 布局分析（栏/阅读顺序/相邻题边界）
  if (pageImage && canCallVlm(session, 4)) {
    session.calls += 1;
    try {
      const layout = await session.deps.vision.analyzeLayout(pageImage);
      const entries = (Array.isArray(layout.entries) ? layout.entries : [])
        .map((entry) => {
          const bbox = coerceBBox(entry.bbox, session.input.image.standardWidth, session.input.image.standardHeight);
          return bbox ? { number: entry.number ?? null, bbox, order: Number(entry.order) || 0 } : null;
        })
        .filter((entry): entry is { number: string | null; bbox: BBox; order: number } => Boolean(entry))
        .sort((left, right) => left.order - right.order);
      const columns = (Array.isArray(layout.columns) ? layout.columns : [])
        .map((column) => coerceBBox(column, session.input.image.standardWidth, session.input.image.standardHeight))
        .filter((column): column is BBox => Boolean(column));
      const preparedByState = new Map<QuestionState, PreparedCandidate[]>();
      for (const state of pending) {
        const entry = entries.find((item) => item.number && analyzeNumbers(state.question.number, [item.number]).matched);
        if (!entry) {
          recordAttempt(session, state, stage, 'layout-analysis', null, false, '布局结果里没有本题条目');
          continue;
        }
        const column =
          columns.find((item) => rectContainsPoint(item, rectCenter(entry.bbox).x, rectCenter(entry.bbox).y)) ??
          columnOf(entry.bbox, gray) ??
          null;
        const sameColumnEntries = entries.filter((item) => {
          if (item === entry) return false;
          const center = rectCenter(item.bbox);
          return !column || rectContainsPoint(column, center.x, center.y);
        });
        const nextEntry = sameColumnEntries
          .filter((item) => item.order > entry.order && item.bbox[1] > entry.bbox[1])
          .sort((left, right) => left.bbox[1] - right.bbox[1])[0];
        const anchorBBox = entry.bbox;
        const left = column ? clamp01(column[0]) : 0.03;
        const right = column ? clamp01(column[0] + column[2]) : 0.97;
        const top = clamp01(anchorBBox[1] - 0.015);
        const bottom = clamp01(nextEntry ? nextEntry.bbox[1] - 0.006 : anchorBBox[1] + anchorBBox[3] + 0.3);
        let bbox: BBox = [round4(left), round4(top), round4(Math.max(0.2, right - left)), round4(Math.max(0.06, bottom - top))];
        if (gray) {
          try {
            bbox = snapRectToTextGaps(buildInkMask(gray), gray.width, gray.height, bbox) as BBox;
          } catch {
            /* ignore */
          }
        }
        const prepared = prepareCandidate(session, bbox);
        if (prepared) preparedByState.set(state, [prepared]);
        else {
          const failure = session.failedCandidates.get(bbox.join(','));
          recordAttempt(session, state, stage, 'layout-analysis', bbox, false, failure?.reason ?? '布局候选生成失败');
        }
      }
      await readbackPrepared(session, [...new Set([...preparedByState.values()].flat())]);
      for (const [state, list] of preparedByState) {
        if (state.status) continue;
        for (const prepared of list) {
          const readback = session.readback.get(prepared.key) ?? null;
          if (!readback) {
            recordAttempt(session, state, stage, 'layout-analysis', prepared.bbox, false, '读回缺失');
            continue;
          }
          if (evaluateCandidate(session, state, stage, 'layout-analysis', prepared, readback)) break;
        }
      }
    } catch (error) {
      session.log('warn', `[trace] 页面布局分析失败：${String(error)}`);
      for (const state of pending) {
        recordAttempt(session, state, stage, 'layout-analysis', null, false, '布局分析请求失败');
      }
    }
  }

  // 4b) 整页横向扫描（1.3.0 策略）：按重叠横带读回题号，选出包含目标题号的横带。
  pending = pendingQuestionStates(session);
  if (!pending.length) return;
  if (session.input.options?.bandScan === false) {
    for (const state of pending) {
      recordAttempt(session, state, stage, 'band-scan', null, false, '整页横带扫描已禁用');
    }
    return;
  }
  const bands = horizontalBandBBoxes();
  const bandCandidates: PreparedCandidate[] = [];
  for (const band of bands) {
    const prepared = prepareCandidate(session, band);
    if (prepared) bandCandidates.push(prepared);
  }
  await readbackPrepared(session, bandCandidates);
  for (const state of pending) {
    const matches = bandCandidates
      .map((prepared) => ({ prepared, readback: session.readback.get(prepared.key) ?? null }))
      .filter(
        (item): item is { prepared: PreparedCandidate; readback: CropReadback } =>
          Boolean(item.readback) &&
          (analyzeNumbers(state.question.number, item.readback?.numbers ?? []).matched ||
            session.input.notebook.kind === 'english'),
      );
    if (!matches.length) {
      recordAttempt(session, state, stage, 'band-scan', null, false, '整页横带扫描没有命中题号');
      continue;
    }
    let chosen = matches[0];
    const reference = state.originalBbox ?? state.ocrNumberBbox;
    if (reference) {
      const center = reference[1] + reference[3] / 2;
      const containing = matches.find(
        (item) => center >= item.prepared.bbox[1] && center <= item.prepared.bbox[1] + item.prepared.bbox[3],
      );
      if (containing) chosen = containing;
    }
    if (evaluateCandidate(session, state, stage, 'band-scan', chosen.prepared, chosen.readback)) continue;
  }
}

/* ------------------------------------------------------------------ */
/* 阶段 5：视觉区域重检测                                                */
/* ------------------------------------------------------------------ */

async function runStage5(session: PageSession): Promise<void> {
  const stage = 5 as const;
  const pending = pendingQuestionStates(session);
  if (!pending.length) return;
  if (session.maxStage < 5) {
    for (const state of pending) recordAttempt(session, state, stage, 'region-detect', null, false, '配置只允许执行到阶段4');
    return;
  }
  const pageImage = getPageImage(session);
  if (!pageImage) {
    for (const state of pending) recordAttempt(session, state, stage, 'region-detect', null, false, '整页图片不可用');
    return;
  }
  const preparedByState = new Map<QuestionState, PreparedCandidate[]>();
  for (const state of pending) {
    if (!canCallVlm(session, 5)) {
      recordAttempt(session, state, stage, 'region-detect', null, false, 'VLM 调用预算耗尽');
      continue;
    }
    session.calls += 1;
    try {
      const result = await session.deps.vision.detectRegion(pageImage, {
        questionId: state.question.id,
        number: state.question.number,
        stem: stemSnippet(state.question, 120),
        options: Array.isArray(state.question.options) ? state.question.options.length : 0,
      });
      const bbox = coerceBBox(result.bbox, session.input.image.standardWidth, session.input.image.standardHeight);
      if (!bbox) {
        recordAttempt(session, state, stage, 'region-detect', null, false, '视觉区域检测没有返回有效 bbox');
        continue;
      }
      // 与文本证据交叉校验：区域必须包含题号块附近，避免检测到相邻题。
      if (state.ocrNumberBbox) {
        const ocrCenter = rectCenter(state.ocrNumberBbox);
        if (!rectContainsPoint(expandRect(bbox, 0.02, 0.02), ocrCenter.x, ocrCenter.y)) {
          recordAttempt(session, state, stage, 'region-detect', bbox, false, '视觉区域与 OCR 题号位置冲突');
          continue;
        }
      }
      const prepared = prepareCandidate(session, bbox);
      if (prepared) preparedByState.set(state, [prepared]);
      else {
        const failure = session.failedCandidates.get(bbox.join(','));
        recordAttempt(session, state, stage, 'region-detect', bbox, false, failure?.reason ?? '视觉区域候选生成失败');
      }
    } catch (error) {
      session.log('warn', `[trace] 视觉区域检测失败：${String(error)}`);
      recordAttempt(session, state, stage, 'region-detect', null, false, '视觉区域检测请求失败');
    }
  }
  await readbackPrepared(session, [...new Set([...preparedByState.values()].flat())]);
  for (const [state, list] of preparedByState) {
    if (state.status) continue;
    for (const prepared of list) {
      const readback = session.readback.get(prepared.key) ?? null;
      if (!readback) {
        recordAttempt(session, state, stage, 'region-detect', prepared.bbox, false, '读回缺失');
        continue;
      }
      if (evaluateCandidate(session, state, stage, 'region-detect', prepared, readback)) break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 阶段 6：整页兜底                                                      */
/* ------------------------------------------------------------------ */

function finalizePendingStates(session: PageSession): void {
  const stage = 6 as const;
  for (const state of session.states) {
    if (state.status) continue;
    const question = state.question;
    const estimate = state.lastBbox ?? state.originalBbox ?? fallbackRegionBBox(null);
    // 1) 有“部分证据”的精确候选：优先保留为 PENDING_REVIEW（比整页更接近原题）。
    if (state.partial) {
      const cropRel = session.deps.imageOps.cropFile(
        session.input.image.relPath,
        state.partial.bbox,
        `q-${question.id}`,
      );
      if (cropRel && session.deps.imageOps.exists(cropRel)) {
        state.status = 'PENDING_REVIEW';
        state.stage = state.partial.stage;
        state.cropRel = cropRel;
        state.bbox = [...state.partial.bbox] as BBox;
        state.screenshotBbox = [...state.partial.bbox] as BBox;
        state.validation = state.partial.validation;
        state.note = `部分校验通过但一致性无法确认，请核对截图：${state.partial.validation.note ?? ''}`;
        recordAttempt(session, state, stage, 'pending-review', state.partial.bbox, true, state.note);
        continue;
      }
    }
    // 2) 整页兜底：整页截图 + 估计区域框。
    const fallbackPath = session.deps.imageOps.pageFallback?.(
      session.input.image.relPath,
      estimate,
      `q-${question.id}-page`,
    );
    const pagePath = fallbackPath ?? (session.deps.imageOps.exists(session.input.image.relPath) ? session.input.image.relPath : null);
    if (!pagePath) {
      state.status = 'NOT_FOUND';
      state.stage = stage;
      state.cropRel = null;
      state.bbox = state.originalBbox;
      state.screenshotBbox = null;
      state.note = '源图缺失或无法生成任何截图';
      recordAttempt(session, state, stage, 'page-fallback', estimate, false, '源图缺失，无法生成截图');
      continue;
    }
    const gray = getPageGray(session);
    const validation = validateWithoutReadback(
      question,
      {
        path: pagePath,
        bbox: [0, 0, 1, 1],
        width: session.input.image.standardWidth,
        height: session.input.image.standardHeight,
        sourceWidth: session.input.image.standardWidth,
        sourceHeight: session.input.image.standardHeight,
        gray,
        exists: true,
        decodable: true,
      },
      validateOptions(session, question),
    );
    state.status = 'PAGE_FALLBACK';
    state.stage = stage;
    state.cropRel = pagePath;
    state.bbox = [...estimate] as BBox;
    state.screenshotBbox = [...estimate] as BBox;
    state.validation = validation;
    state.note = fallbackPath
      ? '整页兜底截图，非精准裁剪；已在图上画出题目估计区域，请核对原题。'
      : '整页兜底截图，非精准裁剪；无法在图上画框，请核对原题。';
    recordAttempt(session, state, stage, 'page-fallback', estimate, true, state.note);
  }
}

/* ------------------------------------------------------------------ */
/* 结果组装                                                              */
/* ------------------------------------------------------------------ */

function finalStageOf(state: QuestionState): 1 | 2 | 3 | 4 | 5 | 6 {
  if (state.stage) return state.stage;
  const last = state.attempts[state.attempts.length - 1];
  return last ? last.stage : 6;
}

function buildTrace(session: PageSession, state: QuestionState): QuestionTrace {
  const page = session.input.image;
  const question = state.question;
  const status = state.status ?? 'NOT_FOUND';
  const bbox = state.bbox ?? state.originalBbox ?? (isValidBBox(question.bbox) ? question.bbox : null);
  const validated = status === 'MATCHED' || status === 'RECOVERED';
  const recovered = status !== 'MATCHED' && status !== 'NOT_FOUND';
  const screenshot: ScreenshotTrace = {
    status,
    path: state.cropRel,
    bbox: state.screenshotBbox ?? bbox,
    validated,
    recovered,
    pageFallback: status === 'PAGE_FALLBACK',
    attempts: state.attempts.map((attempt) => ({ ...attempt })),
    validation: state.validation ?? undefined,
    note: state.note ?? undefined,
    checkedAt: session.now(),
  };
  return {
    questionId: question.id,
    sourceImageId: page.id,
    sourcePageId: buildSourcePageId(page.id, page.page ?? question.page ?? null),
    sourcePage: page.page ?? question.page ?? null,
    originalWidth: page.originalWidth,
    originalHeight: page.originalHeight,
    standardWidth: page.standardWidth,
    standardHeight: page.standardHeight,
    orientation: page.orientation,
    coordSpace: 'standard',
    bbox: bbox ? ([...bbox] as BBox) : null,
    recognitionConfidence: question.confidence ?? 'low',
    screenshot,
  };
}

function buildStats(records: QuestionRecovery[]): PageRecoveryStats {
  const total = records.length;
  const count = (status: ScreenshotStatus): number => records.filter((record) => record.status === status).length;
  const matched = count('MATCHED');
  const recovered = count('RECOVERED');
  const pageFallback = count('PAGE_FALLBACK');
  const pendingReview = count('PENDING_REVIEW');
  const notFound = count('NOT_FOUND');
  const success = matched + recovered;
  const attachable = total - notFound;
  const complete = records.filter((record) => {
    const trace = record.trace;
    return Boolean(
      trace.sourceImageId &&
        trace.bbox &&
        trace.standardWidth > 0 &&
        trace.standardHeight > 0 &&
        trace.screenshot.path,
    );
  }).length;
  return {
    total,
    matched,
    recovered,
    pageFallback,
    pendingReview,
    notFound,
    successRate: total > 0 ? Number((success / total).toFixed(4)) : 0,
    recoveryRate: total - matched > 0 ? Number((recovered / (total - matched)).toFixed(4)) : 0,
    pageFallbackRate: total > 0 ? Number((pageFallback / total).toFixed(4)) : 0,
    imageAttachRate: total > 0 ? Number((attachable / total).toFixed(4)) : 0,
    completenessRate: total > 0 ? Number((complete / total).toFixed(4)) : 0,
  };
}

function buildReport(
  session: PageSession,
  records: QuestionRecovery[],
  stats: PageRecoveryStats,
  includeReadbackText: boolean,
): RecoveryReport {
  const page = session.input.image;
  const numberUnreliable =
    session.input.options?.numberUnreliable === true || session.input.notebook.kind === 'english';
  return {
    generatedAt: new Date(session.now()).toISOString(),
    notebookId: session.input.notebook.id,
    imageId: page.id,
    imageRel: page.relPath,
    page: page.page,
    standardSize: { width: page.standardWidth, height: page.standardHeight },
    originalSize: { width: page.originalWidth, height: page.originalHeight },
    orientation: page.orientation,
    numberUnreliable,
    calls: session.calls,
    maxCalls: session.maxCalls,
    ocrCacheHit: session.ocrCacheHit,
    stats,
    questions: records.map((record) => {
      const question = session.input.questions.find((item) => item.id === record.questionId);
      const readbackTexts: string[] = [];
      if (includeReadbackText && question) {
        for (const attempt of record.attempts) {
          if (!attempt.bbox) continue;
          const key = attempt.bbox.join(',');
          const readback = session.readback.get(key);
          if (readback?.text) readbackTexts.push(readback.text);
        }
      }
      return {
        questionId: record.questionId,
        number: record.number,
        status: record.status,
        stage: record.stage,
        sourcePageId: record.trace.sourcePageId,
        bbox: record.bbox,
        cropRel: record.cropRel,
        attempts: record.attempts,
        validation: record.validation,
        warning: record.warning,
        readbackText: readbackTexts.length ? readbackTexts.join(' | ').slice(0, 2000) : undefined,
      };
    }),
  };
}

function writeReport(
  session: PageSession,
  report: RecoveryReport,
): string | null {
  const dir = session.deps.dirs?.validationDir;
  if (!dir) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${RECOVERY_REPORT_PREFIX}${report.imageId}-${session.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
    return file;
  } catch (error) {
    session.log('warn', `[trace] 恢复报告写入失败：${String(error)}`);
    return null;
  }
}

/**
 * 对一页的所有题目执行六阶段恢复。
 * 同页共享 OCR 块缓存、锚点请求、布局请求和读回批次，控制 VLM 调用成本。
 */
export async function recoverPageCrops(input: PageRecoveryInput): Promise<PageRecoveryResult> {
  const session = pageSessionSetup(input);
  const page = input.image;
  const options = input.options ?? {};
  const sourceMissing =
    !input.deps.imageOps.exists(page.relPath) || !input.deps.imageOps.dimensions(page.relPath);
  session.states = input.questions.map<QuestionState>((question) => ({
    question,
    attempts: [],
    status: null,
    stage: null,
    cropRel: null,
    bbox: null,
    screenshotBbox: null,
    validation: null,
    note: null,
    partial: null,
    lastBbox: null,
    ocrNumberBbox: null,
    originalBbox: null,
    orientationConverted: false,
  }));

  if (!input.questions.length) {
    const stats = buildStats([]);
    const report = buildReport(session, [], stats, false);
    return {
      imageId: page.id,
      questions: [],
      stats,
      calls: 0,
      maxCalls: session.maxCalls,
      ocrCacheHit: false,
      report,
      reportPath: null,
    };
  }

  if (sourceMissing) {
    session.log('warn', `[trace] 源图缺失，题目直接标记 NOT_FOUND：${page.relPath}`);
    for (const state of session.states) {
      recordAttempt(session, state, 6, 'source-check', state.question.bbox ?? null, false, '源图缺失');
      state.status = 'NOT_FOUND';
      state.stage = 6;
      state.note = '源图缺失，无法生成任何截图';
    }
  } else {
    // 阶段 1：原始坐标（无 VLM 时也尝试本地裁剪；读回失败会进入后续阶段）
    if (session.maxStage >= 1) await runStage1(session);
    if (pendingQuestionStates(session).length) await runStage2(session);
    if (pendingQuestionStates(session).length) await runStage3(session);
    if (pendingQuestionStates(session).length) await runStage4(session);
    if (pendingQuestionStates(session).length) await runStage5(session);
    finalizePendingStates(session);
  }

  const records: QuestionRecovery[] = session.states.map((state) => {
    const trace = buildTrace(session, state);
    return {
      questionId: state.question.id,
      number: state.question.number,
      status: trace.screenshot.status,
      stage: finalStageOf(state),
      trace,
      cropRel: state.cropRel,
      bbox: trace.bbox,
      validation: state.validation ?? undefined,
      attempts: state.attempts.map((attempt) => ({ ...attempt })),
      warning: trace.screenshot.status === 'MATCHED' || trace.screenshot.status === 'RECOVERED'
        ? undefined
        : trace.screenshot.note,
    };
  });
  const stats = buildStats(records);
  const autoExpanded = records.filter((record) =>
    record.attempts.some((attempt) => attempt.method === 'bbox-expand' && attempt.ok),
  ).length;
  if (autoExpanded > 0) {
    session.log(
      'info',
      `[trace] 截图疑似截断，已自动扩边修复 ${autoExpanded} 道（无需人工确认）`,
    );
  }
  const report = buildReport(session, records, stats, options.includeReadbackText === true);
  const reportPath = options.writeReport === false ? null : writeReport(session, report);
  session.log(
    'info',
    `[trace] 截图恢复完成 ${page.id}：MATCHED ${stats.matched} / RECOVERED ${stats.recovered} / PAGE_FALLBACK ${stats.pageFallback} / PENDING ${stats.pendingReview} / NOT_FOUND ${stats.notFound}（VLM ${session.calls}/${session.maxCalls}）`,
  );
  return {
    imageId: page.id,
    questions: records,
    stats,
    calls: session.calls,
    maxCalls: session.maxCalls,
    ocrCacheHit: session.ocrCacheHit,
    report,
    reportPath,
  };
}

/** 单题入口（显式 IPC 重截 / 手动修复调用）。 */
export async function recoverQuestionCrop(
  input: SingleQuestionRecoveryInput,
): Promise<QuestionRecovery> {
  const result = await recoverPageCrops({
    notebook: input.notebook,
    image: input.image,
    questions: [input.question],
    deps: input.deps,
    options: input.options,
  });
  const record = result.questions[0];
  if (!record) throw new Error('截图恢复未返回结果');
  return record;
}
