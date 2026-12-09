/**
 * ATLAS v1.4 · EXIF / 图片头解析（纯函数，不依赖 Electron）
 *
 * 职责：
 *  1. 从 JPEG APP1(Exif) / PNG eXIf / WebP EXIF 里读取 Orientation(0x0112)；
 *  2. 顺便读取文件内部（未按方向交换）的像素宽高，用于校验解码器是否已经
 *     自动应用了 EXIF 方向；
 *  3. 把 EXIF Orientation(1~8) 换算成「顺时针旋转多少度视觉为正」；
 *  4. 剥离图片里的方向元数据（只做字节级搬运，不重新编码），保证
 *     `nativeImage` 解码出来的像素永远是「存储像素」，方向完全由我们控制，
 *     避免不同 Electron/Chromium 版本对 EXIF 自动转正行为不一致导致二次旋转。
 *
 * 约定：
 *  - 输入允许任意截断/伪造数据；任何异常一律返回 null，绝不抛错；
 *  - 纯字节解析，不解码像素、不联网。
 */

import fs from 'node:fs';
import type { RotationAngle } from '../../shared/types';

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'unknown';

export interface ImageHeaderInfo {
  format: ImageFormat;
  /** 文件内存储的像素宽度（EXIF 90/270 时与显示尺寸相反）。 */
  width: number | null;
  /** 文件内存储的像素高度。 */
  height: number | null;
  /** EXIF Orientation 1~8；没有/非法/数据损坏时为 null。 */
  orientation: number | null;
}

export interface ParseImageHeaderOptions {
  /**
   * 传入的字节是否就是完整文件（而不是只读了前 1MB 的文件头）。
   * 为 true 时会校验 JPEG 有 SOS/EOI、PNG 有 IEND、WebP RIFF 长度一致；
   * 截断文件的方向信息一律视为不可信（返回 null）。
   */
  wholeFile?: boolean;
}

interface InternalHeader {
  info: ImageHeaderInfo;
  /** JPEG 是否走到 SOS/EOI；PNG 是否走到 IEND；WebP RIFF 长度是否完整。 */
  complete: boolean;
}

/** 读取文件头时最多读多少字节（APP1 Exif 正常都在文件最前面）。 */
export const HEAD_READ_BYTES = 1024 * 1024;

/** TIFF 里 Orientation 标签号。 */
const TAG_ORIENTATION = 0x0112;
const TAG_IMAGE_WIDTH = 0x0100;
const TAG_IMAGE_LENGTH = 0x0101;

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"

function asUint8(input: Uint8Array | ArrayBuffer | null | undefined): Uint8Array | null {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer && input.byteLength > 0) return new Uint8Array(input);
  return null;
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

function hasExifPrefix(bytes: Uint8Array, offset: number): boolean {
  if (offset + EXIF_HEADER.length > bytes.length) return false;
  return EXIF_HEADER.every((value, index) => bytes[offset + index] === value);
}

/** 把任意值归一化成 1~8 的 EXIF Orientation，其它一律 null。 */
export function normalizeExifOrientation(value: unknown): number | null {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 8) return null;
  return numeric;
}

/**
 * 解析一段 TIFF 数据（EXIF APP1 去掉 "Exif\0\0" 之后 / PNG eXIf 块内容）。
 * 返回 Orientation；任何越界、非法类型、损坏都返回 null。
 */
export function parseTiffOrientation(
  input: Uint8Array | ArrayBuffer | null | undefined,
  start = 0,
  limit = -1,
): number | null {
  const bytes = asUint8(input);
  if (!bytes) return null;
  const end = limit >= 0 ? Math.min(limit, bytes.length) : bytes.length;
  try {
    if (start < 0 || start + 8 > end) return null;
    const order = bytes[start];
    let littleEndian: boolean;
    if (order === 0x49 && bytes[start + 1] === 0x49) littleEndian = true;
    else if (order === 0x4d && bytes[start + 1] === 0x4d) littleEndian = false;
    else return null;

    const readU16 = (offset: number): number => {
      if (offset < 0 || offset + 2 > end) throw new RangeError('readU16');
      return littleEndian
        ? bytes[offset] | (bytes[offset + 1] << 8)
        : (bytes[offset] << 8) | bytes[offset + 1];
    };
    const readU32 = (offset: number): number => {
      if (offset < 0 || offset + 4 > end) throw new RangeError('readU32');
      return littleEndian
        ? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
        : ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    };

    if (readU16(start + 2) !== 0x2a) return null;
    const ifdRelative = readU32(start + 4);
    const ifd = start + ifdRelative;
    if (ifdRelative < 8 || ifd + 2 > end) return null;
    const entryCount = readU16(ifd);
    // 正常 IFD 只有几十个 entry；异常大的数字直接视为损坏，避免遍历无穷。
    if (entryCount === 0 || entryCount > 512) return null;
    const entriesStart = ifd + 2;
    if (entriesStart + entryCount * 12 > end) return null;

    for (let index = 0; index < entryCount; index += 1) {
      const entry = entriesStart + index * 12;
      const tag = readU16(entry);
      if (tag !== TAG_ORIENTATION && tag !== TAG_IMAGE_WIDTH && tag !== TAG_IMAGE_LENGTH) continue;
      const type = readU16(entry + 2);
      const count = readU32(entry + 4);
      if (count < 1) continue;
      const valueOffset = entry + 8;
      let value: number | null = null;
      if (type === 3 /* SHORT */) value = readU16(valueOffset);
      else if (type === 4 /* LONG */) value = readU32(valueOffset);
      if (tag !== TAG_ORIENTATION) continue;
      return normalizeExifOrientation(value);
    }
    return null;
  } catch {
    return null;
  }
}

/** 解析 TIFF 的 ImageWidth/ImageLength（部分图片在 IFD0 里也带）。 */
function parseTiffSize(
  bytes: Uint8Array,
  start: number,
  end: number,
): { width: number | null; height: number | null } {
  const result: { width: number | null; height: number | null } = { width: null, height: null };
  try {
    if (start + 8 > end) return result;
    const littleEndian = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
    if (!littleEndian && !(bytes[start] === 0x4d && bytes[start + 1] === 0x4d)) return result;
    const readU16 = (offset: number): number => {
      if (offset < 0 || offset + 2 > end) throw new RangeError('u16');
      return littleEndian ? bytes[offset] | (bytes[offset + 1] << 8) : (bytes[offset] << 8) | bytes[offset + 1];
    };
    const readU32 = (offset: number): number => {
      if (offset < 0 || offset + 4 > end) throw new RangeError('u32');
      return littleEndian
        ? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
        : ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    };
    if (readU16(start + 2) !== 0x2a) return result;
    const ifd = start + readU32(start + 4);
    if (ifd + 2 > end) return result;
    const count = readU16(ifd);
    if (count === 0 || count > 512) return result;
    for (let index = 0; index < count; index += 1) {
      const entry = ifd + 2 + index * 12;
      if (entry + 12 > end) break;
      const tag = readU16(entry);
      if (tag !== TAG_IMAGE_WIDTH && tag !== TAG_IMAGE_LENGTH) continue;
      const type = readU16(entry + 2);
      const value = type === 3 ? readU16(entry + 8) : type === 4 ? readU32(entry + 8) : null;
      if (value === null || value <= 0) continue;
      if (tag === TAG_IMAGE_WIDTH) result.width = value;
      else result.height = value;
    }
  } catch {
    /* 忽略损坏的 TIFF 尺寸 */
  }
  return result;
}

function parseJpegHeader(bytes: Uint8Array): InternalHeader {
  const info: ImageHeaderInfo = { format: 'jpeg', width: null, height: null, orientation: null };
  if (!isJpeg(bytes)) return { info: { ...info, format: 'unknown' }, complete: false };
  let complete = false;
  let offset = 2;
  let guard = 0;
  while (offset + 2 <= bytes.length && guard < 4096) {
    guard += 1;
    if (bytes[offset] !== 0xff) break;
    let marker = bytes[offset + 1];
    // 允许 0xFF 填充字节
    while (marker === 0xff) {
      offset += 1;
      if (offset + 1 >= bytes.length) return { info, complete };
      marker = bytes[offset + 1];
    }
    if (marker === 0xd8) {
      offset += 2;
      continue;
    }
    // 无长度的独立标记
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) {
      complete = true;
      return { info, complete }; // EOI
    }
    if (offset + 4 > bytes.length) return { info, complete };
    if (marker === 0xda) {
      complete = true;
      return { info, complete }; // SOS：图像头结束（完整 JPEG 至少有 SOS）
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return { info, complete };
    const payloadStart = offset + 4;
    const payloadEnd = offset + 2 + length;
    if (payloadEnd > bytes.length) return { info, complete };
    if (marker === 0xe1 && payloadEnd - payloadStart >= 8 && hasExifPrefix(bytes, payloadStart)) {
      if (info.orientation === null) {
        info.orientation = parseTiffOrientation(bytes, payloadStart + 6, payloadEnd);
      }
      const tiffSize = parseTiffSize(bytes, payloadStart + 6, payloadEnd);
      if (info.width === null && tiffSize.width) info.width = tiffSize.width;
      if (info.height === null && tiffSize.height) info.height = tiffSize.height;
    } else if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      // SOF0..SOF15（排除 DHT/JPG/DAC）：payload = precision(1) height(2) width(2)
      if (payloadEnd - payloadStart >= 5) {
        info.height = (bytes[payloadStart + 1] << 8) | bytes[payloadStart + 2];
        info.width = (bytes[payloadStart + 3] << 8) | bytes[payloadStart + 4];
      }
    }
    offset = payloadEnd;
  }
  return { info, complete };
}

function parsePngHeader(bytes: Uint8Array): InternalHeader {
  const info: ImageHeaderInfo = { format: 'png', width: null, height: null, orientation: null };
  if (!isPng(bytes)) return { info: { ...info, format: 'unknown' }, complete: false };
  let complete = false;
  let offset = 8;
  let guard = 0;
  while (offset + 8 <= bytes.length && guard < 4096) {
    guard += 1;
    const dataLength =
      ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    const chunkType = fourcc(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + dataLength;
    if (dataLength > 256 * 1024 * 1024) return { info, complete };
    if (dataEnd > bytes.length) return { info, complete };
    if (chunkType === 'IHDR' && dataLength >= 8) {
      info.width =
        ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) | (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
      info.height =
        ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) | (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
    } else if (chunkType === 'eXIf' && dataLength >= 8) {
      // PNG eXIf 块直接是 TIFF 数据（没有 "Exif\0\0" 前缀）
      const tiffStart = hasExifPrefix(bytes, dataStart) ? dataStart + 6 : dataStart;
      if (info.orientation === null) {
        info.orientation = parseTiffOrientation(bytes, tiffStart, dataEnd);
      }
      const tiffSize = parseTiffSize(bytes, tiffStart, dataEnd);
      if (tiffSize.width) info.width = tiffSize.width;
      if (tiffSize.height) info.height = tiffSize.height;
    } else if (chunkType === 'IEND') {
      complete = true;
      return { info, complete };
    }
    offset = dataEnd + 4; // 跳过 4 字节 CRC
  }
  return { info, complete };
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function parseWebpHeader(bytes: Uint8Array): InternalHeader {
  const info: ImageHeaderInfo = { format: 'webp', width: null, height: null, orientation: null };
  if (!isWebp(bytes)) return { info: { ...info, format: 'unknown' }, complete: false };
  const declaredSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
  let complete = declaredSize + 8 === bytes.length;
  let offset = 12;
  let guard = 0;
  while (offset + 8 <= bytes.length && guard < 1024) {
    guard += 1;
    const chunkType = fourcc(bytes, offset);
    const dataLength =
      bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
    const dataStart = offset + 8;
    const dataEnd = dataStart + dataLength;
    if (dataLength < 0 || dataEnd > bytes.length) return { info, complete: false };
    if (chunkType === 'EXIF') {
      const tiffStart = hasExifPrefix(bytes, dataStart) ? dataStart + 6 : dataStart;
      if (info.orientation === null) info.orientation = parseTiffOrientation(bytes, tiffStart, dataEnd);
    } else if (chunkType === 'VP8X' && dataLength >= 10) {
      info.width = readU24LE(bytes, dataStart + 4) + 1;
      info.height = readU24LE(bytes, dataStart + 7) + 1;
    } else if (chunkType === 'VP8 ' && dataLength >= 10) {
      const frameStart = dataStart + 3; // 3 字节帧头后再有 3 字节起始码
      if (bytes[frameStart] === 0x9d && bytes[frameStart + 1] === 0x01 && bytes[frameStart + 2] === 0x2a) {
        info.width = (bytes[frameStart + 3] | (bytes[frameStart + 4] << 8)) & 0x3fff;
        info.height = (bytes[frameStart + 5] | (bytes[frameStart + 6] << 8)) & 0x3fff;
      }
    } else if (chunkType === 'VP8L' && dataLength >= 5) {
      if (bytes[dataStart] === 0x2f) {
        const bits = bytes[dataStart + 1] | (bytes[dataStart + 2] << 8) | (bytes[dataStart + 3] << 16) | (bytes[dataStart + 4] << 24);
        info.width = (bits & 0x3fff) + 1;
        info.height = ((bits >>> 14) & 0x3fff) + 1;
      }
    }
    offset = dataEnd + (dataLength % 2); // RIFF 块 2 字节对齐
  }
  return { info, complete };
}

/**
 * 完整 JPEG 必须在熵编码数据之后有 EOI(FF D9)。截断文件的尾巴里不会有
 * FF D9（熵编码数据里的 0xFF 必须做字节填充成 FF 00，不会出现 FF D9），
 * 因此从后往前扫描即可判断文件是否完整。
 */
function jpegHasEoi(bytes: Uint8Array): boolean {
  for (let index = bytes.length - 2; index >= 0; index -= 1) {
    if (bytes[index] === 0xff && bytes[index + 1] === 0xd9) return true;
  }
  return false;
}

/**
 * 解析图片头（只读元数据，不解码像素）。支持 JPEG / PNG / WebP，其它返回 unknown。
 * 任何损坏数据都返回尽可能多的字段，绝不抛错。
 */
export function parseImageHeader(
  input: Uint8Array | ArrayBuffer | null | undefined,
  options: ParseImageHeaderOptions = {},
): ImageHeaderInfo {
  const bytes = asUint8(input);
  if (!bytes || bytes.length === 0) {
    return { format: 'unknown', width: null, height: null, orientation: null };
  }
  try {
    const parsed = isJpeg(bytes)
      ? parseJpegHeader(bytes)
      : isPng(bytes)
        ? parsePngHeader(bytes)
        : isWebp(bytes)
          ? parseWebpHeader(bytes)
          : null;
    if (parsed) {
      // 截断文件（没有 SOS/EOI、没有 IEND、RIFF 长度不符）的元数据不可信。
      if (options.wholeFile) {
        const truncated = !parsed.complete || (parsed.info.format === 'jpeg' && !jpegHasEoi(bytes));
        if (truncated) parsed.info.orientation = null;
      }
      return parsed.info;
    }
  } catch {
    /* 损坏数据：返回 unknown */
  }
  return { format: 'unknown', width: null, height: null, orientation: null };
}

/** 只解析 EXIF Orientation；不支持的格式/损坏数据返回 null。 */
export function readExifOrientation(
  input: Uint8Array | ArrayBuffer | null | undefined,
  options: ParseImageHeaderOptions = {},
): number | null {
  return parseImageHeader(input, options).orientation;
}

interface FileReadResult {
  bytes: Uint8Array;
  /** bytes 是否覆盖了整个文件。 */
  wholeFile: boolean;
}

function readFileHead(filePath: string, maxBytes = HEAD_READ_BYTES): FileReadResult | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return null;
    const length = Math.min(stat.size, Math.max(32, maxBytes));
    const buffer = Buffer.allocUnsafe(length);
    const fd = fs.openSync(filePath, 'r');
    try {
      const read = fs.readSync(fd, buffer, 0, length, 0);
      return { bytes: new Uint8Array(buffer.subarray(0, read)), wholeFile: read >= stat.size };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 从文件头解析 EXIF Orientation（读取上限 1MB，不解码像素）。 */
export function readExifOrientationFromFile(filePath: string): number | null {
  const head = readFileHead(filePath);
  return head ? readExifOrientation(head.bytes, { wholeFile: head.wholeFile }) : null;
}

/** 从文件头解析格式/尺寸/EXIF 方向。 */
export function readImageHeaderFromFile(filePath: string): ImageHeaderInfo {
  const head = readFileHead(filePath);
  if (!head) return { format: 'unknown', width: null, height: null, orientation: null };
  return parseImageHeader(head.bytes, { wholeFile: head.wholeFile });
}

/**
 * EXIF Orientation(1~8) → 让画面视觉转正所需的顺时针旋转角。
 *
 * 说明：2/4/5/7 含镜像语义，本应用只做旋转不做镜像（与主流图片查看器
 * “只旋转不翻转”的处理一致），因此忽略镜像后取旋转部分：
 *   1→0  2→0  3→180  4→180  5→90  6→90  7→270  8→270
 *
 * 依据：5 = 转置（= 顺时针 90° 后水平镜像），7 = 反转置（= 顺时针 270°
 * 后水平镜像）；忽略镜像即分别得到 90 / 270。测试用 fixture 的
 * displayRotationClockwise 与此一致。
 */
export function exifOrientationToRotation(orientation: number | null | undefined): RotationAngle {
  switch (normalizeExifOrientation(orientation)) {
    case 3:
    case 4:
      return 180;
    case 5:
    case 6:
      return 90;
    case 7:
    case 8:
      return 270;
    default:
      return 0;
  }
}

/** EXIF Orientation 的可读说明，用于日志/调试。 */
export function describeExifOrientation(orientation: number | null | undefined): string {
  const value = normalizeExifOrientation(orientation);
  if (value === null) return '无 EXIF 方向';
  const descriptions: Record<number, string> = {
    1: '正常（无需旋转）',
    2: '水平镜像（忽略镜像，无需旋转）',
    3: '旋转 180°',
    4: '垂直镜像（忽略镜像，旋转 180°）',
    5: '转置（顺时针 90° + 水平镜像，忽略镜像取 90°）',
    6: '顺时针 90°',
    7: '反转置（顺时针 270° + 水平镜像，忽略镜像取 270°）',
    8: '顺时针 270°',
  };
  return `${value}：${descriptions[value]}`;
}

/* ------------------------------------------------------------------ */
/* 方向元数据剥离（字节级，不重新编码）                                 */
/* ------------------------------------------------------------------ */

function concatChunks(chunks: Uint8Array[]): Buffer {
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/** 去掉 JPEG 里的 APP1/Exif 段；没有可去的段时返回 null。 */
function stripJpegExif(bytes: Uint8Array): Buffer | null {
  if (!isJpeg(bytes)) return null;
  const chunks: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let stripped = false;
  let guard = 0;
  while (offset + 2 <= bytes.length && guard < 4096) {
    guard += 1;
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xd8) {
      chunks.push(bytes.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(bytes.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }
    if (marker === 0xd9) {
      chunks.push(bytes.subarray(offset));
      break;
    }
    if (offset + 4 > bytes.length) return null;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    const segmentEnd = offset + 2 + length;
    if (segmentEnd > bytes.length) return null;
    if (marker === 0xe1 && length >= 8 && hasExifPrefix(bytes, offset + 4)) {
      stripped = true;
      offset = segmentEnd;
      continue;
    }
    chunks.push(bytes.subarray(offset, segmentEnd));
    if (marker === 0xda) {
      chunks.push(bytes.subarray(segmentEnd));
      break;
    }
    offset = segmentEnd;
  }
  return stripped ? concatChunks(chunks) : null;
}

/** 去掉 PNG 的 eXIf 块；没有时返回 null。 */
function stripPngExif(bytes: Uint8Array): Buffer | null {
  if (!isPng(bytes)) return null;
  const chunks: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;
  let stripped = false;
  let guard = 0;
  while (offset + 8 <= bytes.length && guard < 4096) {
    guard += 1;
    const dataLength =
      ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    const chunkType = fourcc(bytes, offset + 4);
    const chunkEnd = offset + 12 + dataLength;
    if (dataLength > 256 * 1024 * 1024 || chunkEnd > bytes.length) return null;
    if (chunkType === 'eXIf') {
      stripped = true;
    } else {
      chunks.push(bytes.subarray(offset, chunkEnd));
    }
    if (chunkType === 'IEND') break;
    offset = chunkEnd;
  }
  return stripped ? concatChunks(chunks) : null;
}

/** 去掉 WebP 的 EXIF 块并修正 RIFF 长度 / VP8X 标志；没有时返回 null。 */
function stripWebpExif(bytes: Uint8Array): Buffer | null {
  if (!isWebp(bytes)) return null;
  const chunks: Buffer[] = [];
  let offset = 12;
  let stripped = false;
  let guard = 0;
  while (offset + 8 <= bytes.length && guard < 1024) {
    guard += 1;
    const chunkType = fourcc(bytes, offset);
    const dataLength =
      bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
    if (dataLength < 0) return null;
    const dataEnd = offset + 8 + dataLength;
    if (dataEnd > bytes.length) return null;
    const chunk = Buffer.from(bytes.subarray(offset, dataEnd + (dataLength % 2)));
    if (chunkType === 'EXIF') {
      stripped = true;
    } else if (chunkType === 'VP8X' && dataLength >= 1) {
      chunk[8] &= ~0x08; // 清除 EXIF 标志位
      chunks.push(chunk);
    } else {
      chunks.push(chunk);
    }
    offset = dataEnd + (dataLength % 2);
  }
  if (!stripped) return null;
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, body]);
}

/**
 * 剥离图片的方向元数据（JPEG APP1/Exif、PNG eXIf、WebP EXIF）。
 *
 * 目的：让解码器无论如何都拿到「存储像素」，方向只由调用方按 EXIF 换算后旋转一次。
 * 不需要剥离（或格式不支持/数据损坏）时返回 null，调用方应退回正常读取路径。
 */
export function stripImageOrientationMetadata(input: Uint8Array | ArrayBuffer | null | undefined): Buffer | null {
  const bytes = asUint8(input);
  if (!bytes || bytes.length < 16) return null;
  try {
    if (isJpeg(bytes)) return stripJpegExif(bytes);
    if (isPng(bytes)) return stripPngExif(bytes);
    if (isWebp(bytes)) return stripWebpExif(bytes);
  } catch {
    /* 损坏数据：不剥离 */
  }
  return null;
}
