/**
 * ATLAS v1.4 · 本地页面视觉分析（纯函数，不依赖 Electron / 网络）
 *
 * 用途：
 *  - Track A 方向检测：文本行投影、边缘方向、分栏、页面内容边界；
 *  - Track B 截图校验：空白检测、贴边墨迹（是否把公式/文字截断）、按文本行吸附裁剪边界；
 *  - Track B 整页兜底：在页面图上画出题目区域。
 *
 * 输入约定：灰度图 data 为 8-bit，行优先，长度 = width * height；
 *          nativeImage.toBitmap() 返回 BGRA，用 bgraToGray() 转换。
 * 所有函数为纯函数，方便用生成的灰度 fixture 离线测试。
 */

export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface TextBand {
  /** 起始行（包含）。 */
  start: number;
  /** 结束行（不包含）。 */
  end: number;
  ink: number;
}

export interface TextBandResult {
  bands: TextBand[];
  /** 行高（中位数）。 */
  lineHeight: number;
  /** 行带数量。 */
  count: number;
  /** 行距一致性 0~1，越大越像正常排版。 */
  regularity: number;
  /** 综合分：文本行越规律、数量越合理分数越高。 */
  score: number;
}

export interface EdgeDirectionResult {
  /** 水平方向梯度占比 0~1（文字横排时高）。 */
  horizontalRatio: number;
  gradientEnergy: number;
  sampleCount: number;
}

export interface ColumnRange {
  left: number;
  right: number;
  ink: number;
}

export interface BorderInkResult {
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** 四边最大值。 */
  max: number;
}

export const COLOR_RED: [number, number, number] = [255, 59, 48];
export const COLOR_GREEN: [number, number, number] = [48, 209, 88];
export const COLOR_ORANGE: [number, number, number] = [255, 159, 10];
export const COLOR_BLUE: [number, number, number] = [10, 132, 255];

/** BGRA（nativeImage.toBitmap）→ 灰度。 */
export function bgraToGray(width: number, height: number, bitmap: Uint8Array): GrayImage {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const data = new Uint8Array(w * h);
  const pixels = Math.min(w * h, Math.floor(bitmap.length / 4));
  for (let index = 0; index < pixels; index += 1) {
    const base = index * 4;
    const blue = bitmap[base];
    const green = bitmap[base + 1];
    const red = bitmap[base + 2];
    // ITU-R BT.601 亮度
    data[index] = (red * 299 + green * 587 + blue * 114) / 1000;
  }
  return { width: w, height: h, data };
}

/** 灰度 → RGBA（用于在页面上画框后保存 JPEG/PNG）。 */
export function grayToRgba(gray: GrayImage): RgbaImage {
  const data = new Uint8Array(gray.width * gray.height * 4);
  for (let index = 0; index < gray.width * gray.height; index += 1) {
    const value = gray.data[index];
    const base = index * 4;
    data[base] = value;
    data[base + 1] = value;
    data[base + 2] = value;
    data[base + 3] = 255;
  }
  return { width: gray.width, height: gray.height, data };
}

/** 等比缩小到最长边不超过 maxSide（盒式平均，速度快）。 */
export function resizeGray(image: GrayImage, maxSide: number): GrayImage {
  const longest = Math.max(image.width, image.height);
  if (longest <= maxSide) return image;
  const ratio = maxSide / longest;
  const width = Math.max(1, Math.round(image.width * ratio));
  const height = Math.max(1, Math.round(image.height * ratio));
  return resizeGrayTo(image, width, height);
}

/** 缩放到指定尺寸（盒式平均）。 */
export function resizeGrayTo(image: GrayImage, width: number, height: number): GrayImage {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const data = new Uint8Array(w * h);
  const scaleX = image.width / w;
  const scaleY = image.height / h;
  for (let y = 0; y < h; y += 1) {
    const sourceYStart = Math.floor(y * scaleY);
    const sourceYEnd = Math.max(sourceYStart + 1, Math.min(image.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < w; x += 1) {
      const sourceXStart = Math.floor(x * scaleX);
      const sourceXEnd = Math.max(sourceXStart + 1, Math.min(image.width, Math.ceil((x + 1) * scaleX)));
      let sum = 0;
      let count = 0;
      for (let sy = sourceYStart; sy < sourceYEnd; sy += 1) {
        const rowOffset = sy * image.width;
        for (let sx = sourceXStart; sx < sourceXEnd; sx += 1) {
          sum += image.data[rowOffset + sx];
          count += 1;
        }
      }
      data[y * w + x] = count > 0 ? Math.round(sum / count) : 0;
    }
  }
  return { width: w, height: h, data };
}

/** 顺时针旋转灰度图。 */
export function rotateGray(image: GrayImage, rotation: 0 | 90 | 180 | 270): GrayImage {
  if (rotation === 0) return { width: image.width, height: image.height, data: new Uint8Array(image.data) };
  const source = image.data;
  const width = image.width;
  const height = image.height;
  if (rotation === 180) {
    const data = new Uint8Array(source.length);
    for (let index = 0; index < source.length; index += 1) {
      data[source.length - 1 - index] = source[index];
    }
    return { width, height, data };
  }
  const newWidth = height;
  const newHeight = width;
  const data = new Uint8Array(source.length);
  if (rotation === 90) {
    // 原图 (x,y) → 新图 (height-1-y, x)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        data[x * newWidth + (height - 1 - y)] = source[y * width + x];
      }
    }
  } else {
    // 270°：原图 (x,y) → 新图 (y, width-1-x)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        data[(width - 1 - x) * newWidth + y] = source[y * width + x];
      }
    }
  }
  return { width: newWidth, height: newHeight, data };
}

/** 灰度均值 / 方差。 */
export function grayStats(image: GrayImage): { mean: number; variance: number; std: number } {
  const { data } = image;
  if (!data.length) return { mean: 0, variance: 0, std: 0 };
  let sum = 0;
  for (let index = 0; index < data.length; index += 1) sum += data[index];
  const mean = sum / data.length;
  let squared = 0;
  for (let index = 0; index < data.length; index += 1) {
    const diff = data[index] - mean;
    squared += diff * diff;
  }
  const variance = squared / data.length;
  return { mean, variance, std: Math.sqrt(variance) };
}

/** Otsu 阈值：返回 0~255 的分割值。 */
export function otsuThreshold(image: GrayImage): number {
  const histogram = new Uint32Array(256);
  for (let index = 0; index < image.data.length; index += 1) histogram[image.data[index]] += 1;
  const total = image.data.length;
  if (!total) return 128;
  let sumAll = 0;
  for (let value = 0; value < 256; value += 1) sumAll += value * histogram[value];
  let sumBackground = 0;
  let weightBackground = 0;
  let best = 0;
  let bestVariance = -1;
  for (let threshold = 0; threshold < 256; threshold += 1) {
    weightBackground += histogram[threshold];
    if (!weightBackground) continue;
    const weightForeground = total - weightBackground;
    if (!weightForeground) break;
    sumBackground += threshold * histogram[threshold];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sumAll - sumBackground) / weightForeground;
    const between = weightBackground * weightForeground * (meanBackground - meanForeground) ** 2;
    if (between > bestVariance) {
      bestVariance = between;
      best = threshold;
    }
  }
  return best;
}

/** 生成墨迹掩码：1 = 墨迹（暗），0 = 背景。默认 Otsu 阈值。 */
export function buildInkMask(image: GrayImage, threshold?: number): Uint8Array {
  const limit = typeof threshold === 'number' ? threshold : otsuThreshold(image);
  const mask = new Uint8Array(image.data.length);
  for (let index = 0; index < image.data.length; index += 1) {
    mask[index] = image.data[index] <= limit ? 1 : 0;
  }
  return mask;
}

export function inkRatio(mask: Uint8Array): number {
  if (!mask.length) return 0;
  let count = 0;
  for (let index = 0; index < mask.length; index += 1) count += mask[index] ? 1 : 0;
  return count / mask.length;
}

export function rowProjection(mask: Uint8Array, width: number, height: number): Uint32Array {
  const rows = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    let count = 0;
    const offset = y * width;
    for (let x = 0; x < width; x += 1) count += mask[offset + x] ? 1 : 0;
    rows[y] = count;
  }
  return rows;
}

export function columnProjection(mask: Uint8Array, width: number, height: number): Uint32Array {
  const columns = new Uint32Array(width);
  for (let y = 0; y < height; y += 1) {
    const offset = y * width;
    for (let x = 0; x < width; x += 1) if (mask[offset + x]) columns[x] += 1;
  }
  return columns;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * 文本行带检测：按行投影找连续有墨迹的横带。
 * 正常横排页面会得到数量较多、行高一致、间距规律的带；
 * 文字被旋转 90° 后，横带会变成 1~2 个大块（或完全无规律），分数显著下降。
 */
export function textBands(mask: Uint8Array, width: number, height: number): TextBandResult {
  const rows = rowProjection(mask, width, height);
  let peak = 0;
  for (let y = 0; y < height; y += 1) peak = Math.max(peak, rows[y]);
  if (peak === 0) return { bands: [], lineHeight: 0, count: 0, regularity: 0, score: 0 };
  const threshold = Math.max(1, peak * 0.04, width * 0.002);
  const active: boolean[] = [];
  for (let y = 0; y < height; y += 1) active.push(rows[y] >= threshold);
  // 合并极短的空隙（< 0.4% 高度），避免同一行文字被拆成多带
  const minGap = Math.max(1, Math.round(height * 0.004));
  for (let y = 1; y < height; y += 1) {
    if (!active[y]) {
      let end = y;
      while (end < height && !active[end]) end += 1;
      if (end - y <= minGap && y > 0 && end < height) {
        for (let fill = y; fill < end; fill += 1) active[fill] = true;
      }
      y = end - 1;
    }
  }
  const bands: TextBand[] = [];
  let start = -1;
  let ink = 0;
  for (let y = 0; y < height; y += 1) {
    if (active[y]) {
      if (start < 0) start = y;
      ink += rows[y];
    } else if (start >= 0) {
      bands.push({ start, end: y, ink });
      start = -1;
      ink = 0;
    }
  }
  if (start >= 0) bands.push({ start, end: height, ink });
  const heights = bands.map((band) => band.end - band.start).filter((value) => value > 0);
  const lineHeight = median(heights);
  const gaps: number[] = [];
  for (let index = 1; index < bands.length; index += 1) {
    gaps.push(bands[index].start - bands[index - 1].end);
  }
  const meanGap = gaps.length ? gaps.reduce((sum, value) => sum + value, 0) / gaps.length : 0;
  let regularity = 0;
  if (gaps.length && meanGap > 0.2) {
    let variance = 0;
    for (const gap of gaps) variance += (gap - meanGap) ** 2;
    variance /= gaps.length;
    regularity = Math.max(0, Math.min(1, 1 - Math.sqrt(variance) / meanGap));
  }
  const count = bands.length;
  // 行带数量打分：太少（旋转 90° 后只有几个大块）或太多（噪点/公式密集）都扣分。
  const countScore = count <= 0 ? 0 : Math.min(1, count / 18) * (count > 28 ? 28 / count : 1);
  const heightScore = lineHeight > 0 ? Math.min(1, lineHeight / Math.max(2, height * 0.012)) : 0;
  const score = countScore * (0.45 + 0.4 * regularity + 0.15 * heightScore);
  return { bands, lineHeight, count, regularity, score };
}

/**
 * 边缘方向：文字横排时，水平方向的笔画边缘（灰度在 y 方向变化大）占主导。
 * 返回 horizontalRatio = |gy| / (|gx| + |gy|)，横向文字通常 > 0.55。
 */
export function edgeDirectionScore(image: GrayImage): EdgeDirectionResult {
  const width = image.width;
  const height = image.height;
  const data = image.data;
  if (width < 3 || height < 3) return { horizontalRatio: 0.5, gradientEnergy: 0, sampleCount: 0 };
  let sumGx = 0;
  let sumGy = 0;
  let samples = 0;
  let energy = 0;
  // 步长自适应，控制计算量
  const step = Math.max(1, Math.floor(Math.max(width, height) / 220));
  for (let y = step; y < height - step; y += step) {
    for (let x = step; x < width - step; x += step) {
      const left = data[y * width + x - step];
      const right = data[y * width + x + step];
      const top = data[(y - step) * width + x];
      const bottom = data[(y + step) * width + x];
      const gx = Math.abs(right - left);
      const gy = Math.abs(bottom - top);
      const magnitude = gx + gy;
      if (magnitude < 18) continue;
      sumGx += gx;
      sumGy += gy;
      energy += magnitude;
      samples += 1;
    }
  }
  if (!samples) return { horizontalRatio: 0.5, gradientEnergy: 0, sampleCount: 0 };
  return {
    horizontalRatio: sumGy / Math.max(1, sumGx + sumGy),
    gradientEnergy: energy / samples,
    sampleCount: samples,
  };
}

/** 墨迹 bbox（归一化），没有墨迹返回 null。 */
export function inkBBox(mask: Uint8Array, width: number, height: number): [number, number, number, number] | null {
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    const offset = y * width;
    for (let x = 0; x < width; x += 1) {
      if (mask[offset + x]) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  if (right < left || bottom < top) return null;
  return [
    Number((left / width).toFixed(4)),
    Number((top / height).toFixed(4)),
    Number(((right - left + 1) / width).toFixed(4)),
    Number(((bottom - top + 1) / height).toFixed(4)),
  ];
}

/**
 * 判断页面是否几乎空白：墨迹比例低且灰度方差小。
 * 用于截图校验第一条硬规则（空白图不能当作有效原题截图）。
 */
export function isNearlyBlank(image: GrayImage): { blank: boolean; ink: number; std: number } {
  if (image.width < 8 || image.height < 8) return { blank: true, ink: 0, std: 0 };
  const stats = grayStats(image);
  const mask = buildInkMask(image, Math.max(30, Math.min(240, stats.mean - Math.max(8, stats.std * 0.35))));
  const ink = inkRatio(mask);
  return { blank: ink < 0.0025 && stats.std < 12, ink, std: stats.std };
}

/**
 * 分栏检测：在竖直投影上找中间的低墨迹“沟”（gutter）。
 * 只有当两侧都有足够墨迹、沟足够窄而明显时才返回两栏；否则返回空数组。
 */
export function detectColumns(mask: Uint8Array, width: number, height: number): ColumnRange[] {
  if (width < 40) return [];
  const columns = columnProjection(mask, width, height);
  const totalInk = columns.reduce((sum, value) => sum + value, 0);
  if (!totalInk) return [];
  const mean = totalInk / width;
  // 只在中部 20%~80% 找沟
  const start = Math.floor(width * 0.2);
  const end = Math.floor(width * 0.8);
  const maxValley = Math.max(0.5, mean * 0.18);
  let bestStart = -1;
  let bestEnd = -1;
  let currentStart = -1;
  for (let x = start; x < end; x += 1) {
    if (columns[x] <= maxValley) {
      if (currentStart < 0) currentStart = x;
    } else if (currentStart >= 0) {
      if (x - currentStart > bestEnd - bestStart) {
        bestStart = currentStart;
        bestEnd = x;
      }
      currentStart = -1;
    }
  }
  if (currentStart >= 0 && end - currentStart > bestEnd - bestStart) {
    bestStart = currentStart;
    bestEnd = end;
  }
  if (bestStart < 0) return [];
  const gutterWidth = bestEnd - bestStart;
  if (gutterWidth < Math.max(4, width * 0.015) || gutterWidth > width * 0.22) return [];
  const leftInk = columns.slice(0, bestStart).reduce((sum, value) => sum + value, 0);
  const rightInk = columns.slice(bestEnd).reduce((sum, value) => sum + value, 0);
  if (leftInk < totalInk * 0.2 || rightInk < totalInk * 0.2) return [];
  return [
    { left: 0, right: bestStart, ink: leftInk },
    { left: bestEnd, right: width, ink: rightInk },
  ];
}

/**
 * 计算题目矩形四条边的“贴边墨迹”比例：如果某条边上墨迹密度很高，
 * 很可能把文字/公式裁断了。返回相对整图墨迹密度的比值（1 左右正常）。
 */
export function borderInkDensity(
  mask: Uint8Array,
  width: number,
  height: number,
  rect: [number, number, number, number],
  bandRatio = 0.035,
): BorderInkResult {
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const [rawX, rawY, rawW, rawH] = rect;
  const x = clamp(rawX);
  const y = clamp(rawY);
  const w = Math.max(0.01, Math.min(1 - x, rawW));
  const h = Math.max(0.01, Math.min(1 - y, rawH));
  const left = Math.floor(x * width);
  const top = Math.floor(y * height);
  const right = Math.min(width, Math.ceil((x + w) * width));
  const bottom = Math.min(height, Math.ceil((y + h) * height));
  if (right <= left || bottom <= top) {
    return { top: 0, bottom: 0, left: 0, right: 0, max: 0 };
  }
  const bandY = Math.max(1, Math.round((bottom - top) * bandRatio));
  const bandX = Math.max(1, Math.round((right - left) * bandRatio));
  const count = (x0: number, y0: number, x1: number, y1: number): { ink: number; total: number } => {
    let ink = 0;
    let total = 0;
    for (let py = y0; py < y1; py += 1) {
      const offset = py * width;
      for (let px = x0; px < x1; px += 1) {
        total += 1;
        if (mask[offset + px]) ink += 1;
      }
    }
    return { ink, total };
  };
  const overall = count(left, top, right, bottom);
  const overallRatio = overall.total ? overall.ink / overall.total : 0;
  const ratio = (value: { ink: number; total: number }): number => {
    const density = value.total ? value.ink / value.total : 0;
    return overallRatio > 0.0001 ? Math.min(9, density / overallRatio) : 0;
  };
  const topBand = ratio(count(left, top, right, Math.min(bottom, top + bandY)));
  const bottomBand = ratio(count(left, Math.max(top, bottom - bandY), right, bottom));
  const leftBand = ratio(count(left, top, Math.min(right, left + bandX), bottom));
  const rightBand = ratio(count(Math.max(left, right - bandX), top, right, bottom));
  return {
    top: Number(topBand.toFixed(3)),
    bottom: Number(bottomBand.toFixed(3)),
    left: Number(leftBand.toFixed(3)),
    right: Number(rightBand.toFixed(3)),
    max: Number(Math.max(topBand, bottomBand, leftBand, rightBand).toFixed(3)),
  };
}

/**
 * 把裁切框向上/向下吸附到最近的空白行，避免把一行的上下沿裁掉一半。
 * 只在原框附近 ±maxShift 内寻找空白行；找不到就返回原框。
 */
export function snapRectToTextGaps(
  mask: Uint8Array,
  width: number,
  height: number,
  rect: [number, number, number, number],
  maxShiftRatio = 0.035,
): [number, number, number, number] {
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const [rawX, rawY, rawW, rawH] = rect;
  const x = clamp(rawX);
  const y = clamp(rawY);
  const w = Math.max(0.02, Math.min(1 - x, rawW));
  const h = Math.max(0.02, Math.min(1 - y, rawH));
  const rows = rowProjection(mask, width, height);
  const isBlankRow = (row: number): boolean => {
    if (row <= 0 || row >= height - 1) return true;
    return rows[row] <= Math.max(1, width * 0.004);
  };
  const top = Math.floor(y * height);
  const bottom = Math.min(height - 1, Math.ceil((y + h) * height));
  const maxShift = Math.max(2, Math.round(height * maxShiftRatio));
  let newTop = top;
  for (let shift = 0; shift <= maxShift; shift += 1) {
    if (isBlankRow(top - shift)) {
      newTop = Math.max(0, top - shift);
      break;
    }
    if (isBlankRow(top + shift)) {
      newTop = Math.min(height - 1, top + shift);
      break;
    }
  }
  let newBottom = bottom;
  for (let shift = 0; shift <= maxShift; shift += 1) {
    if (isBlankRow(bottom + shift)) {
      newBottom = Math.min(height, bottom + shift);
      break;
    }
    if (isBlankRow(bottom - shift)) {
      newBottom = Math.max(1, bottom - shift);
      break;
    }
  }
  if (newBottom <= newTop) return [x, y, w, h];
  const snappedTop = newTop / height;
  const snappedHeight = Math.max(0.01, Math.min(1 - snappedTop, (newBottom - newTop) / height));
  return [
    Number(x.toFixed(6)),
    Number(snappedTop.toFixed(6)),
    Number(w.toFixed(6)),
    Number(snappedHeight.toFixed(6)),
  ];
}

/** 在 Rgba 图上画矩形（只画边框；thickness 像素）。 */
export function drawRectOnRgba(
  image: RgbaImage,
  rect: [number, number, number, number],
  color: [number, number, number],
  thickness = 6,
  fillAlpha = 0,
): void {
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const [rawX, rawY, rawW, rawH] = rect;
  const x = clamp(rawX);
  const y = clamp(rawY);
  const w = Math.max(0.005, Math.min(1 - x, rawW));
  const h = Math.max(0.005, Math.min(1 - y, rawH));
  const left = Math.round(x * image.width);
  const top = Math.round(y * image.height);
  const right = Math.min(image.width - 1, Math.round((x + w) * image.width));
  const bottom = Math.min(image.height - 1, Math.round((y + h) * image.height));
  const line = Math.max(2, Math.round(thickness));
  const put = (px: number, py: number, alpha: number): void => {
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) return;
    const base = (py * image.width + px) * 4;
    const blend = Math.max(0, Math.min(1, alpha));
    image.data[base] = Math.round(image.data[base] * (1 - blend) + color[0] * blend);
    image.data[base + 1] = Math.round(image.data[base + 1] * (1 - blend) + color[1] * blend);
    image.data[base + 2] = Math.round(image.data[base + 2] * (1 - blend) + color[2] * blend);
    image.data[base + 3] = 255;
  };
  if (fillAlpha > 0) {
    for (let py = top; py <= bottom; py += 1) {
      for (let px = left; px <= right; px += 1) put(px, py, fillAlpha);
    }
  }
  for (let py = top; py <= bottom; py += 1) {
    for (let offset = 0; offset < line; offset += 1) {
      put(left + offset, py, 1);
      put(right - offset, py, 1);
    }
  }
  for (let px = left; px <= right; px += 1) {
    for (let offset = 0; offset < line; offset += 1) {
      put(px, top + offset, 1);
      put(px, bottom - offset, 1);
    }
  }
}
