import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, Crop, LoaderCircle, ListChecks, X } from 'lucide-react';
import type { Notebook, ScopeConfirmSelection } from '@shared/types';
import { cleanError } from '../lib/format';
import { useApp } from '../state/AppStore';
import {
  chipToneClass,
  collectPendingScope,
  defaultCheckedSubparts,
  selectionStateLabel,
  selectionStateTone,
  type PendingScopeView,
} from '../lib/v14';

export interface ScopeResolvedSummary {
  title: string;
  detail?: string;
}

/**
 * 「标记范围待确认」弹窗。
 *
 * 只让用户勾选要处理的小题：默认只勾视觉标记明确的 SELECTED / INHERITED_SELECTED，
 * UNCERTAIN / NOT_SELECTED 一律不勾；取消不做任何变更（保持 pending）。
 * 用 createPortal 挂到 body：.view-layer 长期带 transform，普通 fixed 定位会错位。
 */
export function ScopeConfirmDialog({
  notebook,
  onClose,
  onResolved,
  onViewImage,
  beforeResolve,
}: {
  notebook: Notebook;
  onClose: () => void;
  onResolved: (notebook: Notebook, summary: ScopeResolvedSummary) => void;
  /** v1.4.1：打开这张来源照片，手动画框后只重新识别这一张。 */
  onViewImage?: (group: PendingScopeView) => void;
  /** 提交前先把上层未落盘的编辑 flush 掉 */
  beforeResolve?: () => Promise<void>;
}) {
  const { toast } = useApp();
  const groups = useMemo(() => collectPendingScope(notebook), [notebook]);
  const [checked, setChecked] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(groups.map((group) => [group.key, defaultCheckedSubparts(group.subparts)])),
  );
  const [busy, setBusy] = useState(false);

  const close = () => {
    if (!busy) onClose();
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [busy, onClose]);

  const toggle = (group: PendingScopeView, label: string) => {
    if (busy || !group.parentQuestionId) return;
    setChecked((prev) => {
      const set = new Set(prev[group.key] ?? []);
      if (set.has(label)) set.delete(label);
      else set.add(label);
      return { ...prev, [group.key]: [...set] };
    });
  };

  const clearAll = () => {
    if (busy) return;
    setChecked(Object.fromEntries(groups.map((group) => [group.key, []])));
  };

  const resetDefault = () => {
    if (busy) return;
    setChecked(
      Object.fromEntries(groups.map((group) => [group.key, defaultCheckedSubparts(group.subparts)])),
    );
  };

  const submittable = groups.filter((group) => Boolean(group.parentQuestionId));
  const selectedTotal = submittable.reduce(
    (total, group) => total + (checked[group.key]?.length ?? 0),
    0,
  );
  const subpartTotal = submittable.reduce((total, group) => total + group.subparts.length, 0);

  const submit = async () => {
    if (busy) return;
    if (!submittable.length) {
      toast('info', '暂时无法提交确认', '这些题组缺少父题 ID，可以到「题目」页手动编辑。');
      return;
    }
    setBusy(true);
    try {
      await beforeResolve?.();
      const selections: ScopeConfirmSelection[] = submittable.map((group) => ({
        questionId: group.parentQuestionId as string,
        subparts: group.subparts
          .map((subpart) => subpart.label)
          .filter((label) => (checked[group.key] ?? []).includes(label)),
      }));
      const updated = await window.atlas.questions.resolveScope(notebook.id, { selections });

      const processed = submittable.flatMap((group) =>
        (checked[group.key] ?? []).map((label) => `${group.parentNumber}(${label})`),
      );
      const skipped = submittable.flatMap((group) =>
        group.subparts
          .filter((subpart) => !(checked[group.key] ?? []).includes(subpart.label))
          .map((subpart) => `${group.parentNumber}(${subpart.label})`),
      );
      const detailParts: string[] = [];
      if (processed.length) {
        detailParts.push(
          `已处理：${processed.slice(0, 8).join('、')}${processed.length > 8 ? ` 等 ${processed.length} 道` : ''}`,
        );
      } else {
        detailParts.push('没有勾选任何小题，这些题组保持未处理');
      }
      if (skipped.length) {
        detailParts.push(
          `未选：${skipped.slice(0, 8).join('、')}${skipped.length > 8 ? ` 等 ${skipped.length} 道` : ''}`,
        );
      }
      onResolved(updated, {
        title: processed.length ? `已确认 ${processed.length} 道小题` : '已确认本次不处理小题',
        detail: detailParts.join('；'),
      });
    } catch (error) {
      toast('error', '确认标记范围失败', cleanError(error));
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 74 }}
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <div
        className="sheet v14-scope-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="v14-scope-title"
      >
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title" id="v14-scope-title">
              确认标记范围
            </h2>
            <p className="sheet__sub">
              这些题目的圈画/标记范围不确定，系统没有自动扩大范围。只会处理你勾选的小题，未勾选的保持不处理；
              直接关闭不会做任何变更。看不清是哪几道小题时，可以点「查看原图并框选重识」，直接在照片上框出完整题目。
            </p>
          </div>
          <button className="icon-btn" onClick={close} disabled={busy} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body">
          {groups.length === 0 ? (
            <div className="v14-scope-empty">
              <ListChecks />
              <span>当前没有等待确认的标记范围。</span>
            </div>
          ) : (
            <div className="v14-scope-list">
              {groups.map((group) => {
                const selected = checked[group.key] ?? [];
                const disabled = busy || !group.parentQuestionId;
                return (
                  <section
                    className={`v14-scope-group${group.parentQuestionId ? '' : ' is-locked'}`}
                    key={group.key}
                  >
                    <header
                      className={`v14-scope-group__head${
                        group.sourceImageId && onViewImage && !disabled ? ' is-clickable' : ''
                      }`}
                      onClick={() => {
                        if (!disabled && group.sourceImageId && onViewImage) onViewImage(group);
                      }}
                      title={
                        group.sourceImageId && onViewImage
                          ? '点击题目查看原图，可手动框选后只重新识别这一张'
                          : undefined
                      }
                    >
                      <div className="v14-scope-group__title">
                        第 <strong>{group.parentNumber}</strong> 题
                        {group.page ? <span className="chip chip--accent">P.{group.page}</span> : null}
                        <span className="v14-scope-group__state">标记范围不确定</span>
                      </div>
                      <div className="v14-scope-group__meta">
                        {group.imageLabel ? `${group.imageLabel} · ` : ''}
                        已选 {selected.length} / {group.subparts.length} 道小题
                        {group.sourceImageId && onViewImage ? (
                          <span className="v14-scope-group__open-hint">· 点击查看原图</span>
                        ) : null}
                      </div>
                    </header>

                    {group.note && (
                      <p className="v14-scope-group__note">
                        <CircleAlert />
                        <span>{group.note}</span>
                      </p>
                    )}

                    <div className="v14-scope-group__actions">
                      <button
                        className="btn btn--ghost btn--sm"
                        disabled={busy || !group.sourceImageId || !onViewImage}
                        title={
                          group.sourceImageId
                            ? '在原图上手动框选这道题，然后只重新识别这一张'
                            : '这道题没有关联的来源照片'
                        }
                        onClick={() => onViewImage?.(group)}
                      >
                        <Crop />
                        查看原图并框选重识
                      </button>
                      <span className="v14-scope-group__actions-hint">
                        照片旋转后预览会立即刷新；确认后只重新识别这一张，其他页不受影响。
                      </span>
                    </div>

                    <div className="v14-scope-subparts">
                      {group.subparts.map((subpart, index) => {
                        const isChecked = selected.includes(subpart.label);
                        const subpartId = `${group.key}-${subpart.label}-${index}`;
                        return (
                          <label
                            key={subpartId}
                            className={`v14-scope-subpart${isChecked ? ' is-checked' : ''}${
                              disabled ? ' is-disabled' : ''
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              disabled={disabled}
                              onChange={() => toggle(group, subpart.label)}
                            />
                            <span className="v14-scope-subpart__label">小题 {subpart.label}</span>
                            <span
                              className={`chip ${chipToneClass(
                                selectionStateTone(subpart.state),
                              )} v14-chip--xs`}
                            >
                              {selectionStateLabel(subpart.state)}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <div className="sheet__foot">
          <div className="v14-scope-summary">
            <span>
              将处理 <strong>{selectedTotal}</strong> / {subpartTotal} 道小题
            </span>
            <div className="v14-scope-quick">
              <button className="btn btn--ghost btn--sm" onClick={resetDefault} disabled={busy}>
                按标记恢复
              </button>
              <button className="btn btn--ghost btn--sm" onClick={clearAll} disabled={busy || selectedTotal === 0}>
                全部清除
              </button>
            </div>
          </div>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={close} disabled={busy}>
              取消
            </button>
            <button
              className="btn btn--primary"
              onClick={() => void submit()}
              disabled={busy || !submittable.length}
            >
              {busy ? <LoaderCircle className="spinner" /> : <ListChecks />}
              {busy ? '正在按勾选处理…' : '确认并处理勾选小题'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
