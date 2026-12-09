/**
 * ATLAS v1.5 · 截图人工确认弹窗
 *
 * 当自动截图没有达到可信标准（整页兜底 / 待核对 / 未找到）时，
 * 不擅自附一张可能错误的图，而是给用户明确入口：
 *   确认当前截图 / 重新框选 / 重新识别 / 暂时跳过。
 * 处理期间其他已完成题目继续可用，进度随时保存。
 */

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CircleAlert,
  CircleCheck,
  Crop,
  ImageOff,
  LoaderCircle,
  ScanSearch,
  SkipForward,
  X,
} from 'lucide-react';
import type { Notebook, QuestionItem, ScreenshotStatus } from '@shared/types';
import { collectScreenshotConsults, screenshotConsultReason } from '@shared/screenshot';
import { mediaUrl, cleanError } from '../lib/format';
import { useApp } from '../state/AppStore';
import { useImageViewer } from './ImageViewer';
import { SCREENSHOT_STATUS_META } from '../lib/v14';
import { isTaskActive, notebookBusyTextOf } from '@shared/task';

function statusTone(status: ScreenshotStatus): 'danger' | 'warn' | 'info' {
  if (status === 'NOT_FOUND') return 'danger';
  if (status === 'PENDING_REVIEW') return 'warn';
  return 'warn';
}

export function ScreenshotConfirmDialog({
  notebook,
  onClose,
  onNotebook,
  onEditScreenshot,
  beforeMutate,
}: {
  notebook: Notebook;
  onClose: () => void;
  onNotebook: (notebook: Notebook) => void;
  /** 打开人工截图编辑器（父组件负责渲染编辑器）。 */
  onEditScreenshot: (question: QuestionItem) => void;
  beforeMutate?: () => Promise<void>;
}) {
  const { toast, taskOfNotebook } = useApp();
  const { openImage } = useImageViewer();
  const [busyId, setBusyId] = useState<string | null>(null);
  const task = taskOfNotebook(notebook.id);
  const busyHint = isTaskActive(task) ? notebookBusyTextOf(task) : null;
  const [resolved, setResolved] = useState<Set<string>>(() => new Set());
  const consults = useMemo(
    () =>
      collectScreenshotConsults(notebook.questions).filter(
        (question) => !resolved.has(question.id),
      ),
    [notebook.questions, resolved],
  );
  const totalCounts = useMemo(() => {
    const counts: Record<string, number> = { PAGE_FALLBACK: 0, PENDING_REVIEW: 0, NOT_FOUND: 0 };
    for (const question of consults) {
      const status = question.screenshotStatus ?? question.trace?.screenshot.status;
      if (status && counts[status] != null) counts[status] += 1;
    }
    return counts;
  }, [consults]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyId) onClose();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [busyId, onClose]);

  const run = async (question: QuestionItem, action: 'confirm' | 'skip' | 'recrop') => {
    if (busyId) return;
    setBusyId(question.id);
    try {
      await beforeMutate?.();
      let updated: Notebook;
      if (action === 'confirm') {
        updated = await window.atlas.questions.confirmScreenshot(notebook.id, question.id);
        toast('success', `已确认第 ${question.number} 题截图`, '导出 Word 时会使用这张截图');
      } else if (action === 'skip') {
        updated = await window.atlas.questions.skipScreenshot(notebook.id, question.id);
        toast('info', `已暂时跳过第 ${question.number} 题`, '截图保持现状，之后还可以再处理');
      } else {
        updated = await window.atlas.questions.recrop(notebook.id, question.id);
        const next = updated.questions.find((row) => row.id === question.id);
        const status = next?.screenshotStatus;
        if (status === 'MATCHED' || status === 'RECOVERED') {
          toast('success', `第 ${question.number} 题截图已重新获取`, '可以点「确认截图」保留这张图');
        } else {
          toast(
            'info',
            `第 ${question.number} 题截图仍不确定`,
            '可以换一张图人工框选，或暂时跳过',
            undefined,
            { warning: true },
          );
        }
      }
      onNotebook(updated);
      setResolved((prev) => new Set(prev).add(question.id));
    } catch (error) {
      toast('error', '处理失败', cleanError(error));
    } finally {
      setBusyId(null);
    }
  };

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 74 }}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className="sheet v14-scope-sheet screenshot-confirm-sheet" role="dialog" aria-modal="true" aria-label="确认原题截图">
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title">确认原题截图</h2>
            <p className="sheet__sub">
              这些题目的自动截图没有达到可信标准，系统没有把它们当成精准截图使用。
              可以确认当前截图、重新人工框选、重新识别，或暂时跳过；未处理的题目保持原状。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body">
          {busyHint && (
            <div className="busy-guard-banner">
              <LoaderCircle className="spinner" />
              <span>{busyHint}</span>
            </div>
          )}
          <div className="screenshot-confirm__summary">
            <span className="chip chip--orange">待确认 {consults.length} 道</span>
            {totalCounts.PAGE_FALLBACK > 0 && <span className="chip">整页兜底 {totalCounts.PAGE_FALLBACK}</span>}
            {totalCounts.PENDING_REVIEW > 0 && <span className="chip">待核对 {totalCounts.PENDING_REVIEW}</span>}
            {totalCounts.NOT_FOUND > 0 && <span className="chip">未找到 {totalCounts.NOT_FOUND}</span>}
          </div>

          {consults.length === 0 ? (
            <div className="v14-scope-empty">
              <CircleCheck />
              <span>当前没有等待确认的截图。已完成的题目可以直接继续使用。</span>
            </div>
          ) : (
            <div className="screenshot-confirm__list">
              {consults.map((question) => {
                const status =
                  question.screenshotStatus ?? question.trace?.screenshot.status ?? 'PENDING_REVIEW';
                const meta = SCREENSHOT_STATUS_META[status];
                const disabled = Boolean(busyId) || Boolean(busyHint);
                const sourceImage = notebook.sourceImages.find(
                  (row) =>
                    row.id === (question.trace?.sourceImageId ?? question.sourceImageId),
                );
                const sourceBBox =
                  question.trace?.screenshot.bbox ?? question.bbox ?? null;
                return (
                  <section className={`screenshot-confirm__item is-${statusTone(status)}`} key={question.id}>
                    <div className="screenshot-confirm__preview">
                      {question.image ? (
                        <button
                          className="screenshot-confirm__thumb"
                          onClick={() =>
                            openImage({
                              src: question.image as string,
                              title: `第 ${question.number} 题截图`,
                              caption: '当前自动截图（点击放大核对）',
                            })
                          }
                          title="查看当前截图"
                        >
                          <img src={mediaUrl(question.image)} alt={`第 ${question.number} 题截图`} draggable={false} />
                        </button>
                      ) : (
                        <span className="screenshot-confirm__thumb is-empty">
                          <ImageOff />
                        </span>
                      )}
                    </div>
                    <div className="screenshot-confirm__source">
                      {sourceImage && sourceBBox ? (
                        <button
                          className="screenshot-confirm__source-thumb"
                          title="查看来源页，并高亮本题当前选取范围"
                          onClick={() =>
                            openImage({
                              src: sourceImage.relPath,
                              originalSrc: sourceImage.originalRelPath ?? null,
                              title: `第 ${question.number} 题 · 来源页`,
                              caption:
                                status === 'PAGE_FALLBACK'
                                  ? '整页兜底截图：红框为系统估计的本题位置'
                                  : '红框为当前截图在来源页上的选取范围',
                              highlight: {
                                bbox: sourceBBox as [number, number, number, number],
                                label: '当前选取',
                                tone: 'accent',
                              },
                            })
                          }
                        >
                          <img
                            src={mediaUrl(
                              sourceImage.thumbRelPath || sourceImage.relPath,
                            )}
                            alt={`第 ${question.number} 题来源页`}
                            draggable={false}
                          />
                          <span
                            className="screenshot-confirm__source-box"
                            style={{
                              left: `${Math.max(0, Math.min(1, sourceBBox[0])) * 100}%`,
                              top: `${Math.max(0, Math.min(1, sourceBBox[1])) * 100}%`,
                              width: `${Math.max(0.005, Math.min(1, sourceBBox[2])) * 100}%`,
                              height: `${Math.max(0.005, Math.min(1, sourceBBox[3])) * 100}%`,
                            }}
                          />
                          <span className="screenshot-confirm__source-caption">
                            来源页{sourceImage.page ? ` P.${sourceImage.page}` : ''} · 红框=选取范围
                          </span>
                        </button>
                      ) : (
                        <span className="screenshot-confirm__source-empty">
                          <ImageOff />
                          没有来源页定位
                        </span>
                      )}
                    </div>
                    <div className="screenshot-confirm__main">
                      <div className="screenshot-confirm__title">
                        <strong>第 {question.number} 题</strong>
                        {question.page ? <span className="chip chip--accent">P.{question.page}</span> : null}
                        <span className="chip chip--orange">{meta.label}</span>
                      </div>
                      <p className="screenshot-confirm__reason">
                        <CircleAlert />
                        <span>{screenshotConsultReason(question)}</span>
                      </p>
                      <div className="screenshot-confirm__actions">
                        <button
                          className="btn btn--sm btn--soft"
                          disabled={disabled || !question.image}
                          title="确认当前截图正确，之后导出会使用它"
                          onClick={() => void run(question, 'confirm')}
                        >
                          {busyId === question.id ? <LoaderCircle className="spinner" /> : <CircleCheck />}
                          确认截图
                        </button>
                        <button
                          className="btn btn--sm btn--ghost"
                          disabled={disabled || !question.sourceImageId}
                          title="在原图上人工框选这道题"
                          onClick={() => onEditScreenshot(question)}
                        >
                          <Crop />
                          重新框选
                        </button>
                        <button
                          className="btn btn--sm btn--ghost"
                          disabled={disabled || !question.sourceImageId}
                          title="重新运行截图恢复（会调用视觉模型，产生 token 消耗）"
                          onClick={() => void run(question, 'recrop')}
                        >
                          <ScanSearch />
                          重新识别
                        </button>
                        <button
                          className="btn btn--sm btn--ghost"
                          disabled={disabled}
                          title="暂时跳过，保留现状，之后还能再处理"
                          onClick={() => void run(question, 'skip')}
                        >
                          <SkipForward />
                          暂时跳过
                        </button>
                      </div>
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <div className="sheet__foot">
          <div className="v14-scope-summary">
            <span>已处理 {resolved.size} 道 · 其他题目不受影响</span>
          </div>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
