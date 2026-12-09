import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CircleAlert,
  Crop,
  LoaderCircle,
  RotateCcw,
  RotateCw,
  Save,
  WandSparkles,
  X,
} from 'lucide-react';
import type { BBox, ImageRegion, JobStartResult, Notebook } from '@shared/types';
import { cleanError, mediaUrl } from '../lib/format';
import { LIMITS } from '@shared/limits';
import { isTaskActive, notebookBusyTextOf } from '@shared/task';
import { useApp } from '../state/AppStore';
import {
  chipToneClass,
  imagesPendingBatchReanalysis,
  orientationChip,
  orientationRecordLines,
  rotationLabel,
  type PendingScopeView,
} from '../lib/v14';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface GuideBox {
  bbox: BBox;
  label: string;
}

function clampRect(rect: Rect): Rect {
  const x = Math.max(0, Math.min(0.99, rect.x));
  const y = Math.max(0, Math.min(0.99, rect.y));
  const w = Math.max(0.02, Math.min(1 - x, rect.w));
  const h = Math.max(0.02, Math.min(1 - y, rect.h));
  return { x, y, w, h };
}

/**
 * v1.4.1：「标记范围待确认」→ 查看原图 → 手动框选 → 重新识别这一张。
 *
 * 设计要点：
 * - 显示的是标准图（已按方向校正）；旋转一律走主进程 images.rotate，
 *   返回后立即用新的图片地址刷新预览（?v=），原图永不覆盖；
 * - v1.5.3：用户拖动画框后默认「保存框选」加入批量重新识别队列，
 *   可以继续处理其他图片，最后在原图页一次性批量识别（不再每改一张就立即识别）；
 *   仍保留「仅识别这一张」作为少量修正时的快捷方式；
 * - 不画框时明确提示会按整页重新识别，避免误覆盖本页其他题目。
 */
export function ScopeImageTool({
  notebook,
  group,
  onClose,
  onNotebook,
  onStarted,
  beforeMutate,
}: {
  notebook: Notebook;
  group: PendingScopeView;
  onClose: () => void;
  onNotebook: (notebook: Notebook) => void;
  onStarted: (result: JobStartResult) => void;
  beforeMutate?: () => Promise<void>;
}) {
  const { toast, confirm, beginLocalTask, dismissTask, taskOfNotebook } = useApp();
  const [current, setCurrent] = useState<Notebook>(notebook);
  const image = useMemo(
    () => current.sourceImages.find((row) => row.id === group.sourceImageId) ?? null,
    [current, group.sourceImageId],
  );
  const [regions, setRegions] = useState<ImageRegion[]>(() => image?.regions ?? []);
  const [draft, setDraft] = useState<Rect | null>(null);
  const [mediaVersion, setMediaVersion] = useState(0);
  const [imageReady, setImageReady] = useState(false);
  const [rotating, setRotating] = useState<90 | 180 | 270 | null>(null);
  const [busy, setBusy] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startY: number } | null>(null);
  const rotationBusy = rotating !== null;
  const activeTask = taskOfNotebook(current.id);
  const busyHint = isTaskActive(activeTask) ? notebookBusyTextOf(activeTask) : null;

  const orientation = image ? orientationChip(image) : null;
  const orientationLines = image ? orientationRecordLines(image) : [];

  const guideBoxes = useMemo<GuideBox[]>(() => {
    const boxes: GuideBox[] = [];
    const scopeGroup = group.groupId
      ? current.scope?.groups.find((row) => row.id === group.groupId)
      : undefined;
    const parent = group.parentQuestionId
      ? current.questions.find((row) => row.id === group.parentQuestionId)
      : undefined;
    if (scopeGroup?.bbox) boxes.push({ bbox: scopeGroup.bbox, label: '系统估计的题组范围' });
    for (const subpart of scopeGroup?.subparts ?? []) {
      if (subpart.bbox) boxes.push({ bbox: subpart.bbox, label: `小题 ${subpart.label}` });
    }
    for (const subpart of group.subparts) {
      if (subpart.bbox && !boxes.some((box) => String(box.bbox) === String(subpart.bbox))) {
        boxes.push({ bbox: subpart.bbox, label: `小题 ${subpart.label}` });
      }
    }
    if (!boxes.length && parent?.bbox) {
      boxes.push({ bbox: parent.bbox, label: `第 ${group.parentNumber} 题` });
    }
    return boxes;
  }, [current, group]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy && !rotationBusy) onClose();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [busy, rotationBusy, onClose]);

  const pointOf = (event: React.PointerEvent): { x: number; y: number } => {
    const box = canvasRef.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)),
    };
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || busy || rotationBusy) return;
    const point = pointOf(event);
    dragRef.current = { startX: point.x, startY: point.y };
    setDraft({ x: point.x, y: point.y, w: 0.001, h: 0.001 });
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const point = pointOf(event);
    setDraft({
      x: Math.min(drag.startX, point.x),
      y: Math.min(drag.startY, point.y),
      w: Math.abs(point.x - drag.startX),
      h: Math.abs(point.y - drag.startY),
    });
  };

  const releaseCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    releaseCapture(event);
    if (!drag) return;
    const rect = draft;
    setDraft(null);
    if (!rect || rect.w < 0.025 || rect.h < 0.02) return;
    if (regions.length >= LIMITS.regionsPerImage) {
      toast('info', `最多框选 ${LIMITS.regionsPerImage} 个区域`, '可以删除已有框后再画一个');
      return;
    }
    setRegions((prev) => [
      ...prev,
      { id: crypto.randomUUID(), ...clampRect(rect), createdAt: Date.now() },
    ]);
  };

  const removeRegion = (id: string) => {
    if (busy || rotationBusy) return;
    setRegions((prev) => prev.filter((row) => row.id !== id));
  };

  const rotate = async (delta: 90 | 180 | 270) => {
    if (!image || rotationBusy || busy) return;
    setRotating(delta);
    try {
      await beforeMutate?.();
      const updated = await window.atlas.images.rotate(current.id, image.id, delta);
      const nextImage = updated.sourceImages.find((row) => row.id === image.id);
      if (!nextImage) throw new Error('主进程没有返回更新后的图片');
      setCurrent(updated);
      setRegions(nextImage.regions ?? []);
      setDraft(null);
      dragRef.current = null;
      setImageReady(false);
      setMediaVersion((value) => value + 1);
      onNotebook(updated);
      toast('success', `已旋转 ${rotationLabel(delta)}`, '预览已刷新为标准方向，原图仍保留');
    } catch (error) {
      toast('error', '旋转图片失败', cleanError(error));
    } finally {
      setRotating(null);
    }
  };

  const confirmWholePageIfNeeded = async (): Promise<boolean> => {
    if (regions.length > 0) return true;
    return confirm({
      title: '没有画框，按整页处理？',
      message:
        '你还没有在图片上画框。继续会把整张照片加入待重新识别队列，可能会重新生成这一页上的其他题目；其他页面不受影响。',
      confirmLabel: '按整页加入队列',
      cancelLabel: '返回画框',
    });
  };

  /** 保存框选，加入批量识别队列（不立即消耗 API）。 */
  const saveForBatch = async () => {
    if (!image || busy || rotationBusy) return;
    if (!(await confirmWholePageIfNeeded())) return;
    setBusy(true);
    try {
      await beforeMutate?.();
      const updated = await window.atlas.images.saveAnnotations(
        current.id,
        image.id,
        regions,
        image.markings ?? [],
      );
      setCurrent(updated);
      onNotebook(updated);
      const queued = imagesPendingBatchReanalysis(updated.sourceImages).length;
      toast(
        'success',
        '框选已保存',
        `已加入批量识别队列（共 ${queued} 张）。继续框选其他图片，全部改完后到原图页点「批量重新识别」。`,
      );
      onClose();
    } catch (error) {
      toast('error', '保存框选失败', cleanError(error));
      setBusy(false);
    }
  };

  /** 兼容旧习惯：只立即重新识别这一张。 */
  const recognizeOne = async () => {
    if (!image || busy || rotationBusy) return;
    if (!(await confirmWholePageIfNeeded())) return;
    setBusy(true);
    const localTaskId = beginLocalTask(
      'analyze-image',
      current.id,
      1,
      '正在准备重新识别这一张…',
    );
    try {
      await beforeMutate?.();
      await window.atlas.images.saveAnnotations(
        current.id,
        image.id,
        regions,
        image.markings ?? [],
      );
      const started = await window.atlas.jobs.analyzeImage(current.id, image.id, localTaskId);
      onStarted(started);
      toast(
        'info',
        '已开始重新识别这一张',
        regions.length
          ? `只处理框选的 ${regions.length} 个区域，其他页面的结果保持不变。`
          : '未画框，按整页重新识别。',
      );
      onClose();
    } catch (error) {
      void dismissTask(localTaskId);
      const message = cleanError(error);
      toast(
        'error',
        '重新识别失败',
        /API Key|模型|设置/i.test(message)
          ? `框选已保存；${message}。配置好 API Key 后再点一次即可重新识别。`
          : message,
      );
      setBusy(false);
    }
  };

  if (!image) {
    return createPortal(
      <div className="overlay" style={{ zIndex: 76 }} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
        <div className="sheet" style={{ width: 'min(560px, 92vw)' }}>
          <div className="sheet__head">
            <div>
              <h2 className="sheet__title">找不到来源图片</h2>
              <p className="sheet__sub">这道题没有关联的原始照片，无法从这里框选重识。可以到「题目」页手动处理。</p>
            </div>
            <button className="icon-btn" onClick={onClose} aria-label="关闭">
              <X />
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  const mediaKey = `${image.orientation?.appliedRotation ?? 0}-${image.width}x${image.height}-${mediaVersion}`;

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 76 }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy && !rotationBusy) onClose();
      }}
    >
      <div className="sheet v14-scope-image-tool" style={{ width: 'min(1080px, 95vw)' }}>
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title">框选并重新识别这道题</h2>
            <p className="sheet__sub">
              这是<strong>第 {group.parentNumber} 题</strong>
              {group.page ? `（P.${group.page}）` : ''}所在的标准图片。
              按住图片拖动即可框选，支持多个框；系统只会识别框内的内容。旋转按钮会立即刷新预览。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy || rotationBusy} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body">
          <div className="v14-orient-bar">
            <div className="v14-orient-bar__main">
              <span className="v14-orient-bar__title">
                <RotateCw />
                当前方向
              </span>
              {orientation ? (
                <>
                  <span className={`chip ${chipToneClass(orientation.tone)} v14-orient-bar__chip`} title={orientation.title}>
                    {orientation.label}
                  </span>
                  <span className="v14-orient-bar__meta" title={orientationLines.join('\n')}>
                    {orientationLines[0]}
                  </span>
                </>
              ) : null}
            </div>
            <div className="v14-orient-bar__actions">
              <button
                className="btn btn--sm"
                title="向左旋转 90°"
                disabled={rotationBusy || busy}
                onClick={() => void rotate(270)}
              >
                {rotating === 270 ? <LoaderCircle className="spinner" /> : <RotateCcw />}
                向左 90°
              </button>
              <button
                className="btn btn--sm"
                title="向右旋转 90°"
                disabled={rotationBusy || busy}
                onClick={() => void rotate(90)}
              >
                {rotating === 90 ? <LoaderCircle className="spinner" /> : <RotateCw />}
                向右 90°
              </button>
              <button
                className="btn btn--sm"
                title="旋转 180°"
                disabled={rotationBusy || busy}
                onClick={() => void rotate(180)}
              >
                {rotating === 180 ? <LoaderCircle className="spinner" /> : <RotateCw />}
                180°
              </button>
            </div>
          </div>

          <div className="v14-scope-image-tool__hint">
            <Crop />
            <span>
              黄色的虚线框是系统估计的题目位置，仅供参考。请拖动鼠标画出完整题目区域
              （题号、题干、选项、公式、图形都要包含）。点「保存框选」只会加入批量识别队列，
              可以继续框选其他图片，最后到原图页一次性批量识别；需要马上处理这一张时再点「仅识别这一张」。
            </span>
          </div>
          {busyHint && (
            <div className="busy-guard-banner">
              <LoaderCircle className="spinner" />
              <span>{busyHint}</span>
            </div>
          )}

          <div className="region-editor v14-scope-image-tool__editor">
            <div className="region-editor__stage">
              <div
                className={`region-canvas v14-scope-image-canvas${imageReady ? ' is-ready' : ''}`}
                ref={canvasRef}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              >
                <img
                  src={`${mediaUrl(image.relPath)}?v=${mediaKey}`}
                  alt={image.fileName}
                  draggable={false}
                  onLoad={() => setImageReady(true)}
                />
                <div className="region-canvas__shade" />
                {guideBoxes.map((box, index) => (
                  <span
                    key={`guide-${index}`}
                    className="v14-guide-box"
                    style={{
                      left: `${box.bbox[0] * 100}%`,
                      top: `${box.bbox[1] * 100}%`,
                      width: `${box.bbox[2] * 100}%`,
                      height: `${box.bbox[3] * 100}%`,
                    }}
                  >
                    <em className="v14-guide-box__label">{box.label}</em>
                  </span>
                ))}
                {regions.map((region, index) => (
                  <span
                    key={region.id}
                    className="region-box is-static"
                    style={{
                      left: `${region.x * 100}%`,
                      top: `${region.y * 100}%`,
                      width: `${region.w * 100}%`,
                      height: `${region.h * 100}%`,
                      pointerEvents: 'auto',
                    }}
                  >
                    <span className="region-box__label">框 {index + 1}</span>
                    <button
                      className="region-box__close"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        removeRegion(region.id);
                      }}
                      disabled={busy || rotationBusy}
                      aria-label="删除框"
                    >
                      <X />
                    </button>
                  </span>
                ))}
                {draft && (
                  <span
                    className="region-box is-draft"
                    style={{
                      left: `${draft.x * 100}%`,
                      top: `${draft.y * 100}%`,
                      width: `${draft.w * 100}%`,
                      height: `${draft.h * 100}%`,
                      pointerEvents: 'none',
                    }}
                  >
                    <span className="region-box__label">新框</span>
                  </span>
                )}
              </div>
            </div>
          </div>

          <p className="v14-scope-image-tool__note">
            <CircleAlert />
            <span>
              确认后只重新识别这张照片：该页「待确认」的占位题和框内旧结果会被替换，其他页面和其他题目保持不变。
              没有配置 API Key 时，框选会先保存，配置好后可以再点一次。
            </span>
          </p>
        </div>

        <div className="sheet__foot">
          <div className="v14-scope-summary">
            <span>
              已画 <strong>{regions.length}</strong> 个框
              {regions.length === 0 ? '（不画框将重新识别整页）' : ' · 只处理框内内容'}
            </span>
          </div>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={onClose} disabled={busy || rotationBusy}>
              取消
            </button>
            <button
              className="btn btn--soft"
              onClick={() => void recognizeOne()}
              disabled={busy || rotationBusy || Boolean(busyHint)}
              title="只立即重新识别这一张（旧流程）"
            >
              <WandSparkles />
              仅识别这一张
            </button>
            <button
              className="btn btn--primary"
              onClick={() => void saveForBatch()}
              disabled={busy || rotationBusy || Boolean(busyHint)}
              title={busyHint ?? undefined}
            >
              {busy ? <LoaderCircle className="spinner" /> : <Save />}
              {busy ? '正在保存…' : '保存框选（加入批量识别）'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
