/**
 * ATLAS v1.4 · 共享坐标与几何工具（主进程 + 渲染层共用，纯函数，可离线测试）
 *
 * 统一约定：
 * - bbox = [x, y, w, h]，0~1 归一化，原点在图片左上角；
 * - rotation = 顺时针角度，表示「原图 → 标准图」需要旋转多少度；
 * - 原图与标准图的归一化坐标变换只取决于旋转角度（与像素宽高无关），
 *   因为旋转只交换/翻转两个归一化轴，不改变 0~1 的线性映射。
 *
 * 所有图片方向、裁切、缩放之后的坐标转换都必须走这里，禁止业务代码手写旋转公式。
 */

import type { BBox, RotationAngle } from './types';

export type Rect = BBox;

/** 合法旋转角归一化：任意整数 → 0 / 90 / 180 / 270（顺时针）。 */
export function normalizeRotation(value: number): RotationAngle {
  const angle = ((Math.round(Number(value) || 0) % 360) + 360) % 360;
  if (angle === 90 || angle === 180 || angle === 270) return angle;
  return 0;
}

export function inverseRotation(rotation: RotationAngle): RotationAngle {
  return normalizeRotation(360 - rotation);
}

export function addRotation(current: RotationAngle, delta: number): RotationAngle {
  return normalizeRotation(current + delta);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** 把坐标 clamp 到 0~1，并保证最小尺寸；非法值返回 null。 */
export function clampRect(rect: Rect | null | undefined, minSize = 0.001): Rect | null {
  if (!Array.isArray(rect) || rect.length < 4) return null;
  const numbers = rect.slice(0, 4).map(Number);
  if (numbers.some((value) => !Number.isFinite(value))) return null;
  let [x, y, w, h] = numbers;
  x = clamp01(x);
  y = clamp01(y);
  w = Math.max(minSize, Math.min(1 - x, w));
  h = Math.max(minSize, Math.min(1 - y, h));
  return [
    Number(x.toFixed(6)),
    Number(y.toFixed(6)),
    Number(w.toFixed(6)),
    Number(h.toFixed(6)),
  ];
}

/** 点坐标（归一化）顺时针旋转。 */
export function rotatePoint(x: number, y: number, rotation: RotationAngle): [number, number] {
  switch (rotation) {
    case 90:
      return [1 - y, x];
    case 180:
      return [1 - x, 1 - y];
    case 270:
      return [y, 1 - x];
    default:
      return [x, y];
  }
}

export function inverseRotatePoint(x: number, y: number, rotation: RotationAngle): [number, number] {
  return rotatePoint(x, y, inverseRotation(rotation));
}

/**
 * bbox 顺时针旋转（原图坐标 → 标准图坐标）。
 *
 * 90° 顺时针：原图左上角 → 标准图右上角。
 * 推导：原图点 (x,y) → (1-y, x)。
 *   矩形 x∈[x,x+w], y∈[y,y+h]
 *   标准图 x'∈[1-(y+h), 1-y]，y'∈[x, x+w]
 * 因此 [x',y',w',h'] = [1-y-h, x, h, w]。
 */
export function rotateRect(rect: Rect, rotation: RotationAngle): Rect {
  const safe = clampRect(rect) ?? [0, 0, 1, 1];
  const [x, y, w, h] = safe;
  switch (rotation) {
    case 90:
      return [1 - y - h, x, h, w];
    case 180:
      return [1 - x - w, 1 - y - h, w, h];
    case 270:
      return [y, 1 - x - w, h, w];
    default:
      return [x, y, w, h];
  }
}

/** 标准图坐标 → 原图坐标（rotateRect 的逆变换）。 */
export function inverseRotateRect(rect: Rect, rotation: RotationAngle): Rect {
  return rotateRect(rect, inverseRotation(rotation));
}

/** 单位变换：原图 px 尺寸 + 旋转 → 标准图 px 尺寸。 */
export function rotatedSize(
  width: number,
  height: number,
  rotation: RotationAngle,
): { width: number; height: number } {
  return rotation === 90 || rotation === 270
    ? { width: Math.max(1, Math.round(height)), height: Math.max(1, Math.round(width)) }
    : { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

export function rectArea(rect: Rect | null | undefined): number {
  if (!rect) return 0;
  return Math.max(0, rect[2]) * Math.max(0, rect[3]);
}

export function rectCenter(rect: Rect): { x: number; y: number } {
  return { x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2 };
}

export function rectContainsPoint(rect: Rect, x: number, y: number, pad = 0): boolean {
  return (
    x >= rect[0] - pad &&
    x <= rect[0] + rect[2] + pad &&
    y >= rect[1] - pad &&
    y <= rect[1] + rect[3] + pad
  );
}

export function intersectRect(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a[0], b[0]);
  const top = Math.max(a[1], b[1]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  if (right <= left || bottom <= top) return null;
  return [left, top, right - left, bottom - top];
}

export function unionRect(a: Rect, b: Rect): Rect {
  const left = Math.min(a[0], b[0]);
  const top = Math.min(a[1], b[1]);
  const right = Math.max(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.max(a[1] + a[3], b[1] + b[3]);
  return [left, top, right - left, bottom - top];
}

export function unionRects(rects: Array<Rect | null | undefined>): Rect | null {
  let result: Rect | null = null;
  for (const rect of rects) {
    if (!rect) continue;
    result = result ? unionRect(result, rect) : [...rect] as Rect;
  }
  return result;
}

/** inner 的面积有多少比例落在 outer 内（0~1）。outer 很小、inner 很大时趋近 0。 */
export function coverageOf(inner: Rect, outer: Rect): number {
  const area = rectArea(inner);
  if (area <= 0) return 0;
  const intersection = intersectRect(inner, outer);
  return intersection ? Math.min(1, rectArea(intersection) / area) : 0;
}

/** inner 是否被 outer 完整包含（tolerance=0.02 表示允许 2% 的面积露在外面）。 */
export function containsRect(outer: Rect, inner: Rect, tolerance = 0.02): boolean {
  return coverageOf(inner, outer) >= 1 - tolerance;
}

export function rectIoU(a: Rect, b: Rect): number {
  const intersection = intersectRect(a, b);
  if (!intersection) return 0;
  const inter = rectArea(intersection);
  const union = rectArea(a) + rectArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

export function expandRect(rect: Rect, padX = 0, padY = padX): Rect {
  const x = clamp01(rect[0] - padX);
  const y = clamp01(rect[1] - padY);
  const right = clamp01(rect[0] + rect[2] + padX);
  const bottom = clamp01(rect[1] + rect[3] + padY);
  return [x, y, Math.max(0.001, right - x), Math.max(0.001, bottom - y)];
}

export function expandRectToInclude(rect: Rect, other: Rect, pad = 0.01): Rect {
  return expandRect(unionRect(rect, other), pad);
}

/** 两个 bbox 在 y 方向上的重叠比例（相对较高的那个）。 */
export function verticalOverlapRatio(a: Rect, b: Rect): number {
  const top = Math.max(a[1], b[1]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  const overlap = bottom - top;
  if (overlap <= 0) return 0;
  const minHeight = Math.min(a[3], b[3]);
  return minHeight > 0 ? Math.min(1, overlap / minHeight) : 0;
}

/** 两个 bbox 在 x 方向上的重叠比例（相对较窄的那个）。 */
export function horizontalOverlapRatio(a: Rect, b: Rect): number {
  const left = Math.max(a[0], b[0]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const overlap = right - left;
  if (overlap <= 0) return 0;
  const minWidth = Math.min(a[2], b[2]);
  return minWidth > 0 ? Math.min(1, overlap/minWidth) : 0;
}

/** 判断两个 bbox 是否属于同一栏（x 中心接近、水平重叠明显）。 */
export function sameColumn(a: Rect, b: Rect, minOverlap = 0.35): boolean {
  return horizontalOverlapRatio(a, b) >= minOverlap;
}

/** 归一化坐标 → 像素矩形（用于 nativeImage.crop）。 */
export function rectToPixels(
  rect: Rect,
  width: number,
  height: number,
): { left: number; top: number; width: number; height: number } {
  const x = clamp01(rect[0]);
  const y = clamp01(rect[1]);
  const w = Math.max(0.001, Math.min(1 - x, rect[2]));
  const h = Math.max(0.001, Math.min(1 - y, rect[3]));
  const left = Math.max(0, Math.min(width - 1, Math.round(x * width)));
  const top = Math.max(0, Math.min(height - 1, Math.round(y * height)));
  const pixelWidth = Math.max(1, Math.min(width - left, Math.round(w * width)));
  const pixelHeight = Math.max(1, Math.min(height - top, Math.round(h * height)));
  return { left, top, width: pixelWidth, height: pixelHeight };
}

/** 像素矩形 → 归一化 bbox。 */
export function pixelsToRect(
  box: { left: number; top: number; width: number; height: number },
  width: number,
  height: number,
): Rect {
  if (width <= 0 || height <= 0) return [0, 0, 1, 1];
  const x = clamp01(box.left / width);
  const y = clamp01(box.top / height);
  const w = Math.max(0.001, Math.min(1 - x, box.width / width));
  const h = Math.max(0.001, Math.min(1 - y, box.height / height));
  return [
    Number(x.toFixed(6)),
    Number(y.toFixed(6)),
    Number(w.toFixed(6)),
    Number(h.toFixed(6)),
  ];
}

/** 在缩放后的坐标系里重新表达 bbox（裁切/压缩后用）。 */
export function scaleRectFromCrop(
  rect: Rect,
  cropRect: Rect,
): Rect {
  return [
    Number((rect[0] / cropRect[2]).toFixed(6)),
    Number((rect[1] / cropRect[3]).toFixed(6)),
    Number((rect[2] / cropRect[2]).toFixed(6)),
    Number((rect[3] / cropRect[3]).toFixed(6)),
  ];
}

/** 顺时针旋转后的等阶描述，用于日志。 */
export function rotationLabel(rotation: RotationAngle): string {
  switch (rotation) {
    case 90:
      return '顺时针 90°';
    case 180:
      return '180°';
    case 270:
      return '逆时针 90°';
    default:
      return '无需旋转';
  }
}
