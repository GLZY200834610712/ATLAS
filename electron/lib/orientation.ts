/**
 * ATLAS v1.4 · 图片方向校正运行时（Electron 主进程）
 *
 * 三层职责：
 *  1. `applyOrientation`：始终从**原图**重新生成标准图与缩略图（绝不覆盖原图），
 *     更新 `image.orientation` 记录（appliedRotation / method / confidence / log …）。
 *  2. `ensureImageOrientation`：本地检测（≤320 缩略灰度 + orientation-core）→
 *     高置信度 90/270 直接自动转正（不调用视觉模型）；0/180 模糊或低置信度时
 *     回退一次视觉方向判断；主识别模型返回 180 时用 `knownDelta` 直接校正。
 *  3. `transposeNotebookCoordinates`（re-export 自 orientation-core）：
 *     手动旋转 / 180 校正后同步所有标准图坐标，防止截图、画书、框选错位。
 *
 * 测试友好：像素与文件操作通过 `OrientationImageOps` 注入；视觉判断通过
 * `visionDetector` 注入，因此 applyOrientation / ensureImageOrientation 的
 * 纯逻辑可以在 Node 测试里用内存实现验证，不依赖真实 Electron 解码。
 * 生产默认实现使用 `nativeImage`（Electron 没有 rotate API，直接搬移 BGRA）。
 */

import { nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApiSettings,
  BBox,
  Notebook,
  OrientationCandidateScore,
  OrientationConfidence,
  OrientationMethod,
  OrientationRecord,
  RotationAngle,
  SourceImage,
} from '../../shared/types';
import { addRotation, normalizeRotation, rotateRect, rotatedSize } from '../../shared/coords';
import type { GrayImage } from './pagevision-core';
import { bgraToGray } from './pagevision-core';
import {
  appendOrientationLog,
  candidateScoresFromScores,
  createOrientationRecord,
  currentAppliedRotation,
  detectLocalOrientation,
  rotateBgraBuffer,
  sanitizeRotation,
  transposeNotebookCoordinates,
  type LocalOrientationResult,
  type TransposeCoordinatesStats,
} from './orientation-core';
import { exifOrientationToRotation, readExifOrientationFromFile } from './exif';
import { dataPaths } from './paths';
import { log } from './logger';
import { chat } from './llm';
import type { ModelImage } from './images';

export {
  transposeNotebookCoordinates,
  rotateBgraBuffer,
  detectLocalOrientation,
  nextAppliedRotation,
  currentAppliedRotation,
  createOrientationRecord,
  candidateScoresFromScores,
  appendOrientationLog,
  sanitizeRotation,
} from './orientation-core';
export type { TransposeCoordinatesStats, LocalOrientationResult } from './orientation-core';

/* ------------------------------------------------------------------ */
/* 常量                                                                 */
/* ------------------------------------------------------------------ */

/** 本地方向检测使用的最长边（像素）。 */
export const DETECT_MAX_SIDE = 320;
/** 视觉方向判断/视觉模型输入使用的最长边。 */
export const MODEL_MAX_SIDE = 1568;
/** 缩略图最长边。 */
export const THUMB_MAX_SIDE = 720;
/** 标准图 JPEG 质量。 */
export const STANDARD_JPEG_QUALITY = 90;
/** 缩略图 JPEG 质量。 */
export const THUMB_JPEG_QUALITY = 80;

/** 相对数据根目录的笔记数据前缀（与 paths.notebooksDir 一致）。 */
const NOTEBOOKS_REL = '03-数据/notebooks';

/* ------------------------------------------------------------------ */
/* 类型                                                                 */
/* ------------------------------------------------------------------ */

/** 方向校正需要的底层图像操作（生产用 nativeImage，测试注入内存实现）。 */
export interface OrientationImageOps {
  /** 读取图片像素尺寸。 */
  readSize(absPath: string): { width: number; height: number } | null;
  /** 读取图片并等比缩到长边 ≤ maxSide 后转灰度（用于本地方向检测）。 */
  readGray(absPath: string, maxSide: number): GrayImage | null;
  /** 读取图片并缩到长边 ≤ maxSide 的 JPEG（用于视觉方向判断）。 */
  readModelImage(absPath: string, maxSide: number): ModelImage | null;
  /** 旋转 source 并写成 target JPEG，返回新尺寸。 */
  rotateTo(
    sourceAbsPath: string,
    targetAbsPath: string,
    rotation: RotationAngle,
    quality?: number,
  ): { width: number; height: number } | null;
  /** 缩放到长边 ≤ maxSide 并写成 JPEG，返回新尺寸。 */
  resizeTo(
    sourceAbsPath: string,
    targetAbsPath: string,
    maxSide: number,
    quality?: number,
  ): { width: number; height: number } | null;
  /** 复制文件。 */
  copy(sourceAbsPath: string, targetAbsPath: string): boolean;
}

export interface OrientationRuntime {
  /** 数据根目录；默认 dataPaths().root。 */
  root?: string;
  /** 图像操作；默认 nativeImage 实现。 */
  imageOps?: OrientationImageOps;
  /** 时间源（测试可固定）。 */
  now?: () => number;
}

/** 视觉方向判断请求。 */
export interface OrientationVisionRequest {
  /** 当前标准图压缩后的模型输入。 */
  modelImage: ModelImage;
  settings?: ApiSettings;
  apiKey: string;
  intent: 'ambiguous180' | 'fallback';
}

export interface OrientationVisionResult {
  /** 让图片视觉转正所需的顺时针旋转（0/90/180/270）；无法判断返回 null。 */
  rotation: RotationAngle | null;
  raw: string;
  usage?: { promptTokens: number; completionTokens: number };
}

export type OrientationVisionDetector = (request: OrientationVisionRequest) => Promise<OrientationVisionResult>;

/** 全局模型设置提供者（由 Track F 在 analyzer/main 里注册一次，便于不传 options.settings）。 */
let globalSettingsProvider: (() => ApiSettings) | null = null;

/**
 * 注册全局模型设置提供者（可选）。
 *
 * 生产环境建议在 `electron/lib/analyzer.ts`（或 main.ts）里调用一次：
 * `setOrientationSettingsProvider(getApiSettings)`，
 * 之后 `ensureImageOrientation(notebook, image, apiKey)` 无需每次传 settings 也能做视觉回退。
 * 传入 null 取消注册。
 */
export function setOrientationSettingsProvider(provider: (() => ApiSettings) | null): void {
  globalSettingsProvider = provider;
}

function resolveSettings(explicit?: ApiSettings): ApiSettings | undefined {
  if (explicit) return explicit;
  try {
    return globalSettingsProvider ? globalSettingsProvider() : undefined;
  } catch {
    return undefined;
  }
}

/** applyOrientation 的元数据（来自 ensureImageOrientation / 手动旋转 / 主识别 180 判定）。 */
export interface ApplyOrientationMeta {
  method: OrientationMethod;
  confidence?: OrientationConfidence;
  /** 本次检测出的旋转增量（不含 EXIF / 用户手动历史）。 */
  detectedRotation?: RotationAngle;
  candidateScores?: OrientationCandidateScore[];
  decision?: OrientationRecord['decision'];
  ambiguous180?: boolean;
  exifOrientation?: number | null;
  exifRotation?: RotationAngle;
  userOverride?: boolean;
  detail?: string;
  logAction?: string;
}

export interface ApplyOrientationOptions {
  /** 数据根目录。 */
  root?: string;
  imageOps?: OrientationImageOps;
  now?: () => number;
}

export interface ApplyOrientationResult {
  ok: boolean;
  error?: string;
  /** 新的标准图相对原图的总旋转。 */
  appliedRotation: RotationAngle;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  /** 旧数据没有原图时，是否先把当前标准图归档成原图。 */
  archivedOriginal: boolean;
  /** 是否真的重写了标准图文件（false 表示只更新记录）。 */
  regenerated: boolean;
}

export interface EnsureOrientationOptions extends OrientationRuntime {
  /** 视觉模型配置；需要在出错时回退视觉判断时必须提供。 */
  settings?: ApiSettings;
  /** 注入视觉方向判断实现（测试用）。 */
  visionDetector?: OrientationVisionDetector;
  /** 主识别模型已经给出的 180 判定（增量旋转），提供后直接应用。 */
  knownDelta?: RotationAngle | null;
  /** 是否允许回退视觉方向判断（默认 true）。 */
  allowVision?: boolean;
  /** 忽略 orientationChecked 强制重新检测。 */
  force?: boolean;
  /** 只做本地检测，不写文件、不更新记录（调试/预览用）。 */
  detectOnly?: boolean;
}

export interface OrientationCheckOutcome {
  /** 本次实际应用的旋转增量。 */
  rotation: RotationAngle;
  /** 应用后的标准图总旋转。 */
  appliedRotation: RotationAngle;
  confidence: OrientationConfidence;
  method: OrientationMethod;
  decision: OrientationRecord['decision'];
  ambiguous180: boolean;
  viaVision: boolean;
  rotated: boolean;
  skipped: boolean;
  reason: string;
  local: LocalOrientationResult | null;
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function scaleTo(width: number, height: number, maxSide: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxSide) return { width, height };
  const ratio = maxSide / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

function absPath(root: string, relPath: string): string {
  if (!relPath) return '';
  return path.isAbsolute(relPath) ? relPath : path.join(root, relPath);
}

function posixRel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

function ensureParent(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function resolveRuntime(runtime: OrientationRuntime = {}): {
  root: string;
  imageOps: OrientationImageOps;
  now: () => number;
} {
  return {
    root: runtime.root ?? dataPaths().root,
    imageOps: runtime.imageOps ?? defaultImageOps,
    now: runtime.now ?? Date.now,
  };
}

/* ------------------------------------------------------------------ */
/* 生产图像操作（nativeImage）                                          */
/* ------------------------------------------------------------------ */

function createNativeImageFromFile(absPathToRead: string): Electron.NativeImage | null {
  try {
    const image = nativeImage.createFromPath(absPathToRead);
    if (!image || image.isEmpty()) return null;
    const size = image.getSize();
    if (!size.width || !size.height) return null;
    return image;
  } catch {
    return null;
  }
}

function resizeNativeImage(image: Electron.NativeImage, maxSide: number): Electron.NativeImage {
  const size = image.getSize();
  const target = scaleTo(size.width, size.height, maxSide);
  if (target.width === size.width && target.height === size.height) return image;
  return image.resize({ width: target.width, height: target.height, quality: 'best' });
}

function writeNativeJpeg(image: Electron.NativeImage, targetAbs: string, quality: number): boolean {
  try {
    const buffer = image.toJPEG(quality);
    if (!buffer || buffer.length === 0) return false;
    ensureParent(targetAbs);
    fs.writeFileSync(targetAbs, buffer);
    return true;
  } catch {
    return false;
  }
}

/** 用 nativeImage 实现生产环境的 OrientationImageOps。 */
export const defaultImageOps: OrientationImageOps = {
  readSize(absPathToRead) {
    const image = createNativeImageFromFile(absPathToRead);
    if (!image) return null;
    return image.getSize();
  },

  readGray(absPathToRead, maxSide) {
    try {
      const image = createNativeImageFromFile(absPathToRead);
      if (!image) return null;
      const resized = resizeNativeImage(image, maxSide);
      const size = resized.getSize();
      const bitmap = resized.toBitmap();
      if (!bitmap || bitmap.length < size.width * size.height * 4) return null;
      return bgraToGray(size.width, size.height, bitmap);
    } catch (error) {
      log.warn(`方向检测读取灰度失败：${String(error)}`);
      return null;
    }
  },

  readModelImage(absPathToRead, maxSide) {
    try {
      const image = createNativeImageFromFile(absPathToRead);
      if (!image) return null;
      const resized = resizeNativeImage(image, maxSide);
      const size = resized.getSize();
      const buffer = resized.toJPEG(84);
      if (!buffer || buffer.length === 0) return null;
      return {
        base64: Buffer.from(buffer).toString('base64'),
        mime: 'image/jpeg',
        width: size.width,
        height: size.height,
      };
    } catch (error) {
      log.warn(`方向判断读取模型图失败：${String(error)}`);
      return null;
    }
  },

  rotateTo(sourceAbsPath, targetAbsPath, rotation, quality = STANDARD_JPEG_QUALITY) {
    try {
      const image = createNativeImageFromFile(sourceAbsPath);
      if (!image) return null;
      const size = image.getSize();
      const angle = sanitizeRotation(rotation);
      let result = image;
      if (angle !== 0) {
        const rotated = rotateBgraBuffer(size.width, size.height, image.toBitmap(), angle);
        result = nativeImage.createFromBitmap(rotated.data, {
          width: rotated.width,
          height: rotated.height,
        });
        if (!result || result.isEmpty()) return null;
      }
      const outSize = result.getSize();
      if (!writeNativeJpeg(result, targetAbsPath, quality)) return null;
      return { width: outSize.width, height: outSize.height };
    } catch (error) {
      log.warn(`旋转图片失败：${String(error)}`);
      return null;
    }
  },

  resizeTo(sourceAbsPath, targetAbsPath, maxSide, quality = THUMB_JPEG_QUALITY) {
    try {
      const image = createNativeImageFromFile(sourceAbsPath);
      if (!image) return null;
      const resized = resizeNativeImage(image, maxSide);
      const size = resized.getSize();
      if (!writeNativeJpeg(resized, targetAbsPath, quality)) return null;
      return { width: size.width, height: size.height };
    } catch (error) {
      log.warn(`生成缩略图失败：${String(error)}`);
      return null;
    }
  },

  copy(sourceAbsPath, targetAbsPath) {
    try {
      ensureParent(targetAbsPath);
      fs.copyFileSync(sourceAbsPath, targetAbsPath);
      return true;
    } catch (error) {
      log.warn(`复制文件失败：${String(error)}`);
      return false;
    }
  },
};

/* ------------------------------------------------------------------ */
/* 标准图重建                                                           */
/* ------------------------------------------------------------------ */

export interface RotateStoredImageResult {
  width: number;
  height: number;
  /** 是否从原图重建（false = 旧数据没有原图，直接旋转当前标准图）。 */
  fromOriginal: boolean;
}

/**
 * 从原图重建标准图与缩略图（`applyOrientation` 的底层工具）。
 *
 * - 有 originalRelPath：读原图 → 旋转 rotation → 覆盖标准图 relPath → 重建缩略图；
 * - 没有原图（旧数据）：直接旋转当前标准图（不再叠加，只按 relPath 当前像素转一次）。
 *
 * 绝不写 originalRelPath 指向的文件。
 */
export function rotateStoredImageTo(
  relPath: string,
  thumbRelPath: string | null,
  originalRelPath: string | null | undefined,
  rotation: RotationAngle,
  runtime: OrientationRuntime = {},
): RotateStoredImageResult | null {
  const { root, imageOps } = resolveRuntime(runtime);
  if (!relPath) return null;
  const targetAbs = absPath(root, relPath);
  const originalAbs = originalRelPath ? absPath(root, originalRelPath) : '';
  const fromOriginal = Boolean(originalAbs) && fs.existsSync(originalAbs);
  const sourceAbs = fromOriginal ? originalAbs : targetAbs;
  if (!fs.existsSync(sourceAbs)) return null;
  const angle = sanitizeRotation(rotation);
  const size = imageOps.rotateTo(sourceAbs, targetAbs, angle, STANDARD_JPEG_QUALITY);
  if (!size) return null;
  if (thumbRelPath) {
    const thumbAbs = absPath(root, thumbRelPath);
    imageOps.resizeTo(targetAbs, thumbAbs, THUMB_MAX_SIDE, THUMB_JPEG_QUALITY);
  }
  return { width: size.width, height: size.height, fromOriginal };
}

/* ------------------------------------------------------------------ */
/* applyOrientation                                                     */
/* ------------------------------------------------------------------ */

function buildStandardRelPath(notebookId: string, imageId: string): string {
  return path.posix.join(NOTEBOOKS_REL, notebookId, 'images', `${imageId}.jpg`);
}

function buildOriginalRelPath(notebookId: string, imageId: string): string {
  return path.posix.join(NOTEBOOKS_REL, notebookId, 'originals', `${imageId}.jpg`);
}

function buildThumbRelPath(notebookId: string, imageId: string): string {
  return path.posix.join(NOTEBOOKS_REL, notebookId, 'thumbs', `${imageId}.jpg`);
}

interface RecordPatch {
  now: number;
  method: OrientationMethod;
  confidence?: OrientationConfidence;
  detectedRotation?: RotationAngle;
  candidateScores?: OrientationCandidateScore[];
  decision?: OrientationRecord['decision'];
  ambiguous180?: boolean;
  exifOrientation?: number | null;
  exifRotation?: RotationAngle;
  userOverride?: boolean;
  detail?: string;
  logAction?: string;
  appliedRotation?: RotationAngle;
  originalSize: { width: number; height: number };
  standardSize: { width: number; height: number };
}

/** 更新（或创建）`image.orientation` 记录并追加日志。 */
function updateOrientationRecord(image: SourceImage, patch: RecordPatch): OrientationRecord {
  const previous = image.orientation;
  const base: OrientationRecord =
    previous ??
    createOrientationRecord({
      exifOrientation: patch.exifOrientation ?? null,
      exifRotation: patch.exifRotation ?? 0,
      originalSize: patch.originalSize,
      standardSize: patch.standardSize,
      now: patch.now,
      log: [],
    });
  const record: OrientationRecord = {
    ...base,
    exifOrientation:
      patch.exifOrientation === undefined ? base.exifOrientation ?? null : patch.exifOrientation,
    exifRotation:
      patch.exifRotation === undefined ? sanitizeRotation(base.exifRotation ?? 0) : sanitizeRotation(patch.exifRotation),
    appliedRotation:
      patch.appliedRotation === undefined ? sanitizeRotation(base.appliedRotation ?? 0) : sanitizeRotation(patch.appliedRotation),
    detectedRotation:
      patch.detectedRotation === undefined
        ? sanitizeRotation(base.detectedRotation ?? 0)
        : sanitizeRotation(patch.detectedRotation),
    method: patch.method,
    confidence: patch.confidence ?? base.confidence ?? 'low',
    candidateScores: patch.candidateScores ?? base.candidateScores ?? [],
    decision: patch.decision ?? base.decision ?? 'none',
    ambiguous180: patch.ambiguous180 ?? base.ambiguous180 ?? false,
    originalSize: { ...patch.originalSize },
    standardSize: { ...patch.standardSize },
    checkedAt: patch.now,
    // v1.5.2：方向再次变化/重新检测后，旧的人工确认失效，必须重新确认。
    confirmedAt: null,
    userOverride:
      patch.userOverride === undefined
        ? Boolean(base.userOverride) || patch.method === 'user'
        : patch.userOverride,
    log: Array.isArray(base.log) ? base.log.slice() : [],
  };
  appendOrientationLog(record, {
    at: patch.now,
    action: patch.logAction ?? (patch.method === 'user' ? 'user-rotate' : 'rotate'),
    rotation: record.appliedRotation,
    detail: patch.detail ?? `标准图重建：原图 → 顺时针 ${record.appliedRotation}°（${patch.method}）`,
  });
  image.orientation = record;
  image.orientationChecked = true;
  return record;
}

/**
 * 应用方向校正：从**原图**重新生成标准图与缩略图，并更新方向记录。
 *
 * `targetRotation` 是**新的绝对总旋转**（原图 → 标准图，顺时针 0/90/180/270）。
 * 手动旋转（Track F）请用 `addRotation(image.orientation?.appliedRotation ?? 0, deltaRotation)`
 * 或 `nextAppliedRotation(image.orientation, delta)` 换算后再调用。
 *
 * 保证：
 *  - 原图文件永不覆盖、永不删除（旧数据第一次旋转时先把当前标准图归档为原图）；
 *  - 标准图只有「旋转」一种变换（不裁剪/不缩放除既有 2400 长边限制外的额外处理）；
 *  - 幂等：多次调用都从原图重建，不会叠加压缩与旋转误差。
 */
export function applyOrientation(
  notebookId: string,
  image: SourceImage,
  targetRotation: RotationAngle,
  meta: ApplyOrientationMeta,
  runtime: OrientationRuntime = {},
): ApplyOrientationResult {
  const { root, imageOps, now } = resolveRuntime(runtime);
  const at = now();
  const target = sanitizeRotation(targetRotation);
  const existing = image.orientation;
  const fallbackOriginalSize = {
    width: Math.max(1, Math.round(Number(image.originalWidth) || Number(image.width) || 1)),
    height: Math.max(1, Math.round(Number(image.originalHeight) || Number(image.height) || 1)),
  };

  let archivedOriginal = false;
  let originalRelPath = image.originalRelPath ?? null;
  let originalWidth = fallbackOriginalSize.width;
  let originalHeight = fallbackOriginalSize.height;
  const standardAbs = absPath(root, image.relPath);
  if (!standardAbs || !fs.existsSync(standardAbs)) {
    return {
      ok: false,
      error: `标准图不存在：${image.relPath}`,
      appliedRotation: currentAppliedRotation(existing),
      width: image.width,
      height: image.height,
      originalWidth,
      originalHeight,
      archivedOriginal,
      regenerated: false,
    };
  }

  let originalAbs = originalRelPath ? absPath(root, originalRelPath) : '';
  if (!originalAbs || !fs.existsSync(originalAbs)) {
    // 旧数据（1.3.0）：先把当前标准图归档为原图，再重建。
    const archivedRel = originalRelPath ?? buildOriginalRelPath(notebookId, image.id);
    const archivedAbs = absPath(root, archivedRel);
    if (!imageOps.copy(standardAbs, archivedAbs)) {
      return {
        ok: false,
        error: '归档原图失败，已取消旋转（不能覆盖原图）',
        appliedRotation: currentAppliedRotation(existing),
        width: image.width,
        height: image.height,
        originalWidth,
        originalHeight,
        archivedOriginal: false,
        regenerated: false,
      };
    }
    archivedOriginal = true;
    originalRelPath = archivedRel;
    originalAbs = archivedAbs;
    originalWidth = Math.max(1, Math.round(Number(image.width) || 1));
    originalHeight = Math.max(1, Math.round(Number(image.height) || 1));
    image.originalRelPath = archivedRel;
    image.originalWidth = originalWidth;
    image.originalHeight = originalHeight;
    log.info(`方向校正：旧数据缺少原图，已归档当前标准图为 ${archivedRel}`);
  } else {
    const actual = imageOps.readSize(originalAbs);
    if (actual && actual.width > 0 && actual.height > 0) {
      originalWidth = actual.width;
      originalHeight = actual.height;
    }
  }

  const expectedSize = rotatedSize(originalWidth, originalHeight, target);
  const rotated = imageOps.rotateTo(originalAbs, standardAbs, target, STANDARD_JPEG_QUALITY);
  if (!rotated) {
    return {
      ok: false,
      error: '旋转标准图失败',
      appliedRotation: currentAppliedRotation(existing),
      width: image.width,
      height: image.height,
      originalWidth,
      originalHeight,
      archivedOriginal,
      regenerated: false,
    };
  }
  const width = rotated.width || expectedSize.width;
  const height = rotated.height || expectedSize.height;

  const thumbRelPath = image.thumbRelPath ?? buildThumbRelPath(notebookId, image.id);
  imageOps.resizeTo(standardAbs, absPath(root, thumbRelPath), THUMB_MAX_SIDE, THUMB_JPEG_QUALITY);

  image.relPath = image.relPath || buildStandardRelPath(notebookId, image.id);
  image.thumbRelPath = thumbRelPath;
  image.width = width;
  image.height = height;
  image.originalRelPath = originalRelPath;
  image.originalWidth = originalWidth;
  image.originalHeight = originalHeight;

  const record = updateOrientationRecord(image, {
    now: at,
    method: meta.method,
    confidence: meta.confidence,
    detectedRotation: meta.detectedRotation,
    candidateScores: meta.candidateScores,
    decision: meta.decision,
    ambiguous180: meta.ambiguous180,
    exifOrientation: meta.exifOrientation,
    exifRotation: meta.exifRotation,
    userOverride: meta.userOverride,
    detail:
      meta.detail ??
      `标准图重建：原图 → 顺时针 ${target}°（${meta.method}），${originalWidth}×${originalHeight} → ${width}×${height}`,
    logAction: meta.logAction,
    appliedRotation: target,
    originalSize: { width: originalWidth, height: originalHeight },
    standardSize: { width, height },
  });
  log.info(
    `方向校正完成：image=${image.id} method=${meta.method} applied=${record.appliedRotation}° size=${width}×${height}`,
  );

  return {
    ok: true,
    appliedRotation: target,
    width,
    height,
    originalWidth,
    originalHeight,
    archivedOriginal,
    regenerated: true,
  };
}

/* ------------------------------------------------------------------ */
/* ensureImageOrientation                                               */
/* ------------------------------------------------------------------ */

function parseVisionRotation(text: string): RotationAngle | null {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  let value: unknown = raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      value = record.rotation ?? record.orientation ?? record.result ?? value;
    }
  } catch {
    const match = raw.match(/ccw|clockwise|counterclockwise|cw|upside[_-]?down|upright|180|270|90|0/i);
    value = match ? match[0] : null;
  }
  const key = String(value ?? '').trim().toLowerCase();
  if (key === 'cw' || key === 'clockwise' || key === '90' || key === '90cw' || key === 'right') return 90;
  if (key === 'ccw' || key === 'counterclockwise' || key === '270' || key === '90ccw' || key === 'left') return 270;
  if (key === '180' || key === 'upside_down' || key === 'upside-down' || key === 'upsidedown') return 180;
  if (key === 'upright' || key === '0' || key === 'none' || key === 'normal') return 0;
  return null;
}

/** 默认视觉方向判断：沿用 1.3.0 的一次性方向 prompt，并补充横版说明。 */
export const defaultOrientationVisionDetector: OrientationVisionDetector = async (request) => {
  if (!request.settings) {
    throw new Error('缺少模型设置，无法进行视觉方向判断');
  }
  const settings = request.settings;
  const response = await chat(
    {
      settings,
      apiKey: request.apiKey,
      model: settings.visionModel || settings.model,
      messages: {
        system: '你是图片方向判断助手。只判断页面文字/版式方向，只输出 JSON。',
        user: [
          '判断图片中页面内容的方向。',
          '只根据文字行的排列方向、页面版式、页边距和内容结构判断；不要猜内容。',
          '注意：横版表格、横版试卷、左右双页书、手写横排内容也可能本来就是横向的，',
          '不能因为图片宽度大于高度就判定需要转竖；要按文字行的实际方向判断。',
          '如果内容需要顺时针旋转 90° 才能正常阅读，返回 "rotation":"cw"；',
          '如果需要逆时针旋转 90°（相当于顺时针 270°），返回 "rotation":"ccw"；',
          '如果需要旋转 180°（完全倒过来），返回 "rotation":"180"；',
          '如果已经是正的，返回 "rotation":"upright"。',
          '只输出 {"rotation":"cw|ccw|180|upright"}，不要解释。',
        ].join('\n'),
        images: [request.modelImage],
      },
      jsonMode: true,
      temperature: 0,
      maxTokens: 512,
      reasoningEffort: 'none',
    },
    request.apiKey,
  );
  return {
    rotation: parseVisionRotation(response.text),
    raw: response.text,
    usage: response.usage,
  };
};

function localScoresOf(local: LocalOrientationResult | null): OrientationCandidateScore[] {
  if (!local) return [];
  return candidateScoresFromScores(local.scores);
}

function skippedOutcome(
  image: SourceImage,
  reason: string,
  local: LocalOrientationResult | null = null,
): OrientationCheckOutcome {
  const record = image.orientation;
  return {
    rotation: 0,
    appliedRotation: currentAppliedRotation(record),
    confidence: record?.confidence ?? 'low',
    method: record?.method ?? 'none',
    decision: record?.decision ?? 'none',
    ambiguous180: Boolean(record?.ambiguous180),
    viaVision: false,
    rotated: false,
    skipped: true,
    reason,
    local,
  };
}

/**
 * 确保一张图片的标准图方向正确（每张图在进入识别管线前调用一次）。
 *
 * 决策（与 PLAN v1.4 Track A 一致）：
 *  - 主识别已返回 180 判定（`knownDelta`）→ 直接校正（method='analysis', decision='auto'）；
 *  - 本地高置信度且 best ∈ {90,270} → 自动旋转（method='local', decision='auto'），不调用模型；
 *  - 本地中置信度且 best ∈ {90,270} → 自动旋转但 decision='preview'；
 *  - 0/180 模糊（ambiguous180）或低置信度 → 回退一次视觉方向判断（method='vision'）；
 *  - 视觉不可用/失败：不旋转，低置信度记 decision='confirm'（等待用户确认），
 *    0/180 模糊保留 ambiguous180=true 交给主识别模型。
 *
 * 所有路径都会写 `image.orientation` 与 `image.orientationChecked=true`（读取图片失败除外），
 * 视觉调用产生的 usage 照旧累加到 `notebook.usage`。
 */
export async function ensureImageOrientation(
  notebook: Notebook,
  image: SourceImage,
  apiKey: string,
  options: EnsureOrientationOptions = {},
): Promise<OrientationCheckOutcome> {
  const { root, imageOps, now } = resolveRuntime(options);
  const local: LocalOrientationResult | null = null;
  if (!image || !image.relPath) return skippedOutcome(image, '没有标准图');
  const current = image.orientation;
  const hasKnownDelta = options.knownDelta !== undefined && options.knownDelta !== null;
  if (!options.force && !hasKnownDelta && image.orientationChecked) {
    return skippedOutcome(image, '已检查过方向');
  }
  if (!options.force && !hasKnownDelta && current?.userOverride) {
    return skippedOutcome(image, '用户手动设置过方向');
  }

  const at = now();
  const currentApplied = currentAppliedRotation(current);
  const standardAbs = absPath(root, image.relPath);
  const originalSize = {
    width: Math.max(1, Math.round(Number(image.originalWidth) || Number(image.width) || 1)),
    height: Math.max(1, Math.round(Number(image.originalHeight) || Number(image.height) || 1)),
  };

  let delta: RotationAngle = 0;
  let method: OrientationMethod = 'local';
  let confidence: OrientationConfidence = 'low';
  let decision: OrientationRecord['decision'] = 'none';
  let ambiguous180 = false;
  let viaVision = false;
  let reason = '';
  let detected: LocalOrientationResult | null = null;

  if (hasKnownDelta) {
    delta = sanitizeRotation(options.knownDelta);
    method = 'analysis';
    confidence = 'high';
    decision = 'auto';
    reason = delta === 0 ? 'analysis-upright' : 'analysis-upside-down';
  } else {
    const gray = imageOps.readGray(standardAbs, DETECT_MAX_SIDE);
    if (!gray) {
      log.warn(`方向检测读取图片失败：${image.relPath}`);
      return {
        rotation: 0,
        appliedRotation: currentApplied,
        confidence: 'low',
        method: 'local',
        decision: 'confirm',
        ambiguous180: Boolean(current?.ambiguous180),
        viaVision: false,
        rotated: false,
        skipped: true,
        reason: '读取标准图失败',
        local: null,
      };
    }
    detected = detectLocalOrientation(gray);
    ambiguous180 = detected.ambiguous180;
    const wantsRotation = detected.best === 90 || detected.best === 270;

    if (detected.confidence === 'high' && wantsRotation) {
      delta = detected.best;
      method = 'local';
      confidence = 'high';
      decision = 'auto';
      reason = 'local-high';
    } else if (detected.confidence === 'medium' && wantsRotation) {
      delta = detected.best;
      method = 'local';
      confidence = 'medium';
      decision = 'preview';
      reason = 'local-medium';
    } else if (detected.confidence === 'high' && !detected.ambiguous180 && detected.best === 0) {
      delta = 0;
      method = 'local';
      confidence = 'high';
      decision = 'none';
      reason = 'local-upright';
    } else {
      // 0/180 模糊、低置信度，或本地证据不足：回退一次视觉方向判断。
      const allowVision =
        options.allowVision !== false &&
        !options.detectOnly &&
        (detected.ambiguous180 || detected.confidence !== 'high');
      const detector = options.visionDetector ?? defaultOrientationVisionDetector;
      let visionRotation: RotationAngle | null = null;
      if (allowVision) {
        const modelImage = imageOps.readModelImage(standardAbs, MODEL_MAX_SIDE);
        if (!modelImage) {
          reason = '模型图不可用，跳过视觉方向判断';
        } else {
          try {
            const result = await detector({
              modelImage,
              settings: resolveSettings(options.settings),
              apiKey,
              intent: detected.ambiguous180 ? 'ambiguous180' : 'fallback',
            });
            if (result.usage && notebook.usage) {
              notebook.usage.promptTokens += Number(result.usage.promptTokens) || 0;
              notebook.usage.completionTokens += Number(result.usage.completionTokens) || 0;
              notebook.usage.calls += 1;
            }
            visionRotation = result.rotation;
            viaVision = true;
            if (result.rotation === null) reason = '视觉方向判断无明确结论';
          } catch (error) {
            log.warn(`视觉方向判断失败：${String(error)}`);
            reason = '视觉方向判断失败';
          }
        }
      } else {
        reason = '不允许视觉回退';
      }

      if (viaVision && visionRotation !== null) {
        delta = visionRotation;
        method = 'vision';
        ambiguous180 = false;
        if (detected.ambiguous180) {
          confidence = detected.confidence === 'low' ? 'medium' : detected.confidence;
          decision = delta === 0 ? 'none' : detected.confidence === 'high' ? 'auto' : 'preview';
          reason = delta === 0 ? 'vision-confirmed-upright' : `vision-180→${delta}`;
        } else {
          confidence = 'medium';
          decision = delta === 0 ? 'none' : 'preview';
          reason = delta === 0 ? 'vision-confirmed-upright' : 'vision-fallback';
        }
      } else {
        delta = 0;
        method = 'local';
        confidence = detected.confidence;
        decision = detected.confidence === 'low' || detected.needsVision ? 'confirm' : 'none';
        if (!reason) reason = '本地证据不足且视觉不可用';
      }
    }
  }

  if (options.detectOnly) {
    return {
      rotation: delta,
      appliedRotation: normalizeRotation(currentApplied + delta),
      confidence,
      method,
      decision,
      ambiguous180,
      viaVision,
      rotated: false,
      skipped: true,
      reason: `detect-only：${reason}`,
      local: detected,
    };
  }

  if (delta !== 0) {
    const target = addRotation(currentApplied, delta);
    const applied = applyOrientation(
      notebook.id,
      image,
      target,
      {
        method,
        confidence,
        detectedRotation: delta,
        candidateScores: localScoresOf(detected),
        decision,
        ambiguous180,
        detail: `自动方向校正：${reason}；本地 best=${detected?.best ?? 'n/a'} conf=${detected?.confidence ?? 'n/a'}`,
        logAction: method === 'vision' ? 'vision-rotate' : method === 'analysis' ? 'analysis-rotate' : 'auto-rotate',
      },
      { root, imageOps, now },
    );
    if (!applied.ok) {
      log.warn(`方向校正失败：${applied.error ?? '未知错误'}`);
      return {
        rotation: 0,
        appliedRotation: currentApplied,
        confidence,
        method,
        decision: 'confirm',
        ambiguous180,
        viaVision,
        rotated: false,
        skipped: true,
        reason: applied.error ?? '应用旋转失败',
        local: detected,
      };
    }
    return {
      rotation: delta,
      appliedRotation: applied.appliedRotation,
      confidence,
      method,
      decision,
      ambiguous180,
      viaVision,
      rotated: true,
      skipped: false,
      reason,
      local: detected,
    };
  }

  // 不旋转：只更新方向记录（不重写文件、不二次压缩）。
  updateOrientationRecord(image, {
    now: at,
    method,
    confidence,
    detectedRotation: 0,
    candidateScores: localScoresOf(detected),
    decision,
    ambiguous180,
    originalSize,
    standardSize: {
      width: Math.max(1, Math.round(Number(image.width) || originalSize.width)),
      height: Math.max(1, Math.round(Number(image.height) || originalSize.height)),
    },
    detail: `方向检查：保持 0°（${reason}，本地 best=${detected?.best ?? 'n/a'} conf=${detected?.confidence ?? 'n/a'}）`,
    logAction: 'check',
    appliedRotation: currentApplied,
  });

  return {
    rotation: 0,
    appliedRotation: currentApplied,
    confidence,
    method,
    decision,
    ambiguous180,
    viaVision,
    rotated: false,
    skipped: false,
    reason,
    local: detected,
  };
}

/* ------------------------------------------------------------------ */
/* 手动旋转辅助（Track F 用）                                           */
/* ------------------------------------------------------------------ */

/**
 * 手动旋转一张图片 delta 度并同步所有坐标（Track F 的 IPC 实现直接调用）。
 *
 * @param deltaRotation 90 | 180 | 270（顺时针增量）
 * @returns 应用结果 + 坐标转置统计
 */
export function rotateImageByUser(
  notebook: Notebook,
  image: SourceImage,
  deltaRotation: number,
  runtime: OrientationRuntime = {},
): { ok: boolean; error?: string; applied: ApplyOrientationResult | null; transposed: TransposeCoordinatesStats } {
  const delta = sanitizeRotation(deltaRotation);
  if (delta === 0) {
    return { ok: false, error: '旋转角度必须为 90/180/270', applied: null, transposed: transposeNotebookCoordinates(notebook, image.id, 0) };
  }
  const target = addRotation(currentAppliedRotation(image.orientation), delta);
  const applied = applyOrientation(
    notebook.id,
    image,
    target,
    {
      method: 'user',
      confidence: 'high',
      decision: 'auto',
      detectedRotation: delta,
      userOverride: true,
      detail: `用户手动旋转：顺时针 ${delta}°（总 ${target}°）`,
      logAction: 'user-rotate',
    },
    runtime,
  );
  if (!applied.ok) {
    return { ok: false, error: applied.error, applied, transposed: transposeNotebookCoordinates(notebook, image.id, 0) };
  }
  const transposed = transposeNotebookCoordinates(notebook, image.id, delta);
  return { ok: true, applied, transposed };
}

/**
 * 主识别模型返回 `upside_down` 时使用：把标准图旋转 180° 并同步所有坐标。
 * （Track F 在 normalize 之后调用；数据库里的题目 bbox 均为标准图坐标。）
 */
export function applyUpsideDownCorrection(
  notebook: Notebook,
  image: SourceImage,
  runtime: OrientationRuntime = {},
): { ok: boolean; error?: string; applied: ApplyOrientationResult | null; transposed: TransposeCoordinatesStats } {
  const target = addRotation(currentAppliedRotation(image.orientation), 180);
  const applied = applyOrientation(
    notebook.id,
    image,
    target,
    {
      method: 'analysis',
      confidence: 'high',
      decision: 'auto',
      detectedRotation: 180,
      ambiguous180: false,
      detail: '主识别模型判定图片需要 180° 校正',
      logAction: 'analysis-180',
    },
    runtime,
  );
  if (!applied.ok) {
    return { ok: false, error: applied.error, applied, transposed: transposeNotebookCoordinates(notebook, image.id, 0) };
  }
  const transposed = transposeNotebookCoordinates(notebook, image.id, 180);
  return { ok: true, applied, transposed };
}

/**
 * 图片导入时的辅助：从 EXIF 信息构建初始方向记录。
 * （importImageFile 已经直接用 createOrientationRecord 生成，这里保留给旧数据 hydration。）
 */
export function orientationRecordForImport(args: {
  exifOrientation: number | null;
  originalSize: { width: number; height: number };
  standardSize?: { width: number; height: number };
  now?: number;
}): OrientationRecord {
  return createOrientationRecord({
    exifOrientation: args.exifOrientation,
    exifRotation: exifOrientationToRotation(args.exifOrientation),
    originalSize: args.originalSize,
    standardSize: args.standardSize,
    now: args.now,
  });
}

/** 读取图片文件头的 EXIF 方向（供导入/迁移使用，纯读取不修改文件）。 */
export function readSourceExifOrientation(filePath: string): number | null {
  return readExifOrientationFromFile(filePath);
}

function isFiniteRect(rect: unknown): rect is BBox {
  return (
    Array.isArray(rect) &&
    rect.length >= 4 &&
    rect.slice(0, 4).every((value) => Number.isFinite(Number(value)))
  );
}

/**
 * 180° 校正后的 bbox 变换（标准图内旋转 180°）。
 * 主识别模型返回 `upside_down` 时，除了旋转图片还要用它把 bbox 翻过来；
 * 内部走 shared/coords.rotateRect，禁止业务代码手写翻转公式。
 */
export function rotationOf180Transform(rect: BBox | null | undefined): BBox | null {
  if (!isFiniteRect(rect)) return null;
  return rotateRect(rect, 180) as BBox;
}

/** 任意旋转角度的 bbox 变换（统一入口，内部调用 shared/coords.rotateRect）。 */
export function rotationTransform(rect: BBox | null | undefined, rotation: RotationAngle): BBox | null {
  if (!isFiniteRect(rect)) return null;
  return rotateRect(rect, sanitizeRotation(rotation)) as BBox;
}
