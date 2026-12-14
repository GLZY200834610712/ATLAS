import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC } from '../shared/ipc';
import type { AtlasApi } from '../shared/ipc';
import type {
  JobEvent,
  PaperExportOptions,
  QuestionCategory,
  TaskStatus,
  WordExportOptions,
} from '../shared/types';

const api: AtlasApi = {
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
    minimize: () => ipcRenderer.invoke(IPC.appMinimize),
    toggleMaximize: () => ipcRenderer.invoke(IPC.appToggleMaximize),
    close: () => ipcRenderer.invoke(IPC.appClose),
    openPath: (target: string) => ipcRenderer.invoke(IPC.appOpenPath, target),
    showItemInFolder: (target: string) => ipcRenderer.invoke(IPC.appShowItem, target),
    pickImages: () => ipcRenderer.invoke(IPC.appPickImages),
    openDataRoot: () => ipcRenderer.invoke(IPC.appOpenDataRoot),
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
    onShown: (handler: () => void) => {
      const listener = () => handler();
      ipcRenderer.on(IPC.appShown, listener);
      return () => ipcRenderer.removeListener(IPC.appShown, listener);
    },
    isWindowShown: () => ipcRenderer.invoke(IPC.appIsShown),
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    update: (patch) => ipcRenderer.invoke(IPC.settingsUpdate, patch),
    test: (draft) => ipcRenderer.invoke(IPC.settingsTest, draft),
  },
  notebooks: {
    list: () => ipcRenderer.invoke(IPC.notebooksList),
    get: (id: string) => ipcRenderer.invoke(IPC.notebooksGet, id),
    create: (input) => ipcRenderer.invoke(IPC.notebooksCreate, input),
    update: (notebook) => ipcRenderer.invoke(IPC.notebooksUpdate, notebook),
    remove: (id: string) => ipcRenderer.invoke(IPC.notebooksRemove, id),
    importDemo: () => ipcRenderer.invoke(IPC.notebooksImportDemo),
  },
  images: {
    add: (notebookId: string, filePaths: string[]) => ipcRenderer.invoke(IPC.imagesAdd, notebookId, filePaths),
    remove: (notebookId: string, imageId: string) => ipcRenderer.invoke(IPC.imagesRemove, notebookId, imageId),
    setPage: (notebookId: string, imageId: string, page: number | null) =>
      ipcRenderer.invoke(IPC.imagesSetPage, notebookId, imageId, page),
    setRegions: (notebookId: string, imageId: string, regions) =>
      ipcRenderer.invoke(IPC.imagesSetRegions, notebookId, imageId, regions),
    saveAnnotations: (notebookId: string, imageId: string, regions, markings) =>
      ipcRenderer.invoke(IPC.imagesSaveAnnotations, notebookId, imageId, regions, markings),
    readMarkingTexts: (notebookId: string, imageId: string) =>
      ipcRenderer.invoke(IPC.imagesReadMarkings, notebookId, imageId),
    rotate: (notebookId: string, imageId: string, delta: 90 | 180 | 270) =>
      ipcRenderer.invoke(IPC.imagesRotate, notebookId, imageId, delta),
    autoOrient: (notebookId: string, imageId: string) =>
      ipcRenderer.invoke(IPC.imagesAutoOrient, notebookId, imageId),
    confirmOrientation: (notebookId: string, imageId: string) =>
      ipcRenderer.invoke(IPC.imagesConfirmOrientation, notebookId, imageId),
  },
  learning: {
    stats: () => ipcRenderer.invoke(IPC.learningStats),
    export: () => ipcRenderer.invoke(IPC.learningExport),
    activate: (notebookId: string) => ipcRenderer.invoke(IPC.learningActivate, notebookId),
    deactivate: (notebookId: string) => ipcRenderer.invoke(IPC.learningDeactivate, notebookId),
  },
  questions: {
    lookup: (code: string) => ipcRenderer.invoke(IPC.questionsLookup, code),
    setType: (notebookId: string, questionId: string, category: QuestionCategory | null) =>
      ipcRenderer.invoke(IPC.questionsSetType, notebookId, questionId, category),
    solve: (notebookId: string, questionIds: string[]) =>
      ipcRenderer.invoke(IPC.questionsSolve, notebookId, questionIds),
    solvePage: (notebookId: string, imageId: string) =>
      ipcRenderer.invoke(IPC.questionsSolvePage, notebookId, imageId),
    recrop: (notebookId: string, questionId: string) =>
      ipcRenderer.invoke(IPC.questionsRecrop, notebookId, questionId),
    resolveScope: (notebookId: string, input) =>
      ipcRenderer.invoke(IPC.questionsResolveScope, notebookId, input),
    manualCrop: (notebookId: string, input) =>
      ipcRenderer.invoke(IPC.questionsManualCrop, notebookId, input),
    confirmScreenshot: (notebookId: string, questionId: string) =>
      ipcRenderer.invoke(IPC.questionsConfirmScreenshot, notebookId, questionId),
    confirmLowRiskScreenshots: (notebookId: string) =>
      ipcRenderer.invoke(IPC.questionsConfirmLowRisk, notebookId),
    skipScreenshot: (notebookId: string, questionId: string) =>
      ipcRenderer.invoke(IPC.questionsSkipScreenshot, notebookId, questionId),
  },
  validation: {
    rebuildDebug: (notebookId: string, imageId?: string | null) =>
      ipcRenderer.invoke(IPC.validationRebuildDebug, notebookId, imageId ?? null),
  },
  jobs: {
    analyze: (notebookId: string, options) => ipcRenderer.invoke(IPC.jobAnalyze, notebookId, options),
    analyzeImage: (notebookId: string, imageId: string, clientTaskId?: string) =>
      ipcRenderer.invoke(IPC.jobsAnalyzeImage, notebookId, imageId, clientTaskId),
    analyzeImages: (notebookId: string, imageIds: string[], clientTaskId?: string) =>
      ipcRenderer.invoke(IPC.jobsAnalyzeImages, notebookId, imageIds, clientTaskId),
    regenerate: (notebookId: string, options) => ipcRenderer.invoke(IPC.jobRegenerate, notebookId, options),
    cancel: (jobId: string) => ipcRenderer.invoke(IPC.jobCancel, jobId),
    onEvent: (handler: (event: JobEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: JobEvent) => handler(payload);
      ipcRenderer.on(IPC.jobEvent, listener);
      return () => ipcRenderer.removeListener(IPC.jobEvent, listener);
    },
    list: () => ipcRenderer.invoke(IPC.jobsList),
    onTaskEvent: (handler: (task: TaskStatus | null, removedJobId?: string) => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        task: TaskStatus | null,
        removedJobId?: string,
      ) => handler(task, removedJobId);
      ipcRenderer.on(IPC.taskEvent, listener);
      return () => ipcRenderer.removeListener(IPC.taskEvent, listener);
    },
    dismiss: (jobId: string) => ipcRenderer.invoke(IPC.jobsDismiss, jobId),
  },
  mindmap: {
    generate: (notebookId: string, clientTaskId?: string) =>
      ipcRenderer.invoke(IPC.mindmapGenerate, notebookId, clientTaskId),
  },
  exporter: {
    word: (notebookId: string, clientTaskId?: string, options?: WordExportOptions) =>
      ipcRenderer.invoke(IPC.exportWord, notebookId, clientTaskId, options),
    paper: (notebookId: string, clientTaskId: string | undefined, options: PaperExportOptions) =>
      ipcRenderer.invoke(IPC.exportPaper, notebookId, clientTaskId, options),
    mindmapPng: (notebookId: string, dataUrl: string) =>
      ipcRenderer.invoke(IPC.exportMindmapPng, notebookId, dataUrl),
    mindmapSvg: (notebookId: string, svg: string) =>
      ipcRenderer.invoke(IPC.exportMindmapSvg, notebookId, svg),
  },
};

contextBridge.exposeInMainWorld('atlas', api);
