import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';
import {
  ArrowLeft,
  Brain,
  CircleAlert,
  CircleCheck,
  Crop,
  Download,
  Ellipsis,
  FileText,
  Highlighter,
  Image as ImageIcon,
  Info,
  ListChecks,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Settings2,
  Sparkles,
  SquareDashed,
  Trash2,
  WandSparkles,
  X,
} from 'lucide-react';
import type { ExportResult, Notebook, QuestionItem, SourceImage } from '@shared/types';
import { subjectMeta, subjectLabel, KIND_LABEL } from '@shared/subjects';
import { describeCategories } from '@shared/question-type';
import { useApp } from '../state/AppStore';
import { cleanError, relativeTime } from '../lib/format';
import {
  SCREENSHOT_STATUS_META,
  collectPendingScope,
  imagesNeedingOrientationConfirm,
  imagesPendingBatchReanalysis,
  screenshotStatusCounts,
  screenshotStatusOf,
  type PendingScopeView,
  type ScreenshotStatusCounts,
} from '../lib/v14';
import { Segmented, Switch } from '../components/Controls';
import { ImageThumb } from '../components/ImageThumb';
import { RegionEditor } from '../components/RegionEditor';
import { MindMap } from '../components/MindMap';
import { HighlightCard, NoteSections, QuestionCard } from '../components/ContentBlocks';
import { RegenerateDialog, type RegenerateOptions } from '../components/RegenerateDialog';
import {
  ReportDialog,
  type ReportDialogMode,
  type ReportGenerateRequest,
} from '../components/ReportDialog';
import { ScopeConfirmDialog, type ScopeResolvedSummary } from '../components/ScopeConfirmDialog';
import { ScopeImageTool } from '../components/ScopeImageTool';
import { TaskProgressCard } from '../components/TaskProgressCard';
import { useImageViewer } from '../components/ImageViewer';
import type { ImageViewerOrientationMeta } from '../components/ImageViewer';
import { ScreenshotConfirmDialog } from '../components/ScreenshotConfirmDialog';
import { ScreenshotEditor } from '../components/ScreenshotEditor';
import { collectLowRiskScreenshots, collectScreenshotConsults } from '@shared/screenshot';
import { LIMITS } from '@shared/limits';
import { isTaskActive, notebookBusyTextOf } from '@shared/task';

type Tab = 'notes' | 'questions' | 'highlights' | 'images' | 'mindmap';

/** v1.4：「原图」页单张图片正在执行的主进程操作（旋转 / 重新检测方向 / 调试报告）。 */
type ImageAction =
  | { imageId: string; kind: 'rotate'; delta: 90 | 180 | 270 }
  | { imageId: string; kind: 'auto' | 'debug' };

const RUNNING_STAGES = new Set(['start', 'image-start', 'image-done', 'image-error', 'mindmap-start', 'mindmap-done']);

/** v1.5.2：把图片方向记录转换成查看器复核信息。 */
function orientationMetaOf(image: SourceImage): ImageViewerOrientationMeta {
  const record = image.orientation;
  return {
    appliedRotation: record?.appliedRotation ?? 0,
    method: record?.method ?? 'none',
    confidence: record?.confidence ?? 'low',
    decision: record?.decision ?? 'none',
    originalWidth: record?.originalSize?.width,
    originalHeight: record?.originalSize?.height,
    standardWidth: record?.standardSize?.width,
    standardHeight: record?.standardSize?.height,
    confirmedAt: record?.confirmedAt ?? null,
  };
}

export function NotebookView({ id }: { id: string }) {
  const {
    navigate,
    refreshLibrary,
    settings,
    toast,
    confirm,
    activeJob,
    taskOfNotebook,
    beginLocalTask,
    dismissTask,
    focusQuestionId,
    focusQuestionEdit,
    focusQuestionCropSolve,
    clearFocusQuestion,
  } = useApp();
  const [notebook, setNotebook] = useState<Notebook | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('notes');
  const [editing, setEditing] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [editorImage, setEditorImage] = useState<SourceImage | null>(null);
  const { openImage } = useImageViewer();
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [mindmapBusy, setMindmapBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  /** v1.7：数学笔记的报告 / 试卷生成弹窗；null = 关闭。 */
  const [reportOpen, setReportOpen] = useState<ReportDialogMode | null>(null);
  const [imageAction, setImageAction] = useState<ImageAction | null>(null);
  const [recropId, setRecropId] = useState<string | null>(null);
  const pendingPageSolve = useRef<{ imageId: string } | null>(null);
  const [pageSolving, setPageSolving] = useState(false);
  const [pageSolveReady, setPageSolveReady] = useState<{ imageId: string; page: number | null } | null>(null);
  /** v1.5：大量题目/画书/图片时分页渲染，避免一次挂载上千 DOM。 */
  const [visibleQuestions, setVisibleQuestions] = useState<number>(LIMITS.listInitialRows);
  const [visibleHighlights, setVisibleHighlights] = useState<number>(LIMITS.listInitialRows);
  const [visibleImages, setVisibleImages] = useState(60);
  const [scopeOpen, setScopeOpen] = useState(false);
  /** v1.5：截图不确定 → 人工确认 / 人工框选 */
  const [screenshotConfirmOpen, setScreenshotConfirmOpen] = useState(false);
  const [screenshotEditQuestion, setScreenshotEditQuestion] = useState<QuestionItem | null>(null);
  /** v1.4.1：从范围确认弹窗打开「框选并重新识别这一张」的题组。 */
  const [scopeToolGroup, setScopeToolGroup] = useState<PendingScopeView | null>(null);
  const saveTimer = useRef<number | null>(null);
  const latest = useRef<Notebook | null>(null);
  const revision = useRef(0);
  const savedRevision = useRef(0);
  const saveStateTimer = useRef<number | null>(null);

  // 识别码检索：定位到指定题目，可选择直接进入编辑模式。
  useEffect(() => {
    if (!focusQuestionId || !notebook || notebook.id !== id) return;
    const index = notebook.questions.findIndex((question) => question.id === focusQuestionId);
    if (index < 0) return;
    setTab('questions');
    setVisibleQuestions((count) => Math.max(count, index + 10));
    if (focusQuestionEdit) setEditing(true);
    if (focusQuestionCropSolve) {
      const imageId = notebook.questions[index].trace?.sourceImageId ?? notebook.questions[index].sourceImageId;
      if (imageId) {
        pendingPageSolve.current = { imageId };
        setScreenshotEditQuestion(notebook.questions[index]);
      }
    }
    const timer = window.setTimeout(() => {
      const element = document.getElementById(`question-${focusQuestionId}`);
      if (!element) return;
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      element.classList.add('is-code-focused');
      window.setTimeout(() => element.classList.remove('is-code-focused'), 2600);
      clearFocusQuestion();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [focusQuestionId, notebook, id, focusQuestionEdit, focusQuestionCropSolve, clearFocusQuestion]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setEditing(false);
    setMenuOpen(false);
    setRegenerateOpen(false);
    setReportOpen(null);
    setVisibleQuestions(LIMITS.listInitialRows);
    setVisibleHighlights(LIMITS.listInitialRows);
    setVisibleImages(60);
    window.atlas.notebooks
      .get(id)
      .then((row) => {
        if (!alive) return;
        setNotebook(row);
        latest.current = row;
        setRenameDraft(row.name);
        const initial: Tab = row.sections.length
          ? 'notes'
          : row.questions.length
            ? 'questions'
            : row.sourceImages.length
              ? 'images'
              : 'notes';
        setTab(initial);
      })
      .catch((error) => {
        if (!alive) return;
        toast('error', '打开笔记失败', cleanError(error));
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!activeJob || activeJob.notebookId !== id || !activeJob.notebook) return;
    setNotebook(activeJob.notebook);
    latest.current = activeJob.notebook;
    if (activeJob.stage === 'done') {
      void refreshLibrary();
      setEditing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJob]);

  const flushSave = useCallback(async () => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const current = latest.current;
    if (!current || savedRevision.current === revision.current) return;
    const targetRevision = revision.current;
    setSaveState('saving');
    try {
      const saved = await window.atlas.notebooks.update(current);
      savedRevision.current = targetRevision;
      latest.current = saved;
      if (revision.current === targetRevision) setNotebook(saved);
      setSaveState('saved');
      if (saveStateTimer.current) window.clearTimeout(saveStateTimer.current);
      saveStateTimer.current = window.setTimeout(() => setSaveState('idle'), 2200);
      void refreshLibrary();
    } catch (error) {
      setSaveState('idle');
      toast('error', '保存失败', cleanError(error));
    }
  }, [refreshLibrary, toast]);

  /**
   * v1.4：主进程动作（旋转 / 重截 / 范围确认）返回整本 notebook 后接管状态。
   * 调用前统一 flushSave，避免覆盖未落盘的编辑；这里把本地 revision 对齐到最新。
   */
  const adoptNotebook = useCallback(
    (updated: Notebook) => {
      setNotebook(updated);
      latest.current = updated;
      savedRevision.current = revision.current;
      if (saveTimer.current) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      setSaveState('idle');
      setEditorImage((prev) =>
        prev ? updated.sourceImages.find((row) => row.id === prev.id) ?? prev : prev,
      );
      void refreshLibrary();
    },
    [refreshLibrary],
  );

  const mutate = useCallback(
    (updater: (draft: Notebook) => Notebook) => {
      const current = latest.current;
      if (!current) return;
      const next = updater(structuredClone(current));
      latest.current = next;
      setNotebook(next);
      revision.current += 1;
      setSaveState('idle');
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => void flushSave(), 750);
    },
    [flushSave],
  );

  useEffect(
    () => () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      if (saveStateTimer.current) window.clearTimeout(saveStateTimer.current);
      if (latest.current && savedRevision.current !== revision.current) {
        void window.atlas?.notebooks.update(latest.current);
      }
    },
    [],
  );

  const stats = notebook?.stats;
  const pendingImages = useMemo(
    () => notebook?.sourceImages.filter((image) => image.status !== 'done') ?? [],
    [notebook],
  );
  const meta = notebook ? subjectMeta(notebook.subject) : null;
  /** v1.5：任务状态唯一来源（AppStore 全局任务中心）；旧 activeJob 仅作兼容兜底。 */
  const notebookTask = notebook ? taskOfNotebook(id) : null;
  const taskActive = Boolean(notebookTask && isTaskActive(notebookTask));
  /** v1.5.1：任务中心上报的“正在识别”图片集合（支持并发多张）→ 缩略图加载图标。 */
  const activeImageIds = useMemo(() => {
    if (!notebookTask || !isTaskActive(notebookTask)) return new Set<string>();
    const ids = notebookTask.activeImageIds?.length
      ? notebookTask.activeImageIds
      : notebookTask.currentImageId
        ? [notebookTask.currentImageId]
        : [];
    return new Set(ids);
  }, [notebookTask]);
  const waitingForRateLimit = notebookTask?.state === 'waiting';
  const busyText = isTaskActive(notebookTask) ? notebookBusyTextOf(notebookTask) : null;
  const jobRunning =
    taskActive
      ? notebookTask
      : activeJob && activeJob.notebookId === id && RUNNING_STAGES.has(activeJob.stage)
        ? activeJob
        : null;
  /** 统一取消入口：优先取消任务中心里的 jobId。 */
  const runningJobId = notebookTask && isTaskActive(notebookTask) ? notebookTask.jobId : jobRunning?.jobId;
  /** 任务开始时把工作区滚回顶部，确保任务卡片（含新加载动画）一定在视口内。 */
  const scrollWorkspaceTop = () => {
    const layer = document.querySelector<HTMLElement>('.view-layer.is-entering');
    layer?.scrollTo({ top: 0, behavior: 'smooth' });
  };
  /** v1.4：方向待确认的图片（原图页信息横幅） */
  const orientationAttention = useMemo(
    () => imagesNeedingOrientationConfirm(notebook?.sourceImages ?? []),
    [notebook],
  );
  /** v1.5.3：已人工修改框选、待批量重新识别的图片。 */
  const batchImages = useMemo(
    () => imagesPendingBatchReanalysis(notebook?.sourceImages ?? []),
    [notebook],
  );
  /** v1.4：标记范围待确认的题组（全局信息横幅 + 确认弹窗） */
  const pendingScope = useMemo(() => collectPendingScope(notebook), [notebook]);
  const pendingScreenshots = useMemo(
    () => (notebook ? collectScreenshotConsults(notebook.questions) : []),
    [notebook],
  );
  const lowRiskScreenshots = useMemo(
    () => (notebook ? collectLowRiskScreenshots(notebook.questions) : []),
    [notebook],
  );

  /**
   * 导出完成后的统一 warning 提示：不阻断导出，只提醒需要留意的地方。
   * `includeSkippedUncategorized` 仅用于 v1.7 新文档；非数学笔记的旧导出路径保持行为不变。
   * `skipScreenshotWarnings` 用于自主练习试卷（v1.7.2）：试卷不展示截图状态、也不使用截图字段，
   * 不应出现与试卷无关的「截图待核对」告警（真实微积分 PENDING_REVIEW=0，demo 数据会触发）。
   */
  const notifyExportWarnings = (
    result: ExportResult,
    questions: QuestionItem[],
    includeSkippedUncategorized = false,
    skipScreenshotWarnings = false,
  ) => {
    const warnings: string[] = [];
    // v1.7：题型无法确定的题目不会静默丢弃，明确提示数量。
    if (includeSkippedUncategorized && (result.skippedUncategorized ?? 0) > 0) {
      warnings.push(
        `有 ${result.skippedUncategorized} 道题因题型无法确定，未收入本次文档；可稍后人工确认题型再生成`,
      );
    }
    const math = result.math;
    if (math && math.degraded > 0) {
      warnings.push(
        `有 ${math.degraded} 个公式转换异常，已记录到 math-check.json，可在输出目录查看`,
      );
    }
    let shots: ScreenshotStatusCounts | null = null;
    if (skipScreenshotWarnings) {
      // 试卷不展示/不使用截图状态：不统计、不提示（K7）
    } else if (result.screenshots) {
      shots = {
        total: result.screenshots.total,
        matched: result.screenshots.matched,
        recovered: result.screenshots.recovered,
        pageFallback: result.screenshots.pageFallback,
        pendingReview: result.screenshots.pendingReview,
        notFound: result.screenshots.notFound,
        unknown: 0,
        issues:
          result.screenshots.pageFallback +
          result.screenshots.pendingReview +
          result.screenshots.notFound,
      };
    } else if (questions.length) {
      // 主进程旧版本没有返回截图摘要时，用当前 notebook 状态兜底统计
      shots = screenshotStatusCounts(questions);
    }
    if (shots && shots.issues > 0) {
      const parts: string[] = [];
      if (shots.pageFallback) parts.push(`整页兜底 ${shots.pageFallback} 道`);
      if (shots.pendingReview) parts.push(`待核对 ${shots.pendingReview} 道`);
      if (shots.notFound) parts.push(`未找到 ${shots.notFound} 道`);
      warnings.push(`截图：${parts.join('、')}，请留意`);
    }
    if (warnings.length) {
      toast('info', '导出完成，请留意以下内容', warnings.join('\n'), undefined, {
        warning: true,
      });
    }
  };

  /** 非数学笔记：保持原有「导出 Word」直连行为（v1.6.3 兼容）。 */
  const exportWord = async () => {
    if (!notebook || busy) return;
    setBusy('export');
    const localTaskId = beginLocalTask('export', notebook.id, 0, '正在生成 Word 文档…');
    try {
      await flushSave();
      const result = await window.atlas.exporter.word(notebook.id, localTaskId);
      const math = result.math;
      toast(
        'success',
        'Word 笔记已导出',
        `${result.filename}${math ? ` · 公式 ${math.formulas} 个` : ''}`,
        {
          label: '在文件夹中显示',
          onClick: () => void window.atlas.app.showItemInFolder(result.path),
        },
      );
      notifyExportWarnings(result, notebook.questions);
    } catch (error) {
      void dismissTask(localTaskId);
      toast('error', '导出 Word 失败', cleanError(error));
    } finally {
      setBusy(null);
    }
  };

  /**
   * v1.7：数学笔记「生成报告 / 试卷模式」入口。
   * 没有题目时给出明确提示，不打开空弹窗；识别/重解/生成互斥。
   */
  const openReportDialog = (mode: ReportDialogMode) => {
    if (!notebook || busy || jobRunning) return;
    if (!notebook.questions.length) {
      toast(
        'info',
        mode === 'paper' ? '还没有可组成试卷的题目' : '还没有可生成报告的题目',
        '先在「原图」页放入照片并完成识别，题目整理完成后即可生成。',
      );
      return;
    }
    setReportOpen(mode);
  };

  /**
   * v1.7：生成递进报告 / 题型分类报告 / 自主练习试卷。
   * 沿用任务中心 `export` 任务卡；失败时向上抛出，由 ReportDialog 内联展示并保留选择。
   */
  const exportReport = async (request: ReportGenerateRequest) => {
    if (!notebook) throw new Error('笔记还没有加载完成');
    if (busy) throw new Error('正在执行其他任务，请稍候再试');
    const isPaper = request.mode === 'paper';
    const isClassified = request.mode === 'classified';
    const taskMessage = isPaper
      ? '正在生成自主练习试卷…'
      : isClassified
        ? '正在生成题型分类报告…'
        : '正在生成递进报告…';
    setBusy('report');
    const localTaskId = beginLocalTask('export', notebook.id, 0, taskMessage);
    try {
      await flushSave();
      const result = isPaper
        ? await window.atlas.exporter.paper(notebook.id, localTaskId, {
            categories: request.categories ?? [],
            categoryOverrides: request.categoryOverrides,
          })
        : await window.atlas.exporter.word(notebook.id, localTaskId, {
            mode: isClassified ? 'classified' : 'progressive',
            categories: request.categories,
            categoryOverrides: request.categoryOverrides,
          });

      // 成功：先关闭弹窗，再提示结果。
      setReportOpen(null);
      const title = isPaper
        ? '自主练习试卷已生成'
        : isClassified
          ? '题型分类报告已生成'
          : '递进报告已生成';
      const categories = result.categories?.length ? result.categories : request.categories ?? [];
      // 递进报告不按题型组织，toast 不显示题型文案（保持 v1.6.3 的导出反馈语义）。
      const categoryText =
        request.mode !== 'progressive' && categories.length
          ? ` · ${describeCategories(categories)}`
          : '';
      const count = result.questions ?? notebook.questions.length;
      toast('success', title, `${result.filename} · ${count} 道题${categoryText}`, {
        label: '在文件夹中显示',
        onClick: () => void window.atlas.app.showItemInFolder(result.path),
      });
      notifyExportWarnings(result, notebook.questions, true, isPaper);

      // 主进程会把人工确认的题型写回 notebook.json；刷新本地副本，
      // 下次打开弹窗时这些题组不再重复询问。刷新失败不影响本次导出结果。
      try {
        const updated = await window.atlas.notebooks.get(notebook.id);
        adoptNotebook(updated);
      } catch {
        /* 忽略：导出已完成 */
      }
    } catch (error) {
      void dismissTask(localTaskId);
      toast('error', isPaper ? '生成自主练习试卷失败' : '生成报告失败', cleanError(error));
      throw error;
    } finally {
      setBusy(null);
    }
  };

  /* ---------------- v1.4：图片方向 / 单题重截 / 调试报告 ---------------- */

  const actionFor = (imageId: string): ImageAction | null =>
    imageAction && imageAction.imageId === imageId ? imageAction : null;

  const rotateImage = async (image: SourceImage, delta: 90 | 180 | 270) => {
    if (!notebook || imageAction) return;
    setImageAction({ imageId: image.id, kind: 'rotate', delta });
    try {
      await flushSave();
      const updated = await window.atlas.images.rotate(notebook.id, image.id, delta);
      adoptNotebook(updated);
      toast('success', `已旋转 ${delta}°`, '原图保留，标准图与题目坐标、截图已同步旋转');
    } catch (error) {
      toast('error', '旋转图片失败', cleanError(error));
    } finally {
      setImageAction(null);
    }
  };

  const autoOrientImage = async (image: SourceImage) => {
    if (!notebook || imageAction) return;
    setImageAction({ imageId: image.id, kind: 'auto' });
    try {
      await flushSave();
      const updated = await window.atlas.images.autoOrient(notebook.id, image.id);
      adoptNotebook(updated);
      const next = updated.sourceImages.find((row) => row.id === image.id);
      const record = next?.orientation;
      if (record?.decision === 'confirm') {
        toast('info', '方向仍无法确定', '已保留原图方向，请用旋转按钮手动确认');
      } else if (record?.decision === 'preview') {
        toast('info', '已自动转正，请确认', '如果方向不对，可以再用手动旋转修正');
      } else {
        toast(
          'success',
          '已重新判断图片方向',
          record ? `当前旋转 ${record.appliedRotation}° · 来源 ${record.method}` : undefined,
        );
      }
    } catch (error) {
      toast('error', '重新判断图片方向失败', cleanError(error));
    } finally {
      setImageAction(null);
    }
  };

  const openImageDebug = async (image: SourceImage) => {
    if (!notebook || imageAction) return;
    setImageAction({ imageId: image.id, kind: 'debug' });
    try {
      const result = await window.atlas.validation.rebuildDebug(notebook.id, image.id);
      if (result?.previewRel) {
        await window.atlas.app.openPath(result.previewRel);
        toast('success', '已打开题目定位校验图', '包含题目边界、截图状态与恢复前后对比');
      } else if (result?.reportRel) {
        await window.atlas.app.showItemInFolder(result.reportRel);
        toast('success', '已生成本次校验报告', result.reportRel);
      } else if (result?.directoryRel) {
        await window.atlas.app.openPath(result.directoryRel);
        toast('success', '已打开校验报告目录', result.directoryRel);
      } else {
        throw new Error('主进程没有返回调试报告路径');
      }
    } catch (error) {
      toast('error', '无法打开题目定位校验图', cleanError(error));
    } finally {
      setImageAction(null);
    }
  };

  const recropQuestion = async (question: QuestionItem) => {
    if (!notebook || recropId) return;
    setRecropId(question.id);
    try {
      await flushSave();
      const updated = await window.atlas.questions.recrop(notebook.id, question.id);
      adoptNotebook(updated);
      const next = updated.questions.find((row) => row.id === question.id);
      const status = next ? screenshotStatusOf(next) : null;
      const label = status ? SCREENSHOT_STATUS_META[status].label : '未知';
      if (status === 'NOT_FOUND') {
        toast('info', '已重新恢复截图，但仍未找到', '可在「原图」页查看题目定位校验图，确认来源区域', undefined, {
          warning: true,
        });
      } else if (status === 'PAGE_FALLBACK' || status === 'PENDING_REVIEW') {
        toast('info', `已重新获取原题截图 · ${label}`, '恢复结果仍不确定，请核对后再使用', undefined, {
          warning: true,
        });
      } else {
        toast('success', '已重新获取原题截图', `当前状态：${label}`);
      }
    } catch (error) {
      toast('error', '重新获取原题截图失败', cleanError(error));
    } finally {
      setRecropId(null);
    }
  };

  /** v1.6.3：点击“重新解题”先打开无框选原图，保存框选后再整页解题。 */
  const openCropSolve = (question: QuestionItem) => {
    const imageId = question.trace?.sourceImageId ?? question.sourceImageId;
    if (!imageId) {
      toast('info', '这道题没有来源原图', '无法重新框选；请先恢复来源图片');
      return;
    }
    pendingPageSolve.current = { imageId };
    setScreenshotEditQuestion(question);
  };

  /** v1.6.3：重新框选保存后，解这一页全部题目。 */
  const solvePageAfterCrop = async (updated: Notebook, imageId: string) => {
    setPageSolving(true);
    try {
      const solved = await window.atlas.questions.solvePage(updated.id, imageId);
      adoptNotebook(solved);
      toast('success', '这一页已重新解题', '框选截图已保留，本页题目的答案、步骤、知识点与公式已更新');
    } catch (error) {
      toast('error', '整页重新解题失败', cleanError(error));
    } finally {
      setPageSolving(false);
    }
  };

  const solvePageForQuestion = (question: QuestionItem) => {
    if (!notebook || pageSolving) return;
    const imageId = question.trace?.sourceImageId ?? question.sourceImageId;
    if (!imageId) {
      toast('info', '这道题没有来源图片', '无法按页重新解题');
      return;
    }
    if (!settings?.hasApiKey) {
      toast('info', '需要先连接大模型', '在设置中填入 API Key 后即可重新解题');
      navigate({ name: 'settings' });
      return;
    }
    setPageSolveReady(null);
    void solvePageAfterCrop(notebook, imageId);
  };

  const scopeResolved = (updated: Notebook, summary: ScopeResolvedSummary) => {
    adoptNotebook(updated);
    setScopeOpen(false);
    toast('success', summary.title, summary.detail);
  };

  const analyze = async () => {
    if (!notebook || busy) return;
    if (!settings?.hasApiKey) {
      toast('info', '需要先连接大模型', '在设置中填入 API Key 后即可开始识别');
      navigate({ name: 'settings' });
      return;
    }
    setBusy('analyze');
    scrollWorkspaceTop();
    // v1.5：先本地登记任务，点击的同一个 tick 就能显示加载动画；
    // 主进程会复用这个 ID 广播真实状态，不再依赖“第一个事件到达”。
    const localTaskId = beginLocalTask(
      'analyze',
      notebook.id,
      pendingImages.length,
      `正在准备识别 ${pendingImages.length} 张照片…`,
    );
    try {
      await flushSave();
      // 沿用已保存的「只生成题目与解析」设置（旧数据没有该字段时按生成笔记处理）
      await window.atlas.jobs.analyze(notebook.id, {
        generateMindmap: false,
        includeNotes: notebook.includeNotes !== false,
        clientTaskId: localTaskId,
      });
      toast('info', '已开始识别', '可以留在本页看进度，也可以切到别的笔记');
    } catch (error) {
      // 任务根本没有创建成功（例如 Key 失效/校验失败）：移除乐观任务，保留可读 toast。
      void dismissTask(localTaskId);
      toast('error', '无法开始识别', cleanError(error));
    } finally {
      setBusy(null);
    }
  };

  /** v1.5.3：把已人工修正框选的图片合并成一个任务一次性重新识别。 */
  const analyzeBatch = async () => {
    if (!notebook || busy) return;
    const imageIds = batchImages.map((image) => image.id);
    if (!imageIds.length) {
      toast('info', '没有待批量识别的图片', '先在原图页框选一张或多张图片，再回来批量识别。');
      return;
    }
    if (!settings?.hasApiKey) {
      toast('info', '需要先连接大模型', '在设置中填入 API Key 后即可批量识别');
      navigate({ name: 'settings' });
      return;
    }
    setBusy('analyze-batch');
    scrollWorkspaceTop();
    const localTaskId = beginLocalTask(
      'analyze-images',
      notebook.id,
      imageIds.length,
      `正在准备批量重新识别 ${imageIds.length} 张已修正框选的图片…`,
    );
    try {
      await flushSave();
      await window.atlas.jobs.analyzeImages(notebook.id, imageIds, localTaskId);
      toast(
        'info',
        `已开始批量重新识别 ${imageIds.length} 张`,
        '只处理这些已修正框选的图片；其他页面和人工截图不受影响。',
      );
    } catch (error) {
      void dismissTask(localTaskId);
      toast('error', '无法开始批量识别', cleanError(error));
    } finally {
      setBusy(null);
    }
  };

  /** v1.5.3：一次性确认低风险截图，减少逐题人工点开。 */
  const confirmLowRiskScreenshots = async () => {
    if (!notebook || busy) return;
    setBusy('confirm-low-risk');
    try {
      await flushSave();
      const result = await window.atlas.questions.confirmLowRiskScreenshots(notebook.id);
      adoptNotebook(result.notebook);
      toast(
        'success',
        `已确认 ${result.confirmed} 道低风险截图`,
        '这些截图题号与题干均命中，只是边缘或读回提示可能截断；已统一标记为可用，仍可逐题重新框选。',
      );
    } catch (error) {
      toast('error', '批量确认失败', cleanError(error));
    } finally {
      setBusy(null);
    }
  };

  const cancelJob = async () => {
    if (!runningJobId) return;
    try {
      await window.atlas.jobs.cancel(runningJobId);
      toast('info', '已请求取消', '当前图片处理完后停止');
    } catch (error) {
      toast('error', '取消失败', cleanError(error));
    }
  };

  const openRegenerate = () => {
    if (!notebook || busy || jobRunning) return;
    if (!settings?.hasApiKey) {
      toast('info', '需要先连接大模型', '在设置中填入 API Key 后即可重新生成');
      navigate({ name: 'settings' });
      return;
    }
    setRegenerateOpen(true);
  };

  /**
   * 重新生成前先把弹窗里的选项落盘：主进程会读取 notebook 上的
   * analysisNote / recognizeHandwriting / includeNotes 参与识别，
   * 同时也让下一次重新生成默认沿用这些设置。
   */
  const confirmRegenerate = async (options: RegenerateOptions) => {
    setBusy('regenerate');
    let localTaskId: string | null = null;
    try {
      const current = latest.current;
      if (!current) throw new Error('笔记还没有加载完成');
      localTaskId = beginLocalTask(
        'regenerate',
        current.id,
        current.sourceImages.length,
        '正在准备重新生成…',
      );
      const saved = await window.atlas.notebooks.update({
        ...current,
        analysisNote: options.analysisNote,
        recognizeHandwriting: options.recognizeHandwriting,
        includeNotes: options.includeNotes,
      });
      latest.current = saved;
      setNotebook(saved);
      // 这次 update 已经把 latest 上的内容一起保存了，清掉待触发的自动保存
      savedRevision.current = revision.current;
      if (saveTimer.current) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      setSaveState('idle');
      void refreshLibrary();
      await window.atlas.jobs.regenerate(saved.id, {
        generateMindmap: options.generateMindmap,
        includeNotes: options.includeNotes,
        clientTaskId: localTaskId,
      });
      setRegenerateOpen(false);
      toast('info', '已开始重新生成', '可以留在本页看进度');
    } catch (error) {
      if (localTaskId) void dismissTask(localTaskId);
      toast('error', '重新生成失败', cleanError(error));
      throw error;
    } finally {
      setBusy(null);
    }
  };

  const generateMindmap = async () => {
    if (!notebook || mindmapBusy) return;
    if (!settings?.hasApiKey) {
      toast('info', '需要先连接大模型');
      navigate({ name: 'settings' });
      return;
    }
    setMindmapBusy(true);
    const localTaskId = beginLocalTask('mindmap', notebook.id, 0, '正在把笔记整理成思维导图…');
    try {
      await flushSave();
      const updated = await window.atlas.mindmap.generate(notebook.id, localTaskId);
      adoptNotebook(updated);
      setNotebook(updated);
      latest.current = updated;
      toast('success', '思维导图已生成', '可以缩放、折叠节点，并导出 PNG / SVG');
    } catch (error) {
      void dismissTask(localTaskId);
      toast('error', '生成思维导图失败', cleanError(error));
    } finally {
      setMindmapBusy(false);
    }
  };

  const addImages = async () => {
    if (!notebook) return;
    try {
      const paths = await window.atlas.app.pickImages();
      if (!paths.length) return;
      setBusy('images');
      const result = await window.atlas.images.add(notebook.id, paths);
      setNotebook(result.notebook);
      latest.current = result.notebook;
      if (result.errors.length) toast('info', `有 ${result.errors.length} 张图片未导入`, result.errors[0]);
      void refreshLibrary();
    } catch (error) {
      toast('error', '添加图片失败', cleanError(error));
    } finally {
      setBusy(null);
    }
  };

  const removeImage = async (image: SourceImage) => {
    if (!notebook) return;
    const accepted = await confirm({
      title: '移除这张照片？',
      message: '这张照片产生的题目与画书摘录也会一起移除。',
      confirmLabel: '移除',
      danger: true,
    });
    if (!accepted) return;
    try {
      const updated = await window.atlas.images.remove(notebook.id, image.id);
      setNotebook(updated);
      latest.current = updated;
      void refreshLibrary();
    } catch (error) {
      toast('error', '移除失败', cleanError(error));
    }
  };

  const updatePage = async (image: SourceImage, page: number | null) => {
    if (!notebook) return;
    setNotebook((prev) =>
      prev
        ? {
            ...prev,
            sourceImages: prev.sourceImages.map((row) => (row.id === image.id ? { ...row, page } : row)),
          }
        : prev,
    );
    try {
      const updated = await window.atlas.images.setPage(notebook.id, image.id, page);
      latest.current = updated;
    } catch {
      /* ignore */
    }
  };

  const removeNotebook = async () => {
    if (!notebook) return;
    setMenuOpen(false);
    const accepted = await confirm({
      title: `删除「${notebook.name}」？`,
      message: '会移除这本笔记、原图与生成的摘录，且无法恢复。',
      confirmLabel: '删除',
      danger: true,
    });
    if (!accepted) return;
    try {
      await window.atlas.notebooks.remove(notebook.id);
      await refreshLibrary();
      toast('success', '已删除笔记');
      navigate({ name: 'library' });
    } catch (error) {
      toast('error', '删除失败', cleanError(error));
    }
  };

  const commitRename = async () => {
    setRenaming(false);
    if (!notebook) return;
    const name = renameDraft.trim();
    if (!name || name === notebook.name) {
      setRenameDraft(notebook.name);
      return;
    }
    mutate((draft) => ({ ...draft, name }));
    void flushSave();
  };

  const statsCards = stats
    ? [
        { label: '照片', value: stats.images, icon: ImageIcon },
        { label: '页数', value: stats.pages, icon: FileText },
        { label: '题目', value: stats.questions, icon: Brain },
        { label: '画书', value: stats.highlights, icon: Highlighter },
        ...(pendingImages.length ? [{ label: '待识别', value: pendingImages.length, icon: Sparkles }] : []),
        ...(notebook.kind === 'english' && (stats.missingAnswers ?? 0) > 0
          ? [{ label: '缺答案', value: stats.missingAnswers ?? 0, icon: CircleAlert }]
          : []),
      ]
    : [];

  if (loading) {
    return (
      <div className="loading-block" style={{ height: '80vh' }}>
        <LoaderCircle className="spinner" />
        正在展开笔记…
      </div>
    );
  }

  if (!notebook || !meta) {
    return (
      <div className="page">
        <button className="btn btn--ghost" onClick={() => navigate({ name: 'library' })}>
          <ArrowLeft />
          返回笔记库
        </button>
        <div className="empty-state" style={{ marginTop: 20 }}>
          <h3>找不到这本笔记</h3>
          <p>它可能已经被删除。回到笔记库看看其他内容吧。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="page notebook-page">
      <div className="notebook-topbar">
        <button className="btn btn--ghost btn--sm" onClick={() => navigate({ name: 'library' })}>
          <ArrowLeft />
          笔记库
        </button>
        <div className="notebook-topbar__right">
          {saveState !== 'idle' && (
            <span className={`save-chip${saveState === 'saving' ? ' is-saving' : ''}`}>
              {saveState === 'saving' ? <LoaderCircle className="spinner" /> : <CircleCheck />}
              {saveState === 'saving' ? '保存中' : '已保存'}
            </span>
          )}
          <button
            className={`btn btn--sm${editing ? ' btn--soft' : ''}`}
            onClick={() => setEditing((value) => !value)}
          >
            <Pencil />
            {editing ? '退出编辑' : '编辑'}
          </button>
        </div>
      </div>

      {notebookTask && (
        <TaskProgressCard
          className="is-sticky"
          task={notebookTask}
          onCancel={() => void cancelJob()}
          onDismiss={(task) => void dismissTask(task.jobId)}
          onOpenNotebook={() => scrollWorkspaceTop()}
        />
      )}

      <header className="notebook-hero card">
        <div
          className="notebook-hero__cover"
          style={{ background: `linear-gradient(140deg, ${meta.gradient[0]}, ${meta.gradient[1]})` }}
        >
          <span>{meta.short}</span>
          <div className="notebook-hero__cover-grid" />
        </div>
        <div className="notebook-hero__main">
          <div className="eyebrow">
            {KIND_LABEL[notebook.kind]} · {subjectLabel(notebook.subject, notebook.customSubject)} · 更新于{' '}
            {relativeTime(notebook.updatedAt)}
          </div>
          {renaming ? (
            <input
              className="notebook-title-input"
              autoFocus
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') (event.currentTarget as HTMLInputElement).blur();
                if (event.key === 'Escape') {
                  setRenaming(false);
                  setRenameDraft(notebook.name);
                }
              }}
            />
          ) : (
            <h1
              className="notebook-title"
              title="点击重命名"
              onClick={() => {
                setRenameDraft(notebook.name);
                setRenaming(true);
              }}
            >
              {notebook.name}
            </h1>
          )}
          <div className="notebook-chips">
            {notebook.bookName && (
              <span className="chip">
                <FileText />
                {notebook.bookName}
              </span>
            )}
            {notebook.startPage && <span className="chip chip--accent">起始 P.{notebook.startPage}</span>}
            {notebook.questionHint && <span className="chip">提示：{notebook.questionHint}</span>}
            <span className="chip">{notebook.sourceImages.length} 张照片</span>
          </div>
        </div>
        <div className="notebook-hero__actions">
          {pendingImages.length > 0 && (
            <button className="btn btn--primary" onClick={() => void analyze()} disabled={Boolean(busy) || Boolean(jobRunning)}>
              {busy === 'analyze' ? <LoaderCircle className="spinner" /> : <WandSparkles />}
              {notebook.stats.questions || notebook.stats.sections ? `继续识别 ${pendingImages.length} 张` : '开始识别'}
            </button>
          )}
          {notebook.subject === 'math' ? (
            <>
              <button
                className="btn"
                onClick={() => openReportDialog('report')}
                disabled={Boolean(busy) || Boolean(jobRunning)}
                title="生成递进报告或题型分类报告"
              >
                {busy === 'report' && reportOpen === 'report' ? (
                  <LoaderCircle className="spinner" />
                ) : (
                  <FileText />
                )}
                生成报告
              </button>
              <button
                className="btn btn--soft"
                onClick={() => openReportDialog('paper')}
                disabled={Boolean(busy) || Boolean(jobRunning)}
                title="生成只含题目、不含答案与解析的自主练习试卷"
              >
                {busy === 'report' && reportOpen === 'paper' ? (
                  <LoaderCircle className="spinner" />
                ) : (
                  <ListChecks />
                )}
                试卷模式
              </button>
            </>
          ) : (
            <button className="btn" onClick={() => void exportWord()} disabled={Boolean(busy)}>
              {busy === 'export' ? <LoaderCircle className="spinner" /> : <Download />}
              导出 Word
            </button>
          )}
          <button className="btn btn--soft" onClick={openRegenerate} disabled={Boolean(busy) || Boolean(jobRunning) || !notebook.sourceImages.length}>
            {busy === 'regenerate' ? <LoaderCircle className="spinner" /> : <RefreshCw />}
            重新生成
          </button>
          <div className="popover-wrap">
            <button className="icon-btn" onClick={() => setMenuOpen((value) => !value)} aria-label="更多操作">
              <Ellipsis />
            </button>
            {menuOpen && (
              <>
                <div className="popover-backdrop" onClick={() => setMenuOpen(false)} />
                <div className="popover">
                  <button onClick={() => { setInfoOpen(true); setMenuOpen(false); }}>
                    <Settings2 />
                    笔记信息
                  </button>
                  <button onClick={() => { setMenuOpen(false); void window.atlas.app.openDataRoot(); }}>
                    <FileText />
                    打开数据文件夹
                  </button>
                  <div className="popover__divider" />
                  <button className="is-danger" onClick={() => void removeNotebook()}>
                    <Trash2 />
                    删除笔记
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      <div className="notebook-stats">
        {statsCards.map((stat) => (
          <div className="notebook-stat" key={stat.label}>
            <stat.icon />
            <strong>{stat.value}</strong>
            <span>{stat.label}</span>
          </div>
        ))}
        <div className="notebook-stat notebook-stat--wide">
          <span className={`status-dot is-${notebook.status}`} />
          <strong>{notebook.stats.tokens > 0 ? notebook.stats.tokens.toLocaleString() : '—'}</strong>
          <span>tokens 用量</span>
        </div>
      </div>

      {!notebookTask && jobRunning && (
        <div className="job-banner card">
          <LoaderCircle className="spinner" style={{ color: 'var(--accent)' }} />
          <div className="grow">
            <div className="job-banner__title">正在识别 {jobRunning.done} / {jobRunning.total} 张照片</div>
            <div className="progress-bar" style={{ marginTop: 8 }}>
              <div
                className="progress-bar__fill"
                style={{ width: `${jobRunning.total ? Math.round((jobRunning.done / jobRunning.total) * 100) : 5}%` }}
              />
            </div>
          </div>
          <button className="btn btn--sm btn--ghost" onClick={() => void cancelJob()}>
            取消
          </button>
        </div>
      )}

      {notebook.lastError && (notebook.status === 'partial' || notebook.status === 'error') && (
        <div className="error-banner">
          <CircleAlert />
          <div className="grow">
            <strong>部分图片没有处理成功</strong>
            <span>{notebook.lastError}</span>
          </div>
          {pendingImages.length > 0 && (
            <button className="btn btn--sm btn--soft" onClick={() => void analyze()}>
              重试
            </button>
          )}
        </div>
      )}

      {pendingScope.length > 0 && (
        <div className="v14-banner v14-banner--info">
          <ListChecks />
          <div className="grow">
            <strong>有 {pendingScope.length} 组题目的标记范围不确定，请确认要处理哪些小题</strong>
            <span>
              系统不会自动扩大范围：可以勾选小题，也可以打开原图手动框选后只重新识别这一张；未选/未框的保持不处理。
              {(notebook.scope?.unmatchedMarkCount ?? 0) > 0
                ? ` 另有 ${notebook.scope?.unmatchedMarkCount} 个视觉标记无法确定对应题目，已忽略且不会扩大处理范围；必要时可人工框选确认。`
                : ''}
            </span>
          </div>
          <button className="btn btn--sm btn--soft" onClick={() => setScopeOpen(true)}>
            选择小题
          </button>
        </div>
      )}

      {pendingScreenshots.length > 0 && (
        <div className="v14-banner v14-banner--info">
          <Crop />
          <div className="grow">
            <strong>有 {pendingScreenshots.length} 道题的原题截图需要人工确认</strong>
            <span>
              自动截图没有达到可信标准（整页兜底 / 待核对 / 未找到），系统没有把它们当成精准截图。
              可以确认截图、重新框选或暂时跳过；其他已完成题目不受影响。
            </span>
          </div>
          {lowRiskScreenshots.length > 0 && (
            <button
              className="btn btn--sm btn--primary"
              onClick={() => void confirmLowRiskScreenshots()}
              disabled={Boolean(busy) || Boolean(jobRunning)}
              title="这些截图题号与题干都命中，只是边缘墨迹/读回提示可能截断；可一次性确认，之后仍可逐题重框"
            >
              {busy === 'confirm-low-risk' ? <LoaderCircle className="spinner" /> : <CircleCheck />}
              确认 {lowRiskScreenshots.length} 道低风险
            </button>
          )}
          <button className="btn btn--sm btn--soft" onClick={() => setScreenshotConfirmOpen(true)}>
            处理截图
          </button>
        </div>
      )}

      {editing && (
        <div className="edit-banner">
          <Pencil />
          <span>编辑模式：直接点击文字修改，失焦后自动保存。谨慎删除内容。</span>
          <button className="btn btn--sm" onClick={() => setEditing(false)}>
            完成
          </button>
        </div>
      )}

      <div className="content-tabs-row">
        <Segmented<Tab>
          value={tab}
          onChange={setTab}
          options={[
            { value: 'notes', label: <>笔记 <span className="tab-count">{notebook.sections.length}</span></> },
            { value: 'questions', label: <>题目 <span className="tab-count">{notebook.questions.length}</span></> },
            { value: 'highlights', label: <>画书 <span className="tab-count">{notebook.highlights.length}</span></> },
            {
              value: 'images',
              label: (
                <>
                  原图 <span className="tab-count">{notebook.sourceImages.length}</span>
                  {activeImageIds.size > 0 && (
                    <span title="正在识别图片" className="tab-mini-spinner-wrap">
                      <LoaderCircle className="spinner tab-mini-spinner" />
                    </span>
                  )}
                </>
              ),
            },
            { value: 'mindmap', label: <>思维导图</> },
          ]}
        />
        {tab === 'images' && (
          <div className="row gap-8">
            <button className="btn btn--sm" onClick={() => void addImages()} disabled={busy === 'images'}>
              {busy === 'images' ? <LoaderCircle className="spinner" /> : <Plus />}
              添加照片
            </button>
          </div>
        )}
      </div>

      <div className="tab-pane" key={tab}>
        {tab === 'notes' && (
          notebook.sections.length ? (
            <NoteSections
              sections={notebook.sections}
              editing={editing}
              onChange={(section) =>
                mutate((draft) => ({
                  ...draft,
                  sections: draft.sections.map((row) => (row.id === section.id ? section : row)),
                }))
              }
              onDeleteSection={(sectionId) =>
                mutate((draft) => ({ ...draft, sections: draft.sections.filter((row) => row.id !== sectionId) }))
              }
            />
          ) : (
            <ContentEmpty
              icon={FileText}
              title="还没有整理出的笔记"
              description={
                notebook.sourceImages.length
                  ? '点击「开始识别」，ATLAS 会把书页和手写内容整理成结构化笔记，并单独提取画书部分。'
                  : '先在「原图」里放入照片，再开始识别。'
              }
              action={
                notebook.sourceImages.length ? (
                  <button className="btn btn--primary" onClick={() => void analyze()} disabled={Boolean(jobRunning)}>
                    {busy === 'analyze' || (taskActive && notebookTask?.taskType === 'analyze') ? (
                      <LoaderCircle className="spinner" />
                    ) : (
                      <WandSparkles />
                    )}
                    {taskActive && notebookTask?.taskType === 'analyze' ? '正在识别…' : '开始识别'}
                  </button>
                ) : (
                  <button className="btn btn--primary" onClick={() => void addImages()}>
                    <Plus />
                    放入照片
                  </button>
                )
              }
            />
          )
        )}

        {tab === 'questions' && (
          notebook.questions.length ? (
            <div className="question-list">
              {pageSolveReady && (
                <div className="page-solve-banner">
                  <Sparkles />
                  <span>
                    第 {pageSolveReady.page ?? '当前'} 页框选已保存，是否用新框选重新生成这一页答案？
                  </span>
                  <button
                    className="btn btn--sm btn--primary"
                    onClick={() => {
                      const target = pageSolveReady;
                      setPageSolveReady(null);
                      void solvePageAfterCrop(notebook, target.imageId);
                    }}
                    disabled={pageSolving}
                  >
                    {pageSolving ? '正在解这一页…' : '重新解这一页'}
                  </button>
                  <button className="icon-btn" onClick={() => setPageSolveReady(null)} aria-label="关闭提示">
                    <X />
                  </button>
                </div>
              )}
              <div className="question-list__head">
                <span>共 {notebook.questions.length} 道题 · 按页码排序</span>
                <span className="muted tiny">
                  {pageSolving ? '正在按新框选重新解这一页…' : '每题包含原题、步骤说明、知识点与公式'}
                </span>
              </div>
              {notebook.kind === 'english' && (stats?.missingAnswers ?? 0) > 0 && (
                <div className="crop-warning" style={{ marginBottom: 12 }}>
                  <CircleAlert />
                  <span>
                    有 {stats?.missingAnswers} 道听力题页面没有写答案，已标记为缺答案；音频不在图片中，系统不会编造答案。
                  </span>
                </div>
              )}
              {notebook.questions.slice(0, visibleQuestions).map((question, index) => (
                <QuestionCard
                  key={question.id}
                  question={question}
                  index={index}
                  editing={editing}
                  onChange={(next) =>
                    mutate((draft) => ({
                      ...draft,
                      questions: draft.questions.map((row) => (row.id === next.id ? next : row)),
                    }))
                  }
                  onDelete={() =>
                    mutate((draft) => ({
                      ...draft,
                      questions: draft.questions.filter((row) => row.id !== question.id),
                    }))
                  }
                  onPreviewImage={(src) =>
                    openImage({ src, title: '题目截图', caption: notebook.name })
                  }
                  onRecrop={(question) => void recropQuestion(question)}
                  recropping={recropId === question.id}
                  onSolve={openCropSolve}
                  onSolvePage={(question) => solvePageForQuestion(question)}
                  pageSolving={pageSolving}
                  onEditScreenshot={(question) => {
                    pendingPageSolve.current = null;
                    setScreenshotEditQuestion(question);
                  }}
                  busy={taskActive}
                  busyHint={busyText}
                />
              ))}
              {notebook.questions.length > visibleQuestions && (
                <div className="list-more">
                  <button
                    className="btn btn--soft btn--sm"
                    onClick={() => setVisibleQuestions((value) => value + LIMITS.listInitialRows)}
                  >
                    显示更多题目（还剩 {notebook.questions.length - visibleQuestions} 道）
                  </button>
                </div>
              )}
            </div>
          ) : (
            <ContentEmpty
              icon={Brain}
              title="还没有题目解析"
              description="理科题会先写原题，再给分步解析、步骤说明，以及和这道题强相关的知识点与公式。英语题会保留原图并给出答案和出处。"
              action={
                notebook.sourceImages.length ? (
                  <button className="btn btn--primary" onClick={() => void analyze()} disabled={Boolean(jobRunning)}>
                    {busy === 'analyze' || (taskActive && notebookTask?.taskType === 'analyze') ? (
                      <LoaderCircle className="spinner" />
                    ) : (
                      <WandSparkles />
                    )}
                    {taskActive && notebookTask?.taskType === 'analyze' ? '正在识别…' : '识别题目'}
                  </button>
                ) : undefined
              }
            />
          )
        )}

        {tab === 'highlights' && (
          notebook.highlights.length ? (
            <>
              <div className="question-list__head">
                <span>共 {notebook.highlights.length} 处画书 · 按页码排序</span>
                <span className="muted tiny">每处摘录都附有页码与局部截图</span>
              </div>
              <div className="highlight-grid">
                {notebook.highlights.slice(0, visibleHighlights).map((highlight) => (
                  <HighlightCard
                    key={highlight.id}
                    highlight={highlight}
                    editing={editing}
                    onChange={(next) =>
                      mutate((draft) => ({
                        ...draft,
                        highlights: draft.highlights.map((row) => (row.id === next.id ? next : row)),
                      }))
                    }
                    onDelete={() =>
                      mutate((draft) => ({
                        ...draft,
                        highlights: draft.highlights.filter((row) => row.id !== highlight.id),
                      }))
                    }
                    onPreviewImage={(src) =>
                      openImage({ src, title: '画书截图', caption: notebook.name })
                    }
                  />
                ))}
                {notebook.highlights.length > visibleHighlights && (
                  <div className="list-more" style={{ gridColumn: '1 / -1' }}>
                    <button
                      className="btn btn--soft btn--sm"
                      onClick={() => setVisibleHighlights((value) => value + LIMITS.listInitialRows)}
                    >
                      显示更多画书（还剩 {notebook.highlights.length - visibleHighlights} 处）
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <ContentEmpty
              icon={Highlighter}
              title="还没有画书摘录"
              description="荧光笔、下划线、圈画和页边批注会被单独提取，附上具体页码和局部截图，导出 Word 时集中呈现。"
            />
          )
        )}

        {tab === 'images' && (
          <>
            {batchImages.length > 0 && !taskActive && (
              <div className="v14-banner v14-banner--info batch-rerun-banner">
                <SquareDashed />
                <div className="grow">
                  <strong>{batchImages.length} 张图片的框选已修改，等待批量识别</strong>
                  <span>
                    继续框选其他图片不会触发识别；全部改完后点右侧按钮，一次性重新识别这些图片（其他页面保持不变）。
                  </span>
                </div>
                <button
                  className="btn btn--primary btn--sm"
                  onClick={() => void analyzeBatch()}
                  disabled={Boolean(jobRunning) || Boolean(busy)}
                >
                  {busy === 'analyze-batch' ? <LoaderCircle className="spinner" /> : <WandSparkles />}
                  批量重新识别（{batchImages.length} 张）
                </button>
              </div>
            )}
            {orientationAttention.length > 0 && (
              <div className="v14-banner v14-banner--info">
                <RotateCw />
                <div className="grow">
                  <strong>{orientationAttention.length} 张照片的方向需要确认</strong>
                  <span>
                    系统已自动转正或无法可靠判断方向。点开图片可以看到当前显示的是「标准图（已校正）」还是「原图（未校正）」，
                    并可直接向左/向右旋转、点「方向正确，确认」；方向无误确认后不再提示。
                  </span>
                </div>
              </div>
            )}
            <div className="images-hint">
              <Crop />
              <span>
                点击照片上的「框选」可以在图片上画一个或多个框。出现框之后，识别与解题只处理框内内容；不画框就识别整页。
              </span>
            </div>
            {notebook.sourceImages.length ? (
              <div className="image-gallery">
                {notebook.sourceImages.slice(0, visibleImages).map((image, index) => {
                  const action = actionFor(image.id);
                  return (
                    <ImageThumb
                      key={image.id}
                      image={image}
                      index={index}
                      showOrientation
                      onPage={(page) => void updatePage(image, page)}
                      onRegions={() => setEditorImage(image)}
                      onPreview={() =>
                        openImage({
                          src: image.relPath,
                          originalSrc: image.originalRelPath ?? null,
                          title: image.fileName,
                          caption: `第 ${image.page ?? '?'} 页`,
                          // v1.5.2：方向复核模式——明确标注标准图/原图，支持旋转与确认。
                          review: {
                            meta: orientationMetaOf(image),
                            canRotate: !taskActive,
                            onRotate: async (delta) => {
                              await flushSave();
                              const updated = await window.atlas.images.rotate(
                                notebook.id,
                                image.id,
                                delta,
                              );
                              adoptNotebook(updated);
                              const next =
                                updated.sourceImages.find((row) => row.id === image.id) ?? image;
                              toast(
                                'success',
                                `已旋转 ${
                                  delta === 90 ? '顺时针 90°' : delta === 270 ? '逆时针 90°' : '180°'
                                }`,
                                '标准图与题目坐标、截图已同步；原图仍保留',
                              );
                              return orientationMetaOf(next);
                            },
                            onConfirm: taskActive
                              ? undefined
                              : async ({ manualRotated }) => {
                                  await flushSave();
                                  const updated = await window.atlas.images.confirmOrientation(
                                    notebook.id,
                                    image.id,
                                  );
                                  adoptNotebook(updated);
                                  const next =
                                    updated.sourceImages.find((row) => row.id === image.id) ??
                                    image;
                                  if (manualRotated) {
                                    // v1.5.3：手动纠正角度后，旧识别结果基于错误方向，
                                    // 立即按新角度重新识别这张图片。
                                    const localTaskId = beginLocalTask(
                                      'analyze-image',
                                      notebook.id,
                                      1,
                                      '正在按新角度重新识别这张图片…',
                                    );
                                    try {
                                      await window.atlas.jobs.analyzeImage(
                                        notebook.id,
                                        image.id,
                                        localTaskId,
                                      );
                                      toast(
                                        'success',
                                        '已使用该角度，正在重新识别',
                                        '旧识别结果会按新角度重生成；其他图片不受影响。',
                                      );
                                    } catch (error) {
                                      void dismissTask(localTaskId);
                                      toast(
                                        'error',
                                        '角度已保存，但重新识别未启动',
                                        cleanError(error),
                                      );
                                    }
                                  } else {
                                    toast(
                                      'success',
                                      '已确认方向正常',
                                      '这张图片不会再出现在“方向待确认”提示里',
                                    );
                                  }
                                  return orientationMetaOf(next);
                                },
                            confirmLabel: '方向正确，使用这张',
                          },
                        })
                      }
                      onRemove={() => void removeImage(image)}
                      onRotate={(delta) => void rotateImage(image, delta)}
                      rotating={action?.kind === 'rotate' ? action.delta : null}
                      onAutoOrient={() => void autoOrientImage(image)}
                      orienting={action?.kind === 'auto'}
                      onDebug={() => void openImageDebug(image)}
                      debugging={action?.kind === 'debug'}
                      processingState={
                        activeImageIds.has(image.id)
                          ? waitingForRateLimit
                            ? 'waiting'
                            : 'recognizing'
                          : null
                      }
                    />
                  );
                })}
                {notebook.sourceImages.length > visibleImages && (
                  <div className="list-more" style={{ gridColumn: '1 / -1' }}>
                    <button
                      className="btn btn--soft btn--sm"
                      onClick={() => setVisibleImages((value) => value + 60)}
                    >
                      显示更多照片（还剩 {notebook.sourceImages.length - visibleImages} 张）
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <ContentEmpty
                icon={ImageIcon}
                title="还没有照片"
                description="把教材、试卷、手写笔记的照片放进来，一次可以选很多张。"
                action={
                  <button className="btn btn--primary" onClick={() => void addImages()}>
                    <Plus />
                    放入照片
                  </button>
                }
              />
            )}
          </>
        )}

        {tab === 'mindmap' && (
          <div className="mindmap-panel">
            <div className="mindmap-panel__head">
              <div>
                <div className="section-title">知识脉络</div>
                <p className="section-sub">AI 二次精简化：更短的概念、更少的枝叶，留下真正需要记住的东西。</p>
              </div>
            </div>
            {mindmapBusy && !notebook.mindmap ? (
              <div className="mindmap-loading">
                <div className="mindmap-loading__orb" />
                <strong>正在把笔记压缩成脉络…</strong>
                <span>保留概念、方法与公式，去掉重复的题目细节</span>
              </div>
            ) : (
              <MindMap notebook={notebook} onRegenerate={() => void generateMindmap()} regenerating={mindmapBusy} />
            )}
          </div>
        )}
      </div>

      {editorImage && (
        <RegionEditor
          notebookId={notebook.id}
          image={editorImage}
          onClose={() => setEditorImage(null)}
          onSaved={(updated) => {
            adoptNotebook(updated);
            const queued = imagesPendingBatchReanalysis(updated.sourceImages).length;
            if (queued > 0) {
              toast(
                'success',
                '框选已保存',
                `已加入批量识别队列（共 ${queued} 张）。继续框选其他图片，全部改完后到原图页点「批量重新识别」。`,
              );
            }
          }}
          onUpdated={(updated) => adoptNotebook(updated)}
          onBeforeMutate={flushSave}
        />
      )}
      {infoOpen && (
        <NotebookInfoDialog
          notebook={notebook}
          onClose={() => setInfoOpen(false)}
          onSave={(patch) => {
            mutate((draft) => ({ ...draft, ...patch }));
            setInfoOpen(false);
            void flushSave();
          }}
        />
      )}
      {regenerateOpen && (
        <RegenerateDialog
          notebook={notebook}
          onClose={() => setRegenerateOpen(false)}
          onConfirm={confirmRegenerate}
        />
      )}
      {reportOpen && (
        <ReportDialog
          notebook={notebook}
          initialMode={reportOpen}
          onClose={() => setReportOpen(null)}
          onGenerate={exportReport}
        />
      )}
      {scopeOpen && (
        <ScopeConfirmDialog
          notebook={notebook}
          onClose={() => setScopeOpen(false)}
          onResolved={scopeResolved}
          onViewImage={(group) => setScopeToolGroup(group)}
          beforeResolve={flushSave}
        />
      )}
      {scopeToolGroup && notebook && (
        <ScopeImageTool
          notebook={notebook}
          group={scopeToolGroup}
          onClose={() => setScopeToolGroup(null)}
          onNotebook={adoptNotebook}
          onStarted={() => {
            setScopeToolGroup(null);
            setScopeOpen(false);
          }}
          beforeMutate={flushSave}
        />
      )}
      {screenshotConfirmOpen && notebook && (
        <ScreenshotConfirmDialog
          notebook={notebook}
          onClose={() => setScreenshotConfirmOpen(false)}
          onNotebook={adoptNotebook}
          onEditScreenshot={(question) => setScreenshotEditQuestion(question)}
          beforeMutate={flushSave}
        />
      )}
      {screenshotEditQuestion && notebook && (
        <ScreenshotEditor
          notebook={notebook}
          question={screenshotEditQuestion}
          startBlank={Boolean(pendingPageSolve.current)}
          onClose={() => {
            pendingPageSolve.current = null;
            setScreenshotEditQuestion(null);
          }}
          onSaved={(updated) => {
            adoptNotebook(updated);
            setScreenshotEditQuestion(null);
            const pending = pendingPageSolve.current;
            pendingPageSolve.current = null;
            if (pending) {
              void solvePageAfterCrop(updated, pending.imageId);
            } else {
              const question = updated.questions.find((row) => row.id === screenshotEditQuestion.id);
              const imageId = question?.trace?.sourceImageId ?? question?.sourceImageId;
              if (imageId) {
                setPageSolveReady({ imageId, page: question?.page ?? null });
                toast('success', '框选已保存', '可点上方「重新解这一页」生成答案');
              }
            }
          }}
          beforeMutate={flushSave}
        />
      )}
    </div>
  );
}

function ContentEmpty({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="content-empty">
      <div className="content-empty__icon">
        <Icon />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action && <div style={{ marginTop: 14 }}>{action}</div>}
    </div>
  );
}

function NotebookInfoDialog({
  notebook,
  onClose,
  onSave,
}: {
  notebook: Notebook;
  onClose: () => void;
  onSave: (patch: Partial<Notebook>) => void;
}) {
  const [name, setName] = useState(notebook.name);
  const [bookName, setBookName] = useState(notebook.bookName);
  const [startPage, setStartPage] = useState(notebook.startPage ? String(notebook.startPage) : '');
  const [pageStep, setPageStep] = useState(String(notebook.pageStep));
  const [questionHint, setQuestionHint] = useState(notebook.questionHint);
  const [customSubject, setCustomSubject] = useState(notebook.customSubject);
  const [analysisNote, setAnalysisNote] = useState(notebook.analysisNote);
  const [recognizeHandwriting, setRecognizeHandwriting] = useState(notebook.recognizeHandwriting !== false);

  return (
    <div className="overlay" style={{ zIndex: 60 }} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="sheet sheet--md">
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title">笔记信息</h2>
            <p className="sheet__sub">书名和页码会参与提示词，帮助模型判断画书页码与题目位置。</p>
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X />
          </button>
        </div>
        <div className="sheet__body">
          <div className="field">
            <label className="field__label">笔记名称</label>
            <input className="input" value={name} onChange={(event) => setName(event.target.value)} maxLength={60} />
          </div>
        <div className="field" style={{ marginTop: 16 }}>
          <label className="field__label">教材 / 书名</label>
          <input className="input" value={bookName} onChange={(event) => setBookName(event.target.value)} maxLength={80} />
        </div>
        <div className="field" style={{ marginTop: 16 }}>
          <label className="field__label">学科名称</label>
          <input
            className="input"
            value={customSubject}
            onChange={(event) => setCustomSubject(event.target.value)}
            maxLength={24}
            placeholder="留空则使用默认学科名，例如：数学"
          />
          <span className="field__hint">可以改成「竞赛数学」「地理」等自定义学科。</span>
        </div>
          <div className="form-grid two" style={{ marginTop: 16 }}>
            <div className="field">
              <label className="field__label">起始页码</label>
              <input className="input" type="number" min={1} value={startPage} onChange={(event) => setStartPage(event.target.value)} />
            </div>
            <div className="field">
              <label className="field__label">每张递增页数</label>
              <input className="input" type="number" min={1} max={5} value={pageStep} onChange={(event) => setPageStep(event.target.value)} />
            </div>
          </div>
          <div className="field" style={{ marginTop: 16 }}>
            <label className="field__label">题目位置提示</label>
            <input className="input" value={questionHint} onChange={(event) => setQuestionHint(event.target.value)} maxLength={120} />
          </div>
          <div className="field" style={{ marginTop: 16 }}>
            <label className="field__label">给模型的备注</label>
            <textarea
              className="textarea"
              rows={3}
              maxLength={1200}
              value={analysisNote}
              onChange={(event) => setAnalysisNote(event.target.value)}
              placeholder="例如：圈住的题是错题；手写数字是答案；本页题目在左栏。"
            />
            <span className="field__hint">备注会参与下一次识别 / 继续识别的图片提示词。</span>
          </div>
          {notebook.kind === 'notes' ? (
            <div className="kind-note" style={{ marginTop: 14 }}>
              <Info />
              <span>普通笔记会照常整理书页与手写内容，不需要单独设置是否识别手写答案。</span>
            </div>
          ) : (
            <div className="switch-row" style={{ marginTop: 14 }}>
              <div className="switch-row__text">
                <strong>识别手写答案</strong>
                <span>关闭后不依赖手写答案/批注，只根据印刷题目独立求解。</span>
              </div>
              <Switch checked={recognizeHandwriting} onChange={setRecognizeHandwriting} label="识别手写答案" />
            </div>
          )}
        </div>
        <div className="sheet__foot">
          <span />
          <div className="sheet__foot-actions">
            <button className="btn" onClick={onClose}>取消</button>
            <button
              className="btn btn--primary"
              onClick={() =>
                onSave({
                  name: name.trim() || notebook.name,
                  customSubject: customSubject.trim(),
                  analysisNote: analysisNote.trim(),
                  recognizeHandwriting,
                  bookName: bookName.trim(),
                  startPage: startPage ? Number(startPage) : null,
                  pageStep: pageStep ? Number(pageStep) : 1,
                  questionHint: questionHint.trim(),
                })
              }
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
