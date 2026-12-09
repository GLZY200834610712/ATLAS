/**
 * Track A · 方向检测与自动校正测试
 *
 * 覆盖：
 *  1. shared/coords 旋转 property（4×90° 还原、点变换、逆变换）；
 *  2. rotateBgraBuffer 像素旋转（90/180/270、4×90 还原）；
 *  3. orientation-core 在真实/合成灰度 fixture 上的 90/270 召回、0/180 模糊处理、
 *     横版保护、空白/噪声/低分辨率 needsVision，输出混淆矩阵；
 *  4. transposeNotebookCoordinates 全字段 180°/90° 正确性（题目 bbox/sourceBbox/
 *     markBBox/trace/screenshot/highlight/region/marking/scope）；
 *  5. applyOrientation：从原图重建、原图字节不变、旧数据自动归档、二次校正不叠加；
 *  6. ensureImageOrientation：高置信 90/270 不调用视觉模型、ambiguous180 视觉回退、
 *     低置信 confirm、force/skip、knownDelta(180)、usage 累加；
 *  7. rotateImageByUser / applyUpsideDownCorrection / rotationOf180Transform。
 *
 * 依赖注入：所有像素与文件操作使用内存实现（FakeImageOps）+ 真实临时目录中的
 * 占位文件，因此不依赖 Electron nativeImage，纯 Node 可运行。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from './helpers';
import {
  fixturePath,
  grayManifest,
  loadGrayFixture,
  makeTempDir,
  removeTempDir,
  sha256Buffer,
  type GrayFixtureEntry,
} from './helpers';
import type { ApiSettings, BBox, Notebook, RotationAngle, SourceImage } from '../shared/types';
import {
  addRotation,
  inverseRotateRect,
  rotatePoint,
  rotateRect,
  rotatedSize,
} from '../shared/coords';
import {
  analyzeOrientationCandidates,
  appendOrientationLog,
  candidateScoresFromScores,
  createOrientationRecord,
  currentAppliedRotation,
  detectLocalOrientation,
  rotateBgraBuffer,
  sanitizeRotation,
  transposeNotebookCoordinates,
} from '../electron/lib/orientation-core';
import type { GrayImage } from '../electron/lib/pagevision-core';
import { resizeGray, rotateGray } from '../electron/lib/pagevision-core';
import {
  applyOrientation,
  applyUpsideDownCorrection,
  ensureImageOrientation,
  orientationRecordForImport,
  readSourceExifOrientation,
  rotateImageByUser,
  rotateStoredImageTo,
  rotationOf180Transform,
  setOrientationSettingsProvider,
  type OrientationImageOps,
} from '../electron/lib/orientation';

/* ------------------------------------------------------------------ */
/* 测试工具                                                             */
/* ------------------------------------------------------------------ */

type Pixels = { width: number; height: number; data: Uint8Array };

interface FakeCall {
  kind: string;
  source: string;
  target: string;
  rotation?: number;
  maxSide?: number;
}

interface FakeBox {
  root: string;
  pixels: Map<string, Pixels>;
  calls: FakeCall[];
  ops: OrientationImageOps;
}

function makeFakeOps(root: string): FakeBox {
  const pixels = new Map<string, Pixels>();
  const calls: FakeCall[] = [];
  const writeMarker = (abs: string, content: string): void => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(content, 'utf8'));
  };
  const ops: OrientationImageOps = {
    readSize(abs) {
      const image = pixels.get(abs);
      return image ? { width: image.width, height: image.height } : null;
    },
    readGray(abs, maxSide) {
      const image = pixels.get(abs);
      return image ? resizeGray(image, maxSide) : null;
    },
    readModelImage(abs, maxSide) {
      const image = pixels.get(abs);
      if (!image) return null;
      const scaled = resizeGray(image, maxSide);
      return { base64: 'ZmFrZQ==', mime: 'image/jpeg', width: scaled.width, height: scaled.height };
    },
    rotateTo(source, target, rotation) {
      calls.push({ kind: 'rotateTo', source, target, rotation });
      const image = pixels.get(source);
      if (!image) return null;
      const rotated =
        rotation === 0
          ? { width: image.width, height: image.height, data: new Uint8Array(image.data) }
          : rotateGray(image, rotation);
      pixels.set(target, rotated);
      writeMarker(target, `ROTATED:${rotation}:${rotated.width}x${rotated.height}:FROM:${path.basename(source)}`);
      return { width: rotated.width, height: rotated.height };
    },
    resizeTo(source, target, maxSide) {
      calls.push({ kind: 'resizeTo', source, target, maxSide });
      const image = pixels.get(source);
      if (!image) return null;
      const scaled = resizeGray(image, maxSide);
      pixels.set(target, scaled);
      writeMarker(target, `THUMB:${scaled.width}x${scaled.height}`);
      return { width: scaled.width, height: scaled.height };
    },
    copy(source, target) {
      calls.push({ kind: 'copy', source, target });
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
      } catch {
        return false;
      }
      const image = pixels.get(source);
      if (image) pixels.set(target, { width: image.width, height: image.height, data: new Uint8Array(image.data) });
      return true;
    },
  };
  return { root, pixels, calls, ops };
}

/** 在临时数据根目录里放一张「文件存在 + 内存像素」的图片，返回绝对路径。 */
function putImage(box: FakeBox, relPath: string, pixels: Pixels, marker = 'IMG'): string {
  const abs = path.join(box.root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from(`${marker}:${relPath}:${pixels.width}x${pixels.height}`, 'utf8'));
  box.pixels.set(abs, { width: pixels.width, height: pixels.height, data: new Uint8Array(pixels.data) });
  return abs;
}

function makeSourceImage(overrides: Partial<SourceImage> & { id: string; relPath: string }): SourceImage {
  return {
    id: overrides.id,
    fileName: 'test.jpg',
    relPath: overrides.relPath,
    thumbRelPath: null,
    width: 100,
    height: 100,
    page: 1,
    status: 'pending',
    error: null,
    regions: [],
    markings: [],
    addedAt: 1,
    analyzedAt: null,
    ...overrides,
  };
}

function makeNotebook(overrides: Partial<Notebook> = {}): Notebook {
  return {
    id: 'nb-test',
    name: '方向测试',
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '',
    startPage: 1,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    accent: '#4f7cff',
    createdAt: 1,
    updatedAt: 1,
    status: 'ready',
    stats: { images: 0, analyzed: 0, pages: 0, questions: 0, highlights: 0, sections: 0, tokens: 0 },
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
    sourceImages: [],
    sections: [],
    questions: [],
    highlights: [],
    mindmap: null,
    mindmapAt: null,
    ...overrides,
  } as Notebook;
}

const grayFixtureData = grayManifest();

function grayFixture(pageId: string, rotation: number): { entry: GrayFixtureEntry; gray: GrayImage } {
  const entry = grayFixtureData.entries.find((item) => item.pageId === pageId && item.rotation === rotation);
  if (!entry) throw new Error(`gray fixture 不存在：${pageId} rotation=${rotation}`);
  const data = loadGrayFixture(entry);
  return { entry, gray: { width: entry.width, height: entry.height, data } };
}

/** 生成一张合成竖版文字页（左对齐行、页眉、居中页码），用于独立于 fixture 的鲁棒性验证。 */
function makeSyntheticTextPage(width = 260, height = 360): Pixels {
  const data = new Uint8Array(width * height).fill(248);
  const fill = (x0: number, y0: number, w: number, h: number, value: number): void => {
    for (let y = y0; y < y0 + h; y += 1) {
      if (y < 0 || y >= height) continue;
      for (let x = x0; x < x0 + w; x += 1) {
        if (x < 0 || x >= width) continue;
        data[y * width + x] = value;
      }
    }
  };
  fill(24, 22, 150, 10, 20); // 页眉
  let y = 52;
  for (let line = 0; line < 14; line += 1) {
    let x = 24 + (line % 4 === 0 ? 14 : 0); // 段首缩进
    const words = 4 + ((line * 7) % 5);
    for (let word = 0; word < words; word += 1) {
      const wordWidth = 8 + ((line * 13 + word * 7) % 14);
      fill(x, y, wordWidth, 7, 40);
      x += wordWidth + 4;
    }
    y += 18;
  }
  fill(Math.round(width / 2) - 9, height - 26, 18, 6, 70); // 页码
  return { width, height, data };
}

function bboxEquals(a: BBox | null | undefined, b: BBox | null | undefined, eps = 1e-6): boolean {
  if (!a || !b) return a === b;
  return a.every((value, index) => Math.abs(value - b[index]) <= eps);
}

/* ------------------------------------------------------------------ */
/* 测试主体                                                             */
/* ------------------------------------------------------------------ */

export default async function run(t: TestContext): Promise<void> {
  /* ================================================================ */
  t.section('shared/coords：4×90° 旋转还原（property test，误差 < 1e-6）');
  let seed = 20261207;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  let coordPropertyFailures = 0;
  for (let index = 0; index < 200; index += 1) {
    const x = Math.round(rand() * 0.6 * 1e6) / 1e6;
    const y = Math.round(rand() * 0.6 * 1e6) / 1e6;
    const w = Math.min(Math.round((0.05 + rand() * 0.3) * 1e6) / 1e6, 1 - x - 0.001);
    const h = Math.min(Math.round((0.05 + rand() * 0.3) * 1e6) / 1e6, 1 - y - 0.001);
    const original: BBox = [x, y, w, h];
    let current: BBox = [...original] as BBox;
    for (let step = 0; step < 4; step += 1) current = rotateRect(current, 90) as BBox;
    if (!bboxEquals(current, original, 1e-6)) coordPropertyFailures += 1;
    // 逆变换：rotateRect(rect,90) 的逆 = rotateRect(rect,270)
    const rotated = rotateRect(original, 90) as BBox;
    if (!bboxEquals(rotateRect(rotated, 270) as BBox, original, 1e-6)) coordPropertyFailures += 1;
    // rotatePoint 4×90 还原
    let point: [number, number] = [x, y];
    for (let step = 0; step < 4; step += 1) point = rotatePoint(point[0], point[1], 90);
    if (Math.abs(point[0] - x) > 1e-6 || Math.abs(point[1] - y) > 1e-6) coordPropertyFailures += 1;
  }
  t.eq(coordPropertyFailures, 0, '200 组随机 bbox 4×90° 全部还原');
  t.ok(
    bboxEquals(rotateRect([0.1, 0.2, 0.3, 0.4], 180) as BBox, [0.6, 0.4, 0.3, 0.4]),
    'rotateRect 180° 精确',
  );
  t.ok(
    bboxEquals(inverseRotateRect(rotateRect([0.1, 0.2, 0.3, 0.4], 90) as BBox, 90) as BBox, [0.1, 0.2, 0.3, 0.4]),
    'inverseRotateRect 还原',
  );
  for (const rotation of [0, 90, 180, 270] as RotationAngle[]) {
    const size = rotatedSize(400, 300, rotation);
    t.eq(
      rotation === 90 || rotation === 270 ? [size.width, size.height] : [size.width, size.height],
      rotation === 90 || rotation === 270 ? [300, 400] : [400, 300],
      `rotatedSize ${rotation}°`,
    );
  }

  /* ================================================================ */
  t.section('rotateBgraBuffer：内存像素旋转方向与 4×90 还原');
  {
    const width = 3;
    const height = 2;
    const source = Buffer.alloc(width * height * 4);
    for (let index = 0; index < width * height; index += 1) {
      source[index * 4] = index + 1;
      source[index * 4 + 1] = 200 + index;
      source[index * 4 + 2] = 100 + index;
      source[index * 4 + 3] = 255;
    }
    const pixelAt = (buffer: Buffer, w: number, x: number, y: number): number => buffer[(y * w + x) * 4];
    const rotated90 = rotateBgraBuffer(width, height, source, 90);
    t.eq([rotated90.width, rotated90.height], [2, 3], '90° 交换宽高');
    // 原图 3×2 的值 [[1,2,3],[4,5,6]]；顺时针 90° 后应为 [[4,1],[5,2],[6,3]]
    t.eq(
      [
        pixelAt(rotated90.data, 2, 0, 0),
        pixelAt(rotated90.data, 2, 1, 0),
        pixelAt(rotated90.data, 2, 0, 1),
        pixelAt(rotated90.data, 2, 1, 1),
        pixelAt(rotated90.data, 2, 0, 2),
        pixelAt(rotated90.data, 2, 1, 2),
      ],
      [4, 1, 5, 2, 6, 3],
      '90° 顺时针像素位置正确',
    );
    const rotated180 = rotateBgraBuffer(width, height, source, 180);
    t.eq(
      [
        pixelAt(rotated180.data, 3, 0, 0),
        pixelAt(rotated180.data, 3, 2, 0),
        pixelAt(rotated180.data, 3, 0, 1),
        pixelAt(rotated180.data, 3, 2, 1),
      ],
      [6, 4, 3, 1],
      '180° 像素位置正确',
    );
    let current = rotateBgraBuffer(width, height, source, 90);
    for (let step = 0; step < 3; step += 1) current = rotateBgraBuffer(current.width, current.height, current.data, 90);
    t.eq([current.width, current.height], [width, height], '4×90° 尺寸还原');
    t.eq(sha256Buffer(current.data), sha256Buffer(source), '4×90° 像素完全还原');
    const rotated90Then270 = rotateBgraBuffer(
      rotated90.width,
      rotated90.height,
      rotated90.data,
      270,
    );
    t.eq(sha256Buffer(rotated90Then270.data), sha256Buffer(source), '90° + 270° 像素完全还原');
    t.eq([rotated90Then270.width, rotated90Then270.height], [width, height], '90° + 270° 尺寸还原');
  }

  /* ================================================================ */
  t.section('orientation-core：灰度 fixture 测试集（0/90/180/270/低光/倾斜）');
  {
    const confusion = new Map<string, number>();
    const failures: string[] = [];
    let rotatedTotal = 0;
    let rotatedCorrect = 0;
    let rotatedHighConfidence = 0;
    let uprightTotal = 0;
    let uprightHandled = 0;
    let landscapeEntries = 0;
    let landscapeWrong = 0;
    let ambiguousCount = 0;
    let everReturned180 = false;
    for (const entry of grayFixtureData.entries) {
      const data = loadGrayFixture(entry);
      const gray = resizeGray({ width: entry.width, height: entry.height, data }, 320);
      const result = detectLocalOrientation(gray);
      const expected = entry.expectedAppliedRotation;
      const key = `${entry.rotation}->${result.best}`;
      confusion.set(key, (confusion.get(key) ?? 0) + 1);
      if (result.best === 180) everReturned180 = true;
      if (expected === 90 || expected === 270) {
        rotatedTotal += 1;
        if (result.best === expected) {
          rotatedCorrect += 1;
          if (result.confidence === 'high') rotatedHighConfidence += 1;
        } else {
          failures.push(`${entry.file} 期望 ${expected} 实际 ${result.best} (${result.confidence}, margin=${result.margin})`);
        }
      } else {
        uprightTotal += 1;
        const ok = expected === 180 ? result.best === 0 && result.ambiguous180 : result.best === 0;
        if (ok) uprightHandled += 1;
        else failures.push(`${entry.file} 期望 0/180 实际 ${result.best}`);
      }
      if (result.ambiguous180) ambiguousCount += 1;
      if (entry.landscapeContent && entry.rotation === 0) {
        landscapeEntries += 1;
        if (result.best !== 0) landscapeWrong += 1;
      }
    }
    t.eq(failures, [], '灰度 fixture 上无方向误判');
    t.ok(rotatedTotal >= 10, `90/270 样本数 ${rotatedTotal} ≥ 10`);
    const recall = rotatedTotal > 0 ? rotatedCorrect / rotatedTotal : 0;
    t.ok(recall >= 0.98, `90/270 方向召回 ${(recall * 100).toFixed(1)}% ≥ 98%`);
    t.eq(uprightHandled, uprightTotal, '0/180/低光/倾斜全部正确处理（0 或 ambiguous180）');
    t.ok(landscapeEntries >= 1 && landscapeWrong === 0, '横版原生内容（宽>高）未被强制转竖');
    t.ok(!everReturned180, 'detectLocalOrientation 从不返回 180（0/180 模糊走 ambiguous180）');
    t.ok(ambiguousCount >= 8, `0/180 模糊被标记 ${ambiguousCount} 次`);
    t.note(
      `方向混淆矩阵（rotation→best）：${[...confusion.entries()]
        .sort()
        .map(([key, count]) => `${key}:${count}`)
        .join(' | ')}；90/270 召回 ${rotatedCorrect}/${rotatedTotal}=${(recall * 100).toFixed(1)}%，其中高置信度 ${rotatedHighConfidence}/${rotatedCorrect}；横版保护 ${landscapeEntries - landscapeWrong}/${landscapeEntries}`,
    );

    // 不缩放（原始尺寸）也应有同样结论：检测本身不依赖固定宽度
    let rawCorrect = 0;
    let rawTotal = 0;
    for (const entry of grayFixtureData.entries) {
      if (entry.expectedAppliedRotation !== 90 && entry.expectedAppliedRotation !== 270) continue;
      rawTotal += 1;
      const data = loadGrayFixture(entry);
      const rawResult = detectLocalOrientation({ width: entry.width, height: entry.height, data });
      if (rawResult.best === entry.expectedAppliedRotation) rawCorrect += 1;
    }
    t.ok(rawTotal > 0 && rawCorrect === rawTotal, `原始尺寸下 90/270 方向也全部正确（${rawCorrect}/${rawTotal}）`);

    // 特征明细：analyzeOrientationCandidates 与 detectLocalOrientation 分数一致
    const sample = grayFixtureData.entries[0];
    const sampleGray = resizeGray(
      { width: sample.width, height: sample.height, data: loadGrayFixture(sample) },
      320,
    );
    const analysis = analyzeOrientationCandidates(sampleGray);
    t.eq(analysis.details.length, 4, '候选特征明细 4 个');
    const detected = detectLocalOrientation(sampleGray);
    for (const detail of analysis.details) {
      t.near(detected.scores[detail.rotation], detail.score, 1e-3, `候选 ${detail.rotation}° 分数一致`);
    }
    t.ok(
      analysis.details.every(
        (detail) =>
          Number.isFinite(detail.score) &&
          Number.isFinite(detail.textScore) &&
          Number.isFinite(detail.alignScore) &&
          detail.bandCount >= 0,
      ),
      '候选特征字段全部有限',
    );
  }

  /* ================================================================ */
  t.section('orientation-core：合成页（独立于 fixture 生成器）与横版保护');
  {
    const page = makeSyntheticTextPage();
    const expectedByTrueRotation: Record<number, number> = { 0: 0, 90: 270, 180: 180, 270: 90 };
    for (const trueRotation of [0, 90, 180, 270]) {
      const sideways = trueRotation === 0 ? page : rotateGray(page, trueRotation as 0 | 90 | 180 | 270);
      const result = detectLocalOrientation(sideways);
      const expected = expectedByTrueRotation[trueRotation];
      if (expected === 90 || expected === 270) {
        t.eq(result.best, expected, `合成页转 ${trueRotation}° → 应转回 ${expected}°`);
        t.eq(result.ambiguous180, false, `合成页 ${trueRotation}° 不应 0/180 模糊`);
      } else {
        t.eq(result.best, 0, `合成页转 ${trueRotation}° → 保持 0°`);
        t.ok(result.ambiguous180, `合成页 ${trueRotation}° → ambiguous180=true`);
      }
    }
    // 横版原生内容：宽>高、文字横排，不能因为宽高比被判 90/270
    const landscapePage = makeSyntheticTextPage(340, 220);
    const landscapeResult = detectLocalOrientation(landscapePage);
    t.eq(landscapeResult.best, 0, '横版合成页保持 0°');
    t.ok(landscapeResult.landscape, '宽>高被标记 landscape');
    // 空白 / 噪声 / 低分辨率：不自动旋转
    const blank: GrayImage = { width: 300, height: 400, data: new Uint8Array(300 * 400).fill(255) };
    const blankResult = detectLocalOrientation(blank);
    t.eq(blankResult.best, 0, '空白图 best=0');
    t.ok(blankResult.needsVision, '空白图 needsVision=true');
    t.eq(blankResult.confidence, 'low', '空白图低置信度');
    const flat: GrayImage = { width: 200, height: 260, data: new Uint8Array(200 * 260).fill(128) };
    t.ok(detectLocalOrientation(flat).needsVision, '纯灰图 needsVision=true');
    let noiseSeed = 7;
    const noise = new Uint8Array(240 * 320);
    for (let index = 0; index < noise.length; index += 1) {
      noiseSeed = (noiseSeed * 1103515245 + 12345) >>> 0;
      noise[index] = noiseSeed >>> 24;
    }
    const noiseResult = detectLocalOrientation({ width: 240, height: 320, data: noise });
    t.ok(
      !(noiseResult.confidence === 'high' && (noiseResult.best === 90 || noiseResult.best === 270)),
      '随机噪声不会被高置信度自动旋转',
    );
    const invalid = detectLocalOrientation({ width: 4, height: 4, data: new Uint8Array(16) });
    t.ok(invalid.needsVision && invalid.confidence === 'low', '过小图片 needsVision');
    const mismatched = detectLocalOrientation({ width: 100, height: 100, data: new Uint8Array(50) });
    t.ok(mismatched.needsVision, 'data 长度不匹配 needsVision');
  }

  /* ================================================================ */
  t.section('orientation-core：OrientationRecord 工具');
  {
    const record = createOrientationRecord({
      exifOrientation: 6,
      exifRotation: 90,
      originalSize: { width: 400, height: 300 },
      standardSize: { width: 300, height: 400 },
      now: 1234,
    });
    t.eq(record.exifOrientation, 6, 'exifOrientation 记录');
    t.eq(record.exifRotation, 90, 'exifRotation 记录');
    t.eq(record.appliedRotation, 0, '导入时 appliedRotation=0（标准图=原图）');
    t.eq(record.method, 'exif', '异常方向导入 method=exif');
    t.eq(record.decision, 'none', '导入 decision=none');
    t.eq(record.originalSize, { width: 400, height: 300 }, 'originalSize');
    t.eq(record.standardSize, { width: 300, height: 400 }, 'standardSize');
    t.eq(record.log.length, 1, '导入日志一条');
    const noExif = createOrientationRecord({ originalSize: { width: 10, height: 20 } });
    t.eq(noExif.method, 'none', '无 EXIF method=none');
    t.eq(noExif.exifOrientation, null, '无 EXIF exifOrientation=null');
    t.eq(sanitizeRotation(90), 90);
    t.eq(sanitizeRotation(450), 90, '450° → 90°');
    t.eq(sanitizeRotation(-90), 270, '-90° → 270°');
    t.eq(sanitizeRotation(Number.NaN), 0, 'NaN → 0°');
    t.eq(currentAppliedRotation(null), 0, '无记录 appliedRotation=0');
    const scores = candidateScoresFromScores({ 0: 0.1, 90: 0.9, 180: 0.2, 270: 0.5 });
    t.eq(scores.length, 4, 'candidateScores 4 个');
    t.eq(scores[0].rotation, 90, '分数最高排第一');
    t.eq(scores[0].rank, 1, 'rank 从 1 开始');
    t.eq(scores.map((item) => item.rotation), [90, 270, 180, 0], 'candidateScores 按分数降序');
    for (let index = 0; index < 70; index += 1) appendOrientationLog(record, { at: 2000 + index, action: `log-${index}` });
    t.eq(record.log.length, 60, '方向日志最多保留 60 条');
    t.eq(record.log[record.log.length - 1].action, 'log-69', '保留最新日志');
  }

  /* ================================================================ */
  t.section('transposeNotebookCoordinates：180° 全字段正确');
  {
    const imageId = 'img-main';
    const otherId = 'img-other';
    const makeQuestion = (id: string, sourceImageId: string, withTrace: boolean): any => ({
      id,
      number: '1',
      page: 3,
      type: '解答题',
      original: '题干',
      options: [],
      answer: '',
      steps: [],
      knowledgePoints: [],
      formulas: [],
      source: '',
      analysis: '',
      image: null,
      sourceImageId,
      bbox: [0.1, 0.2, 0.3, 0.4],
      confidence: 'high',
      subjectKind: 'stem',
      createdAt: 1,
      sourceBbox: [0.05, 0.1, 0.2, 0.1],
      markBBox: [0.2, 0.2, 0.1, 0.1],
      ...(withTrace
        ? {
            trace: {
              questionId: id,
              sourceImageId,
              sourcePageId: `${sourceImageId}:3`,
              sourcePage: 3,
              originalWidth: 400,
              originalHeight: 300,
              standardWidth: 400,
              standardHeight: 300,
              orientation: 0,
              coordSpace: 'standard',
              bbox: [0.1, 0.2, 0.3, 0.4],
              recognitionConfidence: 'high',
              screenshot: {
                status: 'MATCHED',
                path: '01.jpg',
                bbox: [0.1, 0.2, 0.3, 0.4],
                validated: true,
                recovered: false,
                pageFallback: false,
                attempts: [],
                checkedAt: 1,
              },
            },
          }
        : {}),
    });
    const makeNotebookWithCoords = (): Notebook =>
      makeNotebook({
        id: 'nb-transpose',
        sourceImages: [
          {
            id: imageId,
            fileName: 'main.jpg',
            relPath: '03-数据/notebooks/nb-transpose/images/main.jpg',
            thumbRelPath: null,
            width: 400,
            height: 300,
            page: 3,
            status: 'done',
            error: null,
            regions: [
              { id: 'r1', x: 0.1, y: 0.2, w: 0.3, h: 0.4, createdAt: 1 },
              { id: 'r2', x: 0.5, y: 0.1, w: 0.2, h: 0.2, createdAt: 1 },
            ],
            markings: [{ id: 'm1', x1: 0.2, x2: 0.8, y: 0.3, note: '', createdAt: 1 }],
            addedAt: 1,
            analyzedAt: 2,
          },
          {
            id: otherId,
            fileName: 'other.jpg',
            relPath: '03-数据/notebooks/nb-transpose/images/other.jpg',
            thumbRelPath: null,
            width: 400,
            height: 300,
            page: 4,
            status: 'done',
            error: null,
            regions: [{ id: 'r3', x: 0.2, y: 0.2, w: 0.2, h: 0.2, createdAt: 1 }],
            markings: [],
            addedAt: 1,
            analyzedAt: 2,
          },
        ],
        questions: [makeQuestion('q1', imageId, true), makeQuestion('q2', otherId, true)] as any,
        highlights: [
          {
            id: 'h1',
            text: '画书',
            note: '',
            page: 3,
            book: null,
            image: null,
            sourceImageId: imageId,
            bbox: [0.2, 0.3, 0.2, 0.1],
            createdAt: 1,
          },
          {
            id: 'h2',
            text: '其他',
            note: '',
            page: 4,
            book: null,
            image: null,
            sourceImageId: otherId,
            bbox: [0.2, 0.3, 0.2, 0.1],
            createdAt: 1,
          },
        ] as any,
        scope: {
          createdAt: 1,
          questionFilter: 'all',
          source: 'auto',
          unresolvedCount: 0,
          entries: [],
          groups: [
            {
              id: 'g1',
              parentQuestionId: 'q1',
              parentNumber: '1',
              page: 3,
              sourceImageId: imageId,
              bbox: [0.1, 0.1, 0.5, 0.5],
              subparts: [{ label: '1', state: 'SELECTED', bbox: [0.1, 0.1, 0.2, 0.2] }],
              resolution: 'auto',
            },
            {
              id: 'g2',
              parentQuestionId: 'q2',
              parentNumber: '2',
              page: 4,
              sourceImageId: otherId,
              bbox: [0.2, 0.2, 0.2, 0.2],
              subparts: [{ label: '1', state: 'SELECTED', bbox: [0.2, 0.2, 0.1, 0.1] }],
              resolution: 'auto',
            },
          ],
        } as any,
      });

    // ---- 180° ----
    const notebook = makeNotebookWithCoords();
    const q1 = notebook.questions[0] as any;
    const q2 = notebook.questions[1] as any;
    const before = {
      q1bbox: [...q1.bbox],
      q1source: [...q1.sourceBbox],
      q1mark: [...q1.markBBox],
      q1trace: [...q1.trace.bbox],
      q1shot: [...q1.trace.screenshot.bbox],
      h1: [...notebook.highlights[0].bbox!],
      q2bbox: [...q2.bbox],
      h2: [...notebook.highlights[1].bbox!],
      otherRegion: { ...notebook.sourceImages[1].regions[0] },
      region0: { ...notebook.sourceImages[0].regions[0] },
      marking: { ...notebook.sourceImages[0].markings[0] },
      group0: [...(notebook.scope!.groups[0].bbox as BBox)],
      subpart0: [...(notebook.scope!.groups[0].subparts[0].bbox as BBox)],
    };
    const stats = transposeNotebookCoordinates(notebook, imageId, 180);
    t.eq(stats.questions, 1, '180°：旋转 1 道题');
    t.eq(stats.highlights, 1, '180°：旋转 1 条画书');
    t.eq(stats.regions, 2, '180°：旋转 2 个框选区域');
    t.eq(stats.markings, 1, '180°：旋转 1 条手动划线');
    t.eq(stats.scopeGroups, 1, '180°：旋转 1 个 scope 题组');
    t.eq(stats.fields, 12, '180°：共旋转 12 个坐标字段（无遗漏）');
    t.ok(bboxEquals(q1.bbox, rotateRect(before.q1bbox, 180) as BBox), '题目 bbox 180° 正确');
    t.ok(bboxEquals(q1.sourceBbox, rotateRect(before.q1source, 180) as BBox), 'sourceBbox 180° 正确');
    t.ok(bboxEquals(q1.markBBox, rotateRect(before.q1mark, 180) as BBox), 'markBBox 180° 正确');
    t.ok(bboxEquals(q1.trace.bbox, rotateRect(before.q1trace, 180) as BBox), 'trace.bbox 180° 正确');
    t.ok(bboxEquals(q1.trace.screenshot.bbox, rotateRect(before.q1shot, 180) as BBox), 'trace.screenshot.bbox 180° 正确');
    t.eq(q1.trace.orientation, 180, 'trace.orientation 更新为 180');
    t.eq([q1.trace.standardWidth, q1.trace.standardHeight], [400, 300], 'trace.standard 尺寸（180° 不变）');
    t.ok(bboxEquals(notebook.highlights[0].bbox, rotateRect(before.h1, 180) as BBox), 'highlight bbox 180° 正确');
    t.eq(
      {
        x: notebook.sourceImages[0].regions[0].x,
        y: notebook.sourceImages[0].regions[0].y,
        w: notebook.sourceImages[0].regions[0].w,
        h: notebook.sourceImages[0].regions[0].h,
      },
      {
        x: Number((1 - before.region0.x - before.region0.w).toFixed(6)),
        y: Number((1 - before.region0.y - before.region0.h).toFixed(6)),
        w: before.region0.w,
        h: before.region0.h,
      },
      'region 180° 正确',
    );
    t.eq(
      {
        x1: notebook.sourceImages[0].markings[0].x1,
        x2: notebook.sourceImages[0].markings[0].x2,
        y: notebook.sourceImages[0].markings[0].y,
      },
      {
        x1: Number((1 - before.marking.x2).toFixed(6)),
        x2: Number((1 - before.marking.x1).toFixed(6)),
        y: Number((1 - before.marking.y).toFixed(6)),
      },
      'marking 180° 正确',
    );
    t.ok(
      bboxEquals(notebook.scope!.groups[0].bbox, rotateRect(before.group0, 180) as BBox),
      'scope group bbox 180° 正确',
    );
    t.ok(
      bboxEquals(notebook.scope!.groups[0].subparts[0].bbox as BBox, rotateRect(before.subpart0, 180) as BBox),
      'scope subpart bbox 180° 正确',
    );
    // 其他图片的数据不得被改动
    t.ok(bboxEquals(q2.bbox, before.q2bbox), '其他图片题目 bbox 不受影响');
    t.ok(bboxEquals(notebook.highlights[1].bbox, before.h2), '其他图片画书 bbox 不受影响');
    t.eq(notebook.sourceImages[1].regions[0], before.otherRegion, '其他图片 region 不受影响');

    // 180° 再 180° 还原
    transposeNotebookCoordinates(notebook, imageId, 180);
    t.ok(bboxEquals(q1.bbox, before.q1bbox), '180° 两次还原题目 bbox');
    t.ok(bboxEquals(notebook.highlights[0].bbox, before.h1), '180° 两次还原画书 bbox');
    t.ok(
      bboxEquals(
        [
          notebook.sourceImages[0].regions[0].x,
          notebook.sourceImages[0].regions[0].y,
          notebook.sourceImages[0].regions[0].w,
          notebook.sourceImages[0].regions[0].h,
        ],
        [before.region0.x, before.region0.y, before.region0.w, before.region0.h],
      ),
      '180° 两次还原 region',
    );

    // ---- 90° ----
    const notebook90 = makeNotebookWithCoords();
    const q90 = notebook90.questions[0] as any;
    const stats90 = transposeNotebookCoordinates(notebook90, imageId, 90);
    t.eq(stats90.questions, 1, '90°：旋转 1 道题');
    t.eq(stats90.fields, 12, '90°：同样旋转 12 个坐标字段');
    t.ok(bboxEquals(q90.bbox, rotateRect(before.q1bbox, 90) as BBox), '90° 题目 bbox 正确');
    t.ok(bboxEquals(q90.sourceBbox, rotateRect(before.q1source, 90) as BBox), '90° sourceBbox 正确');
    t.eq(
      [q90.trace.standardWidth, q90.trace.standardHeight],
      [300, 400],
      '90° 后 trace.standard 宽高互换',
    );
    t.eq(q90.trace.orientation, 90, '90° 后 trace.orientation=90');
    const marking90 = notebook90.sourceImages[0].markings[0];
    const expectedPointA = rotatePoint(before.marking.x1, before.marking.y, 90);
    const expectedPointB = rotatePoint(before.marking.x2, before.marking.y, 90);
    t.near(marking90.x1, Math.min(expectedPointA[0], expectedPointB[0]), 1e-6, '90° marking x1 取旋转后较小 x');
    t.near(marking90.x2, Math.max(expectedPointA[0], expectedPointB[0]), 1e-6, '90° marking x2 取旋转后较大 x');
    t.near(marking90.y, (expectedPointA[1] + expectedPointB[1]) / 2, 1e-6, '90° marking y 取旋转后中点');

    // delta=0 不动
    const fresh = makeNotebookWithCoords();
    const zeroStats = transposeNotebookCoordinates(fresh, imageId, 0);
    t.eq(zeroStats, { questions: 0, highlights: 0, regions: 0, markings: 0, scopeGroups: 0, fields: 0 }, 'delta=0 不修改任何坐标');
  }

  /* ================================================================ */
  t.section('rotationOf180Transform / applyOrientation：从原图重建、原图不变、旧数据归档');
  {
    const root = makeTempDir('atlas-orient-apply-');
    try {
      const box = makeFakeOps(root);
      const upright = makeSyntheticTextPage(240, 320);
      const sideways = rotateGray(upright, 90);
      const relOriginal = '03-数据/notebooks/nb-a/originals/img-1.jpg';
      const relStandard = '03-数据/notebooks/nb-a/images/img-1.jpg';
      const relThumb = '03-数据/notebooks/nb-a/thumbs/img-1.jpg';
      const absOriginal = putImage(box, relOriginal, sideways, 'ORIGINAL-BYTES');
      const absStandard = putImage(box, relStandard, sideways, 'STANDARD-BYTES');
      const originalBytes = fs.readFileSync(absOriginal);
      const originalSha = sha256Buffer(originalBytes);
      const orientation = createOrientationRecord({
        originalSize: { width: sideways.width, height: sideways.height },
        standardSize: { width: sideways.width, height: sideways.height },
        now: 100,
      });
      const image = makeSourceImage({
        id: 'img-1',
        relPath: relStandard,
        thumbRelPath: relThumb,
        width: sideways.width,
        height: sideways.height,
        originalRelPath: relOriginal,
        originalWidth: sideways.width,
        originalHeight: sideways.height,
        orientation,
      });

      t.ok(
        bboxEquals(rotationOf180Transform([0.1, 0.2, 0.3, 0.4]), [0.6, 0.4, 0.3, 0.4]),
        'rotationOf180Transform 正确',
      );
      t.eq(rotationOf180Transform(null), null, 'rotationOf180Transform(null)=null');

      const result = applyOrientation(
        'nb-a',
        image,
        270,
        { method: 'local', confidence: 'high', decision: 'auto', detectedRotation: 270, detail: '测试自动校正' },
        { root, imageOps: box.ops, now: () => 1000 },
      );
      t.ok(result.ok, 'applyOrientation 成功');
      t.eq(result.appliedRotation, 270, 'appliedRotation=270');
      t.eq([result.width, result.height], [upright.width, upright.height], '标准图尺寸为转正后的尺寸');
      t.eq([result.originalWidth, result.originalHeight], [sideways.width, sideways.height], '原图尺寸不变');
      t.ok(result.regenerated, 'regenerated=true');
      t.eq(result.archivedOriginal, false, '已有原图时不需要归档');
      const rotateCalls = box.calls.filter((call) => call.kind === 'rotateTo');
      t.eq(rotateCalls.length, 1, '只做一次像素旋转');
      t.eq(rotateCalls[0].source, absOriginal, '从原图（originals）重建标准图');
      t.eq(rotateCalls[0].target, absStandard, '写入标准图路径');
      t.eq(rotateCalls[0].rotation, 270, '旋转角 270');
      t.eq(sha256Buffer(fs.readFileSync(absOriginal)), originalSha, '原图字节完全不变（sha 相同）');
      t.eq(fs.statSync(absOriginal).size, originalBytes.length, '原图大小不变');
      t.ok(fs.existsSync(path.join(root, relThumb)), '缩略图已重建');
      t.eq([image.width, image.height], [upright.width, upright.height], 'SourceImage width/height 更新');
      t.eq([image.originalWidth, image.originalHeight], [sideways.width, sideways.height], 'SourceImage 原图尺寸记录');
      t.eq(image.orientation?.appliedRotation, 270, 'orientation.appliedRotation=270');
      t.eq(image.orientation?.method, 'local', 'orientation.method=local');
      t.eq(image.orientation?.standardSize, { width: upright.width, height: upright.height }, '记录标准图尺寸');
      t.eq(image.orientation?.originalSize, { width: sideways.width, height: sideways.height }, '记录原图尺寸');
      t.eq(image.orientation?.checkedAt, 1000, 'checkedAt 写入');
      t.ok(Boolean(image.orientationChecked), 'orientationChecked=true');
      const standardPixels = box.pixels.get(path.join(root, relStandard)) as Pixels;
      const expectedPixels = rotateGray(sideways, 270);
      t.eq([standardPixels.width, standardPixels.height], [expectedPixels.width, expectedPixels.height], '标准图像素尺寸正确');
      t.eq(
        Array.from(standardPixels.data.slice(0, 80)),
        Array.from(expectedPixels.data.slice(0, 80)),
        '标准图像素内容 = 原图顺时针 270°',
      );

      // 二次校正不叠加：仍然从原图重建
      box.calls.length = 0;
      const second = applyOrientation(
        'nb-a',
        image,
        180,
        { method: 'user', confidence: 'high', decision: 'none', userOverride: true },
        { root, imageOps: box.ops, now: () => 2000 },
      );
      const secondRotateCalls = box.calls.filter((call) => call.kind === 'rotateTo');
      t.ok(second.ok, '第二次 applyOrientation 成功');
      t.eq(secondRotateCalls[0]?.source, absOriginal, '二次校正仍从原图重建（不叠加压缩/旋转）');
      t.eq([second.width, second.height], [sideways.width, sideways.height], '180° 后尺寸回到原图宽高');
      t.eq(image.orientation?.appliedRotation, 180, '二次校正后 appliedRotation=180');
      t.eq(image.orientation?.userOverride, true, '用户手动校正 userOverride=true');
      t.eq(sha256Buffer(fs.readFileSync(absOriginal)), originalSha, '二次校正后原图仍不变');

      // 旧数据（无 originalRelPath）：先归档当前标准图再旋转
      const legacyRoot = makeTempDir('atlas-orient-legacy-');
      try {
        const legacyBox = makeFakeOps(legacyRoot);
        const legacySideways = rotateGray(upright, 270);
        const legacyRel = '03-数据/notebooks/nb-legacy/images/img-2.jpg';
        const legacyAbs = putImage(legacyBox, legacyRel, legacySideways, 'LEGACY-STANDARD');
        const legacyBytes = fs.readFileSync(legacyAbs);
        const legacyImage = makeSourceImage({
          id: 'img-2',
          relPath: legacyRel,
          width: legacySideways.width,
          height: legacySideways.height,
        });
        const legacyResult = applyOrientation(
          'nb-legacy',
          legacyImage,
          90,
          { method: 'local', confidence: 'high', decision: 'auto', detectedRotation: 90 },
          { root: legacyRoot, imageOps: legacyBox.ops, now: () => 3000 },
        );
        t.ok(legacyResult.ok, '旧数据方向校正成功');
        t.ok(legacyResult.archivedOriginal, '旧数据先归档当前标准图为原图');
        t.ok(Boolean(legacyImage.originalRelPath), '旧数据 originalRelPath 被补上');
        const archivedAbs = path.join(legacyRoot, legacyImage.originalRelPath as string);
        t.ok(fs.existsSync(archivedAbs), '归档原图文件存在');
        t.eq(sha256Buffer(fs.readFileSync(archivedAbs)), sha256Buffer(legacyBytes), '归档原图字节 = 旋转前标准图字节');
        t.eq(
          [legacyImage.originalWidth, legacyImage.originalHeight],
          [legacySideways.width, legacySideways.height],
          '归档原图尺寸正确',
        );
        t.eq([legacyImage.width, legacyImage.height], [legacySideways.height, legacySideways.width], '旧数据旋转后尺寸正确');
        t.ok(Boolean(legacyImage.thumbRelPath), '旧数据补出缩略图路径');
        t.ok(fs.existsSync(path.join(legacyRoot, legacyImage.thumbRelPath as string)), '旧数据缩略图已生成');
        const legacyRotateCalls = legacyBox.calls.filter((call) => call.kind === 'rotateTo');
        t.eq(legacyRotateCalls[0]?.source, archivedAbs, '旧数据从归档原图重建');
        const legacySecond = applyOrientation(
          'nb-legacy',
          legacyImage,
          180,
          { method: 'user', userOverride: true },
          { root: legacyRoot, imageOps: legacyBox.ops, now: () => 3100 },
        );
        t.ok(legacySecond.ok && !legacySecond.archivedOriginal, '再次旋转不再重复归档');
      } finally {
        removeTempDir(legacyRoot);
      }

      // rotateStoredImageTo 底层工具
      const toolRoot = makeTempDir('atlas-orient-tool-');
      try {
        const toolBox = makeFakeOps(toolRoot);
        const relOrig = '03-数据/notebooks/nb-tool/originals/img-3.jpg';
        const relStd = '03-数据/notebooks/nb-tool/images/img-3.jpg';
        const relThumb = '03-数据/notebooks/nb-tool/thumbs/img-3.jpg';
        putImage(toolBox, relOrig, sideways, 'ORIG');
        const toolResult = rotateStoredImageTo(relStd, relThumb, relOrig, 90, { root: toolRoot, imageOps: toolBox.ops });
        t.ok(toolResult !== null, 'rotateStoredImageTo 成功');
        t.eq(toolResult?.fromOriginal, true, '有原图时从原图重建');
        t.eq([toolResult?.width, toolResult?.height], [sideways.height, sideways.width], 'rotateStoredImageTo 尺寸正确');
        t.ok(fs.existsSync(path.join(toolRoot, relThumb)), 'rotateStoredImageTo 生成缩略图');
        // 无原图：直接旋转当前标准图
        putImage(toolBox, relStd, sideways, 'STD');
        const toolResult2 = rotateStoredImageTo(relStd, null, null, 180, { root: toolRoot, imageOps: toolBox.ops });
        t.eq(toolResult2?.fromOriginal, false, '无原图时就地旋转标准图');
        t.eq([toolResult2?.width, toolResult2?.height], [sideways.width, sideways.height], '180° 尺寸不变');
      } finally {
        removeTempDir(toolRoot);
      }
    } finally {
      removeTempDir(root);
    }
  }

  /* ================================================================ */
  t.section('ensureImageOrientation：高置信 90/270 自动校正（不调用视觉模型）');
  {
    const root = makeTempDir('atlas-orient-ensure-');
    try {
      const { entry, gray } = grayFixture('page-cn-01', 90);
      t.eq(entry.expectedAppliedRotation, 270, 'fixture rot090 需要顺时针 270° 校正');
      const box = makeFakeOps(root);
      const relOriginal = '03-数据/notebooks/nb-ensure/originals/img-10.jpg';
      const relStandard = '03-数据/notebooks/nb-ensure/images/img-10.jpg';
      const relThumb = '03-数据/notebooks/nb-ensure/thumbs/img-10.jpg';
      const absOriginal = putImage(box, relOriginal, gray, 'ORIG');
      const absStandard = putImage(box, relStandard, gray, 'STD');
      const image = makeSourceImage({
        id: 'img-10',
        relPath: relStandard,
        thumbRelPath: relThumb,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
        orientation: createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      const notebook = makeNotebook({ id: 'nb-ensure' });
      let visionCalls = 0;
      const outcome = await ensureImageOrientation(notebook, image, 'test-key', {
        root,
        imageOps: box.ops,
        now: () => 5000,
        visionDetector: async () => {
          visionCalls += 1;
          return { rotation: 0, raw: '{"rotation":"upright"}' };
        },
      });
      t.eq(visionCalls, 0, '高置信 90/270 完全不调用视觉模型');
      t.ok(outcome.rotated, '自动旋转生效');
      t.eq(outcome.rotation, 270, '应用旋转 270°');
      t.eq(outcome.appliedRotation, 270, '总旋转 270°');
      t.eq(outcome.method, 'local', 'method=local');
      t.eq(outcome.decision, 'auto', 'decision=auto');
      t.eq(outcome.confidence, 'high', 'confidence=high');
      t.ok(!outcome.viaVision, '未走视觉回退');
      t.ok(!outcome.skipped, '未跳过');
      t.eq([image.width, image.height], [entry.height, entry.width], '标准图宽高互换为竖版');
      t.eq(image.orientation?.appliedRotation, 270, '记录 appliedRotation=270');
      t.eq(image.orientation?.checkedAt, 5000, '记录 checkedAt');
      t.ok(Boolean(image.orientationChecked), 'orientationChecked=true');
      t.eq(notebook.usage.calls, 0, '无视觉调用不累加 usage');
      t.ok(
        (image.orientation?.log ?? []).some((logEntry) => /rotate/.test(logEntry.action)),
        '日志包含旋转记录',
      );
      const standardPixels = box.pixels.get(absStandard) as Pixels;
      const uprightExpected = rotateGray(gray, 270);
      t.eq(
        [standardPixels.width, standardPixels.height],
        [uprightExpected.width, uprightExpected.height],
        '标准图像素尺寸已转正',
      );
      const recheck = detectLocalOrientation(standardPixels);
      t.eq(recheck.best, 0, '转正后本地检测不再需要旋转');

      // 已检查过：非 force 直接跳过
      const skipped = await ensureImageOrientation(notebook, image, 'test-key', { root, imageOps: box.ops });
      t.ok(skipped.skipped, '已检查图片非 force 时跳过');
      t.eq(skipped.reason, '已检查过方向', '跳过原因');
      t.eq(visionCalls, 0, '跳过时也不调用视觉模型');
      // force：重新检测（当前已是正的 → 视觉确认为 upright）
      const forced = await ensureImageOrientation(notebook, image, 'test-key', {
        root,
        imageOps: box.ops,
        now: () => 5100,
        force: true,
        visionDetector: async () => {
          visionCalls += 1;
          return { rotation: 0, raw: '{"rotation":"upright"}' };
        },
      });
      t.ok(!forced.skipped, 'force 重新检测');
      t.ok(!forced.rotated, '已正立不旋转');
      t.eq(forced.decision, 'none', '视觉确认正立 decision=none');
      t.eq(visionCalls, 1, 'force 时调用了一次视觉模型');
      t.eq(image.orientation?.appliedRotation, 270, 'appliedRotation 保持 270');
      void absOriginal;
    } finally {
      removeTempDir(root);
    }
  }

  /* ================================================================ */
  t.section('ensureImageOrientation：0/180 模糊 → 视觉回退、usage 累加');
  {
    const root = makeTempDir('atlas-orient-ensure2-');
    try {
      const { gray } = grayFixture('page-cn-01', 0); // 正立页 → 本地只给 ambiguous180
      const box = makeFakeOps(root);
      const relOriginal = '03-数据/notebooks/nb-ensure2/originals/img-11.jpg';
      const relStandard = '03-数据/notebooks/nb-ensure2/images/img-11.jpg';
      putImage(box, relOriginal, gray, 'ORIG');
      const absStandard = putImage(box, relStandard, gray, 'STD');
      const image = makeSourceImage({
        id: 'img-11',
        relPath: relStandard,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
        thumbRelPath: '03-数据/notebooks/nb-ensure2/thumbs/img-11.jpg',
        orientation: createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      const notebook = makeNotebook({ id: 'nb-ensure2' });
      let calls = 0;
      let lastIntent = '';
      const outcome = await ensureImageOrientation(notebook, image, 'key', {
        root,
        imageOps: box.ops,
        now: () => 6000,
        visionDetector: async (request) => {
          calls += 1;
          lastIntent = request.intent;
          return { rotation: 180, raw: '{"rotation":"180"}', usage: { promptTokens: 11, completionTokens: 7 } };
        },
      });
      t.eq(calls, 1, '0/180 模糊回退一次视觉模型');
      t.eq(lastIntent, 'ambiguous180', '视觉回退意图为 ambiguous180');
      t.ok(outcome.viaVision, 'viaVision=true');
      t.ok(outcome.rotated, '视觉判定 180 后旋转');
      t.eq(outcome.rotation, 180, '旋转 180°');
      t.eq(outcome.method, 'vision', 'method=vision');
      t.eq(outcome.ambiguous180, false, '视觉已解决 0/180 模糊');
      t.eq(image.orientation?.ambiguous180, false, '记录 ambiguous180=false');
      t.eq(image.orientation?.method, 'vision', '记录 method=vision');
      t.eq(notebook.usage.calls, 1, 'usage.calls 累加');
      t.eq(notebook.usage.promptTokens, 11, 'promptTokens 累加');
      t.eq(notebook.usage.completionTokens, 7, 'completionTokens 累加');
      t.eq([image.width, image.height], [gray.width, gray.height], '180° 不改变尺寸');
      const standardPixels = box.pixels.get(absStandard) as Pixels;
      const expected180 = rotateGray(gray, 180);
      t.eq(Array.from(standardPixels.data.slice(0, 60)), Array.from(expected180.data.slice(0, 60)), '标准图已旋转 180°');

      // 视觉返回 upright：不旋转、标记已检查
      const root2 = makeTempDir('atlas-orient-ensure3-');
      try {
        const box2 = makeFakeOps(root2);
        const relOrig2 = '03-数据/notebooks/nb-ensure3/originals/img-12.jpg';
        const relStd2 = '03-数据/notebooks/nb-ensure3/images/img-12.jpg';
        putImage(box2, relOrig2, gray, 'ORIG');
        putImage(box2, relStd2, gray, 'STD');
        const image2 = makeSourceImage({
          id: 'img-12',
          relPath: relStd2,
          width: gray.width,
          height: gray.height,
          originalRelPath: relOrig2,
          originalWidth: gray.width,
          originalHeight: gray.height,
          orientation: createOrientationRecord({
            originalSize: { width: gray.width, height: gray.height },
            standardSize: { width: gray.width, height: gray.height },
            now: 0,
          }),
        });
        const notebook2 = makeNotebook({ id: 'nb-ensure3' });
        const uprightOutcome = await ensureImageOrientation(notebook2, image2, 'key', {
          root: root2,
          imageOps: box2.ops,
          now: () => 7000,
          visionDetector: async () => {
            calls += 1;
            return { rotation: 0, raw: '{"rotation":"upright"}', usage: { promptTokens: 3, completionTokens: 1 } };
          },
        });
        t.ok(!uprightOutcome.rotated, '视觉确认正立 → 不旋转');
        t.eq(uprightOutcome.decision, 'none', 'decision=none');
        t.eq(image2.orientation?.appliedRotation, 0, 'appliedRotation=0');
        t.eq(image2.orientation?.ambiguous180, false, 'ambiguous180 被视觉解决');
        t.ok(Boolean(image2.orientationChecked), '已标记检查');
        t.eq(notebook2.usage.calls, 1, '第二次视觉调用 usage 累加');
        t.eq(notebook2.usage.promptTokens, 3, '第二次 promptTokens');
      } finally {
        removeTempDir(root2);
      }

      // 视觉失败/不可用：不旋转、低置信 confirm
      const root3 = makeTempDir('atlas-orient-ensure4-');
      try {
        const box3 = makeFakeOps(root3);
        const relOrig3 = '03-数据/notebooks/nb-ensure4/originals/img-13.jpg';
        const relStd3 = '03-数据/notebooks/nb-ensure4/images/img-13.jpg';
        putImage(box3, relOrig3, gray, 'ORIG');
        putImage(box3, relStd3, gray, 'STD');
        const image3 = makeSourceImage({
          id: 'img-13',
          relPath: relStd3,
          width: gray.width,
          height: gray.height,
          originalRelPath: relOrig3,
          originalWidth: gray.width,
          originalHeight: gray.height,
          orientation: createOrientationRecord({
            originalSize: { width: gray.width, height: gray.height },
            standardSize: { width: gray.width, height: gray.height },
            now: 0,
          }),
        });
        const notebook3 = makeNotebook({ id: 'nb-ensure4' });
        const failed = await ensureImageOrientation(notebook3, image3, 'key', {
          root: root3,
          imageOps: box3.ops,
          now: () => 8000,
          visionDetector: async () => {
            throw new Error('模拟视觉服务不可用');
          },
        });
        t.ok(!failed.rotated, '视觉失败时不旋转');
        t.ok(!failed.viaVision, 'viaVision=false');
        t.ok(failed.ambiguous180, '视觉失败保留 ambiguous180');
        t.eq(image3.orientation?.ambiguous180, true, '记录 ambiguous180=true');
        t.ok(Boolean(image3.orientationChecked), '视觉失败也标记已检查（避免重复计费）');

        // 空白页 + 不允许视觉：decision=confirm
        const blank: Pixels = { width: 300, height: 400, data: new Uint8Array(300 * 400).fill(255) };
        const blankRoot = makeTempDir('atlas-orient-blank-');
        try {
          const blankBox = makeFakeOps(blankRoot);
          const blankOrig = '03-数据/notebooks/nb-blank/originals/img-14.jpg';
          const blankStd = '03-数据/notebooks/nb-blank/images/img-14.jpg';
          putImage(blankBox, blankOrig, blank, 'ORIG');
          putImage(blankBox, blankStd, blank, 'STD');
          const blankImage = makeSourceImage({
            id: 'img-14',
            relPath: blankStd,
            width: blank.width,
            height: blank.height,
            originalRelPath: blankOrig,
            originalWidth: blank.width,
            originalHeight: blank.height,
          });
          const blankNotebook = makeNotebook({ id: 'nb-blank' });
          let blankVision = 0;
          const blankOutcome = await ensureImageOrientation(blankNotebook, blankImage, 'key', {
            root: blankRoot,
            imageOps: blankBox.ops,
            now: () => 9000,
            allowVision: false,
            visionDetector: async () => {
              blankVision += 1;
              return { rotation: 90, raw: '{}' };
            },
          });
          t.eq(blankVision, 0, 'allowVision=false 不调用视觉模型');
          t.ok(!blankOutcome.rotated, '空白页不旋转');
          t.eq(blankOutcome.confidence, 'low', '空白页低置信度');
          t.eq(blankOutcome.decision, 'confirm', '空低置信度 decision=confirm');
          t.eq(blankImage.orientation?.decision, 'confirm', '记录 decision=confirm');
          t.ok(Boolean(blankImage.orientationChecked), '空白页标记已检查');
        } finally {
          removeTempDir(blankRoot);
        }

        // 没有 settings 且无注入 detector：默认视觉检测器报"缺少模型设置"，不崩溃
        const noSettings = await ensureImageOrientation(notebook3, image3, 'key', {
          root: root3,
          imageOps: box3.ops,
          now: () => 8100,
          force: true,
        });
        t.ok(!noSettings.rotated, '无模型设置时不做视觉旋转');
        t.ok(!noSettings.viaVision, '无模型设置 viaVision=false');
        t.contains(noSettings.reason, '视觉', '原因为视觉不可用');
      } finally {
        removeTempDir(root3);
      }
    } finally {
      removeTempDir(root);
    }
  }

  /* ================================================================ */
  t.section('ensureImageOrientation：knownDelta（主识别 180 判定）');
  {
    const root = makeTempDir('atlas-orient-known-');
    try {
      const { gray } = grayFixture('math-01', 0);
      const box = makeFakeOps(root);
      const relOrig = '03-数据/notebooks/nb-known/originals/img-20.jpg';
      const relStd = '03-数据/notebooks/nb-known/images/img-20.jpg';
      putImage(box, relOrig, gray, 'ORIG');
      putImage(box, relStd, gray, 'STD');
      const image = makeSourceImage({
        id: 'img-20',
        relPath: relStd,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOrig,
        originalWidth: gray.width,
        originalHeight: gray.height,
        orientation: createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      const notebook = makeNotebook({ id: 'nb-known' });
      let calls = 0;
      const outcome = await ensureImageOrientation(notebook, image, 'key', {
        root,
        imageOps: box.ops,
        now: () => 10000,
        knownDelta: 180,
        allowVision: false,
        visionDetector: async () => {
          calls += 1;
          return { rotation: 0, raw: '{}' };
        },
      });
      t.eq(calls, 0, 'knownDelta 不调用视觉模型');
      t.ok(outcome.rotated, 'knownDelta=180 直接旋转');
      t.eq(outcome.method, 'analysis', 'method=analysis');
      t.eq(outcome.appliedRotation, 180, 'appliedRotation=180');
      t.eq(image.orientation?.method, 'analysis', '记录 method=analysis');
      t.ok(
        (image.orientation?.log ?? []).some((entry) => entry.action === 'analysis-rotate'),
        '日志包含 analysis-rotate',
      );
      // knownDelta=0：确认正立，不旋转
      const confirmed = await ensureImageOrientation(notebook, image, 'key', {
        root,
        imageOps: box.ops,
        now: () => 10100,
        knownDelta: 0,
        allowVision: false,
      });
      t.ok(!confirmed.rotated, 'knownDelta=0 不旋转');
      t.ok(!confirmed.ambiguous180, '主识别确认后 ambiguous180=false');
      t.eq(image.orientation?.appliedRotation, 180, 'appliedRotation 保持 180');
    } finally {
      removeTempDir(root);
    }
  }

  /* ================================================================ */
  t.section('方向运行时：detectOnly / 失败保护 / 导入记录工具');
  {
    const root = makeTempDir('atlas-orient-misc-');
    try {
      const box = makeFakeOps(root);
      const { gray } = grayFixture('page-cn-01', 90);
      const relOriginal = '03-数据/notebooks/nb-misc/originals/img-40.jpg';
      const relStandard = '03-数据/notebooks/nb-misc/images/img-40.jpg';
      putImage(box, relOriginal, gray, 'ORIG');
      putImage(box, relStandard, gray, 'STD');
      const image = makeSourceImage({
        id: 'img-40',
        relPath: relStandard,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
      });
      const notebook = makeNotebook({ id: 'nb-misc' });
      const detectOnly = await ensureImageOrientation(notebook, image, 'key', {
        root,
        imageOps: box.ops,
        now: () => 17000,
        detectOnly: true,
        allowVision: false,
      });
      t.ok(detectOnly.skipped, 'detectOnly 不写盘（skipped=true）');
      t.eq(detectOnly.rotation, 270, 'detectOnly 返回建议旋转 270°');
      t.ok(!image.orientationChecked, 'detectOnly 不标记 orientationChecked');
      t.eq(box.calls.filter((call) => call.kind === 'rotateTo').length, 0, 'detectOnly 不做像素旋转');
      t.eq(image.orientation, undefined, 'detectOnly 不创建方向记录');

      // 标准图文件缺失：applyOrientation 必须安全失败且不碰原图
      const missing = makeSourceImage({
        id: 'img-missing',
        relPath: '03-数据/notebooks/nb-misc/images/missing.jpg',
        width: 100,
        height: 100,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
      });
      const originalBytesBefore = fs.readFileSync(path.join(root, relOriginal));
      const failed = applyOrientation('nb-misc', missing, 90, { method: 'local' }, { root, imageOps: box.ops });
      t.ok(!failed.ok, '标准图缺失时 applyOrientation 返回失败');
      t.contains(failed.error ?? '', '标准图', '失败原因包含标准图缺失');
      t.eq(
        sha256Buffer(fs.readFileSync(path.join(root, relOriginal))),
        sha256Buffer(originalBytesBefore),
        '失败时原图不受影响',
      );

      // 导入记录工具
      const importRecord = orientationRecordForImport({
        exifOrientation: 6,
        originalSize: { width: 400, height: 300 },
        now: 18000,
      });
      t.eq(importRecord.exifOrientation, 6, '导入记录 exifOrientation');
      t.eq(importRecord.exifRotation, 90, '导入记录 exifRotation');
      t.eq(importRecord.appliedRotation, 0, '导入记录 appliedRotation=0');
      t.eq(importRecord.method, 'exif', '导入记录 method=exif');
      t.eq(
        readSourceExifOrientation(fixturePath('exif/exif-orientation-06.jpg')),
        6,
        'readSourceExifOrientation 读取文件 EXIF',
      );
    } finally {
      removeTempDir(root);
    }
  }

  t.section('orientation：全局 settings provider（Track F 注册 getApiSettings）');
  {
    const root = makeTempDir('atlas-orient-provider-');
    try {
      const box = makeFakeOps(root);
      const { gray } = grayFixture('math-01', 0);
      const relOriginal = '03-数据/notebooks/nb-provider/originals/img-41.jpg';
      const relStandard = '03-数据/notebooks/nb-provider/images/img-41.jpg';
      putImage(box, relOriginal, gray, 'ORIG');
      putImage(box, relStandard, gray, 'STD');
      const image = makeSourceImage({
        id: 'img-41',
        relPath: relStandard,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOriginal,
        originalWidth: gray.width,
        originalHeight: gray.height,
        orientation: createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      const fakeSettings: ApiSettings = {
        provider: 'test',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'test-model',
        visionModel: 'test-vision',
        temperature: 0,
        maxTokens: 16,
        jsonMode: true,
        concurrency: 1,
        timeoutSec: 1,
      };
      setOrientationSettingsProvider(() => fakeSettings);
      let receivedSettings: ApiSettings | undefined;
      const outcome = await ensureImageOrientation(makeNotebook({ id: 'nb-provider' }), image, 'key', {
        root,
        imageOps: box.ops,
        now: () => 19000,
        visionDetector: async (request) => {
          receivedSettings = request.settings;
          return { rotation: 0, raw: '{"rotation":"upright"}' };
        },
      });
      t.eq(receivedSettings, fakeSettings, '未传 settings 时视觉请求使用全局 provider 的设置');
      t.ok(!outcome.rotated, '正立页不旋转');
    } finally {
      setOrientationSettingsProvider(null);
      removeTempDir(root);
    }
  }

  t.section('ensureImageOrientation 端到端：fixture 90/270 全部自动转正（0 视觉调用）');
  {
    const root = makeTempDir('atlas-orient-e2e-');
    try {
      const box = makeFakeOps(root);
      let total = 0;
      let corrected = 0;
      let highAuto = 0;
      let preview = 0;
      const failures: string[] = [];
      for (const entry of grayFixtureData.entries) {
        const expected = entry.expectedAppliedRotation;
        if (expected !== 90 && expected !== 270) continue;
        total += 1;
        const uprightEntry = grayFixtureData.entries.find(
          (item) => item.pageId === entry.pageId && item.rotation === 0,
        );
        if (!uprightEntry) {
          failures.push(`${entry.file} 缺少正立基准`);
          continue;
        }
        const sidewaysGray: GrayImage = {
          width: entry.width,
          height: entry.height,
          data: loadGrayFixture(entry),
        };
        const uprightGray: Pixels = {
          width: uprightEntry.width,
          height: uprightEntry.height,
          data: loadGrayFixture(uprightEntry),
        };
        const slug = `${entry.pageId}-${entry.rotation}`.replace(/[^a-z0-9-]/gi, '-');
        const notebookId = `nb-e2e-${slug}`;
        const relOriginal = `03-数据/notebooks/${notebookId}/originals/${slug}.jpg`;
        const relStandard = `03-数据/notebooks/${notebookId}/images/${slug}.jpg`;
        putImage(box, relOriginal, sidewaysGray, 'ORIG');
        const absStandard = putImage(box, relStandard, sidewaysGray, 'STD');
        const image = makeSourceImage({
          id: slug,
          relPath: relStandard,
          thumbRelPath: `03-数据/notebooks/${notebookId}/thumbs/${slug}.jpg`,
          width: sidewaysGray.width,
          height: sidewaysGray.height,
          originalRelPath: relOriginal,
          originalWidth: sidewaysGray.width,
          originalHeight: sidewaysGray.height,
          orientation: createOrientationRecord({
            originalSize: { width: sidewaysGray.width, height: sidewaysGray.height },
            standardSize: { width: sidewaysGray.width, height: sidewaysGray.height },
            now: 0,
          }),
        });
        const notebook = makeNotebook({ id: notebookId });
        let visionCalls = 0;
        const outcome = await ensureImageOrientation(notebook, image, 'key', {
          root,
          imageOps: box.ops,
          now: () => 15000,
          visionDetector: async () => {
            visionCalls += 1;
            return { rotation: 0, raw: '{}' };
          },
        });
        if (visionCalls !== 0) failures.push(`${entry.file} 不应调用视觉模型`);
        if (!outcome.rotated || outcome.appliedRotation !== expected) {
          failures.push(`${entry.file} 未按 ${expected}° 转正（rotated=${outcome.rotated} applied=${outcome.appliedRotation}）`);
          continue;
        }
        const standardPixels = box.pixels.get(absStandard) as Pixels;
        if (sha256Buffer(standardPixels.data) !== sha256Buffer(uprightGray.data)) {
          failures.push(`${entry.file} 转正后像素与正立基准不一致`);
          continue;
        }
        corrected += 1;
        if (outcome.decision === 'auto') highAuto += 1;
        if (outcome.decision === 'preview') preview += 1;
        if (outcome.method !== 'local') failures.push(`${entry.file} method 应为 local（实际 ${outcome.method}）`);
      }
      t.eq(failures, [], '90/270 端到端全部转正且像素等于正立基准');
      t.eq(corrected, total, `90/270 端到端自动转正 ${corrected}/${total}`);
      t.eq(total, 10, '端到端样本数 10（真实 6 + 合成 4）');
      t.note(
        `ensure 端到端：90/270 自动转正 ${corrected}/${total}=${((corrected / total) * 100).toFixed(1)}%，视觉调用 0；decision auto=${highAuto} preview=${preview}`,
      );
    } finally {
      removeTempDir(root);
    }

    // 0/180 不自动旋转（误旋转必须为 0）
    const safeRoot = makeTempDir('atlas-orient-safe-');
    try {
      const safeBox = makeFakeOps(safeRoot);
      let total = 0;
      let wronglyRotated = 0;
      const failures: string[] = [];
      for (const entry of grayFixtureData.entries) {
        const expected = entry.expectedAppliedRotation;
        if (expected === 90 || expected === 270) continue;
        total += 1;
        const gray: GrayImage = { width: entry.width, height: entry.height, data: loadGrayFixture(entry) };
        const slug = `${entry.pageId}-${entry.rotation}-safe`.replace(/[^a-z0-9-]/gi, '-');
        const notebookId = `nb-safe-${slug}`;
        const relOriginal = `03-数据/notebooks/${notebookId}/originals/${slug}.jpg`;
        const relStandard = `03-数据/notebooks/${notebookId}/images/${slug}.jpg`;
        putImage(safeBox, relOriginal, gray, 'ORIG');
        putImage(safeBox, relStandard, gray, 'STD');
        const image = makeSourceImage({
          id: slug,
          relPath: relStandard,
          width: gray.width,
          height: gray.height,
          originalRelPath: relOriginal,
          originalWidth: gray.width,
          originalHeight: gray.height,
          orientation: createOrientationRecord({
            originalSize: { width: gray.width, height: gray.height },
            standardSize: { width: gray.width, height: gray.height },
            now: 0,
          }),
        });
        const notebook = makeNotebook({ id: notebookId });
        const outcome = await ensureImageOrientation(notebook, image, 'key', {
          root: safeRoot,
          imageOps: safeBox.ops,
          now: () => 16000,
          allowVision: false,
        });
        if (outcome.rotated || outcome.rotation !== 0) {
          wronglyRotated += 1;
          failures.push(`${entry.file} 被误旋转 ${outcome.rotation}°`);
        }
        if (image.orientation?.appliedRotation !== 0) failures.push(`${entry.file} appliedRotation≠0`);
      }
      t.eq(failures, [], '0/180/横版/低光/倾斜均不自动旋转');
      t.eq(wronglyRotated, 0, `非横转竖误旋转 ${wronglyRotated}/${total}（目标 ≤0.5%）`);
      t.ok(total >= 13, `安全样本数 ${total} ≥ 13`);
      t.note(`ensure 安全性：0/180/横版/低光/倾斜 误旋转 ${wronglyRotated}/${total}=0.0%`);
    } finally {
      removeTempDir(safeRoot);
    }
  }

  /* ================================================================ */
  t.section('rotateImageByUser / applyUpsideDownCorrection：旋转 + 坐标同步');
  {
    const root = makeTempDir('atlas-orient-user-');
    try {
      const { gray } = grayFixture('math-02', 0);
      const box = makeFakeOps(root);
      const relOrig = '03-数据/notebooks/nb-user/originals/img-30.jpg';
      const relStd = '03-数据/notebooks/nb-user/images/img-30.jpg';
      putImage(box, relOrig, gray, 'ORIG');
      putImage(box, relStd, gray, 'STD');
      const image = makeSourceImage({
        id: 'img-30',
        relPath: relStd,
        width: gray.width,
        height: gray.height,
        originalRelPath: relOrig,
        originalWidth: gray.width,
        originalHeight: gray.height,
        orientation: createOrientationRecord({
          originalSize: { width: gray.width, height: gray.height },
          standardSize: { width: gray.width, height: gray.height },
          now: 0,
        }),
      });
      const question: any = {
        id: 'q-30',
        number: '1',
        page: 1,
        type: '解答题',
        original: '',
        options: [],
        answer: '',
        steps: [],
        knowledgePoints: [],
        formulas: [],
        source: '',
        analysis: '',
        image: null,
        sourceImageId: image.id,
        bbox: [0.1, 0.2, 0.3, 0.4],
        confidence: 'high',
        subjectKind: 'stem',
        createdAt: 1,
      };
      const notebook = makeNotebook({
        id: 'nb-user',
        sourceImages: [image],
        questions: [question] as any,
        highlights: [
          {
            id: 'h-30',
            text: '',
            note: '',
            page: 1,
            book: null,
            image: null,
            sourceImageId: image.id,
            bbox: [0.2, 0.3, 0.2, 0.1],
            createdAt: 1,
          },
        ] as any,
      });
      const result = rotateImageByUser(notebook, image, 90, { root, imageOps: box.ops, now: () => 11000 });
      t.ok(result.ok, 'rotateImageByUser 成功');
      t.eq(result.transposed.questions, 1, '手动旋转同步 1 道题');
      t.eq(result.transposed.highlights, 1, '手动旋转同步 1 条画书');
      t.ok(bboxEquals(question.bbox, rotateRect([0.1, 0.2, 0.3, 0.4], 90) as BBox), '题目 bbox 按 90° 同步');
      t.ok(
        bboxEquals(notebook.highlights[0].bbox, rotateRect([0.2, 0.3, 0.2, 0.1], 90) as BBox),
        '画书 bbox 按 90° 同步',
      );
      t.eq(image.orientation?.appliedRotation, 90, '用户旋转 appliedRotation=90');
      t.eq(image.orientation?.userOverride, true, 'userOverride=true');
      t.eq(image.orientation?.method, 'user', 'method=user');
      t.eq([image.width, image.height], [gray.height, gray.width], '用户旋转后标准图尺寸');
      // 非法角度
      const invalid = rotateImageByUser(notebook, image, 45, { root, imageOps: box.ops });
      t.ok(!invalid.ok, '45° 非法旋转被拒绝');
      // 360 归一化后 = 0，也应拒绝（no-op 用 force 重检而不是 rotateImageByUser）
      t.eq(image.orientation?.appliedRotation, 90, '非法旋转不修改记录');

      // 主识别 180 校正
      const flipNotebook = makeNotebook({
        id: 'nb-flip',
        sourceImages: [image],
        questions: [question] as any,
        highlights: [notebook.highlights[0]],
      });
      const flipResult = applyUpsideDownCorrection(flipNotebook, image, { root, imageOps: box.ops, now: () => 12000 });
      t.ok(flipResult.ok, 'applyUpsideDownCorrection 成功');
      t.eq(flipResult.transposed.questions, 1, '180 校正同步题目坐标');
      t.eq(image.orientation?.appliedRotation, addRotation(90, 180), '180 后总旋转 = 270');
      t.ok(
        bboxEquals(question.bbox, rotateRect([0.1, 0.2, 0.3, 0.4], 270) as BBox),
        '两次旋转（90°+180°=270°）后 bbox 同步到 270°',
      );
    } finally {
      removeTempDir(root);
    }
  }
}
