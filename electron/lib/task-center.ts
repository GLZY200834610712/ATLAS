/**
 * ATLAS v1.5 · 主进程 Task Center 门面。
 *
 * - 全局唯一 TaskStore（真实任务状态来源）；
 * - 每次状态变化广播 `task:event` 给所有窗口（渲染层据此即时更新，不依赖“打开进度页”）；
 * - AsyncLocalStorage 记录“当前异步调用链属于哪个任务”，
 *   让底层 API 调度器的限流等待/恢复能精确上报到对应任务，而不互相串状态。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc';
import type { TaskStage, TaskState, TaskStatus } from '../../shared/types';
import { TaskStore, taskForNotebook, type TaskCreateInput } from './task-core';

const store = new TaskStore();
const taskContext = new AsyncLocalStorage<{ jobId: string; signal?: AbortSignal }>();

function broadcast(task: TaskStatus | null, removedJobId?: string): void {
  if (!task) {
    if (removedJobId) {
      for (const window of BrowserWindow.getAllWindows()) {
        try {
          if (!window.isDestroyed()) window.webContents.send(IPC.taskEvent, null, removedJobId);
        } catch {
          /* 窗口关闭中，忽略 */
        }
      }
    }
    return;
  }
  for (const window of BrowserWindow.getAllWindows()) {
    try {
      if (!window.isDestroyed()) window.webContents.send(IPC.taskEvent, task);
    } catch {
      /* 窗口关闭中，忽略 */
    }
  }
}

/** 创建任务并广播。 */
export function createTask(input: TaskCreateInput): TaskStatus {
  const task = store.create(input);
  broadcast(task);
  return task;
}

/** 通用更新并广播。 */
export function updateTask(jobId: string, patch: Partial<TaskStatus>): TaskStatus | null {
  const task = store.update(jobId, patch);
  broadcast(task);
  return task;
}

/** 上报真实阶段（会关闭上一阶段计时）。 */
export function reportTaskStage(
  jobId: string,
  stage: TaskStage,
  patch: Partial<TaskStatus> = {},
): TaskStatus | null {
  const task = store.startStage(jobId, stage, patch);
  broadcast(task);
  return task;
}

/** 用当前异步上下文里的任务 ID 上报阶段（底层模块用）。 */
export function reportCurrentStage(stage: TaskStage, patch: Partial<TaskStatus> = {}): TaskStatus | null {
  const jobId = currentTaskId();
  if (!jobId) return null;
  return reportTaskStage(jobId, stage, patch);
}

export function finishTask(
  jobId: string,
  state: TaskState,
  patch: Partial<TaskStatus> = {},
): TaskStatus | null {
  const task = store.finish(jobId, state, patch);
  broadcast(task);
  return task;
}

/** 移除任务（UI 关闭已完成卡片 / 应用退出清理）。 */
export function removeTask(jobId: string): void {
  store.remove(jobId);
  broadcast(null, jobId);
}

export function getTask(jobId: string): TaskStatus | null {
  return store.get(jobId);
}

export function listTasks(): TaskStatus[] {
  return store.list(true).tasks;
}

export function activeTasks(): TaskStatus[] {
  return store.active();
}

export function activeTasksForNotebook(notebookId: string): TaskStatus[] {
  return store.activeForNotebook(notebookId);
}

export function taskForNotebookId(notebookId: string): TaskStatus | null {
  return taskForNotebook(store.list(true).tasks, notebookId);
}

/** 在任务上下文中执行异步逻辑（chat / 截图恢复等底层调用由此知道归属任务）。 */
export function runInTaskContext<T>(
  jobId: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return taskContext.run({ jobId, ...(signal ? { signal } : {}) }, fn);
}

export function currentTaskId(): string | null {
  return taskContext.getStore()?.jobId ?? null;
}

/** 当前任务上下文的取消信号：LLM 请求会自动透传，cancelJob 可真正中断在途请求。 */
export function currentTaskSignal(): AbortSignal | null {
  return taskContext.getStore()?.signal ?? null;
}

/**
 * 底层 API 调度器：进入限流退避。
 * 只更新当前上下文任务；没有任务上下文时（如设置页测试连接）静默忽略。
 */
export function reportRateLimitWait(waitMs: number, hits: number): void {
  const jobId = currentTaskId();
  if (!jobId) return;
  const task = store.wait(jobId, Date.now() + Math.max(0, waitMs), hits);
  broadcast(task);
}

/** 底层 API 调度器：限流恢复，任务重新进入 running。 */
export function reportRateLimitResume(stage: TaskStage = 'recognizing'): void {
  const jobId = currentTaskId();
  if (!jobId) return;
  const task = store.resume(jobId, stage);
  broadcast(task);
}

/** 应用启动/退出时清理内存任务（不写磁盘，避免把旧状态误当成正在运行）。 */
export function resetTasks(): void {
  for (const task of store.list(true).tasks) {
    store.remove(task.jobId);
  }
}

/** 渲染层重挂载/刷新时调用 `jobs:list` 得到的真实快照。 */
export function taskListSnapshot(): { tasks: TaskStatus[]; at: number } {
  return store.list(true);
}

/** 测试专用：注入时钟 / 清空。 */
export function __createTaskStoreForTest(now: () => number = Date.now, retentionMs?: number): TaskStore {
  return new TaskStore(now, retentionMs);
}
