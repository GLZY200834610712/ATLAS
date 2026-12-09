import { CircleCheck, CircleX, Info, TriangleAlert, X } from 'lucide-react';
import type { ToastKind } from '@shared/types';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title: string;
  detail?: string;
  action?: { label: string; onClick: () => void };
  /** v1.4：导出结果等「不阻断但要留意」的提示，用橙色 warning 样式。 */
  warning?: boolean;
}

export function ToastHost({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}) {
  if (!toasts.length) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => {
        const Icon = toast.warning
          ? TriangleAlert
          : toast.kind === 'success'
            ? CircleCheck
            : toast.kind === 'error'
              ? CircleX
              : Info;
        return (
          <div
            className={`toast toast--${toast.kind}${toast.warning ? ' toast--warning' : ''}`}
            key={toast.id}
          >
            <span className="toast__icon">
              <Icon />
            </span>
            <div className="toast__text">
              <div className="toast__title">{toast.title}</div>
              {toast.detail && <div className="toast__detail">{toast.detail}</div>}
            </div>
            {toast.action && (
              <button
                className="toast__action"
                onClick={() => {
                  toast.action?.onClick();
                  onDismiss(toast.id);
                }}
              >
                {toast.action.label}
              </button>
            )}
            <button className="icon-btn" style={{ width: 22, height: 22, minWidth: 22 }} onClick={() => onDismiss(toast.id)} aria-label="关闭">
              <X />
            </button>
          </div>
        );
      })}
    </div>
  );
}
