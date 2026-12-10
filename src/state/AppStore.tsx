import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AppInfo,
  JobEvent,
  NotebookSummary,
  PublicSettings,
  SettingsPatch,
  TaskStatus,
  TaskType,
  ToastKind,
} from '@shared/types';
import { isTaskActive, isTaskFinished, mergeTaskStatus, taskFromJobEvent } from '@shared/task';
import { cleanError } from '../lib/format';
import { ToastHost, type ToastItem } from '../components/Toast';
import { ConfirmDialog } from '../components/ConfirmDialog';

export type View =
  | { name: 'library' }
  | { name: 'notebook'; id: string }
  | { name: 'settings' };

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface AppContextValue {
  settings: PublicSettings | null;
  appInfo: AppInfo | null;
  summaries: NotebookSummary[];
  libraryLoading: boolean;
  view: View;
  navigate: (view: View) => void;
  openNotebook: (id: string) => void;
  refreshLibrary: () => Promise<void>;
  refreshSettings: () => Promise<PublicSettings | null>;
  saveSettings: (patch: SettingsPatch, notify?: boolean) => Promise<PublicSettings | null>;
  createOpen: boolean;
  openCreate: () => void;
  closeCreate: () => void;
  /** v1.6.3 识别码检索弹窗 */
  lookupOpen: boolean;
  openLookup: () => void;
  closeLookup: () => void;
  focusQuestionId: string | null;
  focusQuestionEdit: boolean;
  focusQuestionCropSolve: boolean;
  focusQuestion: (questionId: string, edit?: boolean, cropSolve?: boolean) => void;
  clearFocusQuestion: () => void;
  toast: (
    kind: ToastKind,
    title: string,
    detail?: string,
    action?: ToastItem['action'],
    options?: { warning?: boolean },
  ) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  /** 旧接口：最近一次任务事件（页面兼容用）。 */
  activeJob: JobEvent | null;
  setActiveJob: (event: JobEvent | null) => void;
  /** v1.5：统一任务状态（所有页面共享同一份，不依赖“打开进度页”才更新）。 */
  tasks: TaskStatus[];
  /** 某个笔记当前应显示的任务：优先进行中，其次最近结束的。 */
  taskOfNotebook: (notebookId: string) => TaskStatus | null;
  /** 本地乐观任务：点击开始后立刻创建，之后由主进程同 ID 任务状态接管。 */
  beginLocalTask: (taskType: TaskType, notebookId: string, total?: number, message?: string) => string;
  /** 本地任务失败（IPC 抛错时把乐观任务标错，避免假动画一直转）。 */
  failLocalTask: (jobId: string, message: string) => void;
  /** 关闭已完成任务卡片。 */
  dismissTask: (jobId: string) => Promise<void>;
  resolvedTheme: 'light' | 'dark';
  toggleTheme: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

function systemPrefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

const STORAGE_THEME_KEY = 'atlas:last-theme';
const STORAGE_BOOT_KEY = 'atlas:booted';
/** 渲染层任务保留上限：只用于 UI，主进程另有保留策略。 */
const MAX_RENDERER_TASKS = 40;
const FINISHED_TASK_RETENTION_MS = 120_000;

function pruneTaskMap(map: Record<string, TaskStatus>): Record<string, TaskStatus> {
  const now = Date.now();
  const entries = Object.entries(map).filter(([, task]) => {
    if (isTaskActive(task)) return true;
    const ended = task.completedAt ?? task.updatedAt;
    return now - ended < FINISHED_TASK_RETENTION_MS;
  });
  if (entries.length <= MAX_RENDERER_TASKS) return Object.fromEntries(entries);
  const sorted = entries.sort(
    (left, right) => Number(isTaskActive(right[1])) - Number(isTaskActive(left[1])) ||
      right[1].updatedAt - left[1].updatedAt,
  );
  return Object.fromEntries(sorted.slice(0, MAX_RENDERER_TASKS));
}

/** 从任务列表里挑出某个笔记当前要显示的任务。 */
function pickTaskForNotebook(tasks: TaskStatus[], notebookId: string): TaskStatus | null {
  const rows = tasks.filter((task) => task.notebookId === notebookId);
  if (!rows.length) return null;
  const active = rows
    .filter((task) => isTaskActive(task))
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
  if (active) return active;
  return rows.sort(
    (left, right) => (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt),
  )[0];
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [summaries, setSummaries] = useState<NotebookSummary[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [view, setView] = useState<View>({ name: 'library' });
  const [createOpen, setCreateOpen] = useState(false);
  const [lookupOpen, setLookupOpen] = useState(false);
  const [focusQuestionId, setFocusQuestionId] = useState<string | null>(null);
  const [focusQuestionEdit, setFocusQuestionEdit] = useState(false);
  const [focusQuestionCropSolve, setFocusQuestionCropSolve] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmState, setConfirmState] = useState<{
    options: ConfirmOptions;
    resolve: (value: boolean) => void;
  } | null>(null);
  const [activeJob, setActiveJob] = useState<JobEvent | null>(null);
  const [taskMap, setTaskMap] = useState<Record<string, TaskStatus>>({});
  const [systemDark, setSystemDark] = useState(systemPrefersDark);
  const toastTimers = useRef<Map<string, number>>(new Map());
  const tasksRef = useRef<Record<string, TaskStatus>>({});
  tasksRef.current = taskMap;

  const upsertTask = useCallback((task: TaskStatus) => {
    setTaskMap((prev) => pruneTaskMap({ ...prev, [task.jobId]: task }));
  }, []);

  const removeTaskLocal = useCallback((jobId: string) => {
    setTaskMap((prev) => {
      if (!prev[jobId]) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
  }, []);

  const toast = useCallback(
    (
      kind: ToastKind,
      title: string,
      detail?: string,
      action?: ToastItem['action'],
      options?: { warning?: boolean },
    ) => {
      const id = crypto.randomUUID();
      setToasts((prev) => [
        ...prev.slice(-3),
        { id, kind, title, detail, action, warning: options?.warning },
      ]);
      const timer = window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
        toastTimers.current.delete(id);
      }, action ? 6500 : 4200);
      toastTimers.current.set(id, timer);
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
    const timer = toastTimers.current.get(id);
    if (timer) window.clearTimeout(timer);
    toastTimers.current.delete(id);
  }, []);

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setConfirmState({ options, resolve });
      }),
    [],
  );

  const finishConfirm = useCallback(
    (value: boolean) => {
      setConfirmState((current) => {
        current?.resolve(value);
        return null;
      });
    },
    [],
  );

  const refreshLibrary = useCallback(async () => {
    if (!window.atlas) return;
    try {
      const rows = await window.atlas.notebooks.list();
      setSummaries(rows);
    } catch (error) {
      toast('error', '读取笔记库失败', cleanError(error));
    } finally {
      setLibraryLoading(false);
    }
  }, [toast]);

  const refreshSettings = useCallback(async () => {
    if (!window.atlas) return null;
    try {
      const next = await window.atlas.settings.get();
      setSettings(next);
      return next;
    } catch (error) {
      toast('error', '读取设置失败', cleanError(error));
      return null;
    }
  }, [toast]);

  const saveSettings = useCallback(
    async (patch: SettingsPatch, notify = true) => {
      try {
        const next = await window.atlas.settings.update(patch);
        setSettings(next);
        if (notify) toast('success', '设置已保存');
        return next;
      } catch (error) {
        toast('error', '保存设置失败', cleanError(error));
        return null;
      }
    },
    [toast],
  );

  const navigate = useCallback((next: View) => {
    setCreateOpen(false);
    setView(next);
  }, []);

  const openNotebook = useCallback((id: string) => {
    setCreateOpen(false);
    setView({ name: 'notebook', id });
  }, []);

  const focusQuestion = useCallback((questionId: string, edit = false, cropSolve = false) => {
    setFocusQuestionId(questionId);
    setFocusQuestionEdit(edit);
    setFocusQuestionCropSolve(cropSolve);
  }, []);
  const clearFocusQuestion = useCallback(() => {
    setFocusQuestionId(null);
    setFocusQuestionEdit(false);
    setFocusQuestionCropSolve(false);
  }, []);

  useEffect(() => {
    void (async () => {
      if (!window.atlas) {
        setLibraryLoading(false);
        return;
      }
      try {
        const [info, nextSettings] = await Promise.all([
          window.atlas.app.info(),
          window.atlas.settings.get(),
        ]);
        setAppInfo(info);
        setSettings(nextSettings);
      } catch (error) {
        toast('error', 'ATLAS 初始化失败', cleanError(error));
      }
      await refreshLibrary();
    })();
  }, [refreshLibrary, toast]);

  /* ------------------------------------------------------------------ */
  /* v1.5：统一任务状态同步                                               */
  /* ------------------------------------------------------------------ */

  /** 应用启动 / 页面重新挂载 / 刷新后：主动拉取主进程真实任务快照。 */
  const syncTasks = useCallback(async () => {
    if (!window.atlas?.jobs?.list) return;
    try {
      const result = await window.atlas.jobs.list();
      if (!result?.tasks) return;
      setTaskMap((prev) => {
        const next: Record<string, TaskStatus> = { ...prev };
        for (const task of result.tasks) {
          next[task.jobId] = task;
        }
        // 主进程已经不存在、且本地早已结束的任务清理掉；本地 starting 任务保留（等待首次事件）。
        for (const [jobId, task] of Object.entries(next)) {
          if (isTaskFinished(task) && !result.tasks.some((row) => row.jobId === jobId)) {
            const ended = task.completedAt ?? task.updatedAt;
            if (Date.now() - ended > 8000) delete next[jobId];
          }
        }
        return pruneTaskMap(next);
      });
    } catch {
      /* 主进程尚未就绪时静默等待下一次同步 */
    }
  }, []);

  useEffect(() => {
    if (!window.atlas) return;
    void syncTasks();
    const unsubscribeTasks = window.atlas.jobs.onTaskEvent((task, removedJobId) => {
      if (!task) {
        if (removedJobId) removeTaskLocal(removedJobId);
        return;
      }
      upsertTask(task);
    });
    // 旧版 job:event 继续维护 activeJob（其它页面兼容），同时兜底生成任务快照。
    const unsubscribeLegacy = window.atlas.jobs.onEvent((event) => {
      setActiveJob(event);
      if (!tasksRef.current[event.jobId]) {
        const task = taskFromJobEvent(event);
        upsertTask({ ...task, startedAt: task.startedAt, local: true });
      }
      if (event.stage === 'done' || event.stage === 'error' || event.stage === 'cancelled') {
        void refreshLibrary();
        if (event.stage === 'done') {
          toast('success', '识别完成', event.message || '笔记已更新');
        } else if (event.stage === 'error') {
          toast('error', '识别中断', event.message || event.error || '请稍后重试');
        }
      }
    });
    return () => {
      unsubscribeTasks?.();
      unsubscribeLegacy?.();
    };
  }, [refreshLibrary, removeTaskLocal, syncTasks, toast, upsertTask]);

  const hasActiveTask = useMemo(
    () => Object.values(taskMap).some((task) => isTaskActive(task)),
    [taskMap],
  );

  // 事件是主路径；轮询只做兜底（丢事件/窗口重建/多窗口），有活跃任务时才跑。
  useEffect(() => {
    if (!hasActiveTask || !window.atlas?.jobs?.list) return;
    const timer = window.setInterval(() => void syncTasks(), 2500);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void syncTasks();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [hasActiveTask, syncTasks]);

  const beginLocalTask = useCallback(
    (taskType: TaskType, notebookId: string, total = 0, message?: string): string => {
      const jobId = crypto.randomUUID();
      const now = Date.now();
      upsertTask({
        jobId,
        notebookId,
        taskType,
        state: 'starting',
        stage: 'preparing',
        total: Math.max(0, Math.round(total)),
        done: 0,
        startedAt: now,
        updatedAt: now,
        local: true,
        ...(message ? { message } : {}),
      });
      return jobId;
    },
    [upsertTask],
  );

  const failLocalTask = useCallback((jobId: string, message: string) => {
    setTaskMap((prev) => {
      const previous = prev[jobId];
      if (!previous) return prev;
      return pruneTaskMap({
        ...prev,
        [jobId]: mergeTaskStatus(previous, {
          jobId,
          state: 'error',
          stage: 'error',
          error: message,
          message,
          completedAt: Date.now(),
        }),
      });
    });
  }, []);

  const dismissTask = useCallback(
    async (jobId: string) => {
      removeTaskLocal(jobId);
      try {
        await window.atlas?.jobs?.dismiss?.(jobId);
      } catch {
        /* 主进程可能已经清理，忽略 */
      }
    },
    [removeTaskLocal],
  );

  const tasks = useMemo(
    () =>
      Object.values(taskMap).sort((left, right) => {
        const activeDiff = Number(isTaskActive(right)) - Number(isTaskActive(left));
        return activeDiff !== 0 ? activeDiff : right.updatedAt - left.updatedAt;
      }),
    [taskMap],
  );

  const taskOfNotebook = useCallback(
    (notebookId: string) => pickTaskForNotebook(tasks, notebookId),
    [tasks],
  );

  const resolvedTheme: 'light' | 'dark' = useMemo(() => {
    const mode = settings?.appearance.theme ?? 'auto';
    if (mode === 'light') return 'light';
    if (mode === 'dark') return 'dark';
    return systemDark ? 'dark' : 'light';
  }, [settings?.appearance.theme, systemDark]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme;
    root.dataset.reduceMotion = settings?.appearance.reduceMotion ? 'true' : 'false';
    root.style.colorScheme = resolvedTheme;
    try {
      localStorage.setItem(STORAGE_THEME_KEY, resolvedTheme);
    } catch {
      /* ignore */
    }
  }, [resolvedTheme, settings?.appearance.reduceMotion]);

  // 页面隐藏时暂停装饰性动画，避免后台窗口持续合成动画。
  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.appHidden =
        document.visibilityState === 'hidden' ? 'true' : 'false';
    };
    apply();
    document.addEventListener('visibilitychange', apply);
    return () => document.removeEventListener('visibilitychange', apply);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_BOOT_KEY, '1');
    } catch {
      /* ignore */
    }
  }, []);

  const toggleTheme = useCallback(async () => {
    if (!settings) return;
    const next = resolvedTheme === 'dark' ? 'light' : 'dark';
    await saveSettings({ appearance: { theme: next } }, false);
  }, [resolvedTheme, saveSettings, settings]);

  useEffect(
    () => () => {
      for (const timer of toastTimers.current.values()) window.clearTimeout(timer);
    },
    [],
  );

  const value: AppContextValue = {
    settings,
    appInfo,
    summaries,
    libraryLoading,
    view,
    navigate,
    openNotebook,
    refreshLibrary,
    refreshSettings,
    saveSettings,
    createOpen,
    openCreate: () => setCreateOpen(true),
    closeCreate: () => setCreateOpen(false),
    lookupOpen,
    openLookup: () => setLookupOpen(true),
    closeLookup: () => setLookupOpen(false),
    focusQuestionId,
    focusQuestionEdit,
    focusQuestionCropSolve,
    focusQuestion,
    clearFocusQuestion,
    toast,
    confirm,
    activeJob,
    setActiveJob,
    tasks,
    taskOfNotebook,
    beginLocalTask,
    failLocalTask,
    dismissTask,
    resolvedTheme,
    toggleTheme,
  };

  return (
    <AppContext.Provider value={value}>
      {children}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
      {confirmState && (
        <ConfirmDialog
          options={confirmState.options}
          onResolve={(result) => finishConfirm(result)}
        />
      )}
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp 必须在 AppProvider 内使用');
  return context;
}
