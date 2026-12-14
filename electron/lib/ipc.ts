import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AnalyzeOptions,
  CreateNotebookInput,
  ImageRegion,
  ManualScreenshotInput,
  Notebook,
  PaperExportOptions,
  PublicSettings,
  QuestionCategory,
  QuestionItem,
  QuestionLookupResult,
  ScopeGroup,
  ScopeConfirmInput,
  SettingsPatch,
  ScreenshotStatus,
  SourceImage,
  WordExportOptions,
} from '../../shared/types';
import { IPC } from '../../shared/ipc';
import { getApiKey, getApiKeyState, getApiSettings, publicSettings, updateSettings } from './settings';
import { testConnection } from './llm';
import { dataPaths, isInsideRoot } from './paths';
import {
  addSourceImage,
  createNotebook,
  listNotebooks,
  loadNotebook,
  removeNotebook,
  removeSourceImage,
  saveNotebook,
  setImageAnnotations,
  setImageRegions,
  updateImage,
  updateNotebookFromRenderer,
} from './notebooks';
import {
  composeCropsVertical,
  cropRegion,
  importImageFile,
  readImageBuffer,
  readImageDimensions,
} from './images';
import {
  applyManualConfirmation,
  applyBulkLowRiskConfirmation,
  applyManualSkip,
  applyManualScreenshot,
  isManualScreenshotProtected,
  planManualCrop,
} from './manual-crop';
import {
  createTask,
  finishTask,
  getTask,
  removeTask,
  reportTaskStage,
  taskListSnapshot,
} from './task-center';
import {
  activateCropCalibration,
  deactivateCropCalibration,
  learningDataFile,
  learningStats,
  listCalibrationCandidates,
  readLearningSamples,
  recordLearningSample,
} from './learning-store';
import {
  backfillRegionCorrections,
  recordRegionCorrectionSamples,
} from './learning-backfill';

/** v1.5.5：每次 App 启动最多补学一次历史框选修正（幂等，防重复扫描）。 */
let learningBackfillDone = false;
import { unionRects } from '../../shared/coords';
import {
  cancelJob,
  generateMindmap,
  isNotebookBusy,
  notebookBusyDetail,
  reanalyzeImage,
  reanalyzeImages,
  regenerateNotebook,
  requestFullSolution,
  requestSubpartSolutions,
  startAnalysis,
} from './analyzer';
import { auditAndAttachCrops } from './crop-audit';
import { renderValidationSvg, shortQuestionId } from './crop-audit-svg';
import {
  currentAppliedRotation,
  ensureImageOrientation,
  rotateImageByUser,
  transposeNotebookCoordinates,
} from './orientation';
import { buildSourcePageId, cropStatusFromScreenshotStatus } from './question-trace';
import { readMarkingTexts } from './markings';
import { exportNotebookWord } from './export-word';
import { saveMindmapPng, saveMindmapSvg } from './export-mindmap';
import { importDemoNotebooks } from './demo';
import { log } from './logger';
import { normalizeQuestionCode } from '../../shared/question-code';
import {
  applyCategoryOverrides,
  isQuestionCategory,
  normalizeCategoryList,
} from '../../shared/question-type';
import { findQuestionByCode } from './question-lookup';
import { solvePageQuestionsInNotebook, solveQuestionsInNotebook } from './question-solve';
import { exportExamPaper } from './export-paper';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

function handle(channel: string, handler: Handler): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await handler(event, ...args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`IPC ${channel} 失败：${message}`);
      throw new Error(message);
    }
  });
}

function windowOf(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

function requireInsideRoot(target: string): string {
  const absolute = path.isAbsolute(target) ? target : path.join(dataPaths().root, target);
  if (!isInsideRoot(absolute)) throw new Error('只能打开 ATLAS 数据目录内的文件');
  return absolute;
}

function loadNotebookOrThrow(id: string): Notebook {
  const notebook = loadNotebook(id);
  if (!notebook) throw new Error('笔记不存在或已被删除');
  return notebook;
}

/** v1.5.1：任务进行中禁止修改框选/截图等数据，报错带真实进度与操作建议。 */
function requireNotebookIdle(notebookId: string): void {
  if (isNotebookBusy(notebookId)) {
    throw new Error(notebookBusyDetail(notebookId) ?? '这本笔记正在识别中，请等任务完成后再操作');
  }
}

/* ------------------------------------------------------------------ */
/* v1.7：统一题型分类（分类报告 / 自动练习试卷共用人工确认写回）         */
/* ------------------------------------------------------------------ */

/** 只接受「合法 questionId → 四种题型」的覆盖表，避免渲染层传脏数据。 */
function sanitizeCategoryOverrides(value: unknown): Record<string, QuestionCategory> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, QuestionCategory> = {};
  for (const [questionId, category] of Object.entries(value as Record<string, unknown>)) {
    if (!questionId || typeof questionId !== 'string') continue;
    if (!isQuestionCategory(category)) continue;
    result[questionId] = category;
  }
  return result;
}

/**
 * 导出前把用户人工确认的题型写回 notebook 并持久化。
 * 先保存再生成：即使生成失败，用户的选择也保留（任务书 §7.10）。
 */
function applyExportCategoryOverrides(
  notebook: Notebook,
  overrides: Record<string, QuestionCategory>,
): void {
  if (Object.keys(overrides).length === 0) return;
  const changed = applyCategoryOverrides(notebook.questions, overrides, Date.now());
  if (changed > 0) saveNotebook(notebook);
}

function exportTaskMessage(mode: 'progressive' | 'classified' | 'exam'): string {
  if (mode === 'classified') return '正在生成题型分类报告';
  if (mode === 'exam') return '正在生成自主练习试卷';
  return '正在生成 Word 文档';
}

/** v1.5.3：记录一次人工框选修正到本地学习库（失败不影响主流程）。 */
function recordManualRegionsSample(
  notebook: Notebook,
  imageId: string,
  detail: string,
): void {
  try {
    const image = notebook.sourceImages.find((row) => row.id === imageId);
    if (!image) return;
    recordLearningSample({
      action: 'manual-regions',
      notebookId: notebook.id,
      notebookName: notebook.name,
      subject: notebook.subject ?? null,
      kind: notebook.kind ?? null,
      bookName: notebook.bookName ?? null,
      imageId: image.id,
      page: image.page ?? null,
      regions: (image.regions ?? []).map((region) => ({
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
      })),
      detail,
    });
  } catch (error) {
    log.warn(`记录学习样本失败（忽略）：${String(error)}`);
  }
}

/* ------------------------------------------------------------------ */
/* v1.4 集成辅助：坐标旋转后的截图重裁 / trace 写回 / 范围确认          */
/* ------------------------------------------------------------------ */

/** 绝对路径 → 相对数据根目录的 posix 路径。 */
function posixRel(absolutePath: string): string {
  return path.relative(dataPaths().root, absolutePath).split(path.sep).join('/');
}

/** 从小题标签（"1.13 (1)" / "(a)" / "2"）取出可比较的小题号。 */
function subpartToken(value: string): string | null {
  const match = value.match(/[（(]\s*([0-9A-Za-z]+)\s*[）)]/);
  if (match) return match[1].toLowerCase();
  const trimmed = value.trim().toLowerCase();
  if (/^[0-9a-z]+$/.test(trimmed)) return trimmed;
  const token = value.match(/[0-9A-Za-z]+/);
  return token ? token[0].toLowerCase() : null;
}

function imageOfQuestion(notebook: Notebook, question: QuestionItem): SourceImage | null {
  const ids = [question.trace?.sourceImageId, question.sourceImageId].filter(
    (id): id is string => Boolean(id),
  );
  for (const id of ids) {
    const image = notebook.sourceImages.find((item) => item.id === id);
    if (image) return image;
  }
  return null;
}

/** 手动旋转/自动校正后，按转换后的坐标重裁题目截图（本地裁剪，不调模型），并如实写状态。 */
function refreshScreenshotsAfterRotation(
  notebook: Notebook,
  image: SourceImage,
  method: string,
): number {
  let count = 0;
  for (const question of notebook.questions) {
    if (question.sourceImageId !== image.id) continue;
    // v1.5：人工截图优先。旋转后按转置过的 manual.regions 重新裁剪，
    // 保留人工记录与 MATCHED 状态，绝不降级成 RECOVERED / PAGE_FALLBACK。
    if (isManualScreenshotProtected(question) && recropManualScreenshot(notebook, image, question)) {
      count += 1;
      continue;
    }
    const previousStatus = question.screenshotStatus;
    const bbox = question.bbox;
    const crop = bbox ? cropRegion(notebook.id, image.relPath, bbox, `q-${question.id}`) : null;
    if (crop) {
      question.image = crop;
      applyScreenshotStatus(
        notebook,
        image,
        question,
        'RECOVERED',
        method,
        previousStatus === 'PAGE_FALLBACK'
          ? '手动旋转后重裁：按转换后的坐标重新裁剪（此前为整页兜底截图），未重新视觉校验。'
          : '手动旋转后重裁：按转换后的坐标重新裁剪，未重新视觉校验。',
        true,
      );
    } else {
      question.image = image.relPath;
      applyScreenshotStatus(
        notebook,
        image,
        question,
        'PAGE_FALLBACK',
        method,
        '手动旋转后使用整页兜底截图（非精准裁剪），请核对原题。',
        false,
      );
    }
    // 阅读题出处截图同样重裁
    if (question.sourceBbox) {
      const sourceCrop = cropRegion(notebook.id, image.relPath, question.sourceBbox, `src-${question.id}`);
      if (sourceCrop) question.sourceImage = sourceCrop;
    }
    count += 1;
  }
  for (const highlight of notebook.highlights) {
    if (highlight.sourceImageId !== image.id || !highlight.bbox) continue;
    const crop = cropRegion(notebook.id, image.relPath, highlight.bbox, `h-${highlight.id}`);
    if (crop) highlight.image = crop;
  }
  return count;
}

/**
 * 旋转后重裁人工截图（人工结果保护分支）。
 * manual.regions 已在 transposeNotebookCoordinates 中转置成新标准图坐标。
 */
function recropManualScreenshot(
  notebook: Notebook,
  image: SourceImage,
  question: QuestionItem,
): boolean {
  const manual = question.trace?.screenshot?.manual;
  if (!manual || !manual.regions.length) return false;
  const cropIdBase = `q-${question.id}-manual-rot`;
  const crops: string[] = [];
  if (manual.layout === 'separate') {
    for (const [index, region] of manual.regions.entries()) {
      const rel = cropRegion(notebook.id, image.relPath, region, `${cropIdBase}-${index}`);
      if (rel) crops.push(rel);
    }
  } else {
    const union = unionRects(manual.regions);
    const rel = union ? cropRegion(notebook.id, image.relPath, union, cropIdBase) : null;
    if (rel) crops.push(rel);
  }
  if (!crops.length) return false;
  question.image = crops[0];
  question.screenshotStatus = 'MATCHED';
  question.cropStatus = 'verified';
  delete question.cropWarning;
  if (question.trace) {
    question.trace.screenshot = {
      ...question.trace.screenshot,
      status: 'MATCHED',
      path: crops[0],
      bbox: (unionRects(manual.regions) ?? question.trace.screenshot.bbox) as QuestionItem['bbox'],
      validated: true,
      recovered: false,
      pageFallback: false,
      note: '人工截图（旋转后按转换坐标重新裁剪）',
      checkedAt: Date.now(),
      manual: {
        ...manual,
        useOriginal: false,
        images: crops,
        confirmedAt: Date.now(),
      },
    };
    if (question.trace.screenshot.bbox) question.bbox = question.trace.screenshot.bbox;
  }
  return true;
}

/** 写回单题 trace + screenshotStatus / cropStatus（旋转重裁、用户确认等路径共用）。 */
function applyScreenshotStatus(
  notebook: Notebook,
  image: SourceImage,
  question: QuestionItem,
  status: ScreenshotStatus,
  method: string,
  note: string,
  ok = true,
): void {
  void notebook;
  const existing = question.trace;
  const bbox = question.bbox ?? null;
  const attempts = [
    ...(existing?.screenshot.attempts ?? []),
    {
      stage: 1 as const,
      method,
      ...(bbox ? { bbox } : {}),
      ok,
      reason: note,
      at: Date.now(),
    },
  ];
  question.trace = {
    questionId: question.id,
    sourceImageId: image.id,
    sourcePageId: buildSourcePageId(image.id, image.page ?? question.page),
    sourcePage: image.page ?? question.page ?? null,
    originalWidth: image.originalWidth ?? image.width ?? 0,
    originalHeight: image.originalHeight ?? image.height ?? 0,
    standardWidth: image.width ?? 0,
    standardHeight: image.height ?? 0,
    orientation: currentAppliedRotation(image.orientation),
    coordSpace: 'standard',
    bbox,
    recognitionConfidence: question.confidence ?? 'medium',
    screenshot: {
      status,
      path: question.image,
      bbox,
      validated: status === 'MATCHED',
      recovered: status === 'RECOVERED' || status === 'PAGE_FALLBACK',
      pageFallback: status === 'PAGE_FALLBACK',
      attempts,
      ...(existing?.screenshot.validation ? { validation: existing.screenshot.validation } : {}),
      note,
      checkedAt: Date.now(),
    },
  };
  question.screenshotStatus = status;
  question.cropAttempts = attempts;
  question.cropStatus = cropStatusFromScreenshotStatus(status);
  question.cropWarning = note;
}

/** 用户确认范围后新生成/保留的题目：按 bbox 本地裁剪，状态如实标 PENDING_REVIEW/PAGE_FALLBACK。 */
function assignConfirmedScreenshots(
  notebook: Notebook,
  image: SourceImage,
  questions: QuestionItem[],
): void {
  for (const question of questions) {
    const crop = question.bbox
      ? cropRegion(notebook.id, image.relPath, question.bbox, `q-${question.id}`)
      : null;
    question.image = crop ?? image.relPath;
    applyScreenshotStatus(
      notebook,
      image,
      question,
      crop ? 'PENDING_REVIEW' : 'PAGE_FALLBACK',
      'user-scope-confirm',
      crop
        ? '用户确认范围后按题目区域截图，未重新做视觉校验，请核对原题。'
        : '用户确认范围后使用整页兜底截图（非精准裁剪），请核对原题。',
      Boolean(crop),
    );
  }
}

/** 找到用户要确认的范围题组（优先父题 id，其次组内小题 questionId）。 */
function findScopeGroup(
  notebook: Notebook,
  questionId: string,
): ScopeGroup | null {
  const groups = notebook.scope?.groups ?? [];
  return (
    groups.find((group) => group.parentQuestionId === questionId) ??
    groups.find((group) => group.subparts.some((subpart) => subpart.questionId === questionId)) ??
    null
  );
}

/** 组内小题标签 → 用户勾选的标签集合（用小题号统一比较）。 */
function selectedSubpartTokens(selection: { subparts?: unknown }): Set<string> {
  const labels = Array.isArray(selection?.subparts) ? selection.subparts : [];
  const tokens = new Set<string>();
  for (const label of labels) {
    const token = subpartToken(String(label ?? ''));
    if (token) tokens.add(token);
  }
  return tokens;
}

/** 从大题文本里提取小题号（用于判断“合并识别的大题”）。 */
function subpartsInText(original: string): string[] {
  const labels: string[] = [];
  for (const match of original.matchAll(/[（(]\s*(\d+)\s*[）)]/g)) {
    if (!labels.includes(match[1])) labels.push(match[1]);
  }
  return labels;
}

export function registerIpc(): void {
  handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: process.platform,
    dataRoot: dataPaths().root,
    appPath: dataPaths().root,
    packaged: app.isPackaged,
  }));

  handle(IPC.appMinimize, (event) => {
    windowOf(event)?.minimize();
  });
  handle(IPC.appToggleMaximize, (event) => {
    const win = windowOf(event);
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  handle(IPC.appClose, (event) => {
    windowOf(event)?.close();
  });
  handle(IPC.appPickImages, async (event) => {
    const win = windowOf(event);
    const options: Electron.OpenDialogOptions = {
      title: '选择学习资料照片',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });
  handle(IPC.appOpenPath, async (_event, target: string) => {
    const absolute = requireInsideRoot(target);
    if (!fs.existsSync(absolute)) throw new Error('路径不存在');
    const error = await shell.openPath(absolute);
    if (error) throw new Error(error);
    return '';
  });
  handle(IPC.appShowItem, (_event, target: string) => {
    const absolute = requireInsideRoot(target);
    if (!fs.existsSync(absolute)) throw new Error('文件不存在');
    shell.showItemInFolder(absolute);
  });
  handle(IPC.appOpenDataRoot, async () => {
    const root = dataPaths().root;
    const error = await shell.openPath(root);
    if (error) throw new Error(error);
    return root;
  });

  handle(IPC.settingsGet, () => publicSettings());
  handle(IPC.settingsUpdate, (_event, patch: SettingsPatch) => updateSettings(patch ?? {}));

  handle(IPC.learningStats, () => {
    // v1.5.5：首次读取学习统计时，从历史“人工框选”样本补学可推导的校准对。
    if (!learningBackfillDone) {
      learningBackfillDone = true;
      try {
        const result = backfillRegionCorrections();
        if (result.created > 0) {
          log.info(
            `学习数据补学：扫描 ${result.scanned} 条历史框选修正，补出 ${result.created} 对“旧自动框→人工修正框”校准样本`,
          );
        }
      } catch (error) {
        log.warn(`学习数据补学失败（忽略）：${String(error)}`);
      }
    }
    const stats = learningStats();
    const file = learningDataFile();
    let bytes = 0;
    try {
      bytes = fs.statSync(file).size;
    } catch {
      bytes = 0;
    }
    return {
      ...stats,
      file,
      bytes,
      calibrations: listCalibrationCandidates().map((candidate) => ({
        notebookId: candidate.notebookId,
        notebookName: candidate.notebookName,
        subject: candidate.subject,
        pairs: candidate.pairs,
        required: candidate.required,
        active: candidate.active,
        ...(candidate.activated ? { activated: candidate.activated } : {}),
        ...(candidate.automatic ? { automatic: candidate.automatic } : {}),
      })),
    };
  });
  handle(IPC.learningActivate, (_event, notebookId: string) => {
    const id = String(notebookId ?? '').trim();
    if (!id) throw new Error('缺少笔记 ID');
    // 笔记可能暂时不在（用户重建/删除），校准仍可按学习库里已有的样本激活；
    // 真正应用时 crop-audit 会按当前 notebookId 读取。
    const notebook = loadNotebook(id);
    const calibration = activateCropCalibration(id, {
      subject: notebook?.subject ?? null,
      notebookName: notebook?.name,
      minSamples: 2,
    });
    if (!calibration) {
      throw new Error('人工截图修正还不够（至少 2 对“自动框→人工框”），无法学习');
    }
    log.info(
      `学习库激活校准：${notebook?.name ?? id}（${calibration.samples} 对样本，` +
        `dx=${calibration.dx}, dy=${calibration.dy}, dw=${calibration.dw}, dh=${calibration.dh}）`,
    );
    return { calibration, notebookName: notebook?.name };
  });
  handle(IPC.learningDeactivate, (_event, notebookId: string) => {
    const id = String(notebookId ?? '').trim();
    if (!id) throw new Error('缺少笔记 ID');
    const removed = deactivateCropCalibration(id);
    log.info(`学习库停用校准：${id}（${removed ? '已移除' : '原本未激活'}）`);
    return removed;
  });
  handle(IPC.learningExport, () => {
    const samples = readLearningSamples({ limit: 5000 });
    if (!samples.length) throw new Error('还没有人工修正样本可导出');
    const dir = path.join(path.dirname(learningDataFile()), '导出');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `学习数据-${stamp}.json`);
    fs.writeFileSync(
      file,
      `${JSON.stringify(
        {
          version: 1,
          exportedAt: new Date().toISOString(),
          description:
            'ATLAS 本机人工修正样本导出（可用于离线分析或后续模型微调；不含 API Key）',
          samples,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    log.info(`导出学习数据：${file}（${samples.length} 条）`);
    return { path: file, samples: samples.length };
  });
  handle(
    IPC.settingsTest,
    async (
      _event,
      draft: Partial<PublicSettings['api']> & { apiKey?: string | null },
    ) => {
      const base = getApiSettings();
      const key = draft?.apiKey ?? getApiKey();
      const { apiKey: _ignored, ...rest } = draft ?? {};
      if (!key) {
        const state = getApiKeyState();
        return {
          ok: false,
          error: state.error || '尚未配置 API Key，请先在设置里填写并保存。',
        };
      }
      return testConnection({ ...base, ...rest }, key);
    },
  );

  handle(IPC.notebooksList, () => listNotebooks());
  handle(IPC.notebooksGet, (_event, id: string) => loadNotebookOrThrow(id));
  handle(IPC.notebooksCreate, (_event, input: CreateNotebookInput) => createNotebook(input));
  handle(IPC.notebooksUpdate, (_event, notebook: Notebook) => updateNotebookFromRenderer(notebook));
  handle(IPC.notebooksRemove, (_event, id: string) => removeNotebook(id));
  handle(IPC.notebooksImportDemo, async () => {
    const notebooks = await importDemoNotebooks();
    return notebooks[0] ?? null;
  });

  handle(IPC.imagesAdd, async (_event, notebookId: string, filePaths: string[]) => {
    const notebook = loadNotebookOrThrow(notebookId);
    if (!Array.isArray(filePaths) || !filePaths.length) throw new Error('没有选择图片');
    if (notebook.sourceImages.length + filePaths.length > 200) throw new Error('一个笔记本最多放入 200 张图片');
    const step = Math.max(1, notebook.pageStep || 1);
    const startPage = notebook.startPage;
    const imported = [];
    const errors: string[] = [];
    for (const [index, filePath] of filePaths.slice(0, 40).entries()) {
      try {
        const page = startPage ? startPage + (notebook.sourceImages.length + index) * step : null;
        const image = importImageFile(notebookId, filePath, page);
        addSourceImage(notebookId, image);
        imported.push(image);
      } catch (error) {
        errors.push(`${path.basename(filePath)}：${error instanceof Error ? error.message : String(error)}`);
        log.warn(`导入图片失败 ${filePath}: ${String(error)}`);
      }
    }
    if (!imported.length) throw new Error(errors[0] || '图片导入失败');
    return { notebook: loadNotebookOrThrow(notebookId), images: imported, errors };
  });

  handle(IPC.imagesRemove, (_event, notebookId: string, imageId: string) =>
    removeSourceImage(notebookId, imageId),
  );
  handle(IPC.imagesSetPage, (_event, notebookId: string, imageId: string, page: number | null) => {
    const normalized = page === null ? null : Math.max(1, Math.min(5000, Math.round(Number(page))));
    return updateImage(notebookId, imageId, { page: normalized });
  });
  handle(
    IPC.imagesSetRegions,
    (_event, notebookId: string, imageId: string, regions: ImageRegion[]) => {
      requireNotebookIdle(notebookId);
      const updated = setImageRegions(notebookId, imageId, regions);
      recordManualRegionsSample(updated, imageId, '用户修改图片框选范围');
      try {
        const image = updated.sourceImages.find((row) => row.id === imageId);
        recordRegionCorrectionSamples(
          updated,
          imageId,
          image?.regions ?? [],
          '从人工框选修正推导（保存框选时自动学习）',
        );
      } catch (error) {
        log.warn(`框选修正学习失败（忽略）：${String(error)}`);
      }
      return updated;
    },
  );
  handle(
    IPC.imagesSaveAnnotations,
    (_event, notebookId: string, imageId: string, regions: ImageRegion[], markings: unknown[]) => {
      requireNotebookIdle(notebookId);
      const updated = setImageAnnotations(notebookId, imageId, regions, markings);
      recordManualRegionsSample(updated, imageId, '用户在框选编辑器中保存区域/划线');
      try {
        const image = updated.sourceImages.find((row) => row.id === imageId);
        recordRegionCorrectionSamples(
          updated,
          imageId,
          image?.regions ?? [],
          '从人工框选修正推导（保存框选时自动学习）',
        );
      } catch (error) {
        log.warn(`框选修正学习失败（忽略）：${String(error)}`);
      }
      return updated;
    },
  );
  handle(IPC.imagesReadMarkings, (_event, notebookId: string, imageId: string) =>
    readMarkingTexts(notebookId, imageId),
  );

  handle(IPC.jobAnalyze, (event, notebookId: string, options: AnalyzeOptions) =>
    startAnalysis(notebookId, options ?? { generateMindmap: false }, event.sender),
  );
  handle(IPC.jobRegenerate, (event, notebookId: string, options: AnalyzeOptions) =>
    regenerateNotebook(notebookId, options ?? { generateMindmap: false }, event.sender),
  );
  handle(
    IPC.jobsAnalyzeImage,
    (event, notebookId: string, imageId: string, clientTaskId?: string) =>
      reanalyzeImage(notebookId, imageId, event.sender, clientTaskId),
  );
  handle(
    IPC.jobsAnalyzeImages,
    (event, notebookId: string, imageIds: string[], clientTaskId?: string) =>
      reanalyzeImages(notebookId, imageIds, event.sender, clientTaskId),
  );
  handle(IPC.jobCancel, (_event, jobId: string) => cancelJob(jobId));
  handle(IPC.jobsList, () => taskListSnapshot());
  handle(IPC.jobsDismiss, (_event, jobId: string) => {
    const task = getTask(String(jobId ?? ''));
    if (!task) return false;
    // 只允许关闭已结束的任务；运行中的任务必须走取消。
    if (task.state === 'starting' || task.state === 'running' || task.state === 'waiting') return false;
    removeTask(task.jobId);
    return true;
  });
  handle(IPC.mindmapGenerate, (_event, notebookId: string, clientTaskId?: string) =>
    generateMindmap(notebookId, clientTaskId),
  );

  handle(
    IPC.exportWord,
    async (
      _event,
      notebookId: string,
      clientTaskId?: string,
      rawOptions?: WordExportOptions,
    ) => {
      const notebook = loadNotebookOrThrow(notebookId);
      // v1.7：不传 options 或 mode=progressive 时完全保持 v1.6.3 的递进报告行为。
      const mode = rawOptions?.mode === 'classified' ? 'classified' : 'progressive';
      const categories = mode === 'classified' ? normalizeCategoryList(rawOptions?.categories) : [];
      if (mode === 'classified' && categories.length === 0) {
        throw new Error('请至少选择一种题型');
      }
      // 人工确认的题型先写回 notebook.json：生成失败也保留用户选择。
      applyExportCategoryOverrides(notebook, sanitizeCategoryOverrides(rawOptions?.categoryOverrides));
      const taskId =
        typeof clientTaskId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(clientTaskId)
          ? clientTaskId
          : `export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const message = exportTaskMessage(mode);
      createTask({
        jobId: taskId,
        notebookId,
        taskType: 'export',
        total: 0,
        message: `${message}：${notebook.name}`,
      });
      reportTaskStage(taskId, 'exporting', { message });
      try {
        const result = await exportNotebookWord(notebook, {
          dataRoot: dataPaths().root,
          outDir: dataPaths().wordDir,
          mode,
          ...(mode === 'classified' ? { categories } : {}),
        });
        finishTask(taskId, 'done', {
          total: 0,
          done: 0,
          message: `文档已导出：${result.filename}`,
          questions: result.questions ?? notebook.questions.length,
          highlights: notebook.highlights.length,
        });
        return result;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        finishTask(taskId, 'error', {
          error: detail,
          message: `导出失败：${detail}`,
        });
        throw error;
      }
    },
  );

  /** v1.7：数学自主练习试卷（独立文档模式，渲染层不接触答案侧字段）。 */
  handle(
    IPC.exportPaper,
    async (
      _event,
      notebookId: string,
      clientTaskId: string | undefined,
      rawOptions: PaperExportOptions,
    ) => {
      const notebook = loadNotebookOrThrow(notebookId);
      const categories = normalizeCategoryList(rawOptions?.categories);
      if (categories.length === 0) throw new Error('请至少选择一种题型');
      applyExportCategoryOverrides(notebook, sanitizeCategoryOverrides(rawOptions?.categoryOverrides));
      const taskId =
        typeof clientTaskId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(clientTaskId)
          ? clientTaskId
          : `paper-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const message = exportTaskMessage('exam');
      createTask({
        jobId: taskId,
        notebookId,
        taskType: 'export',
        total: 0,
        message: `${message}：${notebook.name}`,
      });
      reportTaskStage(taskId, 'exporting', { message });
      try {
        const result = await exportExamPaper(notebook, {
          dataRoot: dataPaths().root,
          outDir: dataPaths().wordDir,
          categories,
        });
        finishTask(taskId, 'done', {
          total: 0,
          done: 0,
          message: `试卷已导出：${result.filename}`,
          questions: result.questions ?? 0,
          highlights: 0,
        });
        return result;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        finishTask(taskId, 'error', {
          error: detail,
          message: `导出失败：${detail}`,
        });
        throw error;
      }
    },
  );
  handle(IPC.exportMindmapPng, (_event, notebookId: string, dataUrl: string) => {
    const notebook = loadNotebookOrThrow(notebookId);
    return saveMindmapPng(notebook, dataUrl, dataPaths().mindmapDir);
  });
  handle(IPC.exportMindmapSvg, (_event, notebookId: string, svg: string) => {
    const notebook = loadNotebookOrThrow(notebookId);
    return saveMindmapSvg(notebook, svg, dataPaths().mindmapDir);
  });

  /* ------------------------------------------------------------------ */
  /* v1.4 Track F：方向旋转 / 自动校正 / 单题重截 / 范围确认 / 调试报告    */
  /* ------------------------------------------------------------------ */

  handle(IPC.imagesRotate, (_event, notebookId: string, imageId: string, delta: number) => {
    const rotation = Number(delta);
    if (rotation !== 90 && rotation !== 180 && rotation !== 270) {
      throw new Error('旋转角度只能是 90 / 180 / 270 度');
    }
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const image = notebook.sourceImages.find((item) => item.id === imageId);
    if (!image) throw new Error('图片不存在');
    if (image.status === 'processing') throw new Error('这张图片正在识别中，暂时不能旋转');
    // 原图永远保留在 originals/；这里从原图重建标准图/缩略图，并同步所有坐标。
    const result = rotateImageByUser(notebook, image, rotation);
    if (!result.ok || !result.applied) {
      throw new Error(result.error || '旋转图片失败');
    }
    if (!result.transposed.fields) {
      log.warn(`手动旋转：${image.fileName} 没有可同步的坐标字段（该图还没有识别结果）`);
    }
    // 不重跑 VLM、不改题目文字/答案，只按转换后的坐标重裁截图。
    const refreshed = refreshScreenshotsAfterRotation(notebook, image, 'manual-rotate');
    log.info(
      `手动旋转：${image.fileName} 顺时针 ${rotation}°（总 ${result.applied.appliedRotation}°），` +
        `同步坐标 ${result.transposed.fields} 个字段，重裁 ${refreshed} 道题截图（未重跑识别）`,
    );
    const saved = saveNotebook(notebook);
    try {
      recordLearningSample({
        action: 'orientation-confirmed',
        notebookId: saved.id,
        notebookName: saved.name,
        subject: saved.subject ?? null,
        kind: saved.kind ?? null,
        bookName: saved.bookName ?? null,
        imageId: image.id,
        page: image.page ?? null,
        detail: `用户手动旋转图片：顺时针 ${rotation}°（当前 ${image.orientation?.appliedRotation ?? 0}°）`,
      });
    } catch (error) {
      log.warn(`记录学习样本失败（忽略）：${String(error)}`);
    }
    return saved;
  });

  handle(IPC.imagesAutoOrient, async (_event, notebookId: string, imageId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const image = notebook.sourceImages.find((item) => item.id === imageId);
    if (!image) throw new Error('图片不存在');
    if (image.status === 'processing') throw new Error('这张图片正在识别中，暂时不能校正方向');
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('尚未配置 API Key，无法自动判断方向');
    // 强制重新检测（忽略 orientationChecked），不重跑 OCR/识别。
    const outcome = await ensureImageOrientation(notebook, image, apiKey, {
      settings: getApiSettings(),
      force: true,
    });
    if (outcome.rotation !== 0) {
      // 标准图方向已变：先把该图下所有标准图坐标同步转置，再按新坐标重裁截图。
      const transposed = transposeNotebookCoordinates(notebook, image.id, outcome.rotation);
      log.info(
        `自动方向校正：${image.fileName} 顺时针 ${outcome.rotation}°（${outcome.method}/${outcome.decision}，置信度 ${outcome.confidence}），` +
          `同步坐标 ${transposed.fields} 个字段`,
      );
      refreshScreenshotsAfterRotation(notebook, image, 'auto-orient');
    } else {
      log.info(
        `自动方向校正：${image.fileName} 无需旋转（${outcome.method}/${outcome.decision}，置信度 ${outcome.confidence}，${outcome.reason}）`,
      );
    }
    return saveNotebook(notebook);
  });

  handle(IPC.imagesConfirmOrientation, (_event, notebookId: string, imageId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const image = notebook.sourceImages.find((item) => item.id === imageId);
    if (!image) throw new Error('图片不存在');
    if (!image.orientation) throw new Error('这张图片还没有方向记录，请先识别或自动检测方向');
    const now = Date.now();
    const logEntry = {
      at: now,
      action: 'user-confirm',
      rotation: image.orientation.appliedRotation,
      detail: '用户确认当前标准图方向正确',
    };
    image.orientation = {
      ...image.orientation,
      decision: 'auto',
      checkedAt: now,
      confirmedAt: now,
      log: [...(image.orientation.log ?? []), logEntry],
    };
    image.orientationChecked = true;
    log.info(
      `用户确认方向：${image.fileName}（当前旋转 ${image.orientation.appliedRotation}°）`,
    );
    const saved = saveNotebook(notebook);
    try {
      recordLearningSample({
        action: 'orientation-confirmed',
        notebookId: saved.id,
        notebookName: saved.name,
        subject: saved.subject ?? null,
        kind: saved.kind ?? null,
        bookName: saved.bookName ?? null,
        imageId: image.id,
        page: image.page ?? null,
        detail: `用户确认方向正确（当前旋转 ${image.orientation.appliedRotation}°）`,
      });
    } catch (error) {
      log.warn(`记录学习样本失败（忽略）：${String(error)}`);
    }
    return saved;
  });

  handle(IPC.questionsLookup, (_event, rawCode: string): QuestionLookupResult | null => {
    const code = normalizeQuestionCode(rawCode);
    if (!code) throw new Error('请输入题目识别码');
    const notebooks = listNotebooks()
      .map((summary) => loadNotebook(summary.id))
      .filter((notebook): notebook is NonNullable<typeof notebook> => Boolean(notebook));
    const match = findQuestionByCode(code, notebooks);
    if (!match) return null;
    return {
      code,
      notebookId: match.notebook.id,
      notebookName: match.notebook.name,
      question: match.question,
      sourceImages: match.notebook.sourceImages,
      createdAt: match.notebook.createdAt,
      updatedAt: match.notebook.updatedAt,
    };
  });

  /**
   * v1.7：人工确认一道题的统一题型分类。
   * - 传 null 清除人工确认（回到自动推断）；
   * - 只写 questionType 增量字段，不改题目 id / 页码 / 题号 / 识别码。
   */
  handle(
    IPC.questionsSetType,
    (_event, notebookId: string, questionId: string, category: QuestionCategory | null) => {
      requireNotebookIdle(notebookId);
      const notebook = loadNotebookOrThrow(notebookId);
      const question = notebook.questions.find((item) => item.id === questionId);
      if (!question) throw new Error('题目不存在或已被删除');
      if (category === null) {
        delete question.questionType;
        delete question.questionTypeSource;
        delete question.questionTypeConfidence;
        delete question.questionTypeUpdatedAt;
        log.info(`清除人工确认题型：${notebook.name} · 第 ${question.number || '?'} 题`);
        return saveNotebook(notebook);
      }
      if (!isQuestionCategory(category)) throw new Error('未知题型，只能是选择题/填空题/计算题/解答题');
      question.questionType = category;
      question.questionTypeSource = 'user';
      question.questionTypeConfidence = 'high';
      question.questionTypeUpdatedAt = Date.now();
      log.info(`人工确认题型：${notebook.name} · 第 ${question.number || '?'} 题 → ${category}`);
      return saveNotebook(notebook);
    },
  );

  handle(IPC.questionsRecrop, async (_event, notebookId: string, questionId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const question = notebook.questions.find((item) => item.id === questionId);
    if (!question) throw new Error('题目不存在');
    const image = imageOfQuestion(notebook, question);
    if (!image) throw new Error('题目来源图片已不存在，无法重新截图');
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('尚未配置 API Key，无法执行截图视觉恢复');
    const highlights = notebook.highlights.filter((item) => item.sourceImageId === image.id);
    try {
      // B 的生产入口：单题也走完整六阶段恢复 + 独立校验（内部等价 recoverQuestionCrop）。
      const audit = await auditAndAttachCrops(notebook, image, [question], apiKey, highlights);
      // 最后保险：源图存在时题目截图不得为 null；引擎异常回退路径也要如实标注兜底。
      if (!question.image) {
        question.image = image.relPath;
        question.screenshotStatus = question.screenshotStatus ?? 'PAGE_FALLBACK';
        question.cropStatus = cropStatusFromScreenshotStatus(question.screenshotStatus);
        question.cropWarning = '精准截图生成失败，已使用整页兜底截图（非精准裁剪），请核对原题。';
      }
      log.info(
        `单题重截：${question.number} → ${question.screenshotStatus ?? '未知'}（${audit.note}）`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 未保存内存中的修改 → 磁盘上的 notebook 保持原样（回滚）。
      throw new Error(`单题重截失败：${message}`);
    }
    return saveNotebook(notebook);
  });

  /**
   * v1.6.3：识别码定位/题目卡“重新解题”。
   * 只重算答案、步骤、知识点、公式与解析，不触碰截图、来源图和人工框选结果。
   */
  handle(IPC.questionsSolve, async (_event, notebookId: string, questionIds: string[]) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('尚未配置 API Key，无法重新解题');
    try {
      const result = await solveQuestionsInNotebook(notebook, questionIds, {
        solve: (target, question, image) =>
          requestFullSolution(target, image, question, apiKey, {
            modelImageRelPath: question.image,
          }),
      });
      const saved = saveNotebook(result.notebook);
      log.info(`重新解题：${notebook.name} / ${result.done.join('、')}（截图与人工框选未改动）`);
      return saved;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 失败时不保存任何部分结果，避免只改了一半的答案。
      throw new Error(`重新解题失败：${message}`);
    }
  });

  /** v1.6.3：重新框选后，按来源页批量重解这一页的题。 */
  handle(IPC.questionsSolvePage, async (_event, notebookId: string, imageId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const apiKey = getApiKey();
    if (!apiKey) throw new Error('尚未配置 API Key，无法重新解题');
    try {
      const result = await solvePageQuestionsInNotebook(notebook, imageId, {
        solve: (target, question, image) =>
          requestFullSolution(target, image, question, apiKey, {
            modelImageRelPath: question.image,
          }),
      });
      const saved = saveNotebook(result.notebook);
      log.info(`重新框选后整页解题：${notebook.name} / ${result.done.join('、')}`);
      if (result.errors.length > 0) {
        log.warn(`整页解题部分失败（已保留成功项）：${result.errors.join('；')}`);
      }
      return saved;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`整页重新解题失败：${message}`);
    }
  });

  /* ---------------- v1.5：人工截图（人工框选 / 确认 / 跳过） ---------------- */

  handle(
    IPC.questionsManualCrop,
    (_event, notebookId: string, input: ManualScreenshotInput) => {
      requireNotebookIdle(notebookId);
      const notebook = loadNotebookOrThrow(notebookId);
      if (!input || typeof input !== 'object') throw new Error('缺少人工截图参数');
      const beforeQuestion = notebook.questions.find((row) => row.id === input.questionId);
      const fromBbox = (beforeQuestion?.trace?.screenshot?.bbox ??
        beforeQuestion?.bbox ??
        null) as [number, number, number, number] | null;
      const plan = planManualCrop(notebook, input);
      const cropIdBase = `q-${plan.questionId}-manual`;
      const cropRels: string[] = [];
      if (plan.layout === 'combined') {
        const parts: string[] = [];
        for (const [index, box] of plan.cropBoxes.entries()) {
          const rel = cropRegion(notebookId, plan.sourceRel, box, `${cropIdBase}-${index}`);
          if (rel) parts.push(rel);
        }
        if (!parts.length) throw new Error('人工截图裁剪失败，请检查框选区域是否有效');
        if (parts.length === 1) {
          cropRels.push(parts[0]);
        } else {
          const combined = composeCropsVertical(notebookId, parts, `${cropIdBase}-combined`);
          if (combined) cropRels.push(combined);
          else cropRels.push(...parts);
        }
      } else {
        for (const [index, box] of plan.cropBoxes.entries()) {
          const rel = cropRegion(notebookId, plan.sourceRel, box, `${cropIdBase}-${index}`);
          if (rel) cropRels.push(rel);
        }
      }
      if (!cropRels.length) throw new Error('人工截图裁剪失败，请检查框选区域是否有效');
      const updated = applyManualScreenshot(notebook, plan, cropRels, {
        note:
          input.confirm === false
            ? '用户人工框选截图（优先于自动识别结果）'
            : '用户人工框选并确认截图（优先于自动识别结果）',
      });
      const saved = saveNotebook(updated);
      const question = saved.questions.find((row) => row.id === plan.questionId);
      log.info(
        `人工截图：${notebook.name} / 题 ${question?.number ?? plan.questionId}` +
          `（${plan.layout}，${plan.cropBoxes.length} 个框，源 ${plan.useOriginal ? '原图' : '标准图'}）`,
      );
      try {
        const sourceImage = saved.sourceImages.find((row) => row.id === plan.imageId);
        recordLearningSample({
          action: 'manual-crop',
          notebookId: saved.id,
          notebookName: saved.name,
          subject: saved.subject ?? null,
          kind: saved.kind ?? null,
          bookName: saved.bookName ?? null,
          imageId: plan.imageId,
          page: sourceImage?.page ?? question?.page ?? null,
          questionId: plan.questionId,
          questionNumber: question?.number ?? null,
          regions: plan.standardRegions.map((box) => ({
            x: box[0],
            y: box[1],
            w: box[2],
            h: box[3],
          })),
          fromBbox,
          toBbox: plan.bbox,
          detail: '用户人工框选并确认题目截图',
        });
      } catch (error) {
        log.warn(`记录学习样本失败（忽略）：${String(error)}`);
      }
      return {
        notebook: saved,
        questionId: plan.questionId,
        images: question?.trace?.screenshot.manual?.images ?? cropRels,
        screenshotStatus: 'MATCHED' as const,
        applied: true,
      };
    },
  );

  handle(IPC.questionsConfirmScreenshot, (_event, notebookId: string, questionId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const updated = applyManualConfirmation(notebook, String(questionId ?? ''));
    log.info(`人工确认截图：${notebook.name} / ${questionId}`);
    const saved = saveNotebook(updated);
    try {
      const question = saved.questions.find((row) => row.id === questionId);
      const imageId = question?.trace?.sourceImageId ?? question?.sourceImageId ?? null;
      const image = saved.sourceImages.find((row) => row.id === imageId);
      recordLearningSample({
        action: 'scope-confirmed',
        notebookId: saved.id,
        notebookName: saved.name,
        subject: saved.subject ?? null,
        kind: saved.kind ?? null,
        bookName: saved.bookName ?? null,
        imageId,
        page: question?.page ?? image?.page ?? null,
        questionId: String(questionId ?? ''),
        questionNumber: question?.number ?? null,
        toBbox: (question?.trace?.screenshot.bbox ?? question?.bbox ?? null) as
          | [number, number, number, number]
          | null,
        detail: '用户确认自动截图正确',
      });
    } catch (error) {
      log.warn(`记录学习样本失败（忽略）：${String(error)}`);
    }
    return saved;
  });

  handle(IPC.questionsConfirmLowRisk, (_event, notebookId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const result = applyBulkLowRiskConfirmation(notebook);
    if (!result.confirmedIds.length) {
      return { notebook, confirmed: 0 };
    }
    const saved = saveNotebook(result.notebook);
    log.info(
      `批量确认低风险截图：${notebook.name} / ${result.confirmedIds.length} 道（题号+题干匹配，仅读回疑似截断）`,
    );
    return { notebook: saved, confirmed: result.confirmedIds.length };
  });

  handle(IPC.questionsSkipScreenshot, (_event, notebookId: string, questionId: string) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    const updated = applyManualSkip(notebook, String(questionId ?? ''));
    log.info(`暂时跳过截图确认：${notebook.name} / ${questionId}`);
    const saved = saveNotebook(updated);
    try {
      const question = saved.questions.find((row) => row.id === questionId);
      recordLearningSample({
        action: 'scope-confirmed',
        notebookId: saved.id,
        notebookName: saved.name,
        subject: saved.subject ?? null,
        kind: saved.kind ?? null,
        bookName: saved.bookName ?? null,
        imageId: question?.trace?.sourceImageId ?? question?.sourceImageId ?? null,
        page: question?.page ?? null,
        questionId: String(questionId ?? ''),
        questionNumber: question?.number ?? null,
        detail: '用户暂时跳过截图确认（人工处理记录）',
      });
    } catch (error) {
      log.warn(`记录学习样本失败（忽略）：${String(error)}`);
    }
    return saved;
  });

  handle(IPC.questionsResolveScope, async (_event, notebookId: string, input: ScopeConfirmInput) => {
    requireNotebookIdle(notebookId);
    const notebook = loadNotebookOrThrow(notebookId);
    if (notebook.kind !== 'stem') throw new Error('只有理科题支持标记范围确认');
    const scope = notebook.scope;
    if (!scope) throw new Error('这本笔记没有待确认的标记范围清单');
    const selections = Array.isArray(input?.selections) ? input.selections : [];
    if (!selections.length) throw new Error('没有选择任何要确认的题组');
    const apiKey = getApiKey();
    // 所有修改先在内存中完成，成功才 saveNotebook；任何异常都抛错，磁盘上的笔记保持原样。
    try {
      for (const selection of selections) {
        const group = findScopeGroup(notebook, String(selection?.questionId ?? '').trim());
        if (!group) {
          log.warn(`范围确认：找不到题组 ${String(selection?.questionId ?? '')}，跳过`);
          continue;
        }
        const selectedTokens = selectedSubpartTokens(selection);
        // 1) 题组内每个小题的最终状态（用户勾选 = 执行，其余明确不执行）。
        for (const subpart of group.subparts) {
          const token = subpartToken(subpart.label);
          const selected = Boolean(token && selectedTokens.has(token));
          subpart.state = selected ? 'SELECTED' : 'NOT_SELECTED';
          subpart.reason = selected ? 'user-confirm' : 'user-confirm-not-selected';
        }
        group.resolution = 'confirmed';
        group.evidence = 'user-confirmed';
        scope.source = 'user-confirmed';

        const parent = group.parentQuestionId
          ? notebook.questions.find((item) => item.id === group.parentQuestionId) ?? null
          : null;
        const image = parent ? imageOfQuestion(notebook, parent) : null;
        const labelsInText = parent ? subpartsInText(parent.original) : [];
        const isMergedParent = Boolean(parent && image && (group.subparts.length >= 2 || labelsInText.length >= 2));
        const allowedLabels = [...selectedTokens].filter((token) =>
          group.subparts.some((subpart) => subpartToken(subpart.label) === token),
        );

        // 2) 合并识别的大题：只按用户勾选的小题定向补解，未勾选的小题绝不生成。
        if (parent && image && isMergedParent) {
          if (!allowedLabels.length) {
            notebook.questions = notebook.questions.filter((item) => item.id !== parent.id);
            scope.entries = scope.entries.filter((entry) => entry.questionId !== parent.id);
            log.info(`范围确认：${parent.number} 整组不执行（用户未勾选任何小题）`);
            continue;
          }
          const children = await requestSubpartSolutions(
            notebook,
            image,
            parent,
            allowedLabels,
            apiKey,
            'user-confirm',
          );
          if (!children.length) throw new Error(`未能生成 ${parent.number} 的小题解析，请稍后重试`);
          const index = notebook.questions.findIndex((item) => item.id === parent.id);
          if (index >= 0) notebook.questions.splice(index, 1, ...children);
          else notebook.questions.push(...children);
          scope.entries = scope.entries.filter((entry) => entry.questionId !== parent.id);
          for (const child of children) {
            scope.entries.push({
              questionId: child.id,
              number: child.number,
              state: 'SELECTED',
              reason: 'user-confirm',
            });
            const token = subpartToken(child.subpart ?? '');
            const subpart = group.subparts.find((item) => subpartToken(item.label) === token);
            if (subpart) {
              subpart.questionId = child.id;
              subpart.bbox = child.bbox ?? subpart.bbox ?? null;
            }
          }
          assignConfirmedScreenshots(notebook, image, children);
          log.info(
            `范围确认：${parent.number} → ${children.map((child) => child.number).join('、')}（按用户勾选补解）`,
          );
          continue;
        }

        // 3) 合并组但没有父题对象（模型把小题拆成独立 question）：逐题确认/补解。
        if (!parent) {
          for (const subpart of group.subparts) {
            const token = subpartToken(subpart.label);
            const selected = Boolean(token && selectedTokens.has(token));
            const child = subpart.questionId
              ? notebook.questions.find((item) => item.id === subpart.questionId) ?? null
              : null;
            if (!child) continue;
            const childImage = imageOfQuestion(notebook, child);
            const entry = scope.entries.find((item) => item.questionId === child.id);
            if (entry) {
              entry.state = selected ? 'SELECTED' : 'NOT_SELECTED';
              entry.reason = selected ? 'user-confirm' : 'user-confirm-not-selected';
            }
            if (!selected) {
              notebook.questions = notebook.questions.filter((item) => item.id !== child.id);
              continue;
            }
            child.scopePending = false;
            child.selection = 'SELECTED';
            child.selectionReason = 'user-confirm';
            if (childImage) {
              if (!child.answer.trim() || !child.steps.length) {
                const solved = await requestFullSolution(notebook, childImage, child, apiKey);
                if (solved) Object.assign(child, solved);
              }
              assignConfirmedScreenshots(notebook, childImage, [child]);
            }
          }
          log.info(`范围确认：${group.parentNumber} 已按用户勾选确认（独立小题）`);
          continue;
        }

        // 4) 独立题（父题本身没有小题）：清除待确认并保留内容；内容为空时定向补解。
        if (image) {
          parent.scopePending = false;
          parent.selection = 'SELECTED';
          parent.selectionReason = 'user-confirm';
          const entry = scope.entries.find((item) => item.questionId === parent.id);
          if (entry) {
            entry.state = 'SELECTED';
            entry.reason = 'user-confirm';
          }
          if (!parent.answer.trim() || !parent.steps.length) {
            const solved = await requestFullSolution(notebook, image, parent, apiKey);
            if (solved) Object.assign(parent, solved);
          }
          assignConfirmedScreenshots(notebook, image, [parent]);
          log.info(`范围确认：${parent.number} 保留为独立题并已生成解析`);
        } else {
          log.warn(`范围确认：${group.parentNumber} 找不到来源图片，保留原状态`);
        }
      }
      scope.unresolvedCount = scope.entries.filter((entry) => entry.state === 'UNCERTAIN').length;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`范围确认失败，已回滚（未保存）：${message}`);
      throw new Error(`范围确认失败：${message}`);
    }
    log.info(`范围确认完成：${notebook.name}；剩余待确认 ${scope.unresolvedCount} 项`);
    const saved = saveNotebook(notebook);
    try {
      recordLearningSample({
        action: 'scope-confirmed',
        notebookId: saved.id,
        notebookName: saved.name,
        subject: saved.subject ?? null,
        kind: saved.kind ?? null,
        bookName: saved.bookName ?? null,
        detail: `用户确认标记范围：${selections.length} 组（人工纠正/选择）`,
      });
    } catch (error) {
      log.warn(`记录学习样本失败（忽略）：${String(error)}`);
    }
    return saved;
  });

  handle(
    IPC.validationRebuildDebug,
    async (_event, notebookId: string, imageId?: string | null) => {
      const notebook = loadNotebookOrThrow(notebookId);
      const targets = imageId
        ? notebook.sourceImages.filter((image) => image.id === imageId)
        : notebook.sourceImages;
      if (!targets.length) throw new Error(imageId ? '图片不存在' : '这本笔记还没有图片');
      // 纯本地重建：不调用任何模型，只画现有 bbox / 最终截图 / 状态 / question_id / 恢复历史。
      const directoryAbs = path.join(dataPaths().notebooksDir, notebookId, 'validation');
      fs.mkdirSync(directoryAbs, { recursive: true });
      const stamp = Date.now();
      const report: Record<string, unknown> = {
        generatedAt: new Date(stamp).toISOString(),
        version: '1.4.0',
        notebookId: notebook.id,
        notebookName: notebook.name,
        kind: notebook.kind,
        scope: notebook.scope
          ? {
              questionFilter: notebook.scope.questionFilter,
              source: notebook.scope.source,
              entries: notebook.scope.entries,
              unresolvedCount: notebook.scope.unresolvedCount,
              groups: notebook.scope.groups.map((group) => ({
                id: group.id,
                parentQuestionId: group.parentQuestionId,
                parentNumber: group.parentNumber,
                resolution: group.resolution,
                subparts: group.subparts,
              })),
            }
          : null,
        images: [] as unknown[],
      };
      const imagesReport = report.images as Array<Record<string, unknown>>;
      let firstPreviewRel: string | undefined;
      for (const image of targets) {
        const questions = notebook.questions.filter(
          (question) =>
            (question.trace?.sourceImageId ?? question.sourceImageId) === image.id,
        );
        const buffer = readImageBuffer(image.relPath);
        const dimensions = readImageDimensions(image.relPath);
        const name = `rebuild-${image.id}-${stamp}`;
        let previewRel: string | undefined;
        if (buffer && dimensions) {
          const traces = new Map(
            questions
              .filter((question) => Boolean(question.trace))
              .map((question) => [question.id, question.trace!]),
          );
          const svg = renderValidationSvg({
            width: dimensions.width,
            height: dimensions.height,
            imageBase64: buffer.toString('base64'),
            questions,
            highlights: notebook.highlights.filter((item) => item.sourceImageId === image.id),
            status: image.cropAudit?.status ?? 'partial',
            traces,
            originalBboxes: new Map(questions.map((question) => [question.id, question.trace?.bbox ?? question.bbox])),
            beforeAfter: true,
            ...(image.cropAudit?.reportRel ? { recoveryReportRel: image.cropAudit.reportRel } : {}),
          });
          const svgAbs = path.join(directoryAbs, `${name}.svg`);
          fs.writeFileSync(svgAbs, svg, 'utf8');
          previewRel = posixRel(svgAbs);
          if (!firstPreviewRel) firstPreviewRel = previewRel;
        }
        imagesReport.push({
          imageId: image.id,
          fileName: image.fileName,
          relPath: image.relPath,
          page: image.page,
          status: image.status,
          dimensions,
          orientation: currentAppliedRotation(image.orientation),
          cropAudit: image.cropAudit ?? null,
          questionCount: questions.length,
          previewRel: previewRel ?? null,
          questions: questions.map((question) => ({
            questionId: question.id,
            shortId: shortQuestionId(question.id),
            number: question.number,
            page: question.page,
            selection: question.selection ?? null,
            scopePending: Boolean(question.scopePending),
            bbox: question.bbox,
            image: question.image,
            screenshotStatus: question.screenshotStatus ?? question.trace?.screenshot.status ?? null,
            cropStatus: question.cropStatus ?? null,
            cropWarning: question.cropWarning ?? null,
            attempts: question.trace?.screenshot.attempts ?? [],
            validation: question.trace?.screenshot.validation ?? null,
            trace: question.trace ?? null,
          })),
        });
      }
      const reportAbs = path.join(directoryAbs, `rebuild-${stamp}.json`);
      fs.writeFileSync(reportAbs, JSON.stringify(report, null, 2), 'utf8');
      const reportRel = posixRel(reportAbs);
      // 便于人工查看的“最新报告”指针（不含大图片，只有路径与摘要）。
      try {
        fs.writeFileSync(
          path.join(directoryAbs, 'rebuild-latest.json'),
          JSON.stringify(
            {
              generatedAt: report.generatedAt,
              reportRel,
              previews: imagesReport.map((item) => item.previewRel).filter(Boolean),
              notebookId: notebook.id,
            },
            null,
            2,
          ),
          'utf8',
        );
      } catch {
        /* 指针文件失败不影响返回 */
      }
      log.info(`调试报告已重建：${notebook.name} → ${reportRel}（不调用模型）`);
      return {
        reportRel,
        ...(firstPreviewRel ? { previewRel: firstPreviewRel } : {}),
        directoryRel: posixRel(directoryAbs),
      };
    },
  );

  // 兜底：避免某个新建的笔记本文件缺失时留下半截状态
  ipcMain.handle('atlas:ping', () => 'pong');
  log.info('IPC 已注册');
}
