import { useApp } from '../state/AppStore';
import { TaskProgressCard } from './TaskProgressCard';
import { isTaskActive } from '@shared/task';

/**
 * v1.5：悬浮任务指示器。
 * 与笔记内嵌任务卡片共用同一份任务状态（AppStore），不再各自维护。
 */
export function useTaskIndicator() {
  const { tasks, view, openNotebook, dismissTask } = useApp();
  const activeTasks = tasks.filter((task) => isTaskActive(task));
  if (!activeTasks.length) return null;
  // 当前正在看的笔记已经内嵌显示任务卡片时，浮层不重复显示。
  const visible = activeTasks.filter(
    (task) => !(view.name === 'notebook' && view.id === task.notebookId),
  );
  if (!visible.length) return null;
  const task = visible[0];
  return (
    <div
      style={{
        position: 'absolute',
        right: 28,
        bottom: 24,
        zIndex: 20,
        width: 320,
      }}
    >
      <TaskProgressCard
        task={task}
        compact
        onOpenNotebook={() => openNotebook(task.notebookId)}
        onDismiss={() => void dismissTask(task.jobId)}
      />
      {visible.length > 1 && (
        <div className="task-indicator__more">
          还有 {visible.length - 1} 个任务在后台运行
        </div>
      )}
    </div>
  );
}
