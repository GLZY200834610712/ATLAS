/**
 * ATLAS v1.4 · 图片方向检测核心（纯函数，不依赖 Electron / 网络）
 *
 * 设计要点：
 *  - 方向检测在「本地」对 0/90/180/270 四个候选分别打分：
 *      1. 文本行带（pagevision.textBands）：横排文字转正后行带多、行距规律；
 *      2. 边缘方向（pagevision.edgeDirectionScore）：横排文字的水平边缘占优；
 *      3. 文本行左缘规律性：真实排版左对齐时每行起点一致，旋转 180° 后
 *         就变成右对齐 —— 这是本地唯一能区分「正 / 倒」以及「90 / 270」的
 *         非对称线索（行投影、边缘方向本身对 180° 天然对称）；
 *      4. 页边空白弱先验（下边距通常 ≥ 上边距），权重很低；
 *      5. **绝不使用「宽>高就必须转竖」这种宽高比规则**：横版表格/试卷/双页书
 *         在 0° 候选上文本行带得分本身就高，不会被强制旋转。
 *  - 0/180（以及 90/270 方向）在本地存在天然对称：当最佳与次佳恰好落在
 *    0/180 这一对时，`ambiguous180=true` 且 `best` 固定为 0，不输出 180 结论，
 *    由主识别模型的 `image_orientation` 或一次视觉方向判断来最终裁定。
 *  - 所有阈值集中在 ORIENTATION_THRESHOLDS，测试集校准后调整。
 */

import type {
  BBox,
  Notebook,
  OrientationCandidateScore,
  OrientationConfidence,
  OrientationLogEntry,
  OrientationMethod,
  OrientationRecord,
  RotationAngle,
} from '../../shared/types';
import { addRotation, normalizeRotation, rotatePoint, rotateRect, rotatedSize } from '../../shared/coords';
import type { GrayImage } from './pagevision-core';
import {
  buildInkMask,
  edgeDirectionScore,
  grayStats,
  inkBBox,
  inkRatio,
  rotateGray,
  textBands,
} from './pagevision-core';

/** 四个候选旋转角（顺时针，含义：把当前图片顺时针转这么多度后视觉为正）。 */
export const ORIENTATION_DEGREES: RotationAngle[] = [0, 90, 180, 270];

/** 方向检测阈值（集中管理，便于测试集校准）。 */
export const ORIENTATION_THRESHOLDS = {
  /** 高置信度所需的最佳/次佳分差。 */
  highMargin: 0.1,
  /** 中置信度所需分差。 */
  mediumMargin: 0.04,
  /** 低于这个最好分数视为「本地证据不足」。 */
  minBestScore: 0.3,
  /** 高置信度要求的最优候选分数（太低说明页面没有足够文本结构）。 */
  minConfidentBestScore: 0.42,
  /** 墨迹比例低于这个值近似空白页。 */
  minInkRatio: 0.006,
  /** 图片短边小于这个像素数视为低分辨率。 */
  minDimension: 36,
  /** 横版图片在 90/270 候选上的保护阈值：分数低于它不允许高置信度旋转。 */
  landscapeRotationMinScore: 0.55,
} as const;

export interface LocalOrientationResult {
  /** 建议的顺时针旋转角；本地永远不会返回 180（返回 0 + ambiguous180）。 */
  best: RotationAngle;
  /** 四个候选的分数（越大越像「转正后的正常页面」）。 */
  scores: Record<RotationAngle, number>;
  confidence: OrientationConfidence;
  /** 最佳与次佳的分差（ambiguous180 时为 0/180 这一对相对 90/270 的分差）。 */
  margin: number;
  /** 本地无法区分 0/180（必须由主识别模型或视觉方向判断裁定）。 */
  ambiguous180: boolean;
  /** 原图宽 > 高（横版；仅作信息与横版保护使用，不参与「必须转竖」判断）。 */
  landscape: boolean;
  /** 是否需要回退视觉模型做方向判断。 */
  needsVision: boolean;
}

/** 单个候选旋转的明细特征，用于调试与阈值校准。 */
export interface OrientationCandidateDetail {
  rotation: RotationAngle;
  score: number;
  textScore: number;
  edgeScore: number;
  regularity: number;
  alignScore: number;
  /** 文本行左缘空隙的最小值（0~1，越小说明左边距越规整）。 */
  leftMargin: number;
  /** 文本行右缘空隙的最小值。 */
  rightMargin: number;
  bandCount: number;
  lineHeight: number;
  horizontalRatio: number;
  inkRatio: number;
  inkBox: BBox | null;
}

export interface OrientationAnalysis {
  details: OrientationCandidateDetail[];
  width: number;
  height: number;
  landscape: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** 低对比度（低光/手机拍暗）时做分位数拉伸，让 Otsu 分割更稳定。 */
function stretchContrast(image: GrayImage): GrayImage {
  const { width, height, data } = image;
  if (width < 4 || height < 4 || data.length !== width * height) return image;
  const stats = grayStats(image);
  if (stats.std >= 36) return image;
  const histogram = new Uint32Array(256);
  for (let index = 0; index < data.length; index += 1) histogram[data[index]] += 1;
  const total = data.length;
  const lowTarget = Math.floor(total * 0.02);
  const highTarget = Math.ceil(total * 0.98);
  let low = 0;
  let high = 255;
  let acc = 0;
  for (let value = 0; value < 256; value += 1) {
    acc += histogram[value];
    if (acc >= lowTarget) {
      low = value;
      break;
    }
  }
  acc = 0;
  for (let value = 0; value < 256; value += 1) {
    acc += histogram[value];
    if (acc >= highTarget) {
      high = value;
      break;
    }
  }
  if (high - low < 16) return image;
  const scale = 255 / (high - low);
  const out = new Uint8Array(data.length);
  for (let index = 0; index < data.length; index += 1) {
    out[index] = clamp01(Math.round((data[index] - low) * scale) / 255) * 255;
  }
  return { width, height, data: out };
}

/** 每个文本行带里墨迹的最左 / 最右像素列。 */
function bandEdgeGaps(
  mask: Uint8Array,
  width: number,
  height: number,
  bands: Array<{ start: number; end: number }>,
): { leftGaps: number[]; rightGaps: number[] } {
  const leftGaps: number[] = [];
  const rightGaps: number[] = [];
  for (const band of bands) {
    const start = Math.max(0, Math.min(height - 1, band.start));
    const end = Math.max(start + 1, Math.min(height, band.end));
    let left = width;
    let right = -1;
    for (let y = start; y < end; y += 1) {
      const offset = y * width;
      for (let x = 0; x < width; x += 1) {
        if (mask[offset + x]) {
          if (x < left) left = x;
          break;
        }
      }
      for (let x = width - 1; x >= 0; x -= 1) {
        if (mask[offset + x]) {
          if (x > right) right = x;
          break;
        }
      }
    }
    if (right >= left && right >= 0) {
      leftGaps.push(left / width);
      rightGaps.push((width - 1 - right) / width);
    }
  }
  return { leftGaps, rightGaps };
}

/**
 * 一组数值的 10%~90% 分位跨度（越小越集中）。
 * 用分位数而不是标准差：双栏页、缩进行会让分布多峰，分位跨度依然稳定。
 */
function percentileSpread(values: number[]): number {
  if (values.length < 3) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const low = sorted[Math.max(0, Math.round((sorted.length - 1) * 0.1))];
  const high = sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * 0.9))];
  return Math.max(0, high - low);
}

/**
 * 横向对齐线索（对 180° 敏感，是本地区分 90/270 与 0/180 的关键）：
 *
 * 真实横排页面的文字行「左缘」通常落在固定左边距上（左对齐/缩进/分栏），
 * 而「右缘」参差不齐（折行位置不同）——因此左缘空隙的离散度明显小于右缘。
 * 页面旋转 180° 后这个关系正好反转。返回 0~1，>0.5 表示「更像正常横排」。
 */
function alignmentScore(leftGaps: number[], rightGaps: number[]): number {
  if (leftGaps.length < 3 || rightGaps.length < 3) return 0.5;
  const leftSpread = percentileSpread(leftGaps);
  const rightSpread = percentileSpread(rightGaps);
  const asymmetry = rightSpread - leftSpread; // 只取决于版面结构，与宽高比无关
  return clamp01(0.5 + asymmetry * 0.9);
}

function scoreCandidate(prepared: GrayImage, rotation: RotationAngle): OrientationCandidateDetail {
  const candidate = rotation === 0 ? prepared : rotateGray(prepared, rotation);
  const mask = buildInkMask(candidate);
  const ink = inkRatio(mask);
  const bands = textBands(mask, candidate.width, candidate.height);
  const edge = edgeDirectionScore(candidate);
  const bbox = inkBBox(mask, candidate.width, candidate.height);
  const { leftGaps, rightGaps } = bandEdgeGaps(mask, candidate.width, candidate.height, bands.bands);
  const alignScore = alignmentScore(leftGaps, rightGaps);
  const textScore = clamp01(bands.score);
  const regularity = clamp01(bands.regularity);
  const edgeScore = clamp01((edge.horizontalRatio - 0.42) / 0.3);
  const score = clamp01(
    0.54 * textScore + 0.2 * edgeScore + 0.08 * regularity + 0.18 * alignScore,
  );
  return {
    rotation,
    score,
    textScore,
    edgeScore,
    regularity,
    alignScore,
    leftMargin: leftGaps.length ? Math.min(...leftGaps) : 0,
    rightMargin: rightGaps.length ? Math.min(...rightGaps) : 0,
    bandCount: bands.count,
    lineHeight: bands.lineHeight,
    horizontalRatio: edge.horizontalRatio,
    inkRatio: ink,
    inkBox: bbox,
  };
}

/**
 * 计算四个候选旋转的明细特征（不截断、不判定），供调试/测试集校准使用。
 * 传入非法数据时返回空明细。
 */
export function analyzeOrientationCandidates(gray: GrayImage): OrientationAnalysis {
  const width = Math.max(0, Math.floor(Number(gray?.width) || 0));
  const height = Math.max(0, Math.floor(Number(gray?.height) || 0));
  if (width < 8 || height < 8 || !gray?.data || gray.data.length !== width * height) {
    return { details: [], width, height, landscape: width > height };
  }
  const prepared = stretchContrast({ width, height, data: gray.data });
  return {
    details: ORIENTATION_DEGREES.map((rotation) => scoreCandidate(prepared, rotation)),
    width,
    height,
    landscape: width > height,
  };
}

function emptyResult(landscape = false, needsVision = true): LocalOrientationResult {
  return {
    best: 0,
    scores: { 0: 0, 90: 0, 180: 0, 270: 0 },
    confidence: 'low',
    margin: 0,
    ambiguous180: true,
    landscape,
    needsVision,
  };
}

/**
 * 本地方向检测：判断当前图片是否需要顺时针旋转 90/270 度才能正立。
 *
 * 返回约定：
 *  - `best` ∈ {0, 90, 270}：本地永远不会给 180 的结论；
 *  - 0/180 无法区分时 `ambiguous180=true`（此时 `best=0`）；
 *  - `needsVision=true` 表示应当回退视觉模型/主识别模型判定方向。
 */
export function detectLocalOrientation(gray: GrayImage): LocalOrientationResult {
  const width = Math.max(0, Math.floor(Number(gray?.width) || 0));
  const height = Math.max(0, Math.floor(Number(gray?.height) || 0));
  if (width < 8 || height < 8 || !gray?.data || gray.data.length !== width * height) {
    return emptyResult(width > height);
  }
  const analysis = analyzeOrientationCandidates(gray);
  if (!analysis.details.length) return emptyResult(analysis.landscape);

  const scores = { 0: 0, 90: 0, 180: 0, 270: 0 } as Record<RotationAngle, number>;
  for (const detail of analysis.details) scores[detail.rotation] = round4(detail.score);

  const ranked = [...analysis.details].sort((left, right) => right.score - left.score);
  const bestRaw = ranked[0].rotation;
  const secondRaw = ranked[1]?.rotation ?? 0;
  const isPair = (rotation: RotationAngle): boolean => rotation === 0 || rotation === 180;
  // 0/180 是天然对称对：无论哪一侧分数略高都不能输出 180 结论。
  const ambiguous180 = bestRaw === 180 || (isPair(bestRaw) && isPair(secondRaw));
  const landscape = analysis.landscape;

  const pairBest = Math.max(scores[0], scores[180]);
  const orthogonalBest = Math.max(scores[90], scores[270]);
  const bestScore = ambiguous180 ? pairBest : ranked[0].score;

  // 次佳即「方向上最可能造成 180° 误判」的候选：90 与 270 互为 180° 对称，
  // 因此两者分差也是置信度的一部分（分不清就交给视觉模型）。
  const margin = ambiguous180 ? pairBest - orthogonalBest : ranked[0].score - ranked[1].score;

  let best: RotationAngle = ambiguous180 ? 0 : bestRaw;
  let confidence: OrientationConfidence;
  if (
    margin >= ORIENTATION_THRESHOLDS.highMargin &&
    bestScore >= ORIENTATION_THRESHOLDS.minConfidentBestScore
  ) {
    confidence = 'high';
  } else if (margin >= ORIENTATION_THRESHOLDS.mediumMargin && bestScore >= ORIENTATION_THRESHOLDS.minBestScore) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  const bestDetail = analysis.details.find((detail) => detail.rotation === bestRaw) ?? ranked[0];
  const tooSmall =
    Math.min(width, height) < ORIENTATION_THRESHOLDS.minDimension;
  const nearlyBlank = bestDetail.inkRatio < ORIENTATION_THRESHOLDS.minInkRatio;
  // 横版保护：宽>高 的图片如果只是「弱证据」指向 90/270，不允许自动转竖。
  const landscapeRisk =
    landscape &&
    (best === 90 || best === 270) &&
    ranked[0].score < ORIENTATION_THRESHOLDS.landscapeRotationMinScore;
  if (landscapeRisk) confidence = 'low';
  const needsVision =
    ambiguous180 || confidence === 'low' || tooSmall || nearlyBlank;

  return {
    best,
    scores,
    confidence,
    margin: round4(margin),
    ambiguous180,
    landscape,
    needsVision,
  };
}

/* ------------------------------------------------------------------ */
/* OrientationRecord 纯函数工具                                         */
/* ------------------------------------------------------------------ */

/**
 * 4 字节/像素（BGRA 或 RGBA）内存位图顺时针旋转。
 * nativeImage 没有 rotate API，而 90° 旋转必须精确搬移像素；这里做成纯函数，
 * 既给 images.ts 导入烘焙 EXIF 用，也给 orientation.ts 从原图重建标准图用，
 * 并可在 Node 测试里直接验证 4 次 90° 还原。
 */
export function rotateBgraBuffer(
  width: number,
  height: number,
  bitmap: Uint8Array,
  rotation: RotationAngle,
): { width: number; height: number; data: Buffer } {
  const sourceWidth = Math.max(1, Math.floor(width));
  const sourceHeight = Math.max(1, Math.floor(height));
  const angle = sanitizeRotation(rotation);
  if (angle === 0) {
    return {
      width: sourceWidth,
      height: sourceHeight,
      data: Buffer.from(bitmap.subarray(0, sourceWidth * sourceHeight * 4)),
    };
  }
  const targetWidth = angle === 180 ? sourceWidth : sourceHeight;
  const targetHeight = angle === 180 ? sourceHeight : sourceWidth;
  const target = Buffer.alloc(targetWidth * targetHeight * 4);
  for (let ny = 0; ny < targetHeight; ny += 1) {
    for (let nx = 0; nx < targetWidth; nx += 1) {
      let sx: number;
      let sy: number;
      if (angle === 180) {
        sx = sourceWidth - 1 - nx;
        sy = sourceHeight - 1 - ny;
      } else if (angle === 90) {
        // 顺时针 90°：(x,y) → (H-1-y, x)
        sx = ny;
        sy = sourceHeight - 1 - nx;
      } else {
        // 顺时针 270°：(x,y) → (y, W-1-x)
        sx = sourceWidth - 1 - ny;
        sy = nx;
      }
      const src = (sy * sourceWidth + sx) * 4;
      const dst = (ny * targetWidth + nx) * 4;
      target[dst] = bitmap[src];
      target[dst + 1] = bitmap[src + 1];
      target[dst + 2] = bitmap[src + 2];
      target[dst + 3] = bitmap[src + 3];
    }
  }
  return { width: targetWidth, height: targetHeight, data: target };
}

/** 把任意输入归一化成合法旋转角。 */
export function sanitizeRotation(value: unknown): RotationAngle {
  return normalizeRotation(Number(value) || 0);
}

/** 四个候选分数 → 带排名的 candidateScores（写入 OrientationRecord）。 */
export function candidateScoresFromScores(
  scores: Record<RotationAngle, number> | null | undefined,
): OrientationCandidateScore[] {
  if (!scores) return [];
  return ORIENTATION_DEGREES.map((rotation) => ({
    rotation,
    score: round4(Number(scores[rotation]) || 0),
  }))
    .sort((left, right) => right.score - left.score)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

export interface CreateOrientationRecordArgs {
  exifOrientation?: number | null;
  exifRotation?: RotationAngle;
  method?: OrientationMethod;
  originalSize: { width: number; height: number };
  standardSize?: { width: number; height: number };
  now?: number;
  log?: OrientationLogEntry[];
}

/** 导入图片时创建初始方向记录（appliedRotation = 0：标准图初始等于原图）。 */
export function createOrientationRecord(args: CreateOrientationRecordArgs): OrientationRecord {
  const now = args.now ?? Date.now();
  const originalSize = {
    width: Math.max(1, Math.round(Number(args.originalSize?.width) || 1)),
    height: Math.max(1, Math.round(Number(args.originalSize?.height) || 1)),
  };
  const standardSize = args.standardSize
    ? {
        width: Math.max(1, Math.round(Number(args.standardSize.width) || 1)),
        height: Math.max(1, Math.round(Number(args.standardSize.height) || 1)),
      }
    : { ...originalSize };
  const exifOrientation =
    typeof args.exifOrientation === 'number' && Number.isInteger(args.exifOrientation)
      ? args.exifOrientation
      : null;
  const exifRotation = sanitizeRotation(args.exifRotation ?? 0);
  return {
    exifOrientation,
    exifRotation,
    appliedRotation: 0,
    detectedRotation: 0,
    method: args.method ?? (exifRotation !== 0 ? 'exif' : 'none'),
    confidence: 'low',
    candidateScores: [],
    decision: 'none',
    ambiguous180: false,
    originalSize,
    standardSize,
    checkedAt: null,
    userOverride: false,
    log: args.log ?? [
      {
        at: now,
        action: 'import',
        rotation: exifRotation,
        detail:
          exifOrientation === null
            ? '导入：无 EXIF 方向信息'
            : `导入：EXIF 方向 ${exifOrientation}（${exifRotation !== 0 ? `导入时顺时针烘焙 ${exifRotation}°` : '无需旋转'}）`,
      },
    ],
  };
}

/** 追加一条方向日志（原地修改并返回同一对象；日志最多保留 60 条）。 */
export function appendOrientationLog(
  record: OrientationRecord,
  entry: Omit<OrientationLogEntry, 'at'> & { at?: number },
): OrientationRecord {
  const next: OrientationLogEntry = {
    at: entry.at ?? Date.now(),
    action: entry.action,
    ...(entry.rotation === undefined ? {} : { rotation: entry.rotation }),
    ...(entry.detail === undefined ? {} : { detail: entry.detail }),
  };
  record.log = Array.isArray(record.log) ? record.log : [];
  record.log.push(next);
  if (record.log.length > 60) record.log = record.log.slice(record.log.length - 60);
  return record;
}

/** 当前标准图相对原图的总旋转（没有记录时视为 0）。 */
export function currentAppliedRotation(record: OrientationRecord | null | undefined): RotationAngle {
  return sanitizeRotation(record?.appliedRotation ?? 0);
}

/* ------------------------------------------------------------------ */
/* 坐标转置（手动旋转 / 识别后 180° 校正 后必须同步所有标准图坐标）      */
/* ------------------------------------------------------------------ */

export interface TransposeCoordinatesStats {
  /** 被旋转 bbox 的题目数。 */
  questions: number;
  /** 被旋转 bbox 的画书数。 */
  highlights: number;
  /** 被旋转的框选区域数。 */
  regions: number;
  /** 被旋转的手动划线数。 */
  markings: number;
  /** 被旋转的 scope 题组数。 */
  scopeGroups: number;
  /** 实际旋转的 bbox/坐标字段总数（用于断言没有漏字段）。 */
  fields: number;
}

function emptyTransposeStats(): TransposeCoordinatesStats {
  return { questions: 0, highlights: 0, regions: 0, markings: 0, scopeGroups: 0, fields: 0 };
}

type MaybeRect = [number, number, number, number] | null | undefined;

function rotateMaybeRect(rect: MaybeRect, rotation: RotationAngle): MaybeRect {
  if (!activeRect(rect)) return rect ?? null;
  return rotateRect(rect as BBox, rotation) as BBox;
}

function activeRect(rect: MaybeRect): rect is BBox {
  return (
    Array.isArray(rect) &&
    rect.length >= 4 &&
    rect.slice(0, 4).every((value) => Number.isFinite(Number(value)))
  );
}

/**
 * 把某张图片下所有「标准图坐标」同步旋转 `deltaRotation`（顺时针）。
 *
 * 覆盖字段（缺一不可，避免旋转后截图/画书/框选错位）：
 *  - questions[].bbox / sourceBbox / markBBox / trace.bbox / trace.screenshot.bbox；
 *  - questions[].trace.orientation / standardWidth / standardHeight；
 *  - highlights[].bbox；
 *  - sourceImages[].regions（x/y/w/h）与 markings（x1/x2/y）；
 *  - notebook.scope.groups[].bbox / subparts[].bbox（sourceImageId 匹配时）。
 *
 * 说明：deltaRotation 是「标准图这次额外旋转的角度」（不是总角度）。
 * 180° 时所有字段都能精确转置；90/270° 时手动划线会从横线变成竖线，
 * 而 UserMarking 只能表达横线，此时按旋转后线段的中点保留位置（几何上无法
 * 完整表达，下游如需精确恢复应重新划线）——region/bbox 不受影响。
 *
 * 纯函数式修改传入的 notebook（就地），返回统计信息，方便测试与日志。
 */
export function transposeNotebookCoordinates(
  notebook: Notebook,
  imageId: string,
  deltaRotation: RotationAngle,
): TransposeCoordinatesStats {
  const stats = emptyTransposeStats();
  const delta = normalizeRotation(deltaRotation);
  if (!notebook || !notebook.sourceImages || delta === 0) return stats;

  const image = notebook.sourceImages.find((item) => item?.id === imageId) ?? null;

  // 1) 题目坐标
  for (const question of notebook.questions ?? []) {
    if (!question || question.sourceImageId !== imageId) continue;
    let touched = false;
    if (activeRect(question.bbox)) {
      question.bbox = rotateMaybeRect(question.bbox, delta) as BBox;
      stats.fields += 1;
      touched = true;
    }
    if (activeRect(question.sourceBbox)) {
      question.sourceBbox = rotateMaybeRect(question.sourceBbox, delta);
      stats.fields += 1;
      touched = true;
    }
    if (activeRect(question.markBBox)) {
      question.markBBox = rotateMaybeRect(question.markBBox, delta) as BBox;
      stats.fields += 1;
      touched = true;
    }
    const trace = question.trace;
    if (trace) {
      if (activeRect(trace.bbox)) {
        trace.bbox = rotateMaybeRect(trace.bbox, delta) as BBox;
        stats.fields += 1;
        touched = true;
      }
      if (trace.screenshot && activeRect(trace.screenshot.bbox)) {
        trace.screenshot.bbox = rotateMaybeRect(trace.screenshot.bbox, delta) as BBox;
        stats.fields += 1;
        touched = true;
      }
      // v1.5：人工框选记录里的区域同样必须跟随标准图旋转，否则旋转后
      // 重新裁剪/再次编辑会把框画到错误位置。
      const manual = trace.screenshot?.manual;
      if (manual && Array.isArray(manual.regions) && manual.regions.length) {
        manual.regions = manual.regions.map(
          (region) => rotateMaybeRect(region, delta) as BBox,
        );
        stats.fields += 1;
        touched = true;
      }
      const previousOrientation = sanitizeRotation(trace.orientation ?? 0);
      trace.orientation = addRotation(previousOrientation, delta);
      const originalWidth = Number(trace.originalWidth) || 0;
      const originalHeight = Number(trace.originalHeight) || 0;
      if (originalWidth > 0 && originalHeight > 0) {
        const size = rotatedSize(originalWidth, originalHeight, trace.orientation);
        trace.standardWidth = size.width;
        trace.standardHeight = size.height;
        stats.fields += 1;
      }
      touched = true;
    }
    if (touched) stats.questions += 1;
  }

  // 2) 画书坐标
  for (const highlight of notebook.highlights ?? []) {
    if (!highlight || highlight.sourceImageId !== imageId) continue;
    if (activeRect(highlight.bbox)) {
      highlight.bbox = rotateMaybeRect(highlight.bbox, delta) as BBox;
      stats.fields += 1;
      stats.highlights += 1;
    }
  }

  // 3) 框选区域 + 手动划线
  if (image) {
    for (const region of image.regions ?? []) {
      if (!region) continue;
      const [x, y, w, h] = rotateRect([region.x, region.y, region.w, region.h], delta);
      region.x = Number(x.toFixed(6));
      region.y = Number(y.toFixed(6));
      region.w = Number(w.toFixed(6));
      region.h = Number(h.toFixed(6));
      stats.regions += 1;
      stats.fields += 1;
    }
    for (const marking of image.markings ?? []) {
      if (!marking) continue;
      const [ax, ay] = rotatePoint(marking.x1, marking.y, delta);
      const [bx, by] = rotatePoint(marking.x2, marking.y, delta);
      marking.x1 = Number(Math.min(ax, bx).toFixed(6));
      marking.x2 = Number(Math.max(ax, bx).toFixed(6));
      marking.y = Number(((ay + by) / 2).toFixed(6));
      stats.markings += 1;
      stats.fields += 1;
    }
  }

  // 4) scope 题组 bbox（Track C/F 生成的标准图坐标）
  const scope = notebook.scope;
  if (scope && Array.isArray(scope.groups)) {
    for (const group of scope.groups) {
      if (!group || group.sourceImageId !== imageId) continue;
      let touched = false;
      if (activeRect(group.bbox)) {
        group.bbox = rotateMaybeRect(group.bbox, delta) as BBox;
        stats.fields += 1;
        touched = true;
      }
      for (const subpart of group.subparts ?? []) {
        if (subpart && activeRect(subpart.bbox)) {
          subpart.bbox = rotateMaybeRect(subpart.bbox, delta) as BBox;
          stats.fields += 1;
          touched = true;
        }
      }
      if (touched) stats.scopeGroups += 1;
    }
  }

  return stats;
}

/** 手动旋转后新标准图相对原图的总角度（Track F 调用 applyOrientation 前用）。 */
export function nextAppliedRotation(
  record: OrientationRecord | null | undefined,
  deltaRotation: RotationAngle | number,
): RotationAngle {
  return addRotation(currentAppliedRotation(record), Number(deltaRotation) || 0);
}
