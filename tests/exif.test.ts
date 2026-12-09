/**
 * Track A · EXIF 方向解析测试
 *
 * 覆盖：
 *  - 真实 fixture：8 种 EXIF Orientation（tag 1..8）的解析与顺时针换算；
 *  - 异常 fixture：没有方向 tag / 非法 tag(99) / 截断 JPEG（必须 null 且不抛错）；
 *  - 手工构造的小端/大端 TIFF、伪造/截断 APP1；
 *  - JPEG / PNG(eXIf) / WebP 头解析与方向元数据剥离（剥离后不再有方向、尺寸不变）；
 *  - 换算表纯函数边界（null / 0 / 99 / 字符串）。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from './helpers';
import { exifManifest, fixturePath, readFixtureBuffer } from './helpers';
import {
  describeExifOrientation,
  exifOrientationToRotation,
  normalizeExifOrientation,
  parseImageHeader,
  parseTiffOrientation,
  readExifOrientation,
  readExifOrientationFromFile,
  readImageHeaderFromFile,
  stripImageOrientationMetadata,
} from '../electron/lib/exif';

/* ------------------------------------------------------------------ */
/* 手工构造字节数据（不依赖任何图片库）                                 */
/* ------------------------------------------------------------------ */

/** 构造 TIFF 头 + 单个 Orientation entry（26 字节，小端/大端）。 */
function makeTiff(orientation: number, littleEndian = true): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write(littleEndian ? 'II' : 'MM', 0, 'ascii');
  if (littleEndian) {
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8); // entry count
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12); // SHORT
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18);
    tiff.writeUInt32LE(0, 22);
  } else {
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
    tiff.writeUInt32BE(0, 22);
  }
  return tiff;
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

/** 构造一张结构完整（SOI + APP1 + SOF0 + SOS + EOI）的最小 JPEG 字节流。 */
function makeJpeg(tiff: Buffer | null): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = jpegSegment(0xe0, Buffer.from('JFIF\0\x01\x02\0\0\x01\0\x01\0\0', 'binary'));
  const app1 = tiff ? jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff])) : Buffer.alloc(0);
  const sofPayload = Buffer.from([
    0x08, // precision
    0x01,
    0x0e, // height 270
    0x01,
    0x68, // width 360
    0x03, // components
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
  ]);
  const sof = jpegSegment(0xc0, sofPayload);
  const sos = jpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]));
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, app1, sof, sos, eoi]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); // 解析器不校验 CRC
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** 构造一张最小可变 PNG（IHDR + 可选 eXIf + IEND）。 */
function makePng(tiff: Buffer | null): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(360, 0);
  ihdr.writeUInt32BE(270, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const parts = [signature, pngChunk('IHDR', ihdr)];
  if (tiff) parts.push(pngChunk('eXIf', tiff));
  parts.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function makeWebp(tiff: Buffer | null): Buffer {
  const le32 = (value: number): Buffer => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value >>> 0, 0);
    return buffer;
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = tiff ? 0x08 : 0x00; // EXIF flag
  vp8x.writeUIntLE(359, 4, 3); // canvas width - 1
  vp8x.writeUIntLE(269, 7, 3); // canvas height - 1
  const chunks: Buffer[] = [Buffer.from('VP8X', 'ascii'), le32(10), vp8x];
  if (tiff) {
    const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
    chunks.push(Buffer.from('EXIF', 'ascii'), le32(exifPayload.length), exifPayload);
    if (exifPayload.length % 2) chunks.push(Buffer.alloc(1));
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, body]);
}

/* ------------------------------------------------------------------ */
/* 测试主体                                                             */
/* ------------------------------------------------------------------ */

export default async function run(t: TestContext): Promise<void> {
  /* ================================================================ */
  t.section('EXIF fixture：tag 1..8 解析与顺时针换算');
  const manifest = exifManifest();
  t.ok(Array.isArray(manifest.entries) && manifest.entries.length === 8, 'fixture 应包含 8 种 EXIF Orientation');
  for (const entry of manifest.entries) {
    const file = fixturePath(entry.file);
    t.ok(fs.existsSync(file), `fixture 存在：${entry.file}`);
    t.eq(readExifOrientationFromFile(file), entry.exifOrientation, `${entry.file} EXIF tag`);
    t.eq(
      exifOrientationToRotation(entry.exifOrientation),
      entry.displayRotationClockwise,
      `${entry.file} 顺时针换算（忽略镜像）`,
    );
    const header = readImageHeaderFromFile(file);
    t.eq(header.format, 'jpeg', `${entry.file} 识别为 JPEG`);
    t.eq([header.width, header.height], [entry.width, entry.height], `${entry.file} 存储像素尺寸`);
    t.eq(header.orientation, entry.exifOrientation, `${entry.file} 文件头解析方向`);
  }

  /* ================================================================ */
  t.section('EXIF fixture：异常数据必须返回 null 且不抛错');
  const extras = (manifest.extras ?? []) as Array<{ file: string; description?: string }>;
  const extraExpect: Record<string, number | null> = {
    'exif/exif-no-orientation.jpg': null,
    'exif/exif-invalid-tag.jpg': null,
    'exif/exif-truncated.jpg': null,
  };
  for (const extra of extras) {
    const file = fixturePath(extra.file);
    t.ok(fs.existsSync(file), `异常 fixture 存在：${extra.file}`);
    let parsed: number | null = -999;
    let threw = false;
    try {
      parsed = readExifOrientationFromFile(file);
    } catch {
      threw = true;
    }
    t.ok(!threw, `${extra.file} 解析不应抛错`);
    t.eq(parsed, extraExpect[extra.file] ?? null, `${extra.file} 方向应为 null`);
  }
  // 截断文件的整文件校验：方向不可信
  const truncatedRaw = readFixtureBuffer('exif/exif-truncated.jpg');
  t.eq(readExifOrientation(truncatedRaw, { wholeFile: true }), null, '截断 JPEG wholeFile 解析方向为 null');
  let handleError = false;
  try {
    readExifOrientation(readFixtureBuffer('exif/exif-orientation-06.jpg').subarray(0, 30), { wholeFile: true });
  } catch {
    handleError = true;
  }
  t.ok(!handleError, '截断字节解析不抛错');

  /* ================================================================ */
  t.section('EXIF：方向元数据剥离（JPEG）');
  for (const entry of manifest.entries) {
    const raw = readFixtureBuffer(entry.file);
    const stripped = stripImageOrientationMetadata(raw);
    t.ok(stripped !== null, `${entry.file} 应能被剥离 EXIF 段`);
    if (!stripped) continue;
    t.eq(readExifOrientation(stripped, { wholeFile: true }), null, `${entry.file} 剥离后无方向`);
    const header = parseImageHeader(stripped, { wholeFile: true });
    t.eq([header.width, header.height], [entry.width, entry.height], `${entry.file} 剥离后尺寸不变`);
    t.ok(stripped.length < raw.length + 1, `${entry.file} 剥离后字节数不增加`);
    t.eq(stripped[0], 0xff, `${entry.file} 剥离后仍是 JPEG SOI`);
    t.eq(stripped[1], 0xd8, `${entry.file} 剥离后仍是 JPEG SOI`);
    t.eq([stripped[stripped.length - 2], stripped[stripped.length - 1]], [0xff, 0xd9], `${entry.file} 剥离后仍以 EOI 结束`);
  }
  // 没有 EXIF 的 JPEG 不需要剥离
  t.eq(stripImageOrientationMetadata(readFixtureBuffer('exif/exif-no-orientation.jpg')), null, '无 EXIF 的 JPEG 不剥离');

  /* ================================================================ */
  t.section('EXIF：手工 TIFF 小端/大端');
  for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8]) {
    for (const littleEndian of [true, false]) {
      const tiff = makeTiff(orientation, littleEndian);
      t.eq(parseTiffOrientation(tiff), orientation, `TIFF ${littleEndian ? 'II' : 'MM'} orientation=${orientation}`);
      const jpeg = makeJpeg(tiff);
      const header = parseImageHeader(jpeg, { wholeFile: true });
      t.eq(header.orientation, orientation, `JPEG ${littleEndian ? 'II' : 'MM'} orientation=${orientation}`);
      t.eq([header.width, header.height], [360, 270], `JPEG ${littleEndian ? 'II' : 'MM'} 尺寸`);
      t.eq(exifOrientationToRotation(header.orientation), exifOrientationToRotation(orientation), '手工 JPEG 换算一致');
    }
  }

  /* ================================================================ */
  t.section('EXIF：伪造/截断 APP1 返回 null');
  t.eq(parseTiffOrientation(Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00])), null, '空 IFD 返回 null');
  t.eq(parseTiffOrientation(Buffer.from([0x49, 0x49, 0x2a, 0x00, 0xff, 0xff, 0xff, 0x7f])), null, 'IFD 越界返回 null');
  t.eq(parseTiffOrientation(Buffer.from('not-a-tiff', 'ascii')), null, '非 TIFF 数据返回 null');
  t.eq(parseTiffOrientation(null), null, 'null 输入返回 null');
  t.eq(parseTiffOrientation(makeTiff(9)), null, '非法 tag=9 返回 null');
  t.eq(parseTiffOrientation(makeTiff(0)), null, '非法 tag=0 返回 null');
  // 伪造 APP1 长度（比实际大很多）
  const forged = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00]),
    makeTiff(6),
    Buffer.from([0xff, 0xd9]),
  ]);
  t.eq(readExifOrientation(forged), null, '伪造 APP1 长度返回 null');
  // 截断在 APP1 内部
  for (const cut of [4, 8, 12, 20, 30]) {
    t.eq(readExifOrientation(makeJpeg(makeTiff(6)).subarray(0, cut)), null, `APP1 内部截断(${cut}B)返回 null`);
  }
  // 只有 SOI + APP1，没有 SOS/EOI：整文件校验应拒绝
  const app1Only = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'binary'), makeTiff(6)])),
  ]);
  t.eq(readExifOrientation(app1Only, { wholeFile: true }), null, '缺少 SOS/EOI 的伪完整文件返回 null');

  /* ================================================================ */
  t.section('EXIF：换算表纯函数边界');
  const expectedRotation: Record<number, number> = { 1: 0, 2: 0, 3: 180, 4: 180, 5: 90, 6: 90, 7: 270, 8: 270 };
  for (const [tag, rotation] of Object.entries(expectedRotation)) {
    t.eq(exifOrientationToRotation(Number(tag)), rotation, `tag ${tag} → ${rotation}°`);
  }
  t.eq(exifOrientationToRotation(null), 0, 'null → 0°');
  t.eq(exifOrientationToRotation(undefined), 0, 'undefined → 0°');
  t.eq(exifOrientationToRotation(0), 0, '0 → 0°');
  t.eq(exifOrientationToRotation(99), 0, '99 → 0°');
  t.eq(normalizeExifOrientation('6'), 6, '字符串 "6" → 6');
  t.eq(normalizeExifOrientation(6.7), null, '小数 → null');
  t.eq(normalizeExifOrientation(0), null, '0 → null');
  t.contains(describeExifOrientation(6), '90', 'tag6 描述包含 90');
  t.contains(describeExifOrientation(null), '无', 'null 描述为无 EXIF 方向');

  /* ================================================================ */
  t.section('EXIF：PNG eXIf');
  for (const orientation of [1, 3, 6, 8]) {
    const png = makePng(makeTiff(orientation));
    const header = parseImageHeader(png, { wholeFile: true });
    t.eq(header.format, 'png', 'PNG 识别');
    t.eq(header.orientation, orientation, `PNG eXIf orientation=${orientation}`);
    t.eq([header.width, header.height], [360, 270], 'PNG IHDR 尺寸');
    t.eq(exifOrientationToRotation(header.orientation), expectedRotation[orientation], 'PNG 换算');
    const stripped = stripImageOrientationMetadata(png);
    t.ok(stripped !== null, 'PNG eXIf 可剥离');
    if (stripped) {
      t.eq(readExifOrientation(stripped, { wholeFile: true }), null, 'PNG 剥离后无方向');
      const after = parseImageHeader(stripped, { wholeFile: true });
      t.eq([after.width, after.height], [360, 270], 'PNG 剥离后尺寸不变');
    }
  }
  t.eq(parseImageHeader(makePng(null), { wholeFile: true }).orientation, null, 'PNG 无 eXIf 返回 null');
  // 截断 PNG（缺 IEND）
  const truncatedPng = makePng(makeTiff(6)).subarray(0, makePng(makeTiff(6)).length - 12);
  t.eq(readExifOrientation(truncatedPng, { wholeFile: true }), null, '截断 PNG 方向为 null');

  /* ================================================================ */
  t.section('EXIF：WebP EXIF');
  {
    const webp = makeWebp(makeTiff(8));
    const header = parseImageHeader(webp, { wholeFile: true });
    t.eq(header.format, 'webp', 'WebP 识别');
    t.eq(header.orientation, 8, 'WebP EXIF 解析');
    t.eq([header.width, header.height], [360, 270], 'WebP VP8X 尺寸');
    const stripped = stripImageOrientationMetadata(webp);
    t.ok(stripped !== null, 'WebP EXIF 可剥离');
    if (stripped) {
      t.eq(readExifOrientation(stripped, { wholeFile: true }), null, 'WebP 剥离后无方向');
      t.eq(stripped.length, 12 + 8 + 10, 'WebP 剥离后只剩 VP8X');
    }
    t.eq(parseImageHeader(makeWebp(null), { wholeFile: true }).orientation, null, 'WebP 无 EXIF 返回 null');
  }

  /* ================================================================ */
  t.section('EXIF：非图片数据安全返回');
  t.eq(readExifOrientationFromFile(path.join(process.cwd(), 'not-exists-file.jpg')), null, '文件不存在返回 null');
  t.eq(readImageHeaderFromFile(path.join(process.cwd(), 'not-exists-file.jpg')).format, 'unknown', '文件不存在格式 unknown');
  t.eq(parseImageHeader(Buffer.alloc(0)), { format: 'unknown', width: null, height: null, orientation: null }, '空 buffer');
  t.eq(parseImageHeader(Buffer.from('hello world hello world')), { format: 'unknown', width: null, height: null, orientation: null }, '随机文本 buffer');
  t.eq(
    parseImageHeader(new Uint8Array([0xff, 0xd8, 0xff])),
    { format: 'jpeg', width: null, height: null, orientation: null },
    '过短 JPEG 头仍识别格式但无元数据',
  );
}
