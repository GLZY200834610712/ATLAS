import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WebContents } from 'electron';
import type {
  AnalyzeOptions,
  BBox,
  ImageRegion,
  JobEvent,
  JobStartResult,
  Notebook,
  QuestionItem,
  QuestionTrace,
  ScopeManifest,
  ScreenshotAttempt,
  ScreenshotStatus,
  SourceImage,
  TaskType,
} from '../../shared/types';
import { IPC } from '../../shared/ipc';
import { getApiKey, getApiKeyState, getApiSettings } from './settings';
import { auditAndAttachCrops } from './crop-audit';
import { loadNotebook, saveNotebook } from './notebooks';
import {
  buildImageUserPrompt,
  buildMindmapDigest,
  MINDMAP_SYSTEM,
  ANALYSIS_SYSTEM,
  kindRule,
  isListeningNotebook,
} from './prompts';
import { extractJson, normalizeAnalysis, normalizeMindmap } from './normalize';
import { cropRegion, readImageDimensions, readImageForModel, regionBBoxToFull } from './images';
import {
  applyScopeToQuestions,
  isExecutableState,
  resolveScope,
  summarizeManifest,
  validateAgainstManifest,
} from './annotation-scope';
import { buildHierarchy, type HierarchyQuestionInput } from '../../shared/hierarchy';
import { rotateRect } from '../../shared/coords';
import {
  applyUpsideDownCorrection,
  currentAppliedRotation,
  ensureImageOrientation,
  transposeNotebookCoordinates,
} from './orientation';
import {
  buildSourcePageId,
  cropStatusFromScreenshotStatus,
  screenshotStatusFromCropStatus,
} from './question-trace';
import { apiSchedulerStats, chat, LlmError } from './llm';
import { cacheStats } from './analysis-cache';
import { prepareImageReanalysis } from './image-rerun';
import { carryOverManualScreenshots, isManualScreenshotProtected } from './manual-crop';
import { LIMITS } from '../../shared/limits';
import { TASK_STAGE_LABEL, notebookBusyText } from '../../shared/task';
import { log } from './logger';
import { dataPaths } from './paths';
import {
  createTask,
  finishTask,
  getTask,
  reportTaskStage,
  runInTaskContext,
  updateTask,
} from './task-center';

interface RunningJob {
  id: string;
  notebookId: string;
  controller: AbortController;
  cancelled: boolean;
  total: number;
  done: number;
}

const running = new Map<string, RunningJob>();

export function cancelJob(jobId: string): boolean {
  const job = running.get(jobId);
  if (!job) return false;
  job.cancelled = true;
  job.controller.abort();
  log.warn(`取消任务 ${jobId}`);
  return true;
}

export function isNotebookBusy(notebookId: string): boolean {
  return [...running.values()].some((job) => job.notebookId === notebookId);
}

/**
 * v1.5.1：笔记本仍在处理时的可读原因（真实进度/当前图片/阶段）。
 * 用户误以为任务结束时，这条信息能明确告诉他“还在识别第几张、还剩多少”。
 */
export function notebookBusyDetail(notebookId: string): string | null {
  const jobs = [...running.values()].filter((job) => job.notebookId === notebookId);
  if (!jobs.length) return null;
  const job = jobs[0];
  const task = getTask(job.id);
  return notebookBusyText({
    done: task?.done ?? job.done,
    total: task?.total ?? job.total,
    currentImageName: task?.currentImageName ?? null,
    stageLabel: task ? TASK_STAGE_LABEL[task.stage] ?? null : null,
  });
}

function emit(sender: WebContents, event: JobEvent): void {
  try {
    if (!sender.isDestroyed()) sender.send(IPC.jobEvent, event);
  } catch {
    /* 窗口已关闭 */
  }
}

/** v1.5：任务结束时记录真实阶段耗时 + API 调度/缓存统计（用于性能验收与排查）。 */
function logTaskDiagnostics(jobId: string): void {
  try {
    const task = getTask(jobId);
    const timings = (task?.timings ?? [])
      .filter((entry) => entry.durationMs != null)
      .map((entry) => `${entry.stage}=${entry.durationMs}ms`)
      .join('，');
    const scheduler = apiSchedulerStats();
    const cache = cacheStats();
    log.info(
      `任务统计 ${jobId.slice(0, 8)}：阶段耗时 ${timings || '无'}；` +
        `请求 ${scheduler.totalRequests} 次（限流命中 ${scheduler.rateLimitHits}，重试 ${scheduler.retries}，退避 ${scheduler.backoffMs}ms）；` +
        `缓存命中 ${cache.hits} / 写入 ${cache.writes}`,
    );
  } catch {
    /* 诊断日志失败不影响任务 */
  }
}

function suggestPage(notebook: Notebook, index: number): number | null {
  const image = notebook.sourceImages[index];
  if (image?.page) return image.page;
  if (!notebook.startPage) return null;
  return notebook.startPage + index * Math.max(1, notebook.pageStep || 1);
}

function questionSortKey(question: QuestionItem): number {
  const match = question.number.match(/\d+/);
  return match ? Number(match[0]) : 9999;
}

function sortQuestions(notebook: Notebook): void {
  notebook.questions.sort((a, b) => {
    const pageA = a.page ?? 99999;
    const pageB = b.page ?? 99999;
    if (pageA !== pageB) return pageA - pageB;
    return questionSortKey(a) - questionSortKey(b);
  });
}

function mergeSections(notebook: Notebook, sections: Notebook['sections']): void {
  for (const section of sections) {
    const duplicate = notebook.sections.some(
      (existing) => existing.heading.trim() === section.heading.trim() && existing.page === section.page,
    );
    if (!duplicate) notebook.sections.push(section);
  }
}

function isDuplicateQuestion(notebook: Notebook, question: QuestionItem): boolean {
  const fingerprint = question.original.replace(/\s+/g, '').slice(0, 90);
  return notebook.questions.some((existing) => {
    const sameNumber = existing.number === question.number && existing.page === question.page;
    const sameText = existing.original.replace(/\s+/g, '').slice(0, 90) === fingerprint;
    return sameNumber && sameText;
  });
}

function attachCrops(
  notebook: Notebook,
  imageRelPath: string,
  analysis: ReturnType<typeof normalizeAnalysis>,
  fallbackRel: string = imageRelPath,
): void {
  for (const question of analysis.questions) {
    if (
      question.image ||
      ['verified', 'corrected', 'failed'].includes(question.cropStatus ?? '')
    ) {
      continue;
    }
    if (question.bbox) {
      const crop = cropRegion(notebook.id, imageRelPath, question.bbox, `q-${question.id}`);
      if (crop) question.image = crop;
    }
    // 英语题必须带原题图片：裁剪失败时回退（整页或用户框选的区域）
    if (notebook.kind === 'english' && !question.image) {
      question.image = fallbackRel;
      question.screenshotStatus = question.screenshotStatus ?? 'PAGE_FALLBACK';
      question.cropStatus = question.cropStatus ?? 'unverified';
      question.cropWarning =
        question.cropWarning || '英语题未定位到精准截图，已附整页/框选范围图，请核对。';
    }
    // 阅读题：答案依据的出处截图独立保存；没有 bbox 时退回原题图片/整页
    if (question.sourceBbox) {
      const sourceCrop = cropRegion(notebook.id, imageRelPath, question.sourceBbox, `src-${question.id}`);
      if (sourceCrop) question.sourceImage = sourceCrop;
    }
    const readingNotebook = /阅读|reading/i.test(`${notebook.name} ${notebook.analysisNote}`);
    if (
      !question.sourceImage &&
      (readingNotebook || /阅读|理解|判断|匹配|完形|reading/i.test(question.type || ''))
    ) {
      question.sourceImage = question.image ?? fallbackRel;
    }
  }
  for (const highlight of analysis.highlights) {
    if (highlight.bbox) {
      const crop = cropRegion(notebook.id, imageRelPath, highlight.bbox, `h-${highlight.id}`);
      if (crop) highlight.image = crop;
    }
  }
}

/* ------------------------------------------------------------------ */
/* v1.4 Track B：题目溯源（trace）写回与兜底状态                          */
/* ------------------------------------------------------------------ */

/** 把一次截图恢复尝试追加到 trace（同时同步旧字段 cropAttempts）。 */
function appendTraceAttempt(question: QuestionItem, attempt: ScreenshotAttempt): void {
  if (!question.trace) return;
  const attempts = question.trace.screenshot.attempts ?? [];
  attempts.push(attempt);
  question.trace.screenshot.attempts = attempts;
  question.cropAttempts = attempts;
}

/**
 * 写入/刷新一道题的溯源信息（原图/标准图尺寸、方向、坐标系、截图状态）。
 * auditAndAttachCrops 已经写好的 trace 会保留其恢复历史，只补齐来源元数据与状态一致性。
 */
function syncQuestionTrace(
  notebook: Notebook,
  image: SourceImage,
  question: QuestionItem,
  finalBbox?: BBox | null,
): QuestionTrace {
  const existing = question.trace;
  if (existing) {
    // v1.4 Track B 的引擎已经写入完整 trace / 恢复历史：
    // 这里只补缺失元数据与状态一致性，绝不用 null 覆盖已校验的截图信息。
    if (!existing.questionId) existing.questionId = question.id;
    if (!existing.sourceImageId) existing.sourceImageId = image.id;
    if (!existing.sourcePageId) {
      existing.sourcePageId = buildSourcePageId(image.id, image.page ?? question.page);
    }
    if (existing.sourcePage == null) existing.sourcePage = image.page ?? question.page ?? null;
    if (!existing.coordSpace) existing.coordSpace = 'standard';
    if (!(existing.originalWidth > 0) && image.originalWidth) existing.originalWidth = image.originalWidth;
    if (!(existing.originalHeight > 0) && image.originalHeight) existing.originalHeight = image.originalHeight;
    if (!(existing.standardWidth > 0) && image.width) existing.standardWidth = image.width;
    if (!(existing.standardHeight > 0) && image.height) existing.standardHeight = image.height;
    if (typeof existing.orientation !== 'number') {
      existing.orientation = currentAppliedRotation(image.orientation);
    }
    if (!existing.screenshot.path && question.image) existing.screenshot.path = question.image;
    if (!existing.screenshot.attempts) existing.screenshot.attempts = [];
    if (question.screenshotStatus) existing.screenshot.status = question.screenshotStatus;
    question.trace = existing;
    question.screenshotStatus = existing.screenshot.status;
    question.cropAttempts = existing.screenshot.attempts;
    if (existing.screenshot.validation) question.cropValidation = existing.screenshot.validation;
    question.cropStatus = cropStatusFromScreenshotStatus(existing.screenshot.status);
    return existing;
  }
  const orientation = currentAppliedRotation(image.orientation);
  const sourcePage = image.page ?? question.page ?? null;
  const standardSize = readImageDimensions(image.relPath);
  const standardWidth = standardSize?.width ?? image.width ?? existing?.standardWidth ?? 0;
  const standardHeight = standardSize?.height ?? image.height ?? existing?.standardHeight ?? 0;
  const originalWidth = image.originalWidth ?? existing?.originalWidth ?? standardWidth;
  const originalHeight = image.originalHeight ?? existing?.originalHeight ?? standardHeight;
  const status: ScreenshotStatus =
    question.screenshotStatus ??
    screenshotStatusFromCropStatus(question.cropStatus) ??
    (question.image ? 'PENDING_REVIEW' : 'NOT_FOUND');
  const bbox = finalBbox ?? question.bbox ?? existing?.bbox ?? null;
  const attempts = existing?.screenshot?.attempts ?? [];
  const trace: QuestionTrace = {
    questionId: question.id,
    sourceImageId: image.id,
    sourcePageId: buildSourcePageId(image.id, sourcePage),
    sourcePage,
    originalWidth,
    originalHeight,
    standardWidth,
    standardHeight,
    orientation,
    coordSpace: 'standard',
    bbox,
    recognitionConfidence: question.confidence ?? existing?.recognitionConfidence ?? 'medium',
    screenshot: {
      status,
      path: question.image,
      bbox,
      validated: status === 'MATCHED' ? true : Boolean(existing?.screenshot?.validated),
      recovered: status === 'RECOVERED' ? true : Boolean(existing?.screenshot?.recovered),
      pageFallback: status === 'PAGE_FALLBACK',
      attempts,
      ...(existing?.screenshot?.validation ? { validation: existing.screenshot.validation } : {}),
      note:
        existing?.screenshot?.note ??
        (status === 'PAGE_FALLBACK'
          ? '整页兜底截图（非精准裁剪），请核对原题。'
          : status === 'PENDING_REVIEW'
            ? '截图未通过独立校验，请人工核对原题。'
            : status === 'NOT_FOUND'
              ? '源图缺失或无法读取，无法生成截图。'
              : undefined),
      checkedAt: existing?.screenshot?.checkedAt ?? Date.now(),
    },
  };
  question.trace = trace;
  question.screenshotStatus = status;
  question.cropAttempts = attempts;
  if (existing?.screenshot?.validation) question.cropValidation = existing.screenshot.validation;
  // 旧字段保持同步，避免 1.3.0 的 UI/Word 逻辑读到过期状态。
  question.cropStatus = cropStatusFromScreenshotStatus(status);
  void notebook;
  return trace;
}

/**
 * 截图最后一道保险：任何题目都必须有一张原题图，绝不再写成 null。
 * v1.4：兜底截图必须如实标成 PAGE_FALLBACK / PENDING_REVIEW 并写入 trace，
 * 不允许把整页/大范围截图伪装成精准裁剪；源图缺失才标 NOT_FOUND。
 */
function ensureQuestionScreenshots(
  notebook: Notebook,
  image: SourceImage,
  questions: QuestionItem[],
  fallbackRel: string,
): number {
  const sourceRelPath = image.relPath;
  const sourceAvailable =
    Boolean(readImageDimensions(sourceRelPath)) || Boolean(fallbackRel && readImageDimensions(fallbackRel));
  let filled = 0;
  for (const question of questions) {
    if (question.image) continue;
    // v1.5：人工截图优先，自动兜底不再改写人工结果。
    if (isManualScreenshotProtected(question)) continue;
    let crop: string | null = null;
    let finalBbox: BBox | null = question.bbox ?? null;
    if (sourceAvailable && question.bbox) {
      const [, y, , h] = question.bbox;
      const top = Math.max(0, y - 0.1);
      const bottom = Math.min(1, y + h + 0.08);
      const height = Math.max(0.18, Math.min(0.45, bottom - top));
      const bbox: BBox = [
        0.03,
        Number(top.toFixed(4)),
        0.94,
        Number(Math.min(1 - top, height).toFixed(4)),
      ];
      crop = cropRegion(notebook.id, sourceRelPath, bbox, `q-${question.id}`);
      if (crop) {
        question.bbox = bbox;
        finalBbox = bbox;
      }
    }
    if (!sourceAvailable) {
      // 源图缺失：如实标 NOT_FOUND，绝不写一个不存在的路径冒充截图。
      question.image = null;
      question.screenshotStatus = 'NOT_FOUND';
      question.cropStatus = 'failed';
      question.cropWarning = '源图缺失或无法读取，无法生成题目截图。';
      syncQuestionTrace(notebook, image, question, finalBbox);
      appendTraceAttempt(question, {
        stage: 6,
        method: 'analyzer-fallback',
        ...(finalBbox ? { bbox: finalBbox } : {}),
        ok: false,
        reason: '源图缺失',
        at: Date.now(),
      });
      continue;
    }
    question.image = crop ?? fallbackRel;
    question.screenshotStatus = crop ? 'PENDING_REVIEW' : 'PAGE_FALLBACK';
    question.cropStatus = 'unverified';
    question.cropWarning = crop
      ? question.cropWarning || '题号定位校验未通过，已使用更大范围截图，请核对原题。'
      : '整页兜底截图（非精准裁剪），请核对原题。';
    syncQuestionTrace(notebook, image, question, finalBbox);
    appendTraceAttempt(question, {
      stage: 6,
      method: crop ? 'analyzer-fallback-band' : 'analyzer-fallback-page',
      ...(finalBbox ? { bbox: finalBbox } : {}),
      ok: Boolean(crop),
      reason: question.cropWarning,
      at: Date.now(),
    });
    filled += 1;
  }
  if (filled) {
    log.info(`截图兜底：${filled} 道题缺少原题图，已补回并标记为兜底/待核对（${notebook.name}）`);
  }
  return filled;
}

/**
 * 入库前最后一道 manifest 校验：模型多输出的未选子题必须丢弃；
 * UNCERTAIN 的待确认父题是例外——保留给 UI 让用户确认，但内容已在来源处清空。
 */
function filterQuestionsForCommit(notebook: Notebook, questions: QuestionItem[]): QuestionItem[] {
  if (notebook.kind !== 'stem') return questions;
  const manifest = notebook.scope;
  if (!manifest || !manifest.entries.length) return questions;
  const result = validateAgainstManifest(questions, manifest);
  const pendingIds = new Set(
    questions.filter((question) => question.scopePending === true).map((question) => question.id),
  );
  const kept = [...result.questions];
  for (const dropped of result.dropped) {
    if (!pendingIds.has(dropped.id)) continue;
    const entry = manifest.entries.find((item) => item.questionId === dropped.id);
    if (entry?.state !== 'UNCERTAIN') continue;
    dropped.scopePending = true;
    kept.push(dropped);
  }
  if (result.dropped.length > kept.length - result.questions.length) {
    log.info(
      `入库校验：丢弃 ${result.dropped.length - (kept.length - result.questions.length)} 道未在 manifest 中允许的题目`,
    );
  }
  return kept;
}

async function runVisionAnalysis(
  notebook: Notebook,
  imageIndex: number,
  modelRelPath: string,
  suggestedPage: number | null,
  regionNote: string | null,
  markings: { y: number; note: string }[] | undefined,
  apiKey: string,
  includeNotes = true,
  region: ImageRegion | null = null,
  jobId?: string,
): Promise<ReturnType<typeof normalizeAnalysis>> {
  const modelImage = readImageForModel(modelRelPath);
  if (!modelImage) throw new Error('图片读取失败');
  const settings = getApiSettings();
  const prompt = buildImageUserPrompt({
    notebook,
    imageIndex,
    imageCount: notebook.sourceImages.length,
    suggestedPage,
    regionNote,
    markings,
  });
  const model = settings.visionModel || settings.model;
  // 密集数学页（10 题 + 每题 4~8 步）经常超过默认 16k 输出上限，
  // 被截断后 JSON 解析失败会让整页题目/截图全部丢失。给视觉识别留足余量。
  const visionMaxTokens = Math.max(settings.maxTokens, 24000);

  let result = await chat(
    {
      settings,
      apiKey,
      model,
      messages: {
        system: `${ANALYSIS_SYSTEM}\n\n${kindRule(notebook.kind, isListeningNotebook(notebook))}`,
        user: prompt,
        images: [modelImage],
      },
      jsonMode: settings.jsonMode,
      maxTokens: visionMaxTokens,
    },
    apiKey,
  );
  notebook.usage.promptTokens += result.usage.promptTokens;
  notebook.usage.completionTokens += result.usage.completionTokens;
  notebook.usage.calls += 1;

  let parsed: unknown;
  try {
    parsed = extractJson(result.text);
  } catch (error) {
    // JSON 失败时给模型一次纠错机会
    log.warn(`图片 ${imageIndex + 1} JSON 解析失败，重试一次：${String(error)}`);
    result = await chat(
      {
        settings,
        apiKey,
        model,
        messages: {
          system: `${ANALYSIS_SYSTEM}\n\n${kindRule(notebook.kind, isListeningNotebook(notebook))}`,
          user: `${prompt}\n\n【重要】上一次输出无法被 JSON.parse。请严格只输出一个合法 JSON 对象，不要添加任何说明文字或代码块。`,
          images: [modelImage],
        },
        jsonMode: settings.jsonMode,
        maxTokens: visionMaxTokens,
      },
      apiKey,
    );
    notebook.usage.promptTokens += result.usage.promptTokens;
    notebook.usage.completionTokens += result.usage.completionTokens;
    notebook.usage.calls += 1;
    parsed = extractJson(result.text);
  }

  const analysis = normalizeAnalysis(parsed, {
    notebook,
    sourceImageId: notebook.sourceImages[imageIndex]?.id ?? '',
    suggestedPage,
  });

  const image = notebook.sourceImages[imageIndex];
  // v1.4：框选区域分析 —— 先把相对框选区域的 bbox 换算回整张标准图，
  // 层级/范围解析/截图都必须使用全图（standard）坐标。
  if (region) {
    for (const question of analysis.questions) {
      question.bbox = regionBBoxToFull(region, question.bbox);
      question.sourceBbox = regionBBoxToFull(region, question.sourceBbox ?? null);
      question.markBBox = regionBBoxToFull(region, question.markBBox ?? null);
    }
    for (const highlight of analysis.highlights) {
      highlight.bbox = regionBBoxToFull(region, highlight.bbox);
    }
  }
  const imageId = image?.id ?? '';
  for (const mark of analysis.marks) {
    if (region && mark.bbox) mark.bbox = regionBBoxToFull(region, mark.bbox);
    mark.sourceImageId = mark.sourceImageId ?? (imageId || null);
    mark.page = mark.page ?? analysis.page ?? null;
  }

  // v1.4 Track A：主识别判定当前标准图倒置（upside_down）→ 旋转标准图 180°，
  // 并把已入库与本次分析的所有坐标一起转置（原图永远不动）。
  if (!region && image && analysis.imageOrientation === 'upside_down') {
    const correction = applyUpsideDownCorrection(notebook, image);
    if (correction.ok) {
      // 已入库的题目/画书/框选/scope 由 applyUpsideDownCorrection 就地转置；
      // 本次分析尚未入库，用一个“空图”视图再转置一次，避免 regions 被二次旋转。
      const holder = {
        sourceImages: [{ ...image, regions: [], markings: [] }],
        questions: analysis.questions,
        highlights: analysis.highlights,
        scope: null,
      } as unknown as Notebook;
      const stats = transposeNotebookCoordinates(holder, image.id, 180);
      for (const mark of analysis.marks) {
        if (mark.bbox) mark.bbox = rotateRect(mark.bbox, 180);
      }
      analysis.imageOrientation = 'upright';
      log.info(
        `主识别判定图片倒置：已把标准图旋转 180° 并同步 ${stats.fields} 个坐标字段` +
          `（${notebook.name} / ${image.fileName}）`,
      );
      // 标准图文件已经旋转，orientation 记录必须立刻落盘，避免后续异常导致方向记录丢失。
      saveNotebook(notebook);
    } else {
      log.warn(`主识别判定倒置但 180° 校正失败：${correction.error ?? '未知错误'}`);
    }
  } else if (region && analysis.imageOrientation === 'upside_down') {
    log.warn('框选区域分析返回 upside_down：整页方向由整页识别统一校正，本次不旋转标准图');
  }

  if (jobId) {
    reportTaskStage(jobId, 'structuring', { message: '正在识别题目结构' });
  }
  // v1.4 Track C：题目层级 + 视觉标记范围解析（仅理科题；英语/笔记保持 1.3.0 行为）。
  if (notebook.kind === 'stem' && analysis.questions.length) {
    if (jobId) reportTaskStage(jobId, 'analyzing-marks', { message: '正在分析视觉标记与执行范围' });
    applyScopeResolution(notebook, analysis, image, region);
  }

  if (jobId) reportTaskStage(jobId, 'solving', { message: '正在生成解析与检查题目对应关系' });
  // 旧版“自动选题”过滤已由 ScopeManifest 接管（非理科分支本来就不做该过滤）。
  if (!regionNote) await splitSelectedParents(notebook, imageIndex, analysis, apiKey);
  if (!regionNote && isListeningNotebook(notebook)) {
    const before = analysis.questions.length;
    analysis.questions = analysis.questions.filter((question) => {
      const type = question.type || '';
      const keepType = /选择|单选|多选|判断/.test(type) && !/填空|简答|翻译|完成句子|听写|写作|匹配/.test(type);
      return keepType && Boolean(question.answer.trim()) && !question.answerMissing;
    });
    if (analysis.questions.length !== before) {
      log.info(`听力过滤：${before} → ${analysis.questions.length}（只保留有手写答案的听力选择题）`);
    }
  }
  if (!regionNote && isReadingNotebook(notebook)) {
    await locateReadingSources(notebook, imageIndex, analysis, apiKey);
  }
  if (!includeNotes) analysis.sections = [];
  // v1.4 Track B：所有含题页面（含单题页、框选页）都执行截图校验/六阶段恢复；
  // 范围待确认的题目不做精准截图（避免把未确认题组伪装成匹配截图）。
  const auditable = analysis.questions.filter((question) => !question.scopePending);
  if (auditable.length) {
    try {
      if (jobId) reportTaskStage(jobId, 'tracing', { message: '正在关联原题截图' });
      const audit = await auditAndAttachCrops(
        notebook,
        image,
        auditable,
        apiKey,
        analysis.highlights,
      );
      log.info(`截图校验：${audit.note}`);
    } catch (error) {
      log.warn(`截图校验流程失败，回退到整题扩展：${String(error)}`);
      if (!region) improveQuestionBBoxes(notebook, analysis);
      for (const question of auditable) question.screenshotStatus = 'PENDING_REVIEW';
    }
  }
  if (jobId) reportTaskStage(jobId, 'validating', { message: '正在校验识别结果' });
  return analysis;
}

function commitAnalysis(
  notebook: Notebook,
  image: SourceImage,
  analysis: ReturnType<typeof normalizeAnalysis>,
  fallbackRel: string,
): void {
  // v1.4：入库前最后一道 manifest 校验（防止并发/回退路径漏网）。
  analysis.questions = filterQuestionsForCommit(notebook, analysis.questions);
  attachCrops(notebook, image.relPath, analysis, fallbackRel);
  ensureQuestionScreenshots(notebook, image, analysis.questions, fallbackRel);
  mergeSections(notebook, analysis.sections);
  for (const question of analysis.questions) {
    // v1.4 Track B：写全溯源信息（来源图/页、原图与标准图尺寸、方向、坐标系、截图状态）。
    syncQuestionTrace(notebook, image, question);
    if (!isDuplicateQuestion(notebook, question)) notebook.questions.push(question);
  }
  notebook.highlights.push(...analysis.highlights);
  // v1.5：重新识别后把用户人工确认过的截图接回新题目（按来源图+题号+小题+页码匹配），
  // 避免重识生成新 question_id 后人工框选结果丢失。
  const carried = carryOverManualScreenshots(notebook, image.id);
  if (carried.carried) {
    notebook.questions = carried.notebook.questions;
    if (carried.notebook.scope) notebook.scope = carried.notebook.scope;
    log.info(`人工截图接回：${carried.carried} 道题（${carried.dropped.length} 个旧题对象被替换）`);
  }
  sortQuestions(notebook);
}

/* ------------------------------------------------------------------ */
/* v1.4 Track C：层级 + 视觉标记范围（Scope Resolver）                   */
/* ------------------------------------------------------------------ */

/** 识别结果 → 层级输入：保留模型提示的 parent_number/subpart 与 bbox/page/sourceImageId。 */
function hierarchyInputsOf(questions: QuestionItem[], imageId: string): HierarchyQuestionInput[] {
  return questions.map((question) => ({
    id: question.id,
    number: question.number,
    original: question.original,
    bbox: question.bbox ?? null,
    page: question.page ?? null,
    sourceImageId: question.sourceImageId ?? imageId,
    parentNumber: question.parentNumber ?? null,
    subpart: question.subpart ?? null,
    numberMissing: question.numberMissing === true,
    selection: question.selection,
    independentMark: question.independentMark,
    selectedByMark: question.selectedByMark,
    markType: question.markType,
  }));
}

/** 清空“标记范围待确认”题目的解析内容：不自动拆成全部子题解题。 */
function markQuestionScopePending(question: QuestionItem): void {
  question.scopePending = true;
  question.selection = 'UNCERTAIN';
  question.selectionReason = question.selectionReason || 'uncertain';
  question.answer = '';
  question.answerMissing = false;
  question.steps = [];
  question.knowledgePoints = [];
  question.formulas = [];
  question.source = '';
  question.sourceQuote = '';
  question.sourceBbox = null;
  question.sourceImage = null;
  question.analysis = '标记范围待确认，尚未生成解析：请先确认这道题要执行的子题，确认后再生成完整解答。';
  question.image = null;
  question.trace = undefined;
  question.screenshotStatus = undefined;
  question.cropAttempts = undefined;
  question.cropValidation = undefined;
  question.cropStatus = undefined;
  question.cropWarning = '标记范围待确认：尚未生成解析与精准截图。';
}

/** 同一笔记多次分析时合并 manifest（按 questionId/groupId 去重；重新识别时由 regenerate 清空）。 */
function mergeScopeManifest(
  notebook: Notebook,
  manifest: ScopeManifest,
  sourceImageId: string | null,
): void {
  const existing = notebook.scope;
  if (!existing) {
    notebook.scope = manifest;
    return;
  }
  const staleIds = new Set<string>();
  if (sourceImageId) {
    for (const group of existing.groups) {
      if (group.sourceImageId !== sourceImageId) continue;
      if (group.parentQuestionId) staleIds.add(group.parentQuestionId);
      for (const subpart of group.subparts) {
        if (subpart.questionId) staleIds.add(subpart.questionId);
      }
    }
  }
  const entries = new Map(
    existing.entries
      .filter((entry) => !staleIds.has(entry.questionId))
      .map((entry) => [entry.questionId, entry]),
  );
  for (const entry of manifest.entries) entries.set(entry.questionId, entry);
  const groups = new Map(
    existing.groups
      .filter((group) => group.sourceImageId !== sourceImageId)
      .map((group) => [group.id, group]),
  );
  for (const group of manifest.groups) groups.set(group.id, group);
  const allEntries = [...entries.values()];
  notebook.scope = {
    createdAt: existing.createdAt,
    questionFilter: manifest.questionFilter,
    groups: [...groups.values()],
    entries: allEntries,
    unresolvedCount: allEntries.filter((entry) => entry.state === 'UNCERTAIN').length,
    source: 'auto',
    ...(manifest.unmatchedMarkCount
      ? { unmatchedMarkCount: manifest.unmatchedMarkCount }
      : {}),
  };
}

/**
 * 用 hierarchy + marks + regions 解析执行范围，生成/合并 manifest，
 * 并把 analysis.questions 收窄为「可执行题目 + 待确认题」。
 */
function applyScopeResolution(
  notebook: Notebook,
  analysis: ReturnType<typeof normalizeAnalysis>,
  image: SourceImage | undefined,
  region: ImageRegion | null,
): void {
  const questions = analysis.questions;
  if (!questions.length) return;
  const imageId = image?.id ?? questions[0].sourceImageId ?? '';
  const hierarchyInputs = hierarchyInputsOf(questions, imageId);
  // v1.5：生产环境启用多线索联合评分（缩进/间距/遮挡保守策略）；
  // 纯函数默认仍是 legacy 模式，保证既有单测与历史行为不变。
  const hierarchy = buildHierarchy(hierarchyInputs, { parentScoring: 'joint', margin: 3 });
  const regions: BBox[] = region
    ? [[region.x, region.y, region.w, region.h]]
    : (image?.regions ?? []).map((item) => [item.x, item.y, item.w, item.h] as BBox);
  const resolution = resolveScope({
    questions: hierarchyInputs,
    hierarchy,
    // 框选区域本身就是显式范围：不再按模型 selected/marks 二次过滤。
    marks: region ? [] : analysis.marks,
    regions,
    markedLabels: region ? [] : analysis.markedLabels,
    questionFilter: region ? 'all' : analysis.questionFilter,
  });
  const applied = applyScopeToQuestions(questions, resolution);
  for (const question of applied.dropped) {
    if (question.scopePending) markQuestionScopePending(question);
  }
  const pending = applied.dropped.filter((question) => question.scopePending === true);
  analysis.questions = [...applied.kept, ...pending];
  mergeScopeManifest(notebook, resolution.manifest, imageId || null);
  const summary = summarizeManifest(resolution.manifest);
  const executable = analysis.questions.filter((question) => !question.scopePending);
  log.info(
    `标记范围：识别 ${resolution.entries.length} 道 → 执行 ${summary.selected + summary.inheritedSelected} 道` +
      `（未选 ${summary.notSelected + summary.inheritedNotSelected}，待确认 ${summary.uncertain} / 题组 ${summary.pendingGroups}）；` +
      `执行题号：${executable.map((question) => question.number).join('、') || '无'}`,
  );
}

/**
 * 模型给的原题 bbox 经常偏小，导致导出的原题截图看不到题干。
 * 这里按题目顺序把截图范围扩展成「本题上方一点 → 下一题上方」的整块区域，并保留整栏宽度。
 */
function improveQuestionBBoxes(
  notebook: Notebook,
  analysis: ReturnType<typeof normalizeAnalysis>,
): void {
  const questions = analysis.questions
    .filter((question) => Boolean(question.bbox))
    .sort((left, right) => (left.bbox?.[1] ?? 0) - (right.bbox?.[1] ?? 0));
  const minHeight = notebook.kind === 'english' ? 0.13 : 0.1;
  questions.forEach((question, index) => {
    const bbox = question.bbox;
    if (!bbox) return;
    const [, y, , h] = bbox;
    const top = Math.max(0, y - 0.045);
    let bottom = y + h + 0.04;
    const next = questions[index + 1];
    if (next?.bbox && next.bbox[1] > y + 0.02) {
      bottom = Math.max(bottom, next.bbox[1] - 0.006);
    }
    bottom = Math.max(bottom, top + minHeight);
    const height = Math.min(0.42, bottom - top);
    const adjustedTop = Math.max(0, Math.min(1 - height, top));
    question.bbox = [
      0.03,
      Number(adjustedTop.toFixed(4)),
      0.94,
      Number(height.toFixed(4)),
    ];
  });
}

function subpartsOf(original: string): string[] {
  const labels: string[] = [];
  for (const match of original.matchAll(/[（(]\s*(\d+)\s*[）)]/g)) {
    if (!labels.includes(match[1])) labels.push(match[1]);
  }
  return labels;
}

function questionMainNumber(value: string): string | null {
  return value.match(/\d+(?:\.\d+)?/)?.[0] ?? null;
}

/** 从 "1.13 (1)" / "(1)" / "1" 这类标签里取出小题号（用于和 manifest 对齐）。 */
function numericSubpartLabel(value: string): string | null {
  const match = value.match(/[（(]\s*([0-9A-Za-z]+)\s*[）)]/);
  if (match) return match[1];
  const trimmed = value.trim();
  if (/^[0-9A-Za-z]+$/.test(trimmed)) return trimmed;
  const parsed = value.match(/[0-9A-Za-z]+/);
  return parsed?.[0] ?? null;
}

/** 该大题在 manifest 中明确允许执行的小题标签（只来自 SELECTED/INHERITED_SELECTED）。 */
function allowedSubpartsFromManifest(
  notebook: Notebook,
  parent: QuestionItem,
  subparts: string[],
): string[] {
  const group = notebook.scope?.groups.find((item) => item.parentQuestionId === parent.id);
  if (!group) return [];
  const allowed: string[] = [];
  for (const subpart of group.subparts) {
    if (!isExecutableState(subpart.state)) continue;
    const label = numericSubpartLabel(subpart.label);
    if (label && subparts.includes(label) && !allowed.includes(label)) allowed.push(label);
  }
  return allowed;
}

/**
 * 定向请求「被允许的小题」的独立详细解答（Track F 分级核心）。
 * allowed 只能来自 manifest / 用户确认，**禁止模型自行补全**。
 */
export async function requestSubpartSolutions(
  notebook: Notebook,
  image: SourceImage,
  parent: QuestionItem,
  allowedLabels: string[],
  apiKey: string,
  selectionReason: string,
): Promise<QuestionItem[]> {
  const mainNumber = questionMainNumber(parent.number);
  if (!mainNumber || !allowedLabels.length) return [];
  const modelImage = readImageForModel(image.relPath);
  if (!modelImage) throw new Error('来源图片读取失败，无法拆分小题');
  const settings = getApiSettings();
  const prompt = [
    '你正在修复一道被合并识别的大题。请只输出下面列出的、已经被确认要执行的小题，并把每个小题做成独立完整题目。',
    `原题号：${parent.number}`,
    `原题内容：\n${parent.original}`,
    `需要执行的小题：${allowedLabels.map((sub) => `${mainNumber} (${sub})`).join('、')}。只输出这些小题，严禁输出其它小题。`,
    '',
    '硬性要求：',
    '1) 每个小题一个 question 对象，number 必须写成 "大题号 (小题号)"，例如 "1.13 (1)"；',
    '2) 每道小题必须有自己的 original、answer、steps、knowledge_points、formulas、bbox；',
    '3) steps 至少 4 步，每步必须是 {"title":"步骤标题","explanation":"具体公式、代入和变形过程"}；不能只写“利用重要极限”这类结论；',
    '4) 不要输出未被允许的小题，也不要把多个小题合并。',
    '只输出 JSON：{"questions":[{...与正常识别相同的字段...}]}',
  ].join('\n');
  const response = await chat(
    {
      settings,
      apiKey,
      model: settings.visionModel || settings.model,
      messages: {
        system: '你是数学小题拆分与详细解答助手，只输出合法 JSON。',
        user: prompt,
        images: [modelImage],
      },
      jsonMode: true,
      temperature: 0.15,
      maxTokens: settings.maxTokens,
      // 解题请求必须拿到新回答：旧缓存可能是模型返回中文键/截断 JSON 的坏结果。
      noCache: true,
    },
    apiKey,
  );
  notebook.usage.promptTokens += response.usage.promptTokens;
  notebook.usage.completionTokens += response.usage.completionTokens;
  notebook.usage.calls += 1;
  const parsed = extractJson(response.text) as { questions?: unknown };
  const normalized = normalizeAnalysis(
    { questions: Array.isArray(parsed.questions) ? parsed.questions : [] },
    { notebook, sourceImageId: image.id, suggestedPage: parent.page },
  );
  const knownSubparts = subpartsOf(parent.original);
  const candidates: QuestionItem[] = [];
  for (const question of normalized.questions) {
    const sub = numericSubpartLabel(question.number);
    if (!sub || !allowedLabels.includes(sub)) continue;
    if (knownSubparts.length && !knownSubparts.includes(sub)) continue;
    candidates.push({
      ...question,
      number: `${mainNumber} (${sub})`,
      page: parent.page ?? question.page,
      selectedByMark: true,
      selection: 'SELECTED',
      selectionReason,
      independentMark: false,
      scopePending: false,
      markType: parent.markType,
      selectionEvidence: parent.selectionEvidence || `小题 (${sub}) 被确认执行`,
      parentQuestionId: parent.id,
      parentNumber: mainNumber,
      subpart: sub,
      questionLevel: (parent.questionLevel ?? 0) + 1,
      image: null,
      trace: undefined,
      screenshotStatus: undefined,
      cropAttempts: undefined,
      cropValidation: undefined,
      bbox: question.bbox ?? parent.bbox,
      cropStatus: undefined,
      cropWarning: undefined,
    });
  }
  return candidates;
}

/**
 * 用户确认“独立题”（没有小题）后，若此前因为范围待确认清空了解析，
 * 这里定向请求一次完整解答；失败时抛错由调用方回滚。
 */
export async function requestFullSolution(
  notebook: Notebook,
  image: SourceImage,
  question: QuestionItem,
  apiKey: string,
  options: { modelImageRelPath?: string | null } = {},
): Promise<Partial<QuestionItem> | null> {
  const modelImage = readImageForModel(options.modelImageRelPath || image.relPath);
  if (!modelImage) throw new Error('来源图片读取失败，无法重新生成解答');
  const settings = getApiSettings();
  const prompt = [
    '你是解题助手。请只求解下面这道题，并输出完整解析。',
    `题号：${question.number}`,
    `题目：\n${question.original}`,
    question.options.length ? `选项：\n${question.options.join('\n')}` : '',
    '硬性要求：',
    '1) 必须使用英文 JSON 键名，禁止使用“题号/题目/选项/答案/步骤/知识点”等中文键；',
    '2) answer 给出最终答案；',
    '3) steps 至少 4 步，每步 {"title":"步骤标题","explanation":"具体公式、代入和变形过程"}；',
    '4) options 是字符串数组；knowledge_points 是字符串或 {name,explanation} 数组；formulas 是字符串或 {name,latex,plain} 数组；',
    '严格只输出下面结构的 JSON，不要 markdown 代码块：',
    '{"question":{"number":"题号","original":"完整题干","options":["A. ..."],"answer":"最终答案","steps":[{"title":"...","explanation":"..."}],"knowledge_points":["..."],"formulas":["..."],"analysis":"解析"}}',
  ]
    .filter(Boolean)
    .join('\n');
  const response = await chat(
    {
      settings,
      apiKey,
      model: settings.visionModel || settings.model,
      messages: {
        system: '你是解题助手，只输出合法 JSON。',
        user: prompt,
        images: [modelImage],
      },
      jsonMode: true,
      temperature: 0.15,
      maxTokens: settings.maxTokens,
    },
    apiKey,
  );
  notebook.usage.promptTokens += response.usage.promptTokens;
  notebook.usage.completionTokens += response.usage.completionTokens;
  notebook.usage.calls += 1;
  const parsed = extractJson(response.text) as {
    question?: unknown;
    questions?: unknown;
    answer?: unknown;
    steps?: unknown;
    analysis?: unknown;
  } | null;
  // 兼容部分模型省略 {"question": ...} 外层、直接返回题目字段的情况。
  const raw =
    parsed?.question ??
    (Array.isArray(parsed?.questions) ? parsed.questions[0] : null) ??
    (parsed && (parsed.answer != null || parsed.steps != null || parsed.analysis != null) ? parsed : null);
  if (!raw) return null;
  const normalized = normalizeAnalysis(
    { questions: [raw] },
    { notebook, sourceImageId: image.id, suggestedPage: question.page },
  );
  const solved = normalized.questions[0];
  if (!solved) return null;
  return {
    answer: solved.answer,
    steps: solved.steps,
    knowledgePoints: solved.knowledgePoints,
    formulas: solved.formulas,
    analysis: solved.analysis,
    source: solved.source,
    confidence: solved.confidence,
    original: solved.original || question.original,
    options: solved.options.length ? solved.options : question.options,
  };
}

/** 把拆分出的子题登记进 manifest：父题置为 NOT_SELECTED，子题标 SELECTED；组内小题回填 questionId。 */
function registerSplitChildren(
  notebook: Notebook,
  parent: QuestionItem,
  children: QuestionItem[],
  selectionReason: string,
): void {
  const scope = notebook.scope;
  if (!scope) return;
  const group = scope.groups.find((item) => item.parentQuestionId === parent.id);
  const parentEntry = scope.entries.find((entry) => entry.questionId === parent.id);
  if (parentEntry) {
    parentEntry.state = 'NOT_SELECTED';
    parentEntry.reason = 'split-into-subparts';
  }
  for (const child of children) {
    scope.entries.push({
      questionId: child.id,
      number: child.number,
      state: 'SELECTED',
      reason: selectionReason,
    });
    if (!group) continue;
    const label = child.subpart ? numericSubpartLabel(child.subpart) : null;
    const subpart = group.subparts.find(
      (item) => (label ? numericSubpartLabel(item.label) === label : false),
    );
    if (subpart) {
      subpart.state = 'SELECTED';
      subpart.reason = selectionReason;
      subpart.questionId = child.id;
      subpart.bbox = child.bbox ?? subpart.bbox ?? null;
    }
  }
  scope.unresolvedCount = scope.entries.filter((entry) => entry.state === 'UNCERTAIN').length;
}

/**
 * 有的大题被识别成一个 question（original 里含多个 (1)(2)(3)(4)），
 * 但用户只圈了其中几个小题。这里做一次“小题拆分 + 独立详细解答”的定向重做。
 *
 * v1.4：allowed 只来自 manifest（SELECTED/INHERITED_SELECTED），
 * 删除“无法判断→输出全部小题”的旧回退；没有 allowed 时不动模型、保留待确认题。
 */
async function splitSelectedParents(
  notebook: Notebook,
  imageIndex: number,
  analysis: ReturnType<typeof normalizeAnalysis>,
  apiKey: string,
): Promise<void> {
  if (notebook.kind !== 'stem') return;
  const scope = notebook.scope;
  // 不能看 scope.questionFilter（同一笔记多页可能有的标 marked_only、有的标 all）：
  // 只依据该父题题组里是否有 manifest 明确允许的小题；没有允许就保留原题、不调模型。
  if (!scope) return;
  const image = notebook.sourceImages[imageIndex];
  if (!image) return;
  const replacements = new Map<string, QuestionItem[]>();
  for (const parent of analysis.questions) {
    if (parent.scopePending) continue;
    const subparts = subpartsOf(parent.original);
    if (subparts.length < 2) continue;
    if (!questionMainNumber(parent.number)) continue;
    const allowed = allowedSubpartsFromManifest(notebook, parent, subparts);
    if (!allowed.length) {
      log.warn(`小题拆分跳过 ${parent.number}：manifest 没有允许的小题（不做全量猜测）`);
      continue;
    }
    try {
      const children = await requestSubpartSolutions(
        notebook,
        image,
        parent,
        allowed,
        apiKey,
        'parent-mark',
      );
      if (!children.length) {
        log.warn(`小题拆分未返回允许的小题，保留原题 ${parent.number}`);
        continue;
      }
      registerSplitChildren(notebook, parent, children, 'parent-mark');
      replacements.set(parent.id, children);
      log.info(
        `小题拆分：${parent.number} → ${children.map((question) => question.number).join('、')}（只含 manifest 允许的小题）`,
      );
    } catch (error) {
      log.warn(`小题拆分失败，保留原题 ${parent.number}：${String(error)}`);
    }
  }
  if (replacements.size) {
    analysis.questions = analysis.questions.flatMap(
      (question) => replacements.get(question.id) ?? [question],
    );
  }
}

function isReadingNotebook(notebook: Notebook): boolean {
  return /阅读|reading/i.test(`${notebook.name} ${notebook.analysisNote}`);
}

/** 阅读题出处定位：用原文依据句在整页中找 source_bbox，再裁成“出处截图”。 */
async function locateReadingSources(
  notebook: Notebook,
  imageIndex: number,
  analysis: ReturnType<typeof normalizeAnalysis>,
  apiKey: string,
): Promise<void> {
  if (notebook.kind !== 'english') return;
  const questions = analysis.questions.filter(
    (question) => question.sourceQuote && !question.sourceBbox,
  );
  if (!questions.length) return;
  const image = notebook.sourceImages[imageIndex];
  const modelImage = image ? readImageForModel(image.relPath) : null;
  if (!image || !modelImage) return;
  const settings = getApiSettings();
  const list = questions
    .map(
      (question, index) =>
        `${index + 1}) 题号 ${question.number}，原文依据：${(question.sourceQuote ?? '').slice(0, 300)}`,
    )
    .join('\n');
  const prompt = [
    '这是阅读题页面。请只做“原文依据定位”，不要答题。',
    '为下面每一道题的 source_quote 找到它在页面中的位置，返回归一化 bbox [x,y,w,h]（0~1）。',
    '必须包含完整的原文依据句及少量上下文，不能只框一个单词，也不能框成题目选项。',
    '只输出 JSON：{"boxes":[{"index":1,"bbox":[x,y,w,h]}]}',
    list,
  ].join('\n');
  try {
    const response = await chat(
      {
        settings,
        apiKey,
        model: settings.visionModel || settings.model,
        messages: {
          system: '你是阅读原文定位助手，只输出合法 JSON，不解题。',
          user: prompt,
          images: [modelImage],
        },
        jsonMode: true,
        temperature: 0,
        maxTokens: 4096,
        reasoningEffort: 'none',
      },
      apiKey,
    );
    notebook.usage.promptTokens += response.usage.promptTokens;
    notebook.usage.completionTokens += response.usage.completionTokens;
    notebook.usage.calls += 1;
    const parsed = extractJson(response.text) as { boxes?: unknown };
    const rows = Array.isArray(parsed.boxes) ? parsed.boxes : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const entry = row as { index?: unknown; bbox?: unknown };
      const index = Number(entry.index) - 1;
      const question = questions[index];
      if (!question || !Array.isArray(entry.bbox) || entry.bbox.length < 4) continue;
      const nums = entry.bbox.slice(0, 4).map(Number);
      if (!nums.every(Number.isFinite)) continue;
      const [x, y, w, h] = nums.map((value) => (value > 1 ? value / 100 : value));
      question.sourceBbox = [
        Math.max(0, Math.min(0.98, x)),
        Math.max(0, Math.min(0.98, y)),
        Math.max(0.03, Math.min(1 - x, w)),
        Math.max(0.02, Math.min(1 - y, h)),
      ];
    }
    log.info(`阅读出处定位：${rows.length}/${questions.length} 处`);
  } catch (error) {
    log.warn(`阅读出处定位失败：${String(error)}`);
  }
}

async function analyzeOneImage(
  notebook: Notebook,
  index: number,
  apiKey: string,
  options: AnalyzeOptions = { generateMindmap: false },
  taskId?: string,
): Promise<{ done: number; message: string }> {
  const image = notebook.sourceImages[index];
  if (!image) throw new Error('图片不存在');
  // v1.4 Track A：进图像前先做方向检测/校正（本地优先，必要时视觉回退；旧数据缺原图由 A 层归档）。
  if (taskId) {
    reportTaskStage(taskId, 'orienting', {
      currentImageId: image.id,
      currentImageName: image.fileName,
      message: `正在校正图片方向：${image.fileName}`,
    });
  }
  const orientationOutcome = await ensureImageOrientation(notebook, image, apiKey, {
    settings: getApiSettings(),
  });
  if (orientationOutcome.rotation !== 0) {
    // 已入库的题目/画书/框选/scope 坐标必须跟随标准图旋转（首次识别时通常为空，这里是兜底）。
    const stats = transposeNotebookCoordinates(notebook, image.id, orientationOutcome.rotation);
    log.info(
      `方向校正：${image.fileName} 顺时针 ${orientationOutcome.rotation}°（总 ${orientationOutcome.appliedRotation}°，${orientationOutcome.method}/${orientationOutcome.decision}）` +
        (stats.fields ? `，同步 ${stats.fields} 个已入库坐标字段` : ''),
    );
  } else if (orientationOutcome.decision === 'confirm' || orientationOutcome.ambiguous180) {
    log.warn(
      `方向待确认：${image.fileName} 本地检测不确定${orientationOutcome.ambiguous180 ? '（0/180 模糊，已交给主识别判定）' : ''}，必要时可手动旋转`,
    );
  }
  image.status = 'processing';
  image.error = null;
  saveNotebook(notebook);

  const suggestedPage = suggestPage(notebook, index);
  const summaries: string[] = [];
  const failures: string[] = [];
  // v1.5：框选区域上限与视觉调用上限一致；超出部分不会静默丢，日志里如实记录。
  const allRegions = image.regions?.length ? image.regions : [];
  const regions = allRegions.slice(0, LIMITS.regionVlmCalls);
  if (allRegions.length > regions.length) {
    log.warn(
      `框选区域超过单图处理上限：${image.fileName} 共 ${allRegions.length} 个，` +
        `本次处理前 ${regions.length} 个（上限 ${LIMITS.regionVlmCalls}）`,
    );
  }

  if (!regions.length) {
    if (taskId) {
      reportTaskStage(taskId, 'recognizing', {
        currentImageId: image.id,
        currentImageName: image.fileName,
        message: `正在识别页面内容：${image.fileName}`,
      });
    }
    const analysis = await runVisionAnalysis(
      notebook,
      index,
      image.relPath,
      suggestedPage,
      null,
      image.markings?.map((marking) => ({ y: marking.y, note: marking.note })),
      apiKey,
      options.includeNotes !== false,
      null,
      taskId,
    );
    if (analysis.page) image.page = analysis.page;
    commitAnalysis(notebook, image, analysis, image.relPath);
    summaries.push(analysis.summary);
  } else {
    for (const [regionIndex, region] of regions.entries()) {
      const regionBBox: [number, number, number, number] = [region.x, region.y, region.w, region.h];
      const regionRel = cropRegion(
        notebook.id,
        image.relPath,
        regionBBox,
        `region-${image.id}-${region.id}`,
        'regions',
      );
      if (!regionRel) {
        failures.push(`框选区域 ${regionIndex + 1} 裁剪失败`);
        continue;
      }
      try {
        if (taskId) {
          reportTaskStage(taskId, 'recognizing', {
            currentImageId: image.id,
            currentImageName: image.fileName,
            message: `正在识别框选区域 ${regionIndex + 1}/${regions.length}`,
          });
        }
        const analysis = await runVisionAnalysis(
          notebook,
          index,
          regionRel,
          suggestedPage,
          `这是第 ${regionIndex + 1}/${regions.length} 个框选区域。`,
          undefined,
          apiKey,
          options.includeNotes !== false,
          region,
          taskId,
        );
        // 多区域识别时不要把最后一个区域的页码覆盖到整张图片上。
        if (analysis.page && image.page == null) image.page = analysis.page;
        // 相对框选区域的 bbox → 整张标准图坐标的换算已在 runVisionAnalysis 内完成（含 marks）
        commitAnalysis(notebook, image, analysis, regionRel);
        summaries.push(analysis.summary);
      } catch (error) {
        if (error instanceof Error && /取消|cancelled|aborted/i.test(error.message)) throw error;
        failures.push(`框选区域 ${regionIndex + 1}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!summaries.length) {
      throw new Error(failures[0] || '框选区域识别失败');
    }
  }

  image.status = 'done';
  image.analyzedAt = Date.now();
  // v1.5.3：这张图已按最新人工框选重新识别完成，移出批量待识别队列。
  image.regionsUpdatedAt = null;
  image.error = failures.length ? failures.slice(0, 2).join('；') : null;
  return {
    done: 1,
    message:
      summaries.filter(Boolean).join(' ') ||
      `识别完成：${notebook.sections.length} 段笔记 / ${notebook.questions.length} 题 / ${notebook.highlights.length} 处画书`,
  };
}

async function generateMindmapInternal(notebook: Notebook, apiKey: string, signal?: AbortSignal): Promise<void> {
  const settings = getApiSettings();
  const model = settings.model || settings.visionModel;
  const digest = buildMindmapDigest(notebook);
  if (!digest.trim()) throw new Error('笔记内容为空，无法生成思维导图');
  const result = await chat(
    {
      settings,
      apiKey,
      model,
      messages: { system: MINDMAP_SYSTEM, user: digest },
      jsonMode: settings.jsonMode,
      temperature: 0.3,
      maxTokens: Math.min(8192, settings.maxTokens),
      signal,
    },
    apiKey,
  );
  notebook.usage.promptTokens += result.usage.promptTokens;
  notebook.usage.completionTokens += result.usage.completionTokens;
  notebook.usage.calls += 1;
  const raw = extractJson(result.text);
  const mindmap = normalizeMindmap(raw, notebook.name);
  if (!mindmap) throw new Error('模型返回的思维导图结构为空');
  notebook.mindmap = mindmap;
  notebook.mindmapAt = Date.now();
}

export async function generateMindmap(notebookId: string, clientTaskId?: string): Promise<Notebook> {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const apiKey = getApiKey();
  const taskId =
    typeof clientTaskId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(clientTaskId)
      ? clientTaskId
      : randomUUID();
  createTask({
    jobId: taskId,
    notebookId,
    taskType: 'mindmap',
    total: 0,
    message: '正在生成思维导图',
  });
  reportTaskStage(taskId, 'mindmap', { message: '正在把笔记整理成思维导图…' });
  try {
    await generateMindmapInternal(notebook, apiKey);
    const saved = saveNotebook(notebook);
    finishTask(taskId, 'done', {
      total: 0,
      done: 0,
      message: '思维导图已生成',
      questions: saved.questions.length,
      highlights: saved.highlights.length,
    });
    return saved;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    finishTask(taskId, 'error', { error: message, message: `思维导图生成失败：${message}` });
    throw error;
  }
}

export async function startAnalysis(
  notebookId: string,
  options: AnalyzeOptions,
  sender: WebContents,
  taskType: TaskType = 'analyze',
): Promise<JobStartResult> {
  if (isNotebookBusy(notebookId)) {
    throw new Error(notebookBusyDetail(notebookId) ?? '这个笔记本正在处理中，请稍候');
  }
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const keyState = getApiKeyState();
  const apiKey = keyState.key;
  if (!apiKey) {
    throw new LlmError(
      keyState.error ? 'API Key 无法解密，请到设置中重新填写并保存' : '尚未配置 API Key',
      null,
      keyState.error
        ? '打开「设置 → 模型服务」，重新输入 API Key 并保存；旧密钥可能来自另一个运行环境。'
        : '打开设置填写 API Key 后再开始识别。',
    );
  }
  if (!notebook.sourceImages.length) throw new Error('请先放入至少一张图片');

  const allowedImageIds =
    Array.isArray(options.imageIds) && options.imageIds.length
      ? new Set(options.imageIds)
      : null;
  const targets = notebook.sourceImages
    .map((image, index) => ({ image, index }))
    .filter(
      ({ image }) =>
        (!allowedImageIds || allowedImageIds.has(image.id)) &&
        (options.retryOnly ? image.status === 'error' : image.status !== 'done'),
    )
    .map(({ index }) => index);
  if (!targets.length) throw new Error('没有需要识别的图片');

  // v1.5：允许渲染层预先指定任务 ID。这样用户点「开始」的同一个 tick 里
  // UI 就有任务可显示，不必等主进程第一个事件，彻底消除“当前页无动画”的空窗。
  const requestedId =
    typeof options.clientTaskId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(options.clientTaskId)
      ? options.clientTaskId
      : null;
  const job: RunningJob = {
    id: requestedId ?? randomUUID(),
    notebookId,
    controller: new AbortController(),
    cancelled: false,
    total: targets.length,
    done: 0,
  };
  running.set(job.id, job);
  const jobId = job.id;
  const total = targets.length;
  const settingsForTask = getApiSettings();
  const concurrencyForTask = Math.min(settingsForTask.concurrency || 3, 5, targets.length);
  notebook.status = 'processing';
  notebook.lastError = null;
  saveNotebook(notebook);
  createTask({
    jobId,
    notebookId,
    taskType,
    total,
    concurrency: concurrencyForTask,
    message: `开始识别 ${total} 张图片`,
    local: Boolean(requestedId),
  });
  emit(sender, { jobId, notebookId, stage: 'start', total, done: 0, message: `开始识别 ${total} 张图片` });

  void (async () => {
    const errors: string[] = [];
    let indexPointer = 0;
    const settings = getApiSettings();
    const concurrency = Math.min(settings.concurrency || 3, 5, targets.length);
    /** v1.5.1：当前在飞的图片集合（并发时可能多张），用于原图页缩略图加载图标。 */
    const activeImageIds = new Set<string>();

async function worker(): Promise<void> {
      while (!job.cancelled) {
        const slot = indexPointer;
        indexPointer += 1;
        if (slot >= targets.length) return;
        const imageIndex = targets[slot];
        const image = notebook.sourceImages[imageIndex];
        if (!image) continue;
        activeImageIds.add(image.id);
        reportTaskStage(jobId, 'reading', {
          currentImageId: image.id,
          currentImageName: image.fileName,
          currentIndex: slot + 1,
          done: job.done,
          total,
          activeImageIds: [...activeImageIds],
        });
        emit(sender, {
          jobId,
          notebookId,
          stage: 'image-start',
          total,
          done: job.done,
          imageId: image.id,
          message: `正在识别第 ${slot + 1}/${total} 张：${image.fileName}`,
        });
        try {
          const outcome = await runInTaskContext(
            jobId,
            () => analyzeOneImage(notebook, imageIndex, apiKey, options, jobId),
            job.controller.signal,
          );
          job.done += outcome.done;
          activeImageIds.delete(image.id);
          saveNotebook(notebook);
          updateTask(jobId, {
            done: job.done,
            total,
            stage: 'validating',
            questions: notebook.questions.length,
            highlights: notebook.highlights.length,
            message: outcome.message,
            activeImageIds: [...activeImageIds],
          });
          emit(sender, {
            jobId,
            notebookId,
            stage: 'image-done',
            total,
            done: job.done,
            imageId: image.id,
            message: outcome.message,
            notebook,
          });
        } catch (error) {
          if (job.cancelled) return;
          const message = error instanceof Error ? error.message : String(error);
          image.status = 'error';
          image.error = message;
          errors.push(`${image.fileName}：${message}`);
          activeImageIds.delete(image.id);
          saveNotebook(notebook);
          log.error(`识别失败 ${image.fileName}: ${message}`);
          updateTask(jobId, {
            done: job.done,
            total,
            stage: 'validating',
            message: `第 ${slot + 1} 张识别失败：${message}`,
            activeImageIds: [...activeImageIds],
            ...(notebook.questions.length ? { questions: notebook.questions.length } : {}),
            ...(notebook.highlights.length ? { highlights: notebook.highlights.length } : {}),
          });
          emit(sender, {
            jobId,
            notebookId,
            stage: 'image-error',
            total,
            done: job.done,
            imageId: image.id,
            message: `识别失败：${message}`,
            error: message,
            notebook,
          });
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (job.cancelled) {
        for (const image of notebook.sourceImages) {
          if (image.status === 'processing') {
            image.status = 'pending';
            image.error = null;
          }
        }
        notebook.status = notebook.questions.length || notebook.sections.length ? 'partial' : 'empty';
        saveNotebook(notebook);
        logTaskDiagnostics(jobId);
        finishTask(jobId, 'cancelled', {
          done: job.done,
          total,
          activeImageIds: [],
          questions: notebook.questions.length,
          highlights: notebook.highlights.length,
          message: '已取消识别，已完成的图片不会丢失',
        });
        emit(sender, {
          jobId,
          notebookId,
          stage: 'cancelled',
          total,
          done: job.done,
          message: '已取消识别',
          notebook,
        });
        return;
      }

      const analyzed = notebook.sourceImages.filter((image) => image.status === 'done').length;
      const failed = notebook.sourceImages.filter((image) => image.status === 'error').length;
      notebook.status = failed === 0 ? 'ready' : analyzed > 0 ? 'partial' : 'error';
      notebook.lastError = errors.length ? errors.slice(0, 4).join('\n') : null;
      saveNotebook(notebook);

      if (options.generateMindmap && !job.cancelled) {
        reportTaskStage(jobId, 'mindmap', {
          done: job.done,
          total,
          message: '照片识别完成，正在把笔记整理成思维导图…',
        });
        emit(sender, {
          jobId,
          notebookId,
          stage: 'mindmap-start',
          total,
          done: job.done,
          message: '正在把笔记整理成思维导图…',
        });
        try {
          await generateMindmapInternal(notebook, apiKey, job.controller.signal);
          saveNotebook(notebook);
          updateTask(jobId, {
            done: job.done,
            total,
            stage: 'mindmap',
            message: '思维导图已生成',
          });
          emit(sender, {
            jobId,
            notebookId,
            stage: 'mindmap-done',
            total,
            done: job.done,
            message: '思维导图已生成',
            notebook,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          emit(sender, {
            jobId,
            notebookId,
            stage: 'mindmap-done',
            total,
            done: job.done,
            message: `思维导图生成失败：${message}`,
            notebook,
          });
        }
      }

      reportTaskStage(jobId, 'validating', {
        done: job.done,
        total,
        questions: notebook.questions.length,
        highlights: notebook.highlights.length,
        message: '正在做最后校验…',
      });
      logTaskDiagnostics(jobId);
      finishTask(jobId, 'done', {
        done: job.done,
        total,
        activeImageIds: [],
        questions: notebook.questions.length,
        highlights: notebook.highlights.length,
        message: `识别完成：${notebook.questions.length} 道题 / ${notebook.highlights.length} 处画书`,
      });
      emit(sender, {
        jobId,
        notebookId,
        stage: 'done',
        total,
        done: job.done,
        message: `识别完成：${notebook.questions.length} 道题 / ${notebook.highlights.length} 处画书`,
        notebook,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`任务异常：${message}`);
      notebook.status = 'error';
      notebook.lastError = message;
      saveNotebook(notebook);
      logTaskDiagnostics(jobId);
      finishTask(jobId, 'error', {
        done: job.done,
        total,
        activeImageIds: [],
        error: message,
        message: `处理失败：${message}`,
        questions: notebook.questions.length,
        highlights: notebook.highlights.length,
      });
      emit(sender, {
        jobId,
        notebookId,
        stage: 'error',
        total,
        done: job.done,
        error: message,
        message: `处理失败：${message}`,
        notebook,
      });
    } finally {
      running.delete(jobId);
    }
  })();

  return { jobId, notebookId, total };
}

/**
 * v1.4.1：只重新识别一张图片（「标记范围待确认」→ 查看原图 → 手动框选 → 重新识别这一张）。
 *
 * 和 regenerateNotebook 的区别：不清空整本笔记，只清掉这张图上会被本次识别覆盖的内容
 * （scopePending 占位题、框选区域内的旧题目/旧画书、对应的 scope entry/group），
 * 其他页面原样保留；然后复用正常任务队列，只处理这张 pending 图片。
 */
export async function reanalyzeImage(
  notebookId: string,
  imageId: string,
  sender: WebContents,
  clientTaskId?: string,
): Promise<JobStartResult> {
  if (isNotebookBusy(notebookId)) {
    throw new Error(notebookBusyDetail(notebookId) ?? '这个笔记本正在处理中，请稍候');
  }
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');

  // 先确认有可用 API Key：没有 Key 时不破坏任何已有数据。
  const keyState = getApiKeyState();
  if (!keyState.key) {
    throw new LlmError(
      keyState.error ? 'API Key 无法解密，请到设置中重新填写并保存' : '尚未配置 API Key',
      null,
      keyState.error
        ? '打开「设置 → 模型服务」，重新输入 API Key 并保存；旧密钥可能来自另一个运行环境。'
        : '打开设置填写 API Key 后再开始识别。',
    );
  }

  const plan = prepareImageReanalysis(notebook, imageId);
  saveNotebook(plan.notebook);
  log.info(
    `单张重新识别：${notebook.name} / ${imageId}（框选 ${plan.regions.length} 个区域；` +
      `清理题目 ${plan.removedQuestionIds.length} 道、画书 ${plan.removedHighlightIds.length} 条、` +
      `待确认题组 ${plan.removedGroupIds.length} 个；保留其它题目 ${plan.keptQuestionCount} 道）`,
  );
  return startAnalysis(
    notebookId,
    {
      generateMindmap: false,
      includeNotes: notebook.includeNotes !== false,
      ...(clientTaskId ? { clientTaskId } : {}),
    },
    sender,
    'analyze-image',
  );
}

/**
 * v1.5.3：批量重新识别多张已人工修正框选的图片。
 * 先把每张图的旧结果按单张重识别同样的规则清理掉，再合并成一个任务一次性识别；
 * 全程只处理传入的 imageIds，不会连带重跑其他未修改页面。
 */
export async function reanalyzeImages(
  notebookId: string,
  imageIds: string[],
  sender: WebContents,
  clientTaskId?: string,
): Promise<JobStartResult> {
  if (isNotebookBusy(notebookId)) {
    throw new Error(notebookBusyDetail(notebookId) ?? '这个笔记本正在处理中，请稍候');
  }
  let notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const keyState = getApiKeyState();
  if (!keyState.key) {
    throw new LlmError(
      keyState.error ? 'API Key 无法解密，请到设置中重新填写并保存' : '尚未配置 API Key',
      null,
      keyState.error
        ? '打开「设置 → 模型服务」，重新输入 API Key 并保存；旧密钥可能来自另一个运行环境。'
        : '打开设置填写 API Key 后再开始识别。',
    );
  }
  const requested = Array.isArray(imageIds)
    ? [...new Set(imageIds.filter((id) => typeof id === 'string' && id))]
    : [];
  if (!requested.length) throw new Error('没有选择需要重新识别的图片');
  const validIds = requested.filter((id) => notebook!.sourceImages.some((img) => img.id === id));
  if (!validIds.length) throw new Error('所选图片不存在或已被删除');

  let removedQuestions = 0;
  let removedHighlights = 0;
  let removedGroups = 0;
  for (const imageId of validIds) {
    const plan = prepareImageReanalysis(notebook, imageId);
    notebook = plan.notebook;
    removedQuestions += plan.removedQuestionIds.length;
    removedHighlights += plan.removedHighlightIds.length;
    removedGroups += plan.removedGroupIds.length;
  }
  saveNotebook(notebook);
  log.info(
    `批量重新识别：${notebook.name} / ${validIds.length} 张（清理题目 ${removedQuestions} 道、` +
      `画书 ${removedHighlights} 条、待确认题组 ${removedGroups} 个，其他页面保留）`,
  );
  return startAnalysis(
    notebookId,
    {
      generateMindmap: false,
      includeNotes: notebook.includeNotes !== false,
      imageIds: validIds,
      ...(clientTaskId ? { clientTaskId } : {}),
    },
    sender,
    'analyze-images',
  );
}

/** 清空本笔记的识别结果，保留图片/备注/框选，然后重新识别全部图片。 */
export async function regenerateNotebook(
  notebookId: string,
  options: AnalyzeOptions = {},
  sender?: WebContents,
): Promise<JobStartResult> {
  if (isNotebookBusy(notebookId)) throw new Error('这本笔记正在识别中');
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const file = path.join(dataPaths().notebooksDir, notebookId, 'notebook.json');
  try {
    fs.copyFileSync(file, `${file}.regenerate.bak`);
  } catch {
    /* 备份失败不阻断 */
  }
  notebook.questions = [];
  notebook.highlights = [];
  notebook.sections = [];
  notebook.mindmap = null;
  notebook.mindmapAt = null;
  // v1.4：重新识别时清空范围清单（trace 随 questions 一起清空）；
  // 图片方向记录（orientation/originalRelPath）保留，除非用户手动重新判断方向。
  notebook.scope = null;
  notebook.status = 'empty';
  notebook.lastError = null;
  notebook.usage = { promptTokens: 0, completionTokens: 0, calls: 0 };
  notebook.sourceImages = notebook.sourceImages.map((image) => ({
    ...image,
    status: 'pending' as const,
    error: null,
    analyzedAt: null,
    cropAudit: undefined,
  }));
  saveNotebook(notebook);
  log.info(`重新生成笔记：${notebook.name}（${notebookId}）`);
  return startAnalysis(notebookId, options, sender, 'regenerate');
}
