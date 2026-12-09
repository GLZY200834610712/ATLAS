/**
 * Track B · 六阶段逐级验证 / 本地校验单元 / 预算与缓存 / hydration / 调试 SVG
 *
 * 本文件不依赖 fixture 像素，用合成 GrayImage + 最小假页面对每个恢复阶段单独造场景，
 * 证明「阶段 1~6 各自可独立成功」「失败进入下一阶段」「预算/缓存有上限」「不需要模型也能本地修复旧数据」。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from './helpers';
import {
  fixturePath,
  loadNotebookFixture,
  makeTempDir,
  removeTempDir,
} from './helpers';
import type { BBox, Notebook, QuestionItem } from '../shared/types';
import type { GrayImage } from '../electron/lib/pagevision-core';
import {
  MAX_CANDIDATES_PER_PAGE,
  MAX_PAGE_VLM_CALLS,
  MemoryOcrBlockCache,
  OCR_CACHE_TTL_MS,
  READBACK_BATCH_SIZE,
  RECOVERY_REPORT_PREFIX,
  cropStatusFromScreenshotStatus,
  deriveLegacyTrace,
  screenshotStatusFromCropStatus,
  type ImageOps,
  type RecoveryOptions,
  type TraceImageData,
  type TracePageImage,
  type VisionAdapter,
} from '../electron/lib/question-trace';
import { recoverPageCrops } from '../electron/lib/question-trace';
import {
  BORDER_INK_LIMIT,
  MIN_CROP_HEIGHT,
  MIN_CROP_WIDTH,
  STEM_SIMILARITY_THRESHOLD,
  bigramContainment,
  bigramSimilarity,
  extractMainNumber,
  extractSubNumber,
  isPreciseValidation,
  numbersMatch,
  stemSimilarity,
  validateLocal,
  validateQuestionCrop,
  validateWithoutReadback,
} from '../electron/lib/trace-validate';
import { renderValidationSvg, shortQuestionId } from '../electron/lib/crop-audit-svg';

/* ------------------------------------------------------------------ */
/* 合成页面 / 假适配器                                                   */
/* ------------------------------------------------------------------ */

interface SyntheticBlock {
  type: 'number' | 'stem' | 'options' | 'formula';
  bbox: BBox;
  text: string;
  optionCount?: number;
}

interface SyntheticPage {
  size: { width: number; height: number };
  blocks: SyntheticBlock[];
}

function makeSyntheticGray(
  width: number,
  height: number,
  lines: Array<{ x: number; y: number; w: number; h: number }>,
): GrayImage {
  const data = new Uint8Array(width * height).fill(246);
  for (const line of lines) {
    const left = Math.max(0, Math.round(line.x * width));
    const top = Math.max(0, Math.round(line.y * height));
    const right = Math.min(width, Math.round((line.x + line.w) * width));
    const bottom = Math.min(height, Math.round((line.y + line.h) * height));
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) data[y * width + x] = (x + y) % 8 === 0 ? 205 : 30;
    }
  }
  return { width, height, data };
}

function pageLines(page: SyntheticPage): Array<{ x: number; y: number; w: number; h: number }> {
  const lines: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const block of page.blocks) {
    lines.push({
      x: block.bbox[0] + block.bbox[2] * 0.04,
      y: block.bbox[1] + block.bbox[3] * 0.3,
      w: block.bbox[2] * 0.9,
      h: Math.max(2 / page.size.height, (block.bbox[3] * 0.4)),
    });
  }
  return lines;
}

function areaOf(bbox: number[]): number {
  return Math.max(1e-9, bbox[2] * bbox[3]);
}

function intersectRatio(crop: BBox, block: number[]): number {
  const left = Math.max(crop[0], block[0]);
  const top = Math.max(crop[1], block[1]);
  const right = Math.min(crop[0] + crop[2], block[0] + block[2]);
  const bottom = Math.min(crop[1] + crop[3], block[1] + block[3]);
  if (right <= left || bottom <= top) return 0;
  return ((right - left) * (bottom - top)) / areaOf(block);
}

function cropGrayOf(page: SyntheticPage, bbox: BBox): GrayImage {
  const width = Math.max(8, Math.round(bbox[2] * page.size.width));
  const height = Math.max(8, Math.round(bbox[3] * page.size.height));
  const lines = pageLines(page)
    .filter((line) => {
      const b = [line.x, line.y, line.w, line.h];
      return intersectRatio(bbox, b) > 0;
    })
    .map((line) => ({
      x: (line.x - bbox[0]) / bbox[2],
      y: (line.y - bbox[1]) / bbox[3],
      w: line.w / bbox[2],
      h: line.h / bbox[3],
    }));
  return makeSyntheticGray(width, height, lines);
}

interface StageFlags {
  blocks?: boolean;
  anchors?: boolean;
  layout?: boolean;
  detect?: boolean;
}

interface FakeEnvironment {
  page: SyntheticPage;
  image: TracePageImage;
  flags: StageFlags;
  counts: { locateBlocks: number; locateAnchors: number; analyzeLayout: number; detectRegion: number; readback: number };
  crops: Map<string, BBox>;
  vision: VisionAdapter;
  imageOps: ImageOps;
}

function readbackFor(
  page: SyntheticPage,
  bbox: BBox,
): {
  numbers: string[];
  text: string;
  optionCount: number | null;
  truncated: boolean;
  complete: boolean;
} {
  const visible = page.blocks.map((block) => ({ block, ratio: intersectRatio(bbox, block.bbox) }));
  const numbers = visible
    .filter((item) => item.block.type === 'number' && item.ratio >= 0.5)
    .map((item) => item.block.text);
  const texts: string[] = [];
  let cut = false;
  for (const item of visible) {
    if (item.block.type === 'number') continue;
    if (item.ratio >= 0.6) texts.push(item.block.text);
    else if (item.ratio >= 0.2) {
      texts.push(item.block.text.slice(0, Math.max(3, Math.floor(item.block.text.length * item.ratio))));
      cut = true;
    }
  }
  const optionCount = visible
    .filter((item) => item.block.type === 'options' && item.ratio >= 0.6 && item.block.optionCount)
    .map((item) => item.block.optionCount as number)
    .reduce<number | null>((best, value) => (best === null ? value : Math.max(best, value)), null);
  return {
    numbers,
    text: texts.join('\n'),
    optionCount,
    truncated: cut && numbers.length <= 1,
    complete: numbers.length > 0,
  };
}

function unionBlocks(blocks: SyntheticBlock[]): BBox {
  const left = Math.min(...blocks.map((block) => block.bbox[0]));
  const top = Math.min(...blocks.map((block) => block.bbox[1]));
  const right = Math.max(...blocks.map((block) => block.bbox[0] + block.bbox[2]));
  const bottom = Math.max(...blocks.map((block) => block.bbox[1] + block.bbox[3]));
  return [left, top, right - left, bottom - top];
}

function makeEnvironment(options: {
  page: SyntheticPage;
  flags: StageFlags;
  sourceMissing?: boolean;
  noPageFallback?: boolean;
  questionNumber?: string;
  /** v1.5.3：强制读回返回“疑似截断”，用于验证自动扩边修复。 */
  forceReadbackTruncated?: boolean;
}): FakeEnvironment {
  const { page, flags } = options;
  const number = options.questionNumber ?? '1.1';
  const pageWidth = page.size.width;
  const pageHeight = page.size.height;
  const image: TracePageImage = {
    id: 'synthetic-image',
    relPath: '03-数据/notebooks/synthetic/images/page-1.jpg',
    page: 3,
    standardWidth: pageWidth,
    standardHeight: pageHeight,
    originalWidth: pageWidth,
    originalHeight: pageHeight,
    orientation: 0,
  };
  const sourceMissing = options.sourceMissing === true;
  const blocks = page.blocks;
  const numberBlock = blocks.find((block) => block.type === 'number');
  const env: FakeEnvironment = {
    page,
    image,
    flags,
    counts: { locateBlocks: 0, locateAnchors: 0, analyzeLayout: 0, detectRegion: 0, readback: 0 },
    crops: new Map(),
    vision: undefined as unknown as VisionAdapter,
    imageOps: undefined as unknown as ImageOps,
  };
  env.vision = {
    locateBlocks: async () => {
      env.counts.locateBlocks += 1;
      if (flags.blocks === false) return { blocks: [] };
      return {
        blocks: blocks.map((block) => ({
          text: block.text,
          bbox: block.bbox,
          isNumber: block.type === 'number',
          number: block.type === 'number' ? block.text : null,
        })),
      };
    },
    locateAnchors: async (_page: TraceImageData, targets) => {
      env.counts.locateAnchors += 1;
      if (flags.anchors === false) return { anchors: [] };
      const anchors = [];
      for (const target of targets) {
        if (!numberBlock) continue;
        anchors.push({ number: target.number, bbox: numberBlock.bbox, confidence: 'high' as const });
      }
      return { anchors };
    },
    analyzeLayout: async () => {
      env.counts.analyzeLayout += 1;
      if (flags.layout === false) return { columns: [], entries: [] };
      return {
        columns: [[0, 0, 1, 1] as BBox],
        entries: numberBlock
          ? [{ number, bbox: numberBlock.bbox, order: 0 }]
          : [],
      };
    },
    detectRegion: async () => {
      env.counts.detectRegion += 1;
      if (flags.detect === false) return { bbox: null };
      const content = blocks.filter((block) => block.type !== 'number');
      if (!content.length) return { bbox: null };
      return { bbox: unionBlocks(blocks), confidence: 'high' as const };
    },
    readbackCandidates: async (candidates) => {
      env.counts.readback += 1;
      const result = new Map<string, ReturnType<typeof readbackFor>>();
      for (const candidate of candidates) {
        const bbox = candidate.key.split(',').map(Number) as BBox;
        const base = readbackFor(page, bbox);
        result.set(
          candidate.key,
          options.forceReadbackTruncated
            ? {
                ...base,
                numbers: [number],
                text: '求函数 f(x)=x^2+2x+1 的最小值，并说明理由。',
                truncated: true,
              }
            : base,
        );
      }
      return result;
    },
  };
  env.imageOps = {
    exists(relPath: string): boolean {
      if (sourceMissing && relPath === image.relPath) return false;
      return true;
    },
    dimensions(relPath: string): { width: number; height: number } | null {
      if (sourceMissing && relPath === image.relPath) return null;
      return { width: pageWidth, height: pageHeight };
    },
    pageImage(): TraceImageData | null {
      if (sourceMissing) return null;
      return { base64: Buffer.from('fake-page').toString('base64'), mime: 'image/jpeg', width: pageWidth, height: pageHeight };
    },
    pageGray(): GrayImage | null {
      if (sourceMissing) return null;
      return makeSyntheticGray(pageWidth, pageHeight, pageLines(page));
    },
    cropBuffer(_relPath: string, bbox: BBox) {
      if (sourceMissing) return null;
      return {
        base64: Buffer.alloc(1200, 3).toString('base64'),
        width: Math.max(8, Math.round(bbox[2] * pageWidth)),
        height: Math.max(8, Math.round(bbox[3] * pageHeight)),
      };
    },
    cropGray(_relPath: string, bbox: BBox) {
      if (sourceMissing) return null;
      const gray = cropGrayOf(page, bbox);
      return { width: gray.width, height: gray.height, gray };
    },
    cropFile(_relPath: string, bbox: BBox, cropId: string): string | null {
      if (sourceMissing) return null;
      const rel = `03-数据/notebooks/synthetic/crops/${cropId}.jpg`;
      env.crops.set(rel, [...bbox] as BBox);
      return rel;
    },
    pageFallback(_relPath: string, bbox: BBox | null, cropId: string): string | null {
      if (options.noPageFallback) return null;
      const rel = `03-数据/notebooks/synthetic/crops/${cropId}.jpg`;
      env.crops.set(rel, bbox ? ([...bbox] as BBox) : [0, 0, 1, 1]);
      return rel;
    },
  };
  return env;
}

function makeQuestion(number = '1.1', bbox: BBox | null = [0.1, 0.2, 0.8, 0.12]): QuestionItem {
  return {
    id: 'q-synthetic',
    number,
    page: 3,
    type: '解答题',
    original: '求函数 f(x)=x^2+2x+1 的最小值，并说明理由。',
    options: [],
    answer: '0',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: null,
    sourceImageId: 'synthetic-image',
    bbox,
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: Date.now(),
  };
}

function basePage(): SyntheticPage {
  return {
    size: { width: 300, height: 400 },
    blocks: [
      { type: 'number', bbox: [0.1, 0.2, 0.1, 0.03], text: '1.1' },
      { type: 'stem', bbox: [0.22, 0.2, 0.7, 0.1], text: '求函数 f(x)=x^2+2x+1 的最小值，并说明理由。' },
      { type: 'options', bbox: [0.12, 0.3, 0.76, 0.04], text: 'A. 0  B. 1  C. -1  D. 2', optionCount: 4 },
    ],
  };
}

async function runEngine(options: {
  page?: SyntheticPage;
  question?: QuestionItem;
  flags?: StageFlags;
  recovery?: RecoveryOptions;
  sourceMissing?: boolean;
  noPageFallback?: boolean;
  cache?: MemoryOcrBlockCache;
  validationDir?: string;
  forceReadbackTruncated?: boolean;
}) {
  const page = options.page ?? basePage();
  const question = options.question ?? makeQuestion();
  const env = makeEnvironment({
    page,
    flags: options.flags ?? {},
    sourceMissing: options.sourceMissing,
    noPageFallback: options.noPageFallback,
    questionNumber: question.number,
    forceReadbackTruncated: options.forceReadbackTruncated,
  });
  const result = await recoverPageCrops({
    notebook: { id: 'synthetic-notebook', kind: 'stem' },
    image: env.image,
    questions: [question],
    deps: {
      vision: env.vision,
      imageOps: env.imageOps,
      ocrCache: options.cache ?? new MemoryOcrBlockCache(),
      dirs: options.validationDir ? { validationDir: options.validationDir } : undefined,
      log: (): void => undefined,
      now: () => 1_700_000_000_000,
    },
    options: options.recovery,
  });
  return { env, result, record: result.questions[0] };
}

/* ------------------------------------------------------------------ */
/* 测试主体                                                              */
/* ------------------------------------------------------------------ */

export default async function run(t: TestContext): Promise<void> {
  /* ---------------------------------------------------------------- */
  t.section('本地校验 · 空白 / 贴边墨迹 / bbox 越界 / 尺寸 / 方向 / 溯源');
  {
    const question = { number: '1.1', original: '求函数 f(x)=x^2+2x+1 的最小值。', options: [] };
    const blankGray = makeSyntheticGray(200, 60, []);
    const blankValidation = validateQuestionCrop(
      question,
      { path: 'blank.jpg', bbox: [0.1, 0.2, 0.8, 0.12], width: 200, height: 60, gray: blankGray, exists: true },
      { numbers: ['1.1'], text: '求函数 f(x) 的最小值', truncated: false },
      {},
    );
    t.eq(blankValidation.checks.blank, false, '空白图必须被识别');
    t.eq(blankValidation.passed, false, '空白图不能通过校验');
    t.ok((blankValidation.note ?? '').includes('空白'), '空白失败原因应可读');

    // 贴边墨迹：文字行被裁掉下半截 → borderInkDensity 超阈值。
    const cutGray = makeSyntheticGray(200, 40, [{ x: 0, y: 0.82, w: 1, h: 0.18 }]);
    const cutLocal = validateLocal(question, {
      path: 'cut.jpg',
      bbox: [0.1, 0.2, 0.8, 0.12],
      width: 200,
      height: 40,
      gray: cutGray,
      exists: true,
    });
    t.ok(cutLocal.checks.borderTruncated === true, `贴边墨迹应触发截断风险（borderInk=${cutLocal.checks.borderInk}）`);
    t.ok(Number(cutLocal.checks.borderInk) > BORDER_INK_LIMIT, '贴边墨迹密度应超过阈值常量');

    const outOfRange = validateQuestionCrop(
      question,
      { path: 'oob.jpg', bbox: [0.9, 0.9, 0.3, 0.3], width: 90, height: 90, gray: cutGray, exists: true },
      { numbers: ['1.1'], text: '求函数' },
      {},
    );
    t.eq(outOfRange.checks.bbox, false, 'bbox 越界必须判非法');
    t.eq(outOfRange.passed, false, 'bbox 越界不能通过校验');

    const tiny = validateQuestionCrop(
      question,
      { path: 'tiny.jpg', bbox: [0.1, 0.2, 0.05, 0.02], width: MIN_CROP_WIDTH - 4, height: MIN_CROP_HEIGHT - 4, gray: cutGray },
      { numbers: ['1.1'], text: '求函数' },
      {},
    );
    t.eq(tiny.checks.file, false, '过小的截图必须判为不可用');

    const thin = validateQuestionCrop(
      question,
      { path: 'thin.jpg', bbox: [0.1, 0.2, 0.98, 0.01], width: 500, height: 5, gray: cutGray, exists: true },
      { numbers: ['1.1'], text: '求函数' },
      {},
    );
    t.eq(thin.checks.bbox, false, '异常宽高比（细条）必须判 bbox 异常');

    const sizeMismatch = validateQuestionCrop(
      question,
      {
        path: 'size.jpg',
        bbox: [0.1, 0.2, 0.8, 0.12],
        width: 400,
        height: 200,
        sourceWidth: 300,
        sourceHeight: 400,
        gray: makeSyntheticGray(400, 200, [{ x: 0, y: 0.2, w: 1, h: 0.3 }]),
        exists: true,
      },
      { numbers: ['1.1'], text: '求函数 f(x)=x^2+2x+1 的最小值。' },
      {},
    );
    t.eq(sizeMismatch.checks.sizeMatch, false, '截图像素尺寸与 bbox×源图不一致必须记录');

    const wrongDirection = validateQuestionCrop(
      question,
      { path: 'dir.jpg', bbox: [0.1, 0.2, 0.8, 0.12], width: 240, height: 48, gray: cutGray, exists: true },
      { numbers: ['1.1'], text: '求函数 f(x)=x^2+2x+1 的最小值。' },
      { orientationOk: false },
    );
    t.eq(wrongDirection.checks.orientation, false, '方向异常必须判失败');
    t.eq(wrongDirection.passed, false, '方向异常不能通过校验');

    const untraceable = validateQuestionCrop(
      question,
      { path: 'trace.jpg', bbox: [0.1, 0.2, 0.8, 0.12], width: 240, height: 48, gray: cutGray, exists: true },
      { numbers: ['1.1'], text: '求函数' },
      { traceable: false, requireTraceable: true },
    );
    t.eq(untraceable.checks.traceable, false, '溯源信息不完整必须记录');
    t.eq(untraceable.passed, false, '要求可追溯时信息不完整不能通过');
  }

  /* ---------------------------------------------------------------- */
  t.section('本地校验 · 错误读回 / 题号题干全错 / 截断 / PENDING 语义');
  {
    const question = {
      number: '1.1',
      original: '求函数 f(x)=x^2+2x+1 的最小值。',
      options: ['A. 0', 'B. 1', 'C. -1', 'D. 2'],
    };
    const gray = makeSyntheticGray(240, 48, [{ x: 0.02, y: 0.2, w: 0.9, h: 0.4 }]);
    const crop = {
      path: 'crop.jpg',
      bbox: [0.1, 0.2, 0.8, 0.12] as BBox,
      width: 240,
      height: 48,
      sourceWidth: 300,
      sourceHeight: 400,
      gray,
      exists: true,
      decodable: true,
    };

    const wrongNumber = validateQuestionCrop(
      question,
      crop,
      { numbers: ['2.9'], text: '计算行列式 |1 2; 3 4|', optionCount: 0, truncated: false },
      { expectedOptions: 4 },
    );
    t.eq(wrongNumber.checks.crossQuestion, false, '出现别的题号且没有本题号 → crossQuestion=false');
    t.eq(wrongNumber.passed, false, '错误读回必须判不通过');
    t.ok((wrongNumber.note ?? '').includes('其他题'), '错误读回应给出“关联到其他题”原因');

    const bothMismatch = validateQuestionCrop(
      question,
      crop,
      { numbers: [], text: '完全无关的内容', optionCount: 0, truncated: false },
      { expectedOptions: 4 },
    );
    t.eq(bothMismatch.passed, false, '题号与题干都对不上必须不通过');

    const stemOnlyMismatch = validateQuestionCrop(
      question,
      crop,
      { numbers: ['1.1'], text: '完全无关的内容', optionCount: 0, truncated: false },
      { expectedOptions: 4 },
    );
    t.eq(stemOnlyMismatch.passed, true, '题号命中时不应硬失败（可 PENDING_REVIEW）');
    t.eq(isPreciseValidation(stemOnlyMismatch), false, '题干对不上不能算精准截图');

    const truncated = validateQuestionCrop(
      question,
      crop,
      { numbers: ['1.1'], text: '求函数 f(x)=x^2+2x+1 的最小值。', optionCount: 0, truncated: true },
      { expectedOptions: 4 },
    );
    t.eq(truncated.checks.truncated, false, '读回截断必须记录');
    t.eq(isPreciseValidation(truncated), false, '截断截图不能算精准截图');

    const optionsMismatch = validateQuestionCrop(
      question,
      crop,
      { numbers: ['1.1'], text: '求函数 f(x)=x^2+2x+1 的最小值。', optionCount: 2, truncated: false },
      { expectedOptions: 4 },
    );
    t.eq(optionsMismatch.checks.optionsKnown, true, '读回选项数可用时必须比较');
    t.eq(optionsMismatch.checks.options, false, '选项数量不匹配应扣分记录');
    t.ok(optionsMismatch.passed, '选项数量是软规则（可 PENDING_REVIEW）');

    const englishWrongNumber = validateQuestionCrop(
      { number: '1', original: 'What is the main idea of the passage?', options: [] },
      crop,
      { numbers: ['2', '3'], text: 'What is the main idea of the passage?', optionCount: 0, truncated: false },
      { kind: 'english', numberUnreliable: true },
    );
    t.eq(englishWrongNumber.checks.number, true, '英语题号不可靠：题号检查降为题干证据');
    t.ok(englishWrongNumber.passed, '英语题号重复不应硬失败');

    const noReadback = validateWithoutReadback(
      { number: '1.1' },
      { ...crop, bbox: [0.1, 0.2, 0.8, 0.12] },
      {},
    );
    t.eq(noReadback.checks.readback, false, '无读回时 readback 标记为 false');
    t.eq(noReadback.passed, true, '整页兜底本地可校验通过（file/blank/bbox）');
    t.eq(isPreciseValidation(noReadback), false, '无读回的整页兜底绝不等于精准截图');
  }

  /* ---------------------------------------------------------------- */
  t.section('六阶段逐级可独立成功（阶段 1~6）');
  {
    const cases: Array<{ stage: 1 | 2 | 3 | 4 | 5 | 6; status: string; flags: StageFlags; bbox: BBox | null }> = [
      { stage: 1, status: 'MATCHED', flags: { blocks: false, anchors: false, layout: false, detect: false }, bbox: [0.1, 0.2, 0.8, 0.12] },
      { stage: 2, status: 'RECOVERED', flags: { blocks: true, anchors: false, layout: false, detect: false }, bbox: null },
      { stage: 3, status: 'RECOVERED', flags: { blocks: false, anchors: true, layout: false, detect: false }, bbox: null },
      { stage: 4, status: 'RECOVERED', flags: { blocks: false, anchors: false, layout: true, detect: false }, bbox: null },
      { stage: 5, status: 'RECOVERED', flags: { blocks: false, anchors: false, layout: false, detect: true }, bbox: null },
      { stage: 6, status: 'PAGE_FALLBACK', flags: { blocks: false, anchors: false, layout: false, detect: false }, bbox: null },
    ];
    for (const testCase of cases) {
      const { record } = await runEngine({
        question: makeQuestion('1.1', testCase.bbox),
        flags: testCase.flags,
        recovery: { bandScan: false },
      });
      t.eq(record.status, testCase.status, `阶段 ${testCase.stage} 场景状态应为 ${testCase.status}`);
      t.eq(record.stage, testCase.stage, `阶段 ${testCase.stage} 场景应记录最终阶段 ${testCase.stage}`);
      t.ok(
        record.attempts.some((attempt) => attempt.stage === testCase.stage && attempt.ok),
        `阶段 ${testCase.stage} 必须有成功尝试记录`,
      );
      t.ok(Boolean(record.trace.screenshot.path), `阶段 ${testCase.stage} 必须有截图路径`);
      if (testCase.stage >= 2 && testCase.stage <= 5) {
        t.eq(record.trace.screenshot.status, 'RECOVERED', `阶段 ${testCase.stage} 应标记 RECOVERED`);
        t.ok(Boolean(record.validation?.passed), `阶段 ${testCase.stage} 恢复必须通过校验`);
        t.ok(isPreciseValidation(record.validation ?? null), `阶段 ${testCase.stage} 截图应为精准截图`);
      }
      if (testCase.stage === 6) {
        t.ok(
          (record.trace.screenshot.note ?? '').includes('整页兜底'),
          '阶段 6 的 note 必须明确“整页兜底，非精准裁剪”',
        );
        t.eq(record.trace.screenshot.validated, false, '整页兜底不得标记 validated');
        t.ok(Boolean(record.trace.screenshot.pageFallback), '整页兜底 pageFallback=true');
      }
    }
  }

  /* ---------------------------------------------------------------- */
  t.section('阶段顺序：失败必须进入下一阶段，不允许直接结束');
  {
    const { record } = await runEngine({
      question: makeQuestion('1.1', null),
      flags: { blocks: false, anchors: false, layout: false, detect: true },
      recovery: { bandScan: false },
    });
    t.eq(record.status, 'RECOVERED', '阶段 1~4 失败后阶段 5 应能恢复');
    const stageSequence = record.attempts.map((attempt) => attempt.stage);
    t.ok(stageSequence.includes(1), '必须记录阶段 1 尝试');
    t.ok(stageSequence.includes(2), '必须记录阶段 2 尝试');
    t.ok(stageSequence.includes(3), '必须记录阶段 3 尝试');
    t.ok(stageSequence.includes(4), '必须记录阶段 4 尝试');
    t.ok(stageSequence.includes(5), '必须记录阶段 5 尝试');
    t.ok(
      record.attempts.some((attempt) => attempt.stage === 1 && !attempt.ok && (attempt.reason ?? '').includes('bbox')),
      '阶段 1 无 bbox 应记录失败原因',
    );

    const limited = await runEngine({
      question: makeQuestion('1.1', null),
      flags: { blocks: false, anchors: false, layout: false, detect: true },
      recovery: { bandScan: false, maxStage: 2 },
    });
    t.ok(
      limited.record.attempts.some(
        (attempt) => attempt.stage === 3 && (attempt.reason ?? '').includes('只允许执行到阶段2'),
      ),
      'maxStage 应按配置剪断后续阶段并记录原因',
    );
    t.eq(limited.record.status, 'PAGE_FALLBACK', '阶段被剪断后必须整页兜底而不是空截图');
  }

  /* ---------------------------------------------------------------- */
  t.section('成本控制 · VLM 调用预算 / 候选上限 / 报告文件');
  {
    const budget = await runEngine({
      question: makeQuestion('1.1', null),
      flags: { blocks: true, anchors: true, layout: true, detect: true },
      recovery: { maxVlmCalls: 1, bandScan: false },
    });
    t.ok(budget.result.calls <= 1, `VLM 调用数必须 ≤ 上限（实际 ${budget.result.calls}）`);
    t.eq(budget.result.maxCalls, 1, '结果应记录调用上限');
    t.ok(
      budget.record.attempts.some((attempt) => (attempt.reason ?? '').includes('预算耗尽')),
      '预算耗尽应写入 attempts 原因',
    );
    t.ok(Boolean(budget.record.trace.screenshot.path), '预算耗尽也必须附图');
    t.ok(MAX_PAGE_VLM_CALLS >= 6, '单页调用上限常量应足够覆盖六阶段（≥6）');
    t.ok(MAX_CANDIDATES_PER_PAGE >= 16, '候选截图上限常量应 ≥16');
    t.ok(READBACK_BATCH_SIZE > 0 && READBACK_BATCH_SIZE <= 4, '读回候选必须按 ≤4 张/次批量');
    t.ok(OCR_CACHE_TTL_MS >= 24 * 60 * 60 * 1000, 'OCR 块缓存必须带有效期（≥1 天）');

    const reportDir = makeTempDir('atlas-recovery-report-');
    try {
      const outcome = await runEngine({ validationDir: reportDir });
      t.ok(Boolean(outcome.result.reportPath), '应写出恢复报告 JSON');
      if (outcome.result.reportPath) {
        const file = path.resolve(outcome.result.reportPath as string);
        t.ok(fs.existsSync(file), '恢复报告文件必须存在');
        t.ok(path.basename(file).startsWith(RECOVERY_REPORT_PREFIX), `恢复报告文件名应以 ${RECOVERY_REPORT_PREFIX} 开头`);
        const report = JSON.parse(fs.readFileSync(file, 'utf8')) as {
          questions: Array<{ attempts: unknown[]; validation?: { checks?: unknown }; status: string }>;
          stats: { total: number };
          calls: number;
          maxCalls: number;
        };
        t.eq(report.stats.total, 1, '报告应包含题目统计');
        t.eq(report.questions[0]?.status, 'MATCHED', '报告应包含最终状态');
        t.ok(Array.isArray(report.questions[0]?.attempts), '报告应包含阶段尝试');
        t.ok(Boolean(report.questions[0]?.validation?.checks), '报告应包含校验 checks');
        t.ok(report.calls >= 1, '报告应记录实际调用数');
      }
    } finally {
      removeTempDir(reportDir);
    }
  }

  /* ---------------------------------------------------------------- */
  t.section('NOT_FOUND 只允许源图缺失');
  {
    const missing = await runEngine({ sourceMissing: true, flags: {} });
    t.eq(missing.record.status, 'NOT_FOUND', '源图缺失时应为 NOT_FOUND');
    t.eq(missing.record.trace.screenshot.path, null, 'NOT_FOUND 不得伪造截图路径');
    t.eq(missing.result.stats.notFound, 1, '统计应记录 NOT_FOUND');
    t.eq(missing.result.stats.imageAttachRate, 0, '源图缺失时附图率 0');

    const noFallback = await runEngine({
      question: makeQuestion('1.1', null),
      flags: { blocks: false, anchors: false, layout: false, detect: false },
      recovery: { bandScan: false },
      noPageFallback: true,
    });
    t.eq(noFallback.record.status, 'PAGE_FALLBACK', '无法画区域框时应回退整页原图');
    t.eq(noFallback.record.trace.screenshot.path, '03-数据/notebooks/synthetic/images/page-1.jpg', '回退路径应为整页原图');
    t.ok((noFallback.record.trace.screenshot.note ?? '').includes('非精准裁剪'), '回退整页的 note 必须说明非精准');
  }

  /* ---------------------------------------------------------------- */
  t.section('旧数据推导 · 映射 / pageFallback / trace 溯源字段');
  {
    t.eq(screenshotStatusFromCropStatus('failed'), 'NOT_FOUND', 'failed → NOT_FOUND');
    t.eq(screenshotStatusFromCropStatus(undefined), undefined, '无 cropStatus 时映射为空');
    t.eq(cropStatusFromScreenshotStatus('PENDING_REVIEW'), 'unverified', 'PENDING_REVIEW → unverified');

    const pageFallbackQuestion = makeQuestion('1.2', [0.1, 0.2, 0.8, 0.12]);
    pageFallbackQuestion.image = '03-数据/notebooks/synthetic/images/page-1.jpg';
    pageFallbackQuestion.cropStatus = 'unverified';
    const image: TracePageImage = {
      id: 'synthetic-image',
      relPath: pageFallbackQuestion.image,
      page: 3,
      standardWidth: 300,
      standardHeight: 400,
      originalWidth: 300,
      originalHeight: 400,
      orientation: 0,
    };
    const derived = deriveLegacyTrace(pageFallbackQuestion, image);
    t.ok(Boolean(derived), '旧数据应能推导 trace');
    t.eq(derived?.screenshot.status, 'PENDING_REVIEW', 'unverified → PENDING_REVIEW');
    t.eq(derived?.screenshot.pageFallback, true, 'image 与源图路径相同应识别为整页兜底');
    t.eq(derived?.sourcePageId, 'synthetic-image:3', 'sourcePageId 必须是 <imageId>:<page>');
    t.eq(derived?.coordSpace, 'standard', '推导的坐标系必须是 standard');
    t.eq(derived?.originalWidth, 300, '推导原图宽度');

    const noImage = makeQuestion('1.3', null);
    noImage.image = null;
    noImage.cropStatus = 'failed';
    const failedTrace = deriveLegacyTrace(noImage, null);
    t.eq(failedTrace?.screenshot.status, 'NOT_FOUND', '无截图旧数据应为 NOT_FOUND');
    t.eq(failedTrace?.screenshot.path, null, '无截图旧数据路径为空');
  }

  /* ---------------------------------------------------------------- */
  // 共享一个临时数据根：paths.ts 会缓存 ATLAS_HOME 解析结果，测试进程内必须复用同一个根。
  const sharedDataRoot = makeTempDir('atlas-trace-data-');
  const sharedPreviousHome = process.env.ATLAS_HOME;
  process.env.ATLAS_HOME = sharedDataRoot;
  const sharedNotebookId = 'fixture-trace';
  fs.mkdirSync(path.join(sharedDataRoot, '03-数据', 'notebooks', sharedNotebookId), { recursive: true });
  fs.cpSync(
    fixturePath('data', '03-数据', 'notebooks', sharedNotebookId),
    path.join(sharedDataRoot, '03-数据', 'notebooks', sharedNotebookId),
    { recursive: true },
  );

  /* ---------------------------------------------------------------- */
  t.section('notebooks.loadNotebook · hydration 只做本地/同步修复（不调用模型）');
  {
    try {
      const notebookId = sharedNotebookId;
      const targetDir = path.join(sharedDataRoot, '03-数据', 'notebooks', notebookId);
      // 旧数据：删掉 v1.4 的 trace/screenshotStatus，只保留 1.3.0 字段。
      const notebook = loadNotebookFixture<Record<string, unknown>>('trace-fixture');
      const questions = (notebook.questions as Array<Record<string, unknown>>).map((question) => {
        const clone = { ...question };
        delete clone.trace;
        delete clone.screenshotStatus;
        delete clone.cropAttempts;
        delete clone.cropValidation;
        return clone;
      });
      notebook.questions = questions;
      fs.writeFileSync(path.join(targetDir, 'notebook.json'), JSON.stringify(notebook, null, 2), 'utf8');
      const { loadNotebook } = await import('../electron/lib/notebooks');
      const loaded = loadNotebook(notebookId);
      t.ok(Boolean(loaded), 'loadNotebook 应能加载临时笔记');
      if (loaded) {
        t.eq(loaded.questions.length, 6, '题目数量不应变化');
        for (const question of loaded.questions) {
          t.ok(Boolean(question.trace), `${question.number} 旧数据应推导出 trace`);
          t.ok(Boolean(question.screenshotStatus), `${question.number} 应补 screenshotStatus`);
          t.eq(question.trace?.questionId, question.id, 'trace.questionId 必须等于 question.id');
          t.eq(question.trace?.coordSpace, 'standard', 'hydration trace 坐标系必须是 standard');
          t.ok(Boolean(question.image), `${question.number} 有源图时不应丢失截图（image 非 null）`);
        }
        // 旧 cropStatus=failed 的题不能保持 failed 状态丢图：本地修复后应为可核对状态。
        const repaired = loaded.questions.find((question) => question.number === '1.4');
        t.ok(Boolean(repaired?.image), 'cropStatus=failed 的旧题应本地补回截图');
        t.ok(
          repaired?.screenshotStatus === 'PAGE_FALLBACK' || repaired?.screenshotStatus === 'RECOVERED',
          '旧失败题本地修复后状态应为 PAGE_FALLBACK/RECOVERED',
        );
        t.ok(Boolean(repaired?.cropWarning), '整页兜底的旧题应保留人类可读提示');
      }
    } catch (error) {
      t.fail(`hydration 测试异常：${String(error)}`);
    }
  }

  /* ---------------------------------------------------------------- */
  t.section('调试 SVG · 恢复前后对比 / 状态颜色 / question_id 短码 / 整页兜底');
  {
    const question = makeQuestion('1.1', [0.1, 0.2, 0.8, 0.12]);
    const pageFallbackQuestion = { ...makeQuestion('1.2', [0.1, 0.4, 0.8, 0.12]), id: 'q-page-fallback' };
    const traces = new Map<string, NonNullable<QuestionItem['trace']>>();
    const matchedRecord = await runEngine({});
    if (matchedRecord.record.trace) traces.set(question.id, matchedRecord.record.trace);
    const fallbackRecord = await runEngine({
      question: makeQuestion('1.2', null),
      flags: { blocks: false, anchors: false, layout: false, detect: false },
      recovery: { bandScan: false },
    });
    if (fallbackRecord.record.trace) traces.set(pageFallbackQuestion.id, fallbackRecord.record.trace);
    const svg = renderValidationSvg({
      width: 300,
      height: 400,
      imageBase64: Buffer.from('fake').toString('base64'),
      questions: [question, pageFallbackQuestion],
      traces,
      originalBboxes: new Map([
        [question.id, [0.1, 0.2, 0.8, 0.12] as BBox],
        [pageFallbackQuestion.id, [0.1, 0.4, 0.8, 0.12] as BBox],
      ]),
      highlights: [],
      status: 'partial',
      beforeAfter: true,
      recoveryReportRel: '03-数据/notebooks/x/validation/recovery-x.json',
    });
    t.ok(svg.startsWith('<svg'), 'SVG 应可生成');
    t.ok(svg.includes(shortQuestionId(question.id)), 'SVG 应包含 question_id 短码');
    t.ok(svg.includes('#30d158'), 'MATCHED 应使用绿色');
    t.ok(svg.includes('#ff3b30'), 'PAGE_FALLBACK 应使用红色');
    t.ok(svg.includes('灰虚线'), 'SVG 应包含恢复前后对比图例');
    t.ok(svg.includes('恢复报告'), 'SVG 图例应包含恢复报告路径');
    t.ok(svg.includes('stroke-dasharray="14 8"'), 'PAGE_FALLBACK 应画出整页边框');
  }

  /* ---------------------------------------------------------------- */
  t.section('校验函数常量与中文模糊匹配阈值（报告中记录）');
  {
    t.eq(STEM_SIMILARITY_THRESHOLD, 0.55, '题干相似度阈值应为 0.55');
    t.eq(BORDER_INK_LIMIT, 2.2, '贴边墨迹密度阈值应为 2.2');
    t.ok(bigramSimilarity('求函数的最小值', '求函数的最小值') === 1, '相同文本 Dice 相似度应为 1');
    t.ok(bigramContainment('求函数的最小值', '题目：求函数的最小值。') >= 0.9, '包含度应能识别题干片段');
    t.eq(extractMainNumber('1.09 (1)'), '1.09', '大纲号抽取');
    t.eq(extractSubNumber('1.09 (1)'), '1', '小题号抽取');
    t.eq(extractMainNumber('(1)'), null, '只有小题号时不应抽成大纲号');
    t.ok(numbersMatch('1.09 (1)', ['1.09', '(1)']), '拆分读回应匹配');
    const similarity = stemSimilarity('设函数 f(x)=x^2+1，求 f(2)。', '设函数 f(x)=x^2+1，求 f(2) 的值。');
    t.ok(similarity.score >= STEM_SIMILARITY_THRESHOLD, `题干相似度应达标（${similarity.score}）`);
  }

  /* ---------------------------------------------------------------- */
  t.section('生产接线可加载（crop-audit 六阶段入口 / 调试 SVG 纯函数）');
  {
    const cropAudit = await import('../electron/lib/crop-audit');
    t.eq(typeof cropAudit.auditAndAttachCrops, 'function', 'auditAndAttachCrops 必须保持导出（analyzer 依赖）');
    const svgModule = await import('../electron/lib/crop-audit-svg');
    t.eq(typeof svgModule.renderValidationSvg, 'function', 'renderValidationSvg 必须保持导出');
    t.eq(typeof svgModule.shortQuestionId, 'function', 'shortQuestionId 应导出供报告/UI 使用');
  }

  /* ---------------------------------------------------------------- */
  t.section('crop-audit 生产接线冒烟（无 API Key / Electron stub 下不崩溃、有报告）');
  {
    try {
      const { auditAndAttachCrops } = await import('../electron/lib/crop-audit');
      const notebook = loadNotebookFixture<Notebook>('trace-fixture');
      const image = notebook.sourceImages[0];
      const questions = notebook.questions.filter((question) => question.sourceImageId === image.id);
      const result = await auditAndAttachCrops(notebook, image, questions, '', []);
      t.eq(result.traces.size, questions.length, '每道题都应写回 trace');
      t.eq(result.stats.total, questions.length, '统计题目数应正确');
      // Electron stub 下 nativeImage 不可用 → 引擎判定源图不可解码，所有题 NOT_FOUND（绝不伪造精准截图）。
      t.eq(result.stats.notFound, questions.length, 'stub 环境下应全部 NOT_FOUND 而不是伪造截图');
      t.eq(result.stats.matched + result.stats.recovered, 0, '无法确认一致性时不得输出 MATCHED/RECOVERED');
      t.ok(Boolean(result.reportRel), '应写出 crop-audit JSON 报告');
      if (result.reportRel) {
        t.ok(
          fs.existsSync(path.join(sharedDataRoot, ...result.reportRel.split('/'))),
          'crop-audit 报告文件必须存在',
        );
      }
      for (const question of questions) {
        t.ok(Boolean(question.trace), `${question.number} 应写入 trace`);
        t.ok(Boolean(question.screenshotStatus), `${question.number} 应写入 screenshotStatus`);
        t.eq(question.screenshotStatus, 'NOT_FOUND', `${question.number} 源图不可解码时应 NOT_FOUND`);
        t.ok(Boolean(question.cropWarning), `${question.number} 失败时应带人类可读 warning`);
      }
      t.ok(Boolean(image.cropAudit?.checkedAt), 'image.cropAudit 应记录校验时间');
      t.ok(result.note.includes('六阶段') || result.note.includes('MATCHED'), '结果 note 应包含六阶段统计');
    } finally {
      if (sharedPreviousHome === undefined) delete process.env.ATLAS_HOME;
      else process.env.ATLAS_HOME = sharedPreviousHome;
      removeTempDir(sharedDataRoot);
    }
  }
}
