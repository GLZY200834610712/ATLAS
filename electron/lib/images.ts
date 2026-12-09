import { nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SourceImage, UserMarking } from '../../shared/types';
import type { ImageRegion } from '../../shared/types';
import { rotatedSize } from '../../shared/coords';
import { LIMITS } from '../../shared/limits';
import { dataPaths, notebookDir, notebookSubDir } from './paths';
import { log } from './logger';
import {
  appendOrientationLog,
  createOrientationRecord,
  rotateBgraBuffer,
} from './orientation-core';
import {
  exifOrientationToRotation,
  readImageHeaderFromFile,
  stripImageOrientationMetadata,
} from './exif';

const MAX_STORE_DIMENSION = 2400;
const MAX_MODEL_DIMENSION = 1568;
const MAX_THUMB_DIMENSION = 720;
/** 相对数据根目录的笔记数据前缀（与 paths.notebooksDir 保持一致）。 */
const NOTEBOOKS_REL = '03-数据/notebooks';

function scaleTo(width: number, height: number, max: number): { width: number; height: number } {
  if (Math.max(width, height) <= max) return { width, height };
  const ratio = max / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

function saveJpeg(image: Electron.NativeImage, file: string, quality: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const buffer = image.toJPEG(quality);
  if (buffer.length === 0) throw new Error('图片编码失败');
  fs.writeFileSync(file, buffer);
}

/**
 * 用 rotateBgraBuffer 旋转一张 nativeImage（Electron 没有 rotate API）。
 * 90° 方向必须精确，这里统一走 orientation-core 的纯函数（测试覆盖 4×90 还原）。
 */
function rotateNativeImage(image: Electron.NativeImage, rotation: 0 | 90 | 180 | 270): Electron.NativeImage {
  const size = image.getSize();
  if (rotation === 0) return image;
  const rotated = rotateBgraBuffer(size.width, size.height, image.toBitmap(), rotation);
  return nativeImage.createFromBitmap(rotated.data, {
    width: rotated.width,
    height: rotated.height,
  });
}

/**
 * 把用户选择的图片规范化为 JPEG + 缩略图，并复制进笔记目录。
 *
 * v1.4 起：
 *  - 先解析源文件 EXIF Orientation，按「顺时针旋转多少度视觉为正」**烘焙一次**像素；
 *  - `originals/<id>.jpg` = EXIF 已烘焙、未做自动方向检测的原图（永不覆盖）；
 *  - 标准图 `images/<id>.jpg` 初始与 originals 相同（标准图只会在方向校正时
 *    从 originals 重新生成，绝不覆盖原图）；
 *  - 返回的 SourceImage 带 originalRelPath/originalWidth/originalHeight/orientation 初始记录。
 */
export function importImageFile(notebookId: string, sourcePath: string, page: number | null): SourceImage {
  if (!fs.existsSync(sourcePath)) throw new Error(`文件不存在：${sourcePath}`);
  const stat = fs.statSync(sourcePath);
  if (stat.size > 40 * 1024 * 1024) throw new Error('单张图片不能超过 40MB');

  const header = readImageHeaderFromFile(sourcePath);
  const exifOrientation = header.orientation;
  const recordedExifRotation = exifOrientationToRotation(exifOrientation);
  // EXIF 方向只算一次：优先剥离方向元数据让解码器输出「存储像素」，
  // 这样无论 Electron/Chromium 版本是否自动应用 EXIF，我们都只转一次。
  let decoded: Electron.NativeImage | null = null;
  let stripNote = '';
  if (exifOrientation !== null && exifOrientation !== 1) {
    try {
      const raw = fs.readFileSync(sourcePath);
      const stripped = stripImageOrientationMetadata(raw);
      if (stripped && stripped.length > 0) {
        decoded = nativeImage.createFromBuffer(stripped);
      } else {
        stripNote = '；未能剥离 EXIF 方向元数据，按原文件解码';
      }
    } catch (error) {
      stripNote = `；EXIF 剥离失败：${String(error)}`;
    }
  }
  if (!decoded || decoded.isEmpty()) {
    decoded = nativeImage.createFromPath(sourcePath);
  }
  if (decoded.isEmpty()) throw new Error('无法读取这张图片，请改用 JPG / PNG / WebP');
  const decodedSize = decoded.getSize();
  if (!decodedSize.width || !decodedSize.height) throw new Error('图片尺寸异常');

  let bakeRotation = recordedExifRotation;
  let decoderAppliedExif = false;
  // 兜底：如果解码器仍然自动应用了 EXIF（90/270 时内部宽高会互换），不再重复旋转。
  if (
    (recordedExifRotation === 90 || recordedExifRotation === 270) &&
    header.width &&
    header.height &&
    header.width !== header.height
  ) {
    const swapped = decodedSize.width === header.height && decodedSize.height === header.width;
    if (swapped) {
      bakeRotation = 0;
      decoderAppliedExif = true;
      log.warn(`图片 ${path.basename(sourcePath)} 的解码器已自动应用 EXIF 方向，跳过重复旋转`);
    }
  }

  const target = scaleTo(decodedSize.width, decodedSize.height, MAX_STORE_DIMENSION);
  const scaled =
    target.width === decodedSize.width && target.height === decodedSize.height
      ? decoded
      : decoded.resize({ width: target.width, height: target.height, quality: 'best' });
  const stored = bakeRotation !== 0 ? rotateNativeImage(scaled, bakeRotation) : scaled;
  const storedSize = stored.getSize();
  if (!storedSize.width || !storedSize.height) throw new Error('图片尺寸异常');

  const id = randomUUID();
  const root = dataPaths().root;
  const dir = notebookDir(notebookId);
  const imagesDir = notebookSubDir(notebookId, 'images');
  const thumbsDir = notebookSubDir(notebookId, 'thumbs');
  const originalsDir = notebookSubDir(notebookId, 'originals');
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(thumbsDir, { recursive: true });
  fs.mkdirSync(originalsDir, { recursive: true });

  const jpegBuffer = stored.toJPEG(90);
  if (jpegBuffer.length === 0) throw new Error('图片编码失败');
  const originalRelPath = path.posix.join(NOTEBOOKS_REL, notebookId, 'originals', `${id}.jpg`);
  const relPath = path.posix.join(NOTEBOOKS_REL, notebookId, 'images', `${id}.jpg`);
  fs.writeFileSync(path.join(root, originalRelPath), jpegBuffer);
  fs.writeFileSync(path.join(root, relPath), jpegBuffer);

  const thumbTarget = scaleTo(storedSize.width, storedSize.height, MAX_THUMB_DIMENSION);
  const thumb = stored.resize({ width: thumbTarget.width, height: thumbTarget.height, quality: 'good' });
  const thumbRelPath = path.posix.join(NOTEBOOKS_REL, notebookId, 'thumbs', `${id}.jpg`);
  saveJpeg(thumb, path.join(root, thumbRelPath), 80);

  const fileName = path.basename(sourcePath);
  const now = Date.now();
  const orientation = createOrientationRecord({
    exifOrientation,
    exifRotation: recordedExifRotation,
    originalSize: { width: storedSize.width, height: storedSize.height },
    standardSize: { width: storedSize.width, height: storedSize.height },
    now,
  });
  if (decoderAppliedExif) {
    appendOrientationLog(orientation, {
      at: now,
      action: 'decoder-exif',
      rotation: recordedExifRotation,
      detail: '解码器已自动按 EXIF 旋转，未重复烘焙',
    });
  } else if (bakeRotation !== 0) {
    appendOrientationLog(orientation, {
      at: now,
      action: 'exif-bake',
      rotation: bakeRotation,
      detail: `导入时按 EXIF 方向 ${exifOrientation} 顺时针烘焙 ${bakeRotation}°${stripNote}`,
    });
  } else if (stripNote) {
    appendOrientationLog(orientation, { at: now, action: 'exif-strip', detail: `EXIF 处理提示：${stripNote}` });
  }
  if (header.width && header.height) {
    // 用缩放后的尺寸推算期望值（原图超过 2400 长边时会先缩小再旋转）。
    const expected = rotatedSize(target.width, target.height, recordedExifRotation);
    if (
      !decoderAppliedExif &&
      (Math.abs(expected.width - storedSize.width) > 2 || Math.abs(expected.height - storedSize.height) > 2)
    ) {
      log.warn(`导入图片尺寸与 EXIF 推算不一致：${fileName} 存储 ${storedSize.width}×${storedSize.height}`);
    }
  }
  log.info(
    `导入图片 ${fileName} → ${relPath} (${storedSize.width}×${storedSize.height}，EXIF=${exifOrientation ?? '无'} 烘焙=${bakeRotation}°)`,
  );
  void dir;
  return {
    id,
    fileName,
    relPath,
    thumbRelPath,
    width: storedSize.width,
    height: storedSize.height,
    page,
    status: 'pending',
    error: null,
    regions: [],
    markings: [],
    addedAt: Date.now(),
    analyzedAt: null,
    orientationChecked: false,
    originalRelPath,
    originalWidth: storedSize.width,
    originalHeight: storedSize.height,
    orientation,
  };
}

function absolute(relPath: string): string {
  return path.join(dataPaths().root, relPath);
}

export function readImageDimensions(relPath: string): { width: number; height: number } | null {
  try {
    const image = nativeImage.createFromPath(absolute(relPath));
    if (image.isEmpty()) return null;
    return image.getSize();
  } catch {
    return null;
  }
}

/**
 * 按归一化 bbox 裁出题目/画书图片。失败返回 null。
 * 注意：`sourceRelPath` 必须是**标准图**（SourceImage.relPath），
 *      bbox 是标准图坐标（coordSpace='standard'）；原图坐标不参与裁剪。
 */
export function cropRegion(
  notebookId: string,
  sourceRelPath: string,
  bbox: [number, number, number, number] | null | undefined,
  cropId: string,
  folder: 'crops' | 'regions' = 'crops',
): string | null {
  if (!bbox) return null;
  try {
    const image = nativeImage.createFromPath(absolute(sourceRelPath));
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    const [rawX, rawY, rawW, rawH] = bbox.map((value) => (Number.isFinite(value) ? value : 0)) as [
      number,
      number,
      number,
      number,
    ];
    const x = Math.max(0, Math.min(1, rawX));
    const y = Math.max(0, Math.min(1, rawY));
    const w = Math.max(0.01, Math.min(1 - x, rawW > 1 ? rawW / 100 : rawW));
    const h = Math.max(0.01, Math.min(1 - y, rawH > 1 ? rawH / 100 : rawH));
    const left = Math.round(x * width);
    const top = Math.round(y * height);
    const cropWidth = Math.max(8, Math.min(width - left, Math.round(w * width)));
    const cropHeight = Math.max(8, Math.min(height - top, Math.round(h * height)));
    if (cropWidth < 16 || cropHeight < 16) return null;
    const cropped = image.crop({ x: left, y: top, width: cropWidth, height: cropHeight });
    if (cropped.isEmpty()) return null;
    const relPath = path.posix.join(NOTEBOOKS_REL, notebookId, folder, `${cropId}.jpg`);
    saveJpeg(cropped, absolute(relPath), 90);
    return relPath;
  } catch (error) {
    log.warn(`裁剪图片失败：${String(error)}`);
    return null;
  }
}

/**
 * v1.5：把多张裁剪图按顺序纵向拼接成一张（人工截图的 combined 布局）。
 * Electron nativeImage 没有合成 API，这里直接操作 BGRA bitmap：
 * 每张先等比缩放到统一宽度，再逐行 copy 到目标 buffer，最后编码 JPEG。
 * 任何一张读取失败都返回 null（调用方保留原图，不谎报成功）。
 */
export function composeCropsVertical(
  notebookId: string,
  cropRelPaths: string[],
  cropId: string,
  options: { gap?: number; maxOutputHeight?: number } = {},
): string | null {
  try {
    const loaded: Electron.NativeImage[] = [];
    for (const rel of cropRelPaths) {
      if (!rel) continue;
      const image = nativeImage.createFromPath(absolute(rel));
      if (!image.isEmpty()) loaded.push(image);
    }
    if (!loaded.length) return null;
    if (loaded.length === 1) {
      // 只有一张时直接沿用，避免无意义重编码。
      return cropRelPaths[0];
    }
    const gap = Math.max(0, Math.min(64, Math.round(options.gap ?? 8)));
    const maxOutputHeight = Math.max(400, Math.min(8000, Math.round(options.maxOutputHeight ?? 6000)));
    const widths = loaded.map((image) => image.getSize().width).filter((value) => value > 0);
    const targetWidth = Math.max(32, Math.min(MAX_STORE_DIMENSION, Math.min(...widths)));
    let scaled = loaded.map((image) => {
      const size = image.getSize();
      const width = targetWidth;
      const height = Math.max(1, Math.round((size.height * width) / Math.max(1, size.width)));
      return image.resize({ width, height, quality: 'best' });
    });
    let totalHeight = scaled.reduce((sum, image) => sum + image.getSize().height, 0) + gap * (scaled.length - 1);
    if (totalHeight > maxOutputHeight) {
      // 太长时整体等比缩小，确保输出尺寸受控。
      const ratio = maxOutputHeight / totalHeight;
      scaled = scaled.map((image) => {
        const size = image.getSize();
        const height = Math.max(1, Math.round(size.height * ratio));
        const width = Math.max(1, Math.round(size.width * ratio));
        return image.resize({ width, height, quality: 'best' });
      });
      totalHeight = scaled.reduce((sum, image) => sum + image.getSize().height, 0) + gap * (scaled.length - 1);
    }
    const width = Math.max(...scaled.map((image) => image.getSize().width));
    const buffer = Buffer.alloc(width * totalHeight * 4, 0xff);
    let offsetY = 0;
    for (const image of scaled) {
      const size = image.getSize();
      // BGRA，每像素 4 字节；统一宽度不够时左侧对齐，右侧留白。
      const source = image.toBitmap();
      const rowBytes = size.width * 4;
      const targetRowBytes = width * 4;
      for (let row = 0; row < size.height; row += 1) {
        source.copy(
          buffer,
          (offsetY + row) * targetRowBytes,
          row * rowBytes,
          row * rowBytes + rowBytes,
        );
      }
      offsetY += size.height + gap;
    }
    const composed = nativeImage.createFromBitmap(buffer, { width, height: totalHeight });
    if (composed.isEmpty()) return null;
    const relPath = path.posix.join(NOTEBOOKS_REL, notebookId, 'crops', `${cropId}.jpg`);
    saveJpeg(composed, absolute(relPath), 90);
    return relPath;
  } catch (error) {
    log.warn(`人工截图纵向拼接失败：${String(error)}`);
    return null;
  }
}

/** 裁剪到内存（标准图坐标，用于截图视觉校验，不落盘）。 */
export function cropRegionBuffer(
  sourceRelPath: string,
  bbox: [number, number, number, number],
): { base64: string; mime: 'image/jpeg'; width: number; height: number } | null {
  try {
    const image = nativeImage.createFromPath(absolute(sourceRelPath));
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    const [rawX, rawY, rawW, rawH] = bbox;
    const x = Math.max(0, Math.min(1, rawX));
    const y = Math.max(0, Math.min(1, rawY));
    const w = Math.max(0.02, Math.min(1 - x, rawW));
    const h = Math.max(0.02, Math.min(1 - y, rawH));
    const left = Math.round(x * width);
    const top = Math.round(y * height);
    const cropWidth = Math.max(16, Math.min(width - left, Math.round(w * width)));
    const cropHeight = Math.max(16, Math.min(height - top, Math.round(h * height)));
    const cropped = image.crop({ x: left, y: top, width: cropWidth, height: cropHeight });
    if (cropped.isEmpty()) return null;
    const buffer = cropped.toJPEG(84);
    return {
      base64: Buffer.from(buffer).toString('base64'),
      mime: 'image/jpeg',
      width: cropWidth,
      height: cropHeight,
    };
  } catch (error) {
    log.warn(`校验裁剪失败：${String(error)}`);
    return null;
  }
}

/** 把框选区域内归一化的子 bbox 换算回整张图片的坐标。 */
export function regionBBoxToFull(
  region: ImageRegion,
  bbox: [number, number, number, number] | null,
): [number, number, number, number] | null {
  if (!bbox) return null;
  return [
    Number((region.x + bbox[0] * region.w).toFixed(4)),
    Number((region.y + bbox[1] * region.h).toFixed(4)),
    Number((bbox[2] * region.w).toFixed(4)),
    Number((bbox[3] * region.h).toFixed(4)),
  ];
}

export function normalizeRegions(input: unknown): ImageRegion[] {
  if (!Array.isArray(input)) return [];
  const rows: ImageRegion[] = [];
  for (const entry of input.slice(0, LIMITS.regionsPerImage)) {
    const raw = entry as { id?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown; createdAt?: unknown };
    const x = Math.max(0, Math.min(1, Number(raw?.x)));
    const y = Math.max(0, Math.min(1, Number(raw?.y)));
    const w = Math.max(0.02, Math.min(1 - x, Number(raw?.w)));
    const h = Math.max(0.02, Math.min(1 - y, Number(raw?.h)));
    if (![x, y, w, h].every((value) => Number.isFinite(value))) continue;
    rows.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      w: Number(w.toFixed(4)),
      h: Number(h.toFixed(4)),
      createdAt: Number(raw.createdAt) || Date.now(),
    });
  }
  return rows;
}

export function normalizeMarkings(input: unknown): UserMarking[] {
  if (!Array.isArray(input)) return [];
  const rows: UserMarking[] = [];
  for (const entry of input.slice(0, LIMITS.markingsPerImage)) {
    const raw = entry as {
      id?: unknown;
      x1?: unknown;
      x2?: unknown;
      y?: unknown;
      note?: unknown;
      createdAt?: unknown;
    };
    const x1 = Math.max(0, Math.min(1, Number(raw?.x1)));
    const x2 = Math.max(0, Math.min(1, Number(raw?.x2)));
    const y = Math.max(0, Math.min(1, Number(raw?.y)));
    if (![x1, x2, y].every((value) => Number.isFinite(value))) continue;
    const left = Math.min(x1, x2);
    const right = Math.max(x1, x2);
    if (right - left < 0.02) continue;
    rows.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
      x1: Number(left.toFixed(4)),
      x2: Number(right.toFixed(4)),
      y: Number(y.toFixed(4)),
      note: typeof raw.note === 'string' ? raw.note.slice(0, 400) : '',
      createdAt: Number(raw.createdAt) || Date.now(),
    });
  }
  return rows;
}

export interface ModelImage {
  base64: string;
  mime: 'image/jpeg';
  width: number;
  height: number;
}

/** 发送给视觉模型前压缩，控制 token 与请求体积。只应传入标准图 relPath。 */
export function readImageForModel(relPath: string): ModelImage | null {
  try {
    const image = nativeImage.createFromPath(absolute(relPath));
    if (image.isEmpty()) return null;
    const size = image.getSize();
    const target = scaleTo(size.width, size.height, MAX_MODEL_DIMENSION);
    const resized =
      target.width === size.width && target.height === size.height
        ? image
        : image.resize({ width: target.width, height: target.height, quality: 'best' });
    const buffer = resized.toJPEG(84);
    return {
      base64: buffer.toString('base64'),
      mime: 'image/jpeg',
      width: target.width,
      height: target.height,
    };
  } catch (error) {
    log.warn(`读取模型图片失败：${String(error)}`);
    return null;
  }
}

export function readImageBuffer(relPath: string): Buffer | null {
  try {
    return fs.readFileSync(absolute(relPath));
  } catch {
    return null;
  }
}

/**
 * 兼容 1.3.0 的旧接口：把当前标准图原地旋转并重建缩略图。
 *
 * @deprecated v1.4 起方向校正统一走 `orientation.ts` 的
 * `applyOrientation` / `rotateImageByUser`：它们从 originals 原图重建标准图、
 * 更新 orientation 记录并同步所有坐标（本函数不归档原图、不更新记录，仅保留
 * 兼容旧调用）。nativeImage 没有 rotate，这里直接对 BGRA bitmap 做像素搬移。
 */
export function rotateStoredImage(
  relPath: string,
  thumbRelPath: string | null,
  direction: 'cw' | 'ccw' | '180',
): { width: number; height: number } | null {
  try {
    const image = nativeImage.createFromPath(absolute(relPath));
    if (image.isEmpty()) return null;
    const rotation = direction === 'cw' ? 90 : direction === 'ccw' ? 270 : 180;
    const rotated = rotateNativeImage(image, rotation);
    const { width: newWidth, height: newHeight } = rotated.getSize();
    saveJpeg(rotated, absolute(relPath), 90);
    if (thumbRelPath) {
      const thumbTarget = scaleTo(newWidth, newHeight, MAX_THUMB_DIMENSION);
      const thumb = rotated.resize({ width: thumbTarget.width, height: thumbTarget.height, quality: 'good' });
      saveJpeg(thumb, absolute(thumbRelPath), 80);
    }
    log.info(`图片转正：${relPath} → ${newWidth}×${newHeight} (${direction})`);
    return { width: newWidth, height: newHeight };
  } catch (error) {
    log.warn(`图片转正失败：${String(error)}`);
    return null;
  }
}
