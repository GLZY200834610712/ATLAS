/**
 * ATLAS v1.5 · 主进程任务状态仓库（纯逻辑，不依赖 Electron，可在 Node 测试中直接实例化）。
 *
 * 设计目标：
 * - 单一事实来源：所有任务状态都由这里产生快照，UI 只消费快照；
 * - 阶段耗时由真实上报点测量（startStage 关闭上一阶段），不伪造百分比；
 * - 保留策略：已完成任务保留一段短时间供 UI 展示完成反馈，之后自动清理；
 * - 可注入 now()，便于测试限流等待 / 断点恢复等时序。
 */

import type {
  TaskListResult,
  TaskStage,
  TaskStageTiming,
  TaskState,
  TaskStatus,
  TaskType,
} from '../../shared/types';
import { mergeTaskStatus, taskPercent } from '../../shared/task';

export interface TaskCreateInput {
  jobId: string;
  notebookId: string;
  taskType: TaskType;
  total?: number;
  concurrency?: number;
  message?: string;
  local?: boolean;
  startedAt?: number;
}

const MAX_TASKS = 64;

export class TaskStore {
  private tasks = new Map<string, TaskStatus>();
  /** 每个任务当前打开的阶段计时。 */
  private openStages = new Map<string, TaskStageTiming>();

  constructor(
    private readonly now: () => number = Date.now,
    /** 已完成任务保留时长（默认 90 秒，够 UI 展示完成态）。 */
    private readonly retentionMs = 90_000,
  ) {}

  create(input: TaskCreateInput): TaskStatus {
    const at = input.startedAt ?? this.now();
    const task: TaskStatus = {
      jobId: input.jobId,
      notebookId: input.notebookId,
      taskType: input.taskType,
      state: 'running',
      stage: 'preparing',
      total: Math.max(0, Math.round(Number(input.total) || 0)),
      done: 0,
      startedAt: at,
      updatedAt: at,
      timings: [],
      ...(input.message ? { message: input.message } : {}),
      ...(input.concurrency ? { concurrency: input.concurrency } : {}),
      ...(input.local ? { local: true } : {}),
    };
    this.tasks.set(task.jobId, task);
    this.openStages.set(task.jobId, { stage: 'preparing', startedAt: at });
    this.prune(at);
    const percent = taskPercent(task);
    if (percent != null) task.percent = percent;
    return task;
  }

  get(jobId: string): TaskStatus | null {
    return this.tasks.get(jobId) ?? null;
  }

  /** 通用更新：合并字段并重算 percent；state 变为结束态时自动补 completedAt。 */
  update(jobId: string, patch: Partial<TaskStatus>): TaskStatus | null {
    const previous = this.tasks.get(jobId);
    if (!previous) return null;
    const at = this.now();
    const next = mergeTaskStatus(previous, { ...patch, jobId }, at);
    if (next.state === 'done' || next.state === 'error' || next.state === 'cancelled') {
      next.completedAt = next.completedAt ?? at;
      this.closeStage(jobId, at);
    }
    this.tasks.set(jobId, next);
    return next;
  }

  /** 上报真实阶段：关闭上一阶段计时，开启新阶段。 */
  startStage(jobId: string, stage: TaskStage, patch: Partial<TaskStatus> = {}): TaskStatus | null {
    const previous = this.tasks.get(jobId);
    if (!previous) return null;
    const at = this.now();
    this.closeStage(jobId, at);
    const next = mergeTaskStatus(previous, { ...patch, stage, jobId }, at);
    if (next.state !== 'done' && next.state !== 'error' && next.state !== 'cancelled') {
      next.state = next.state === 'waiting' && stage !== 'rate-limit' ? 'running' : next.state;
    }
    this.tasks.set(jobId, next);
    if (stage !== 'done' && stage !== 'error' && stage !== 'cancelled') {
      this.openStages.set(jobId, { stage, startedAt: at });
    }
    return next;
  }

  /** 进入限流等待：状态 waiting + 记录恢复时间 + 命中次数。 */
  wait(jobId: string, waitUntil: number, rateLimitHits: number): TaskStatus | null {
    const previous = this.tasks.get(jobId);
    if (!previous) return null;
    const at = this.now();
    this.closeStage(jobId, at);
    const next = mergeTaskStatus(
      previous,
      {
        jobId,
        state: 'waiting',
        stage: 'rate-limit',
        waitUntil,
        rateLimitHits,
        message: '接口限流，正在按退避策略等待后自动继续',
      },
      at,
    );
    this.tasks.set(jobId, next);
    this.openStages.set(jobId, { stage: 'rate-limit', startedAt: at });
    return next;
  }

  /** 退出限流等待：恢复 running，并回到等待前的真实阶段（缺省 preparing）。 */
  resume(jobId: string, stage: TaskStage = 'preparing'): TaskStatus | null {
    const previous = this.tasks.get(jobId);
    if (!previous) return null;
    const at = this.now();
    this.closeStage(jobId, at);
    const next = mergeTaskStatus(
      previous,
      {
        jobId,
        state: 'running',
        stage,
        waitUntil: undefined,
        message: '限流恢复，继续处理',
      },
      at,
    );
    delete next.waitUntil;
    this.tasks.set(jobId, next);
    this.openStages.set(jobId, { stage, startedAt: at });
    return next;
  }

  finish(jobId: string, state: TaskState, patch: Partial<TaskStatus> = {}): TaskStatus | null {
    const at = this.now();
    this.closeStage(jobId, at);
    const next = this.update(jobId, {
      ...patch,
      state,
      stage: state === 'done' ? 'done' : state === 'error' ? 'error' : 'cancelled',
      completedAt: at,
    });
    if (next) delete next.waitUntil;
    return next;
  }

  remove(jobId: string): void {
    this.tasks.delete(jobId);
    this.openStages.delete(jobId);
  }

  list(includeFinished = true): TaskListResult {
    const at = this.now();
    this.prune(at);
    const tasks = [...this.tasks.values()]
      .filter((task) => includeFinished || task.state === 'starting' || task.state === 'running' || task.state === 'waiting')
      .sort((left, right) => {
        const activeDiff =
          Number(isActive(right)) - Number(isActive(left));
        if (activeDiff !== 0) return activeDiff;
        return right.updatedAt - left.updatedAt;
      });
    return { tasks, at };
  }

  activeForNotebook(notebookId: string): TaskStatus[] {
    return this.list(false).tasks.filter((task) => task.notebookId === notebookId);
  }

  active(): TaskStatus[] {
    return this.list(false).tasks;
  }

  private closeStage(jobId: string, at: number): void {
    const open = this.openStages.get(jobId);
    if (!open) return;
    const task = this.tasks.get(jobId);
    if (task) {
      const timings = task.timings ?? [];
      const durationMs = Math.max(0, at - open.startedAt);
      timings.push({ stage: open.stage, startedAt: open.startedAt, durationMs });
      // 阶段耗时最多保留 200 条，避免极端长任务无限膨胀。
      task.timings = timings.slice(-200);
      task.updatedAt = at;
      this.tasks.set(jobId, task);
    }
    this.openStages.delete(jobId);
  }

  /** 清理：超过保留期的结束任务；总数超限时优先清理最旧的结束任务。 */
  private prune(at: number): void {
    for (const [jobId, task] of [...this.tasks.entries()]) {
      if (!isActive(task)) {
        const ended = task.completedAt ?? task.updatedAt;
        if (at - ended > this.retentionMs) this.tasks.delete(jobId);
      }
    }
    if (this.tasks.size <= MAX_TASKS) return;
    const finished = [...this.tasks.values()]
      .filter((task) => !isActive(task))
      .sort((left, right) => left.updatedAt - right.updatedAt);
    for (const task of finished) {
      if (this.tasks.size <= MAX_TASKS) break;
      this.tasks.delete(task.jobId);
    }
  }
}

function isActive(task: TaskStatus): boolean {
  return task.state === 'starting' || task.state === 'running' || task.state === 'waiting';
}

/**
 * 从一组任务里挑出「当前页面应该显示的任务」：
 * 优先同一笔记本的活跃任务；没有活跃任务时取最近完成的一个（用于完成反馈）。
 */
export function taskForNotebook(
  tasks: TaskStatus[],
  notebookId: string,
): TaskStatus | null {
  const rows = tasks.filter((task) => task.notebookId === notebookId);
  if (!rows.length) return null;
  const active = rows
    .filter((task) => isActive(task))
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
  if (active) return active;
  return rows.sort((left, right) => (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt))[0];
}

/**
 * 断点恢复：应用启动时把上次中断的任务状态转换为可读的提示。
 * 返回需要提示的笔记本 ID 列表（真实存在且状态为 processing 的）。
 */
export function interruptedNotebookIds(
  summaries: Array<{ id: string; status: string }>,
): string[] {
  return summaries.filter((row) => row.status === 'processing').map((row) => row.id);
}

export type { TaskStatus, TaskStage };
