/**
 * v1.5 · 人工截图（人工框选 / 人工确认 / 重识别接回 / 防覆盖）单元测试
 *
 * 覆盖：坐标换算（含 90/180/270 原图逆变换）、多区域/合并布局、人工优先级标记、
 * 确认/跳过、重识别后按题号把人工截图接回新题、单张重识别的清理保护。
 */

import type { TestContext } from './helpers';
import {
  MAX_MANUAL_REGIONS,
  applyManualConfirmation,
  applyManualSkip,
  applyManualScreenshot,
  carryOverManualScreenshots,
  isManualScreenshotProtected,
  normalizeManualRegions,
  planManualCrop,
} from '../electron/lib/manual-crop';
import { prepareImageReanalysis } from '../electron/lib/image-rerun';
import { isManualScreenshotProtected as sharedIsProtected } from '../shared/screenshot';
import { rotateRect } from '../shared/coords';

function image(overrides: Record<string, unknown> = {}) {
  return {
    id: 'img-1',
    fileName: 'page-1.jpg',
    relPath: '03-数据/notebooks/nb/images/img-1.jpg',
    thumbRelPath: null,
    width: 1200,
    height: 1600,
    page: 3,
    status: 'done',
    error: null,
    regions: [],
    markings: [],
    addedAt: 1,
    analyzedAt: 2,
    originalRelPath: '03-数据/notebooks/nb/originals/img-1.jpg',
    originalWidth: 1200,
    originalHeight: 1600,
    orientation: {
      exifOrientation: null,
      exifRotation: 0,
      appliedRotation: 0,
      detectedRotation: 0,
      method: 'local',
      confidence: 'high',
      candidateScores: [],
      decision: 'auto',
      ambiguous180: false,
      originalSize: { width: 1200, height: 1600 },
      standardSize: { width: 1200, height: 1600 },
      checkedAt: 1,
      userOverride: false,
      log: [],
    },
    ...overrides,
  };
}

function question(overrides: Record<string, unknown> = {}) {
  return {
    id: 'q-1',
    number: '1.13 (2)',
    subpart: '2',
    parentNumber: '1.13',
    page: 3,
    type: '解答题',
    original: '题干内容',
    options: [],
    answer: '',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: '03-数据/notebooks/nb/crops/q-old.jpg',
    sourceImageId: 'img-1',
    bbox: [0.1, 0.2, 0.6, 0.15] as [number, number, number, number],
    confidence: 'medium',
    subjectKind: 'stem',
    createdAt: 1,
    ...overrides,
  };
}

function notebook(overrides: Record<string, unknown> = {}) {
  return {
    id: 'nb',
    name: '人工截图测试',
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '',
    startPage: null,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    accent: '#0a84ff',
    createdAt: 1,
    updatedAt: 1,
    status: 'ready',
    stats: { images: 1, analyzed: 1, pages: 1, questions: 1, highlights: 0, sections: 0, tokens: 0 },
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
    sourceImages: [image()],
    questions: [],
    sections: [],
    highlights: [],
    mindmap: null,
    mindmapAt: null,
    ...overrides,
  } as any;
}

export default async function run(t: TestContext): Promise<void> {
  t.section('人工区域归一化');
  const normalized = normalizeManualRegions([
    { id: 'a', x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
    { x: 10, y: 20, w: 30, h: 20 },
    { x: -0.5, y: 0.9, w: 2, h: 0.5 },
    { x: Number.NaN, y: 0.1, w: 0.1, h: 0.1 },
  ]);
  t.eq(normalized.length, 3, '非法坐标被过滤');
  t.eq(normalized[1].x, 0.1, '百分比输入自动换算');
  const clamped = normalizeManualRegions([{ x: 0.98, y: 0.98, w: 0.5, h: 0.5 }])[0];
  t.ok(clamped.x + clamped.w <= 1.0001 && clamped.y + clamped.h <= 1.0001, '越界框被 clamp 到图片内');
  const capped = normalizeManualRegions(
    Array.from({ length: MAX_MANUAL_REGIONS + 5 }, (_, index) => ({
      x: 0.01,
      y: 0.01,
      w: 0.2,
      h: 0.2,
      id: `r${index}`,
    })),
  );
  t.eq(capped.length, MAX_MANUAL_REGIONS, `人工框数量受统一上限约束（${MAX_MANUAL_REGIONS}）`);

  t.section('裁剪计划：标准图坐标');
  const book = notebook({ questions: [question()] });
  const plan = planManualCrop(book, {
    questionId: 'q-1',
    imageId: 'img-1',
    regions: [
      { id: 'a', x: 0.1, y: 0.2, w: 0.5, h: 0.2 },
      { id: 'b', x: 0.2, y: 0.6, w: 0.4, h: 0.1 },
    ],
    layout: 'separate',
  });
  t.eq(plan.imageId, 'img-1', '来源图片');
  t.eq(plan.layout, 'separate', '布局');
  t.eq(plan.useOriginal, false, '默认使用标准图');
  t.eq(plan.cropBoxes.length, 2, '每个框一个裁剪源');
  t.near(plan.bbox[0], 0.1, 1e-6, 'union bbox x');
  t.near(plan.bbox[1], 0.2, 1e-6, 'union bbox y');
  t.near(plan.bbox[2], 0.5, 1e-6, 'union bbox 覆盖全部分离区域（w）');
  t.near(plan.bbox[3], 0.5, 1e-6, 'union bbox 覆盖全部分离区域（h）');
  t.ok(plan.manual.regions.length === 2, '人工记录保留用户框列表');
  t.eq(plan.sourceRel, '03-数据/notebooks/nb/images/img-1.jpg', '裁剪源为标准图');
  const fallbackPlan = planManualCrop(book, { questionId: 'q-1', imageId: 'img-1', regions: [] });
  t.ok(fallbackPlan.standardRegions.length === 1, '没有传框时回退当前截图区域');

  t.section('裁剪计划：原图逆旋转（90/180/270）');
  for (const rotation of [90, 180, 270] as const) {
  const rotatedBook = notebook({
      questions: [question()],
      sourceImages: [
        image({
          orientation: {
            ...image().orientation,
            appliedRotation: rotation,
            standardSize: rotation === 180 ? { width: 1200, height: 1600 } : { width: 1600, height: 1200 },
          },
        }),
      ],
    });
    const originalPlan = planManualCrop(rotatedBook, {
      questionId: 'q-1',
      imageId: 'img-1',
      regions: [{ id: 'a', x: 0.2, y: 0.1, w: 0.3, h: 0.2 }],
      useOriginal: true,
    });
    t.eq(originalPlan.useOriginal, true, `${rotation}° 使用原图`);
    t.eq(originalPlan.sourceRel, '03-数据/notebooks/nb/originals/img-1.jpg', `${rotation}° 裁剪源为原图`);
    // 标准图坐标 → 原图坐标：inverseRotateRect；把结果正向旋转应还原。
    const restored = rotateRect(originalPlan.cropBoxes[0], rotation);
    t.near(restored[0], 0.2, 1e-9, `${rotation}° 逆变换可往返（x）`);
    t.near(restored[1], 0.1, 1e-9, `${rotation}° 逆变换可往返（y）`);
    t.near(restored[2], 0.3, 1e-9, `${rotation}° 逆变换可往返（w）`);
    t.near(restored[3], 0.2, 1e-9, `${rotation}° 逆变换可往返（h）`);
  }
  const noOriginal = notebook({
    questions: [question()],
    sourceImages: [image({ originalRelPath: null })],
  });
  const noOriginalPlan = planManualCrop(noOriginal, {
    questionId: 'q-1',
    imageId: 'img-1',
    regions: [{ id: 'a', x: 0.1, y: 0.1, w: 0.2, h: 0.2 }],
    useOriginal: true,
  });
  t.eq(noOriginalPlan.useOriginal, false, '旧数据没有原图时回退标准图，不报错');

  t.section('写回人工截图：人工优先级字段');
  const existingTrace = {
    questionId: 'q-1',
    sourceImageId: 'img-1',
    sourcePageId: 'img-1:3',
    sourcePage: 3,
    originalWidth: 1200,
    originalHeight: 1600,
    standardWidth: 1200,
    standardHeight: 1600,
    orientation: 0 as const,
    coordSpace: 'standard' as const,
    bbox: [0.1, 0.2, 0.6, 0.15] as [number, number, number, number],
    recognitionConfidence: 'medium' as const,
    screenshot: {
      status: 'PAGE_FALLBACK' as const,
      path: '03-数据/notebooks/nb/images/img-1.jpg',
      bbox: [0.1, 0.2, 0.6, 0.15] as [number, number, number, number],
      validated: false,
      recovered: false,
      pageFallback: true,
      attempts: [
        { stage: 6 as const, method: 'fallback', ok: false, reason: '旧结果', at: 10 },
      ],
      note: '旧兜底',
      checkedAt: 10,
    },
  };
  const manualBook = notebook({
    questions: [question({ trace: existingTrace, screenshotStatus: 'PAGE_FALLBACK' })],
  });
  const applied = applyManualScreenshot(
    manualBook,
    plan,
    ['03-数据/notebooks/nb/crops/q-1-manual-0.jpg', '03-数据/notebooks/nb/crops/q-1-manual-1.jpg'],
  );
  const appliedQuestion = applied.questions[0];
  t.eq(appliedQuestion.image, '03-数据/notebooks/nb/crops/q-1-manual-0.jpg', 'question.image 指向人工截图');
  t.eq(appliedQuestion.screenshotStatus, 'MATCHED', '人工确认后状态为 MATCHED');
  t.eq(appliedQuestion.screenshotManual, true, '标记人工来源');
  t.ok(Boolean(appliedQuestion.screenshotConfirmedAt), '记录确认时间');
  t.eq(appliedQuestion.trace.screenshot.status, 'MATCHED', 'trace 状态同步');
  t.eq(appliedQuestion.trace.screenshot.manual.source, 'editor', '人工记录来源为 editor');
  t.eq(appliedQuestion.trace.screenshot.manual.images.length, 2, '多区域分别附图');
  t.eq(appliedQuestion.trace.screenshot.attempts.length, 2, '保留旧尝试并追加人工记录');
  t.eq(appliedQuestion.trace.screenshot.attempts[1].method, 'manual-crop', '追加人工方法');
  t.eq(appliedQuestion.trace.screenshot.manual.regions.length, 2, '保留人工框列表');
  t.eq(appliedQuestion.bbox, plan.bbox, '题目 bbox 同步为人工框并集');

  t.section('人工确认 / 暂时跳过 / 优先级判断');
  t.ok(isManualScreenshotProtected(appliedQuestion), '人工截图受保护');
  t.ok(sharedIsProtected(appliedQuestion), '渲染层共用同一个保护判断');
  t.ok(!isManualScreenshotProtected(question()), '普通自动截图不受保护');
  const confirmed = applyManualConfirmation(manualBook, 'q-1');
  const confirmedQuestion = confirmed.questions[0];
  t.eq(confirmedQuestion.trace.screenshot.manual.source, 'confirm', '确认来源');
  t.ok(isManualScreenshotProtected(confirmedQuestion), '确认后受保护');
  const skipped = applyManualSkip(manualBook, 'q-1');
  t.eq(skipped.questions[0].trace.screenshot.manual.source, 'skip', '跳过来源');
  t.eq(skipped.questions[0].image, manualBook.questions[0].image, '跳过不丢失现有截图');
  t.eq(skipped.questions[0].screenshotConfirmedAt != null, true, '跳过也写确认时间');

  t.section('重识别后按题号把人工截图接回新题');
  const oldManual = question({ id: 'q-old', trace: appliedQuestion.trace, screenshotManual: true });
  const newQuestion = question({
    id: 'q-new',
    number: '1.13 (2)',
    page: 3,
    image: null,
    trace: undefined,
    screenshotStatus: undefined,
  });
  const carryBook = notebook({ questions: [oldManual, newQuestion] });
  const carried = carryOverManualScreenshots(carryBook, 'img-1');
  t.eq(carried.carried, 1, '接回 1 道人工截图');
  const carriedNew = carried.notebook.questions.find((row: any) => row.id === 'q-new');
  t.eq(carriedNew?.trace?.screenshot?.manual?.source, 'editor', '新题获得人工记录');
  t.eq(carriedNew?.trace?.questionId, 'q-new', 'trace.questionId 指向新题');
  t.ok(!carried.notebook.questions.some((row: any) => row.id === 'q-old'), '旧题对象被替换');
  t.eq(carryBook.questions.length, 2, '原 notebook 不被修改（纯函数）');

  t.section('单张重识别：人工截图题不被清理');
  const rerunBook = notebook({
    sourceImages: [image({ regions: [{ id: 'r1', x: 0.1, y: 0.1, w: 0.6, h: 0.6, createdAt: 1 }] })],
    questions: [question({ id: 'q-manual', trace: appliedQuestion.trace, screenshotManual: true })],
  });
  const rerunPlan = prepareImageReanalysis(rerunBook, 'img-1');
  t.eq(
    rerunPlan.notebook.questions.some((row: any) => row.id === 'q-manual'),
    true,
    '人工截图题保留，等待新结果接回',
  );
  t.eq(rerunPlan.removedQuestionIds.includes('q-manual'), false, '人工题不在删除清单');
}
