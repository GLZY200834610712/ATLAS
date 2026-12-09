import { useEffect } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { ConfirmOptions } from '../state/AppStore';

export function ConfirmDialog({
  options,
  onResolve,
}: {
  options: ConfirmOptions;
  onResolve: (value: boolean) => void;
}) {
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onResolve(false);
      if (event.key === 'Enter') onResolve(true);
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [onResolve]);

  return (
    <div className="overlay" style={{ zIndex: 80 }} onMouseDown={(event) => event.target === event.currentTarget && onResolve(false)}>
      <div className="dialog" role="dialog" aria-modal="true">
        {options.danger && (
          <div className="dialog__icon">
            <ShieldAlert />
          </div>
        )}
        <h3>{options.title}</h3>
        {options.message && <p>{options.message}</p>}
        <div className="dialog__actions">
          <button className="btn" onClick={() => onResolve(false)}>
            {options.cancelLabel || '取消'}
          </button>
          <button
            className={`btn ${options.danger ? 'btn--danger' : 'btn--primary'}`}
            onClick={() => onResolve(true)}
          >
            {options.confirmLabel || '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}
