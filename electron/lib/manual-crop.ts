/**
 * ATLAS v1.5 · 人工截图（纯函数为主，主进程 IPC 调用）
 *
 * 目标与保护规则：
 * 1. 用户人工框选/确认的截图优先级最高，自动恢复（六阶段）、重识别、旋转重裁
 *    都不得静默覆盖（见 isManualScreenshotProtected 与各调用点）；
 * 2. 坐标只存归一化值：standardRegions 为标准图坐标，cropBoxes 为实际裁剪源坐标
 *    （useOriginal 时用 inverseRotateRect 走 shared/coords，禁止手写旋转公式）；
 * 3. 数据全部是可选字段，旧 notebook 无需迁移；
 * 4. 纯函数不碰 fs / nativeImage，便于在测试环境直接验证。
 */

import type {
  BBox,
  ManualCropRegion,
  ManualScreenshotInput,
  ManualScreenshotRecord,
  Notebook,
  QuestionItem,
  QuestionTrace,
  ScreenshotStatus,
  SourceImage,
} from '../../shared/types';
import { clampRect, inverseRotateRect, normalizeRotation, unionRects } from '../../shared/coords';
import { LIMITS } from '../../shared/limits';
import { screenshotLowRiskConfirmable } from '../../shared/screenshot';
import { isManualScreenshotProtected } from '../../shared/screenshot';

/** 单个题目允许的人工框数量上限（前端编辑器与主进程共用）。 */
export const MAX_MANUAL_REGIONS = LIMITS.manualCropRegions;

/** 人工来源优先级判断（实现与渲染层共用 shared/screenshot）。 */
export { isManualScreenshotProtected };

/** 人工截图去重键：来源图 + 题号 + 页码（用于重识别后把人工截图接回新题）。 */
export function manualScreenshotKey(
  question: Pick<QuestionItem, 'number' | 'page' | 'sourceImageId' | 'subpart'>,
  imageId?: string | null,
): string {
  const image = imageId ?? question.sourceImageId ?? '';
  const page = question.page == null ? '?' : String(question.page);
  const number = String(question.number ?? '').replace(/\s+/g, '').toLowerCase();
  const subpart = String(question.subpart ?? '').toLowerCase();
  return `${image}|${number}|${subpart}|${page}`;
}

/** 归一化一组人工框（0~1，按百分比输入也兼容），过滤过小框。 */
export function normalizeManualRegions(input: unknown): ManualCropRegion[] {
  if (!Array.isArray(input)) return [];
  const rows: ManualCropRegion[] = [];
  for (const entry of input.slice(0, MAX_MANUAL_REGIONS)) {
    const raw = entry as Partial<ManualCropRegion> & { [key: string]: unknown };
    const numbers = [raw?.x, raw?.y, raw?.w, raw?.h].map(Number);
    if (numbers.some((value) => !Number.isFinite(value))) continue;
    const scale = numbers.some((value) => Math.abs(value) > 1.5) ? 100 : 1;
    const rect = clampRect(
      [numbers[0] / scale, numbers[1] / scale, numbers[2] / scale, numbers[3] / scale],
      0.004,
    );
    if (!rect) continue;
    if (rect[2] < 0.004 || rect[3] < 0.004) continue;
    rows.push({
      id: typeof raw.id === 'string' && raw.id ? raw.id : `manual-${rows.length + 1}`,
      x: rect[0],
      y: rect[1],
      w: rect[2],
      h: rect[3],
    });
  }
  return rows;
}

export interface ManualCropPlan {
  questionId: string;
  imageId: string;
  /** 实际裁剪源（标准图或原图）相对路径。 */
  sourceRel: string;
  useOriginal: boolean;
  /** 标准图坐标系里用户框选的区域（保存到 trace.manual.regions）。 */
  standardRegions: BBox[];
  /** 裁剪源坐标系里对应的裁剪框（按用户框选顺序）。 */
  cropBoxes: BBox[];
  layout: 'combined' | 'separate';
  /** 用户框选区域的并集（写入 trace.bbox / question.bbox）。 */
  bbox: BBox;
  /** 裁剪后写入 trace.manual 的记录骨架（images 由调用方补齐）。 */
  manual: Omit<ManualScreenshotRecord, 'images'>;
}

function standardRotation(image: SourceImage): 0 | 90 | 180 | 270 {
  return normalizeRotation(image.orientation?.appliedRotation ?? 0);
}

/** 从笔记本里找到题目与来源图，算出可执行的裁剪计划；不修改任何数据。 */
export function planManualCrop(
  notebook: Notebook,
  input: ManualScreenshotInput,
): ManualCropPlan {
  const question = notebook.questions.find((row) => row.id === input?.questionId);
  if (!question) throw new Error('题目不存在，可能已被重新生成，请刷新后重试');
  const imageId = String(input?.imageId || '').trim() || question.trace?.sourceImageId || question.sourceImageId;
  if (!imageId) throw new Error('这道题没有关联的来源图片，无法人工截图');
  const image = notebook.sourceImages.find((row) => row.id === imageId);
  if (!image) throw new Error('来源图片已不存在，无法人工截图');

  let regions = normalizeManualRegions(input.regions);
  if (!regions.length) {
    // 兜底：没有传框时使用当前截图区域（人工确认路径），再不行用题目 bbox。
    const fallback =
      question.trace?.screenshot.bbox ?? question.trace?.bbox ?? question.bbox ?? null;
    if (!fallback) throw new Error('还没有可用的框选区域，请先在图片上画框');
    regions = normalizeManualRegions([{ id: 'existing', x: fallback[0], y: fallback[1], w: fallback[2], h: fallback[3] }]);
    if (!regions.length) throw new Error('当前截图区域不可用，请重新画框');
  }

  const layout: 'combined' | 'separate' = input.layout === 'separate' ? 'separate' : 'combined';
  const useOriginal = Boolean(input.useOriginal) && Boolean(image.originalRelPath);
  const rotation = standardRotation(image);
  const sourceRel = useOriginal && image.originalRelPath ? image.originalRelPath : image.relPath;
  const standardRegions: BBox[] = regions.map((region) => [region.x, region.y, region.w, region.h]);
  const cropBoxes: BBox[] = standardRegions.map((rect) =>
    useOriginal ? (inverseRotateRect(rect, rotation) as BBox) : rect,
  );
  const bbox = unionRects(standardRegions) ?? standardRegions[0];
  const now = Date.now();
  const sourcePage = image.page ?? question.page ?? null;
  return {
    questionId: question.id,
    imageId: image.id,
    sourceRel,
    useOriginal,
    standardRegions,
    cropBoxes,
    layout,
    bbox,
    manual: {
      confirmedAt: now,
      source: input.confirm === false ? 'confirm' : 'editor',
      regions: standardRegions,
      imageId: image.id,
      sourcePageId: `${image.id}:${sourcePage == null ? '?' : sourcePage}`,
      useOriginal,
      layout,
    },
  };
}

/**
 * 把人工截图结果写回题目（返回新 notebook，不修改入参）。
 * `cropRels` 顺序与 plan.cropBoxes 一致；combined 时只有一张裁剪图。
 */
export function applyManualScreenshot(
  notebook: Notebook,
  plan: ManualCropPlan,
  cropRels: string[],
  options: { note?: string } = {},
): Notebook {
  const next = structuredClone(notebook);
  const question = next.questions.find((row) => row.id === plan.questionId);
  if (!question) throw new Error('题目不存在');
  const image = next.sourceImages.find((row) => row.id === plan.imageId);
  if (!image) throw new Error('来源图片不存在');
  const images = cropRels.filter((rel): rel is string => Boolean(rel));
  if (!images.length) throw new Error('人工截图裁剪失败，没有生成任何图片');

  const now = Date.now();
  const existingAttempts = question.trace?.screenshot.attempts ?? [];
  const sourcePage = image.page ?? question.page ?? null;
  const manual: ManualScreenshotRecord = { ...plan.manual, images };
  const screenshot = {
    status: 'MATCHED' as ScreenshotStatus,
    path: images[0],
    bbox: plan.bbox,
    validated: true,
    recovered: false,
    pageFallback: false,
    attempts: [
      ...existingAttempts,
      {
        stage: 1 as const,
        method: 'manual-crop',
        bbox: plan.bbox,
        ok: true,
        reason: options.note || '用户人工框选/确认截图',
        at: now,
      },
    ],
    note: options.note || '人工框选确认（优先于自动识别结果）',
    checkedAt: now,
    manual,
  };
  const trace: QuestionTrace = {
    questionId: question.id,
    sourceImageId: image.id,
    sourcePageId: `${image.id}:${sourcePage == null ? '?' : sourcePage}`,
    sourcePage,
    originalWidth: image.originalWidth ?? image.width ?? 0,
    originalHeight: image.originalHeight ?? image.height ?? 0,
    standardWidth: image.width ?? 0,
    standardHeight: image.height ?? 0,
    orientation: standardRotation(image),
    coordSpace: 'standard',
    bbox: plan.bbox,
    recognitionConfidence: question.confidence ?? 'medium',
    screenshot,
  };
  question.image = images[0];
  question.bbox = plan.bbox;
  question.trace = trace;
  question.screenshotStatus = 'MATCHED';
  question.cropStatus = 'verified';
  question.cropAttempts = screenshot.attempts;
  question.cropValidation = undefined;
  delete question.cropWarning;
  question.screenshotManual = true;
  question.screenshotConfirmedAt = now;
  question.screenshotSourceImageId = image.id;
  if (!question.sourceImageId) question.sourceImageId = image.id;
  if (question.page == null) question.page = image.page;
  next.updatedAt = now;
  return next;
}

/**
 * 人工确认当前自动截图（不重新裁剪）：把现有截图标记为人工确认，
 * 并记录当前 bbox 作为人工区域，防止后续低置信度结果覆盖。
 */
export function applyManualConfirmation(notebook: Notebook, questionId: string): Notebook {
  const next = structuredClone(notebook);
  const question = next.questions.find((row) => row.id === questionId);
  if (!question) throw new Error('题目不存在');
  if (!question.image) throw new Error('这道题还没有截图，无法确认');
  const image = next.sourceImages.find(
    (row) => row.id === (question.trace?.sourceImageId ?? question.sourceImageId),
  );
  const now = Date.now();
  const bbox = question.trace?.screenshot.bbox ?? question.bbox ?? [0, 0, 1, 1];
  const regions: BBox[] = [bbox as BBox];
  const manual: ManualScreenshotRecord = {
    confirmedAt: now,
    source: 'confirm',
    regions,
    imageId: image?.id ?? question.trace?.sourceImageId ?? question.sourceImageId ?? '',
    sourcePageId: question.trace?.sourcePageId ?? null,
    useOriginal: false,
    layout: 'combined',
    images: [question.image],
  };
  const trace = question.trace;
  const screenshot = {
    status: 'MATCHED' as ScreenshotStatus,
    path: question.image,
    bbox: bbox as BBox,
    validated: true,
    recovered: false,
    pageFallback: false,
    attempts: [
      ...(trace?.screenshot.attempts ?? []),
      {
        stage: 1 as const,
        method: 'manual-confirm',
        bbox: bbox as BBox,
        ok: true,
        reason: '用户确认当前截图正确',
        at: now,
      },
    ],
    note: '人工确认（优先于自动识别结果）',
    checkedAt: now,
    manual,
  };
  if (trace) {
    question.trace = { ...trace, bbox: bbox as BBox, screenshot };
  } else if (image) {
    question.trace = {
      questionId: question.id,
      sourceImageId: image.id,
      sourcePageId: manual.sourcePageId,
      sourcePage: image.page ?? question.page ?? null,
      originalWidth: image.originalWidth ?? image.width ?? 0,
      originalHeight: image.originalHeight ?? image.height ?? 0,
      standardWidth: image.width ?? 0,
      standardHeight: image.height ?? 0,
      orientation: standardRotation(image),
      coordSpace: 'standard',
      bbox: bbox as BBox,
      recognitionConfidence: question.confidence ?? 'medium',
      screenshot,
    };
  }
  question.screenshotStatus = 'MATCHED';
  question.cropStatus = 'verified';
  question.cropAttempts = screenshot.attempts;
  delete question.cropWarning;
  question.screenshotManual = true;
  question.screenshotConfirmedAt = now;
  question.screenshotSourceImageId = manual.imageId || null;
  next.updatedAt = now;
  return next;
}

/**
 * v1.5.3：一次性确认所有“低风险待确认截图”。
 * 判定条件由 shared/screenshot.screenshotLowRiskConfirmable 给出：
 * 题号与题干都命中、相似度达标，仅读回声称截断而本地贴边墨迹正常。
 * 用户明确点击后，统一标记为 RECOVERED（不冒充 MATCHED）并记录人工确认时间。
 */
export function applyBulkLowRiskConfirmation(notebook: Notebook): {
  notebook: Notebook;
  confirmedIds: string[];
} {
  const next = structuredClone(notebook);
  const now = Date.now();
  const confirmedIds: string[] = [];
  for (const question of next.questions) {
    if (!screenshotLowRiskConfirmable(question)) continue;
    confirmedIds.push(question.id);
    if (question.trace) {
      question.trace = {
        ...question.trace,
        screenshot: {
          ...question.trace.screenshot,
          status: 'RECOVERED',
          validated: true,
          recovered: true,
          pageFallback: false,
          note: '批量确认低风险截图：题号+题干匹配，仅读回疑似截断（用户一次性确认）',
          checkedAt: now,
        },
      };
    }
    question.cropValidation = question.trace?.screenshot.validation;
    question.cropAttempts = [
      ...(question.cropAttempts ?? []),
      {
        stage: 6,
        method: 'manual-bulk-confirm',
        bbox: question.trace?.screenshot.bbox ?? question.bbox ?? undefined,
        ok: true,
        reason: '用户一次性确认低风险截图',
        at: now,
      },
    ];
    delete question.cropWarning;
    question.screenshotStatus = 'RECOVERED';
    question.cropStatus = 'repaired';
    question.screenshotConfirmedAt = now;
  }
  if (confirmedIds.length) next.updatedAt = now;
  return { notebook: next, confirmedIds };
}

/**
 * 用户暂时跳过这道题的截图确认：保留现有图片，但记录 skip，
 * 避免每次打开页面都重复提示；后续自动流程不得视为“已确认”。
 */
export function applyManualSkip(notebook: Notebook, questionId: string): Notebook {
  const next = structuredClone(notebook);
  const question = next.questions.find((row) => row.id === questionId);
  if (!question) throw new Error('题目不存在');
  const now = Date.now();
  const bbox = question.trace?.screenshot.bbox ?? question.bbox;
  const manual: ManualScreenshotRecord = {
    confirmedAt: now,
    source: 'skip',
    regions: bbox ? [bbox as BBox] : [],
    imageId: question.trace?.sourceImageId ?? question.sourceImageId ?? '',
    sourcePageId: question.trace?.sourcePageId ?? null,
    useOriginal: false,
    layout: 'combined',
    images: question.image ? [question.image] : [],
  };
  if (question.trace) {
    question.trace.screenshot = {
      ...question.trace.screenshot,
      note: '用户暂时跳过截图确认（保留现有图片，后续可重新框选）',
      manual,
    };
  }
  question.screenshotConfirmedAt = now;
  next.updatedAt = now;
  return next;
}

/**
 * 重识别后把人工截图接回新题目：
 * 同一个来源图 + 题号 + 小题 + 页码视为同一道题；把人工截图字段复制到新题，删除旧占位题。
 * 返回被处理的数量（纯函数，不修改入参 notebook，返回新对象）。
 */
export function carryOverManualScreenshots(
  notebook: Notebook,
  imageId: string,
): { notebook: Notebook; carried: number; dropped: string[] } {
  const next = structuredClone(notebook);
  const protectedRows = next.questions.filter(
    (question) =>
      question.sourceImageId === imageId && isManualScreenshotProtected(question),
  );
  if (!protectedRows.length) return { notebook: next, carried: 0, dropped: [] };
  const dropped: string[] = [];
  let carried = 0;
  for (const manualQuestion of protectedRows) {
    const key = manualScreenshotKey(manualQuestion, imageId);
    const target = next.questions.find(
      (candidate) =>
        candidate.id !== manualQuestion.id &&
        !isManualScreenshotProtected(candidate) &&
        candidate.sourceImageId === imageId &&
        manualScreenshotKey(candidate, imageId) === key,
    );
    if (!target) continue;
    target.image = manualQuestion.image;
    target.bbox = manualQuestion.bbox;
    target.trace = manualQuestion.trace
      ? { ...manualQuestion.trace, questionId: target.id }
      : target.trace;
    target.screenshotStatus = manualQuestion.screenshotStatus;
    target.cropStatus = manualQuestion.cropStatus;
    target.cropAttempts = manualQuestion.cropAttempts;
    target.cropValidation = manualQuestion.cropValidation;
    if (manualQuestion.cropWarning) target.cropWarning = manualQuestion.cropWarning;
    else delete target.cropWarning;
    target.screenshotManual = manualQuestion.screenshotManual;
    target.screenshotConfirmedAt = manualQuestion.screenshotConfirmedAt;
    target.screenshotSourceImageId = manualQuestion.screenshotSourceImageId;
    // 其他题目/scope 里指向旧题的父题引用改到新题上，避免孤儿。
    for (const other of next.questions) {
      if (other.parentQuestionId === manualQuestion.id) other.parentQuestionId = target.id;
    }
    if (next.scope) {
      for (const entry of next.scope.entries) {
        if (entry.questionId === manualQuestion.id) entry.questionId = target.id;
      }
      for (const group of next.scope.groups) {
        if (group.parentQuestionId === manualQuestion.id) group.parentQuestionId = target.id;
        for (const subpart of group.subparts) {
          if (subpart.questionId === manualQuestion.id) subpart.questionId = target.id;
        }
      }
    }
    next.questions = next.questions.filter((question) => question.id !== manualQuestion.id);
    dropped.push(manualQuestion.id);
    carried += 1;
  }
  return { notebook: next, carried, dropped };
}
