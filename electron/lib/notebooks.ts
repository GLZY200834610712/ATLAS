import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  CreateNotebookInput,
  HighlightItem,
  MindMapNode,
  Notebook,
  NotebookStats,
  NotebookStatus,
  NotebookSummary,
  QuestionItem,
  QuestionTrace,
  ScreenshotStatus,
  SourceImage,
  SubjectId,
  SubjectKind,
} from '../../shared/types';
import { subjectMeta, SUBJECTS } from '../../shared/subjects';
import { dataPaths, notebookDir, notebookFile, notebookSubDir, sanitizeFilename } from './paths';
import { log } from './logger';
import { cropRegion, normalizeMarkings, normalizeRegions } from './images';
import {
  cropStatusFromScreenshotStatus,
  deriveLegacyTrace,
  screenshotStatusFromCropStatus,
  type TracePageImage,
} from './question-trace';
import { isManualScreenshotProtected } from './manual-crop';

function emptyStats(): NotebookStats {
  return { images: 0, analyzed: 0, pages: 0, questions: 0, highlights: 0, sections: 0, tokens: 0 };
}

export function recomputeStats(notebook: Notebook): NotebookStats {
  const pages = new Set<number>();
  for (const image of notebook.sourceImages) if (image.page) pages.add(image.page);
  for (const question of notebook.questions) if (question.page) pages.add(question.page);
  for (const highlight of notebook.highlights) if (highlight.page) pages.add(highlight.page);
  const analyzed = notebook.sourceImages.filter((image) => image.status === 'done').length;
  return {
    images: notebook.sourceImages.length,
    analyzed,
    pages: pages.size,
    questions: notebook.questions.length,
    missingAnswers: notebook.questions.filter((question) => question.answerMissing).length,
    highlights: notebook.highlights.length,
    sections: notebook.sections.length,
    tokens: notebook.usage.promptTokens + notebook.usage.completionTokens,
  };
}

function summarize(notebook: Notebook): NotebookSummary {
  const cover = notebook.sourceImages[0]?.thumbRelPath ?? notebook.sourceImages[0]?.relPath ?? null;
  return {
    id: notebook.id,
    name: notebook.name,
    subject: notebook.subject,
    customSubject: notebook.customSubject,
    kind: notebook.kind,
    bookName: notebook.bookName,
    createdAt: notebook.createdAt,
    updatedAt: notebook.updatedAt,
    status: notebook.status,
    stats: notebook.stats,
    accent: notebook.accent,
    coverRelPath: cover,
  };
}

function coerceSubject(value: unknown): SubjectId {
  return SUBJECTS.some((s) => s.id === value) ? (value as SubjectId) : 'other';
}

function coerceKind(value: unknown, subject: SubjectId): SubjectKind {
  if (value === 'notes' || value === 'stem' || value === 'english') return value;
  return subjectMeta(subject).kind;
}

function buildNotebook(input: CreateNotebookInput): Notebook {
  const now = Date.now();
  const subject = coerceSubject(input.subject);
  const meta = subjectMeta(subject);
  const kind = coerceKind(input.kind, subject);
  return {
    id: randomUUID(),
    name: sanitizeFilename(input.name || `${meta.name}笔记`),
    subject,
    customSubject: (input.customSubject ?? '').trim().slice(0, 40),
    kind,
    bookName: (input.bookName ?? '').trim().slice(0, 120),
    startPage: typeof input.startPage === 'number' && input.startPage > 0 ? Math.round(input.startPage) : null,
    pageStep: Math.min(5, Math.max(1, Math.round(input.pageStep ?? 1))),
    questionHint: (input.questionHint ?? '').trim().slice(0, 200),
    analysisNote: (input.analysisNote ?? '').trim().slice(0, 1200),
    recognizeHandwriting: input.recognizeHandwriting ?? true,
    includeNotes: input.includeNotes !== false,
    accent: input.accent || meta.color,
    createdAt: now,
    updatedAt: now,
    status: 'empty',
    stats: emptyStats(),
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
    sourceImages: [],
    sections: [],
    questions: [],
    highlights: [],
    mindmap: null,
    mindmapAt: null,
  };
}

function hydrate(raw: Partial<Notebook>): Notebook {
  const base = buildNotebook({
    name: raw.name || '未命名笔记',
    subject: (raw.subject as SubjectId) || 'other',
    customSubject: raw.customSubject,
    kind: (raw.kind as SubjectKind) || 'notes',
    bookName: raw.bookName,
    startPage: raw.startPage ?? null,
    pageStep: raw.pageStep,
    questionHint: raw.questionHint,
    analysisNote: raw.analysisNote,
    recognizeHandwriting: raw.recognizeHandwriting,
    includeNotes: raw.includeNotes,
    accent: raw.accent,
  });
  const notebook: Notebook = {
    ...base,
    ...raw,
    id: raw.id || base.id,
    name: sanitizeFilename(raw.name || base.name, '未命名笔记'),
    subject: coerceSubject(raw.subject),
    customSubject: (raw.customSubject ?? '').trim().slice(0, 40),
    kind: coerceKind(raw.kind, coerceSubject(raw.subject)),
    bookName: (raw.bookName ?? '').slice(0, 120),
    startPage: typeof raw.startPage === 'number' ? raw.startPage : null,
    pageStep: Math.min(5, Math.max(1, Math.round(raw.pageStep ?? 1))),
    questionHint: (raw.questionHint ?? '').slice(0, 200),
    analysisNote: (raw.analysisNote ?? '').slice(0, 1200),
    recognizeHandwriting: raw.recognizeHandwriting !== false,
    includeNotes: raw.includeNotes !== false,
    status: (raw.status as NotebookStatus) || 'empty',
    usage: raw.usage ?? { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: raw.lastError ?? null,
    sourceImages: Array.isArray(raw.sourceImages)
      ? raw.sourceImages.map((image) => ({
          ...image,
          regions: normalizeRegions(image.regions),
          markings: normalizeMarkings(image.markings),
        }))
      : [],
    sections: Array.isArray(raw.sections) ? raw.sections : [],
    questions: Array.isArray(raw.questions) ? raw.questions : [],
    highlights: Array.isArray(raw.highlights) ? raw.highlights : [],
    mindmap: (raw.mindmap as MindMapNode | null) ?? null,
    mindmapAt: raw.mindmapAt ?? null,
    createdAt: raw.createdAt ?? base.createdAt,
    updatedAt: raw.updatedAt ?? base.updatedAt,
  };
  notebook.stats = recomputeStats(notebook);
  // v1.4 Track B：旧数据补 trace / screenshotStatus（纯本地推导，绝不调用大模型）。
  hydrateLegacyTraceData(notebook);
  return notebook;
}

/* ------------------------------------------------------------------ */
/* v1.4 Track B：旧数据 trace hydration（纯本地 / 同步，不做模型调用）     */
/* ------------------------------------------------------------------ */

/** 把 SourceImage 转成引擎视角的页面信息（只读字段，不触发解码）。 */
function tracePageImageFromSource(image: SourceImage): TracePageImage {
  const standardWidth = image.width || image.orientation?.standardSize?.width || 0;
  const standardHeight = image.height || image.orientation?.standardSize?.height || 0;
  const originalSize = image.orientation?.originalSize;
  return {
    id: image.id,
    relPath: image.relPath,
    page: image.page,
    standardWidth,
    standardHeight,
    originalWidth: originalSize?.width ?? image.originalWidth ?? standardWidth,
    originalHeight: originalSize?.height ?? image.originalHeight ?? standardHeight,
    orientation: image.orientation?.appliedRotation ?? 0,
    legacyOriginal: !image.originalRelPath,
  };
}

function findSourceImageForQuestion(notebook: Notebook, question: QuestionItem): SourceImage | null {
  return (
    notebook.sourceImages.find((image) => image.id === question.sourceImageId) ??
    (question.page !== null && question.page !== undefined
      ? notebook.sourceImages.find((image) => image.page === question.page)
      : undefined) ??
    (notebook.sourceImages.length === 1 ? notebook.sourceImages[0] : undefined) ??
    null
  );
}

interface LocalTracePatch {
  status: ScreenshotStatus;
  bbox?: [number, number, number, number] | null;
  cropRel?: string | null;
  note?: string;
  pageFallback?: boolean;
  /** 同步旧 cropStatus（修复函数使用；hydration 保持旧值不动）。 */
  syncCropStatus?: boolean;
}

/**
 * 本地修复后同步 trace 与旧字段。
 * 只写本地可确认的信息（不伪造 validated=true / 精准匹配）。
 */
function syncLocalQuestionTrace(
  question: QuestionItem,
  image: SourceImage | null,
  patch: LocalTracePatch,
): void {
  const pageInfo = image ? tracePageImageFromSource(image) : null;
  const base =
    question.trace ??
    deriveLegacyTrace(question, pageInfo) ?? {
      questionId: question.id,
      sourceImageId: image?.id ?? question.sourceImageId ?? null,
      sourcePageId: image ? `${image.id}:${question.page ?? image.page ?? 'unknown'}` : null,
      sourcePage: question.page ?? image?.page ?? null,
      originalWidth: pageInfo?.originalWidth ?? 0,
      originalHeight: pageInfo?.originalHeight ?? 0,
      standardWidth: pageInfo?.standardWidth ?? 0,
      standardHeight: pageInfo?.standardHeight ?? 0,
      orientation: pageInfo?.orientation ?? 0,
      coordSpace: 'standard' as const,
      bbox: question.bbox ?? null,
      recognitionConfidence: question.confidence ?? 'low',
      screenshot: {
        status: patch.status,
        path: question.image ?? null,
        bbox: question.bbox ?? null,
        validated: false,
        recovered: false,
        pageFallback: false,
        attempts: [],
        checkedAt: Date.now(),
      },
    };
  const bbox = patch.bbox !== undefined ? patch.bbox : (question.bbox ?? base.bbox ?? null);
  const cropRel = patch.cropRel !== undefined ? patch.cropRel : (question.image ?? base.screenshot.path ?? null);
  const pageFallback =
    patch.pageFallback ?? Boolean(image && cropRel && cropRel === image.relPath);
  const previousAttempts = base.screenshot.attempts ?? [];
  const ok = patch.status === 'MATCHED' || patch.status === 'RECOVERED';
  const attempts =
    previousAttempts.length > 0
      ? previousAttempts
      : [
          {
            stage: 1 as const,
            method: 'legacy-local-repair',
            bbox: bbox ?? undefined,
            ok,
            reason: ok ? undefined : patch.note,
            at: Date.now(),
          },
        ];
  const trace: QuestionTrace = {
    questionId: question.id,
    sourceImageId: image?.id ?? base.sourceImageId ?? question.sourceImageId ?? null,
    sourcePageId: image
      ? `${image.id}:${question.page ?? image.page ?? 'unknown'}`
      : base.sourcePageId,
    sourcePage: question.page ?? image?.page ?? base.sourcePage ?? null,
    originalWidth: pageInfo?.originalWidth ?? base.originalWidth,
    originalHeight: pageInfo?.originalHeight ?? base.originalHeight,
    standardWidth: pageInfo?.standardWidth ?? base.standardWidth,
    standardHeight: pageInfo?.standardHeight ?? base.standardHeight,
    orientation: pageInfo?.orientation ?? base.orientation,
    coordSpace: 'standard',
    bbox,
    recognitionConfidence: question.confidence ?? base.recognitionConfidence ?? 'low',
    screenshot: {
      status: patch.status,
      path: cropRel,
      bbox: pageFallback ? null : bbox,
      validated: patch.status === 'MATCHED',
      recovered: patch.status === 'RECOVERED' || patch.status === 'PAGE_FALLBACK',
      pageFallback,
      attempts,
      validation: base.screenshot.validation,
      note: patch.note ?? base.screenshot.note,
      checkedAt: Date.now(),
    },
  };
  question.trace = trace;
  question.screenshotStatus = patch.status;
  if (patch.syncCropStatus !== false) {
    question.cropStatus = cropStatusFromScreenshotStatus(patch.status);
  }
}

/**
 * 旧数据补 trace：从 question/sourceImage 现有字段推导（快照、bbox、尺寸、orientation）。
 * 这是同步纯本地逻辑，列表页加载所有笔记时不会调用任何模型。
 */
function hydrateLegacyTraceData(notebook: Notebook): void {
  for (const question of notebook.questions) {
    const image = findSourceImageForQuestion(notebook, question);
    if (!question.trace) {
      const trace = deriveLegacyTrace(question, image ? tracePageImageFromSource(image) : null);
      if (trace) question.trace = trace;
    }
    if (!question.screenshotStatus) {
      question.screenshotStatus =
        question.trace?.screenshot.status ?? screenshotStatusFromCropStatus(question.cropStatus);
    }
    // 旧字段缺失时反向补齐，保证新旧两套字段一致（不改变已有值）。
    if (!question.cropStatus && question.screenshotStatus) {
      question.cropStatus = cropStatusFromScreenshotStatus(question.screenshotStatus);
    }
  }
}

export function createNotebook(input: CreateNotebookInput): Notebook {
  const notebook = buildNotebook(input);
  fs.mkdirSync(notebookDir(notebook.id), { recursive: true });
  fs.mkdirSync(notebookSubDir(notebook.id, 'images'), { recursive: true });
  fs.mkdirSync(notebookSubDir(notebook.id, 'thumbs'), { recursive: true });
  fs.mkdirSync(notebookSubDir(notebook.id, 'crops'), { recursive: true });
  saveNotebook(notebook);
  log.info(`创建笔记：${notebook.name} (${notebook.id})`);
  return notebook;
}

export function loadNotebook(id: string): Notebook | null {
  const file = notebookFile(id);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Notebook>;
    const notebook = hydrate(raw);
    // v1.2 旧数据修复：旧版本只截了很窄的一小块，重新用更大的上下文范围截取。
    // 只处理没有校验状态的历史题目；新识别结果不会走到这里。
    if (
      repairLegacyCrops(notebook) ||
      repairEnglishCrops(notebook) ||
      repairEnglishInferredAnswers(notebook) ||
      repairReadingSourceImages(notebook) ||
      repairFailedQuestionCrops(notebook)
    ) {
      saveNotebook(notebook);
    }
    return notebook;
  } catch (error) {
    log.error(`读取笔记失败 ${id}: ${String(error)}`);
    return null;
  }
}

function repairLegacyCrops(notebook: Notebook): boolean {
  const legacy = notebook.questions.filter(
    (question) => question.image && question.bbox && !question.cropStatus,
  );
  if (!legacy.length) return false;
  const byImage = new Map<string, typeof legacy>();
  for (const question of legacy) {
    const image = notebook.sourceImages.find(
      (item) => item.id === question.sourceImageId || item.page === question.page,
    );
    if (!image) continue;
    const list = byImage.get(image.id) ?? [];
    list.push(question);
    byImage.set(image.id, list);
  }
  let changed = false;
  for (const [imageId, questions] of byImage) {
    const image = notebook.sourceImages.find((item) => item.id === imageId);
    if (!image) continue;
    const ordered = [...questions].sort((left, right) => (left.bbox?.[1] ?? 0) - (right.bbox?.[1] ?? 0));
    ordered.forEach((question, index) => {
      if (!question.bbox) return;
      const [, y, , h] = question.bbox;
      const top = Math.max(0, y - Math.max(0.18, h * 1.2));
      const nextTop = ordered[index + 1]?.bbox?.[1];
      const bottom = Math.min(1, Math.max(y + h + 0.06, nextTop ? nextTop - 0.006 : y + h + 0.1));
      const height = Math.max(0.16, Math.min(0.42, bottom - top));
      const bbox: [number, number, number, number] = [0.03, Number(top.toFixed(4)), 0.94, Number(Math.min(1 - top, height).toFixed(4))];
      const crop = cropRegion(notebook.id, image.relPath, bbox, `q-repair-${question.id}`);
      if (!crop) return;
      question.image = crop;
      question.bbox = bbox;
      question.cropStatus = 'repaired';
      syncLocalQuestionTrace(question, image, {
        status: 'RECOVERED',
        cropRel: crop,
        bbox,
        note: '旧版截图范围过窄，已按上下文重新截取（本地修复，未重新做视觉校验），请核对原题。',
        syncCropStatus: false,
      });
      changed = true;
    });
  }
  return changed;
}

/** 英语题号重复，旧版按题号读回经常失败；统一改回上下文截图。 */
function repairEnglishCrops(notebook: Notebook): boolean {
  if (notebook.kind !== 'english') return false;
  let changed = false;
  for (const question of notebook.questions) {
    if (!question.bbox || question.cropStatus === 'repaired') continue;
    const image = notebook.sourceImages.find(
      (item) => item.id === question.sourceImageId || item.page === question.page,
    );
    if (!image) continue;
    const [x, y, w, h] = question.bbox;
    const top = Math.max(0, y - 0.1);
    const bottom = Math.min(1, y + h + 0.05);
    const height = Math.max(0.14, Math.min(0.34, bottom - top));
    const bbox: [number, number, number, number] = [0.03, Number(top.toFixed(4)), 0.94, Number(Math.min(1 - top, height).toFixed(4))];
    const crop = cropRegion(notebook.id, image.relPath, bbox, `q-repair-${question.id}`);
    if (!crop) continue;
    question.image = crop;
    question.bbox = bbox;
    question.cropStatus = 'repaired';
    delete question.cropWarning;
    syncLocalQuestionTrace(question, image, {
      status: 'RECOVERED',
      cropRel: crop,
      bbox,
      note: '英语题号同页重复，使用上下文截图（本地修复，未做读回校验），请核对原题。',
      syncCropStatus: false,
    });
    changed = true;
  }
  return changed;
}

/**
 * 旧版英语听力会用语言常识“推断”填空答案，并把推断写进 answer。
 * v1.2 规则改为：没有手写答案就按缺答案处理，禁止编造。这里做一次保守迁移：
 * - 推断/推测/语境/单词表来源的答案 → 清空并标记 answerMissing；
 * - 有明确手写标记（打勾、圈出、画线、选项旁等）的选择题保留。
 */
function repairEnglishInferredAnswers(notebook: Notebook): boolean {
  if (notebook.kind !== 'english') return false;
  let changed = false;
  for (const question of notebook.questions) {
    if (question.answerMissing !== undefined) continue;
    const evidence = `${question.source} ${question.analysis}`;
    const hasHandwriting =
      /手写|打勾|对勾|圈出|画线|划线|选项旁|选项前|旁边写|下方写/.test(evidence);
    const inferred =
      /推断|推测|结合语境|需结合听力原文|单词表|固定搭配/.test(evidence) && !hasHandwriting;
    if (!inferred && question.answer.trim()) continue;
    question.answerMissing = true;
    question.answer = '';
    question.source = '页面未写答案（旧版推断答案，已按缺答案处理）';
    question.analysis = '图片中没有可确认的手写答案；听力原文不在图片中，系统不猜测答案。';
    question.confidence = 'low';
    changed = true;
  }
  return changed;
}

/** 阅读题出处截图兜底：没有 sourceBbox 时至少使用原题截图/整页，避免完全缺失。 */
function repairReadingSourceImages(notebook: Notebook): boolean {
  if (notebook.kind !== 'english' || !/阅读|reading/i.test(`${notebook.name} ${notebook.analysisNote}`)) {
    return false;
  }
  let changed = false;
  for (const question of notebook.questions) {
    if (question.sourceImage) continue;
    const image = notebook.sourceImages.find(
      (item) => item.id === question.sourceImageId || item.page === question.page,
    );
    const candidate = question.image ?? image?.relPath;
    if (!candidate) continue;
    question.sourceImage = candidate;
    changed = true;
  }
  return changed;
}

/**
 * 历史/校验失败导致 image=null 或 cropStatus=failed 的题目，补回原题截图。
 *
 * 这里是“最后一道保险”：无论模型有没有给出 bbox，都不能让题目在报告里失去原题图。
 * - 有 bbox：按更大的上下文重新截；
 * - 没有 bbox / 裁剪失败：直接挂上整页原图，并标记为 repaired；
 * - 同时清掉旧的“未找到准确截图”警告，避免用户打开旧笔记时看到满屏红字。
 */
function repairFailedQuestionCrops(notebook: Notebook): boolean {
  let changed = false;
  for (const question of notebook.questions) {
    // 已有截图且文件确实存在、也不是失败状态：保持不动
    const imageExists = Boolean(
      question.image && fs.existsSync(path.join(dataPaths().root, question.image)),
    );
    if (imageExists && question.cropStatus !== 'failed') continue;
    const image =
      notebook.sourceImages.find(
        (item) => item.id === question.sourceImageId,
      ) ??
      (question.page !== null
        ? notebook.sourceImages.find((item) => item.page === question.page)
        : undefined) ??
      (notebook.sourceImages.length === 1 ? notebook.sourceImages[0] : undefined);
    if (!image) continue;

    let cropped: string | null = null;
    if (question.bbox) {
      const [, y, , h] = question.bbox;
      const top = Math.max(0, y - 0.1);
      const bottom = Math.min(1, y + h + 0.06);
      const height = Math.max(0.18, Math.min(0.4, bottom - top));
      const bbox: [number, number, number, number] = [
        0.03,
        Number(top.toFixed(4)),
        0.94,
        Number(Math.min(1 - top, height).toFixed(4)),
      ];
      cropped = cropRegion(notebook.id, image.relPath, bbox, `q-repair-${question.id}`);
      if (cropped) question.bbox = bbox;
    }
    question.image = cropped ?? image.relPath;
    if (cropped) {
      question.cropStatus = 'repaired';
      delete question.cropWarning;
      syncLocalQuestionTrace(question, image, {
        status: 'RECOVERED',
        cropRel: cropped,
        bbox: question.bbox,
        note: '截图缺失或失败，已按 bbox 上下文重新截取（本地修复，未重新做视觉校验），请核对原题。',
        syncCropStatus: false,
      });
    } else {
      // 没有 bbox / 裁剪失败：保留 1.3.0 的整页兜底行为，但状态明确为 PAGE_FALLBACK/PENDING_REVIEW，
      // 不把整页图伪装成精准截图。
      question.cropStatus = 'unverified';
      question.cropWarning =
        '模型没有给出可用位置或裁剪失败，已附整页原图，请核对原题。';
      syncLocalQuestionTrace(question, image, {
        status: 'PAGE_FALLBACK',
        cropRel: image.relPath,
        bbox: question.bbox,
        pageFallback: true,
        note: '整页兜底（本地修复）：源图存在但题目位置无法确认，请核对原题。',
        syncCropStatus: false,
      });
    }
    changed = true;
  }
  return changed;
}

export function saveNotebook(notebook: Notebook): Notebook {
  const dir = notebookDir(notebook.id);
  fs.mkdirSync(dir, { recursive: true });
  notebook.updatedAt = Date.now();
  notebook.stats = recomputeStats(notebook);
  const file = notebookFile(notebook.id);
  const tmp = path.join(dir, `.notebook.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(notebook, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    const backup = `${file}.bak`;
    try {
      fs.copyFileSync(file, backup);
    } catch {
      /* ignore */
    }
  } catch (error) {
    log.error(`保存笔记失败 ${notebook.id}: ${String(error)}`);
    throw error;
  }
  return notebook;
}

export function listNotebooks(): NotebookSummary[] {
  const dir = dataPaths().notebooksDir;
  if (!fs.existsSync(dir)) return [];
  const rows: NotebookSummary[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const notebook = loadNotebook(entry.name);
    if (notebook) rows.push(summarize(notebook));
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt);
  return rows;
}

/**
 * v1.5：应用启动时修复「上次运行被中断」的任务状态。
 *
 * 进程被杀/崩溃后，notebook.status 可能永久停在 processing、图片停在 processing，
 * 导致界面一直显示“识别中”却没有任何任务在跑。
 * 这里把它们如实复位为 pending / partial，并写明可继续识别；已完成内容不受影响。
 */
export function repairInterruptedNotebooks(): Array<{ id: string; name: string; images: number }> {
  const dir = dataPaths().notebooksDir;
  if (!fs.existsSync(dir)) return [];
  const repaired: Array<{ id: string; name: string; images: number }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const notebook = loadNotebook(entry.name);
      if (!notebook || notebook.status !== 'processing') continue;
      let pendingCount = 0;
      for (const image of notebook.sourceImages) {
        if (image.status === 'processing') {
          image.status = 'pending';
          image.error = null;
          image.analyzedAt = null;
          pendingCount += 1;
        }
      }
      notebook.status =
        notebook.questions.length || notebook.sections.length || notebook.highlights.length
          ? 'partial'
          : 'empty';
      notebook.lastError =
        '上次识别被中断（应用已重新启动）。已完成内容不会丢失；未完成的图片可以继续识别。';
      saveNotebook(notebook);
      repaired.push({ id: notebook.id, name: notebook.name, images: pendingCount });
      log.warn(`任务断点恢复：${notebook.name} 上次识别中断，${pendingCount} 张图片复位为待识别`);
    } catch (error) {
      log.warn(`任务断点恢复失败 ${entry.name}：${String(error)}`);
    }
  }
  return repaired;
}

export function removeNotebook(id: string): void {
  const dir = notebookDir(id);
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true });
  log.info(`删除笔记：${id}`);
}

const EDITABLE_KEYS = [
  'name',
  'subject',
  'customSubject',
  'kind',
  'bookName',
  'startPage',
  'pageStep',
  'questionHint',
  'analysisNote',
  'recognizeHandwriting',
  'includeNotes',
  'accent',
  'sections',
  'questions',
  'highlights',
  'mindmap',
  'mindmapAt',
] as const;

/** 渲染进程保存：只接受内容字段，状态与图片由主进程维护。 */
export function updateNotebookFromRenderer(incoming: Notebook): Notebook {
  const existing = loadNotebook(incoming.id);
  if (!existing) throw new Error('笔记不存在');
  const merged: Notebook = { ...existing };
  for (const key of EDITABLE_KEYS) {
    if (incoming[key] !== undefined) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (merged as any)[key] = incoming[key];
    }
  }
  merged.name = sanitizeFilename(String(merged.name || existing.name), '未命名笔记');
  merged.subject = coerceSubject(merged.subject);
  merged.kind = coerceKind(merged.kind, merged.subject);
  merged.sections = Array.isArray(merged.sections) ? merged.sections : [];
  merged.questions = Array.isArray(merged.questions) ? merged.questions : [];
  merged.highlights = Array.isArray(merged.highlights) ? merged.highlights : [];
  // v1.5：人工截图由主进程写入，渲染层自动保存的旧副本不得覆盖
  // （典型竞态：人工框选 IPC 刚写回，750ms 自动保存携带的是旧 trace）。
  const existingById = new Map(existing.questions.map((question) => [question.id, question]));
  merged.questions = merged.questions.map((incoming) => {
    const before = existingById.get(incoming.id);
    if (!before) return incoming;
    // v1.7：题型分类（尤其用户人工确认）由主进程/专用 IPC 维护。
    // 渲染层自动保存的旧副本不得把已有的 questionType 字段覆盖掉（否则选择会丢失）。
    const classificationPreserved =
      before.questionType && (!incoming.questionType || before.questionTypeSource === 'user')
        ? {
            questionType: before.questionType,
            ...(before.questionTypeSource ? { questionTypeSource: before.questionTypeSource } : {}),
            ...(before.questionTypeConfidence ? { questionTypeConfidence: before.questionTypeConfidence } : {}),
            ...(before.questionTypeUpdatedAt ? { questionTypeUpdatedAt: before.questionTypeUpdatedAt } : {}),
          }
        : {};
    if (!isManualScreenshotProtected(before)) {
      return Object.keys(classificationPreserved).length > 0
        ? { ...incoming, ...classificationPreserved }
        : incoming;
    }
    return {
      ...incoming,
      ...classificationPreserved,
      image: before.image,
      trace: before.trace,
      screenshotStatus: before.screenshotStatus,
      cropStatus: before.cropStatus,
      cropAttempts: before.cropAttempts,
      cropValidation: before.cropValidation,
      ...(before.cropWarning ? { cropWarning: before.cropWarning } : {}),
      bbox: before.bbox,
      screenshotManual: before.screenshotManual,
      screenshotConfirmedAt: before.screenshotConfirmedAt,
      screenshotSourceImageId: before.screenshotSourceImageId,
    };
  });
  return saveNotebook(merged);
}

export function updateImage(
  notebookId: string,
  imageId: string,
  patch: Partial<SourceImage>,
): Notebook {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const image = notebook.sourceImages.find((row) => row.id === imageId);
  if (!image) throw new Error('图片不存在');
  Object.assign(image, patch);
  return saveNotebook(notebook);
}

export function setImageRegions(
  notebookId: string,
  imageId: string,
  regions: unknown,
): Notebook {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const image = notebook.sourceImages.find((row) => row.id === imageId);
  if (!image) throw new Error('图片不存在');
  if (image.status === 'processing') throw new Error('这张图片正在识别，暂时不能修改框选');
  image.regions = normalizeRegions(regions);
  // v1.5.3：记下人工修改框选的时间，供批量重新识别队列统计。
  image.regionsUpdatedAt = Date.now();
  // 框选范围变化后允许重新识别（已有内容不会被清空）
  if (image.status === 'done' || image.status === 'error') {
    image.status = 'pending';
    image.error = null;
    image.analyzedAt = null;
  }
  return saveNotebook(notebook);
}

/**
 * 保存一张图片的框选区域与手动划线。
 * 手动划线会立即转成「画书摘录」，这样即使重新识别前也能补上漏掉的画书。
 */
export function setImageAnnotations(
  notebookId: string,
  imageId: string,
  regions: unknown,
  markings: unknown,
): Notebook {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const image = notebook.sourceImages.find((row) => row.id === imageId);
  if (!image) throw new Error('图片不存在');
  if (image.status === 'processing') throw new Error('这张图片正在识别，暂时不能修改标注');

  const previousRegions = JSON.stringify(image.regions);
  image.regions = normalizeRegions(regions);
  image.markings = normalizeMarkings(markings);
  const regionsChanged = JSON.stringify(image.regions) !== previousRegions;
  if (regionsChanged) image.regionsUpdatedAt = Date.now();

  // 手动划线每次保存时重建，避免重复；模型识别出的摘录不受影响
  notebook.highlights = notebook.highlights.filter(
    (row) => !(row.sourceImageId === imageId && row.manual),
  );
  for (const marking of image.markings) {
    // 截取整行文字：横线只是一个定位，真正要读的是这一行被划住的内容
    const x = 0.04;
    const width = 0.92;
    const y = Math.max(0, Math.min(0.9, marking.y - 0.04));
    const bbox: [number, number, number, number] = [
      Number(x.toFixed(4)),
      Number(y.toFixed(4)),
      Number(width.toFixed(4)),
      0.085,
    ];
    const crop = cropRegion(notebook.id, image.relPath, bbox, `mark-${marking.id}`, 'crops');
    notebook.highlights.push({
      id: randomUUID(),
      text: marking.note.trim() || '手动划线的重点（可在编辑模式补充文字）',
      note: '手动划线标注',
      page: image.page,
      book: notebook.bookName || null,
      image: crop,
      sourceImageId: image.id,
      bbox,
      manual: true,
      markingId: marking.id,
      createdAt: Date.now(),
    });
  }

  if (regionsChanged && (image.status === 'done' || image.status === 'error')) {
    image.status = 'pending';
    image.error = null;
    image.analyzedAt = null;
  }
  return saveNotebook(notebook);
}

export function addSourceImage(notebookId: string, image: SourceImage): Notebook {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  notebook.sourceImages.push(image);
  notebook.status = notebook.questions.length || notebook.sections.length ? 'partial' : 'empty';
  return saveNotebook(notebook);
}

export function removeSourceImage(notebookId: string, imageId: string): Notebook {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const image = notebook.sourceImages.find((row) => row.id === imageId);
  notebook.sourceImages = notebook.sourceImages.filter((row) => row.id !== imageId);
  notebook.questions = notebook.questions.filter((q) => q.sourceImageId !== imageId);
  notebook.highlights = notebook.highlights.filter((h) => h.sourceImageId !== imageId);
  notebook.sections = notebook.sections.filter((s) => s.sourceImageId !== imageId);
  if (image) {
    for (const rel of [image.relPath, image.thumbRelPath]) {
      if (!rel) continue;
      try {
        fs.rmSync(path.join(dataPaths().root, rel), { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return saveNotebook(notebook);
}

export function applyCropPath(notebookId: string, question: QuestionItem, rel: string): void {
  question.image = rel;
  void notebookId;
}

export function summaryOf(notebook: Notebook): NotebookSummary {
  return summarize(notebook);
}
