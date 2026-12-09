/**
 * ATLAS v1.5.2 · 全局图片查看器（含方向校正复核）
 *
 * - 点击任意原图 / 题目截图 / 裁剪预览都统一走这里：中央展示、遮罩弱化背景；
 * - 滚轮缩放（以指针为锚）、拖动平移、双指捏合、双击 fit/原始大小、适应窗口/原始大小；
 * - 加载态与失败态明确提示，可重试；
 * - v1.5.2：严格居中（用固定基准尺寸 wrapper，避免大图在 grid 中溢出/偏移）；
 * - v1.5.2：从「原图」页打开时进入方向复核模式：
 *     · 明确标注当前显示的是「标准图（已方向校正）」还是「原图（未校正）」；
 *     · 提供向左/向右/180° 旋转按钮与「方向正确，确认」按钮；
 *     · 方向待确认的图片确认后从待确认列表中移除。
 */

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
import { createPortal } from 'react-dom';
import {
  Check,
  Expand,
  ImageOff,
  LoaderCircle,
  Maximize2,
  RotateCcw,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { mediaUrl } from '../lib/format';
import type { RotationAngle } from '@shared/types';

export interface ImageViewerOrientationMeta {
  appliedRotation: RotationAngle;
  method: string;
  confidence: string;
  decision: string;
  originalWidth?: number;
  originalHeight?: number;
  standardWidth?: number;
  standardHeight?: number;
  confirmedAt?: number | null;
}

export interface ImageViewerReview {
  meta: ImageViewerOrientationMeta;
  /** 是否允许在查看器里旋转（会真正修改标准图与所有坐标）。 */
  canRotate?: boolean;
  /** 旋转回调：返回最新的方向信息；抛错时查看器显示错误。 */
  onRotate?: (delta: 90 | 180 | 270) => Promise<ImageViewerOrientationMeta | void>;
  /** 确认方向正确。 */
  onConfirm?: (options: { manualRotated: boolean }) => Promise<ImageViewerOrientationMeta | void>;
  confirmLabel?: string;
}

export interface ImageViewerOpenOptions {
  /** 相对数据根目录的图片路径（mediaUrl 会自动拼接协议）。 */
  src: string;
  title?: string;
  caption?: string;
  /** 可选原图路径：存在时可在查看器里切换「标准图 / 原图」。 */
  originalSrc?: string | null;
  /** 初始显示原图。 */
  preferOriginal?: boolean;
  /** v1.5.2：方向复核模式（原图页打开时传入）。 */
  review?: ImageViewerReview;
  /**
   * v1.5.3：在图片上标出一个归一化位置矩形（来源页定位/当前截图范围）。
   * 用于截图确认时让用户看清“选中的是页面哪一块”。
   */
  highlight?: {
    bbox: [number, number, number, number];
    label?: string;
    tone?: 'accent' | 'warning';
  } | null;
}

interface ViewerState extends ImageViewerOpenOptions {
  /** 每次打开递增，用于重试时强制重载。 */
  version: number;
}

interface ImageViewerContextValue {
  openImage: (options: ImageViewerOpenOptions) => void;
  closeImage: () => void;
  current: ViewerState | null;
}

const ImageViewerContext = createContext<ImageViewerContextValue | null>(null);

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 10;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function ImageViewerProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<ViewerState | null>(null);
  const openImage = useCallback((options: ImageViewerOpenOptions) => {
    if (!options?.src) return;
    setCurrent((prev) => ({ ...options, version: (prev?.version ?? 0) + 1 }));
  }, []);
  const closeImage = useCallback(() => setCurrent(null), []);
  const value = useMemo(
    () => ({ openImage, closeImage, current }),
    [closeImage, current, openImage],
  );
  return (
    <ImageViewerContext.Provider value={value}>
      {children}
      {current && (
        <ImageViewer
          key={`${current.src}-${current.version}`}
          state={current}
          onClose={closeImage}
        />
      )}
    </ImageViewerContext.Provider>
  );
}

export function useImageViewer(): ImageViewerContextValue {
  const context = useContext(ImageViewerContext);
  if (!context) {
    return { openImage: () => undefined, closeImage: () => undefined, current: null };
  }
  return context;
}

function rotationText(rotation: RotationAngle): string {
  if (rotation === 90) return '顺时针 90°';
  if (rotation === 180) return '180°';
  if (rotation === 270) return '逆时针 90°';
  return '未旋转';
}

function methodText(method: string): string {
  switch (method) {
    case 'exif':
      return 'EXIF';
    case 'local':
      return '本地检测';
    case 'vision':
      return '视觉判断';
    case 'analysis':
      return '主识别判定';
    case 'user':
      return '手动旋转';
    case 'legacy':
      return '旧数据补录';
    default:
      return '未检测';
  }
}

function confidenceText(confidence: string): string {
  if (confidence === 'high') return '高置信度';
  if (confidence === 'medium') return '中等置信度';
  if (confidence === 'low') return '低置信度';
  return confidence || '';
}

function ImageViewer({ state, onClose }: { state: ViewerState; onClose: () => void }) {
  const [useOriginal, setUseOriginal] = useState(Boolean(state.preferOriginal && state.originalSrc));
  const sourceRel = useOriginal && state.originalSrc ? state.originalSrc : state.src;
  const [imageVersion, setImageVersion] = useState(state.version);
  const src = `${mediaUrl(sourceRel)}?v=${imageVersion}`;
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [base, setBase] = useState({ width: 0, height: 0 });
  const [fitScale, setFitScale] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [reviewMeta, setReviewMeta] = useState<ImageViewerOrientationMeta | null>(
    state.review?.meta ?? null,
  );
  const [reviewBusy, setReviewBusy] = useState<'rotate' | 'confirm' | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(Boolean(state.review?.meta?.confirmedAt));
  /** v1.5.3：用户手动旋转过角度后，确认按钮明确变成「使用这个角度」。 */
  const [manualRotated, setManualRotated] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null);

  /** 根据舞台尺寸与自然尺寸计算“适应窗口”基准尺寸（wrapper 的基准宽高）。 */
  const computeBase = useCallback(() => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box || !natural.width || !natural.height) return;
    const padding = 40;
    const fit = Math.max(
      0.02,
      Math.min(
        (box.width - padding) / natural.width,
        (box.height - padding) / natural.height,
      ),
    );
    setFitScale(fit);
    setBase({
      width: Math.max(24, Math.round(natural.width * fit)),
      height: Math.max(24, Math.round(natural.height * fit)),
    });
  }, [natural.height, natural.width]);

  const applyFit = useCallback(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (status === 'ready') {
      computeBase();
      applyFit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  useEffect(() => {
    const onResize = () => {
      if (status === 'ready') computeBase();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [computeBase, status]);

  /** 缩放时把图片约束在视口内，避免拖出画面找不回来。 */
  const clampOffset = useCallback(
    (value: { x: number; y: number }, nextZoom: number) => {
      const box = stageRef.current?.getBoundingClientRect();
      if (!box || !base.width || !base.height) return value;
      const width = base.width * nextZoom;
      const height = base.height * nextZoom;
      const limitX = Math.max(24, width / 2 + box.width / 2 - 80);
      const limitY = Math.max(24, height / 2 + box.height / 2 - 80);
      return {
        x: clamp(value.x, -limitX, limitX),
        y: clamp(value.y, -limitY, limitY),
      };
    },
    [base.height, base.width],
  );

  const zoomAt = (factor: number, anchor?: { x: number; y: number }) => {
    const box = canvasRef.current?.getBoundingClientRect();
    setZoom((prev) => {
      const next = clamp(prev * factor, MIN_ZOOM, MAX_ZOOM);
      if (!box) return next;
      const anchorX = anchor ? anchor.x - (box.left + box.width / 2) : 0;
      const anchorY = anchor ? anchor.y - (box.top + box.height / 2) : 0;
      setOffset((prevOffset) => {
        const ratio = next / prev;
        return clampOffset(
          {
            x: anchorX - (anchorX - prevOffset.x) * ratio,
            y: anchorY - (anchorY - prevOffset.y) * ratio,
          },
          next,
        );
      });
      return next;
    });
  };

  const originalZoom = (): number => clamp(1 / Math.max(fitScale, 0.0001), MIN_ZOOM, MAX_ZOOM);

  const toggleOriginalSize = () => {
    const target = originalZoom();
    setZoom((prev) => {
      const nearOriginal = Math.abs(prev - target) < target * 0.02;
      return nearOriginal ? 1 : target;
    });
    setOffset({ x: 0, y: 0 });
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key === '0') applyFit();
      if (event.key === '1') toggleOriginalSize();
      if (event.key === '+' || event.key === '=') zoomAt(1.25);
      if (event.key === '-') zoomAt(1 / 1.25);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, zoom]);

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomAt(event.deltaY < 0 ? 1.12 : 1 / 1.12, { x: event.clientX, y: event.clientY });
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    if (pointers.current.size === 1) {
      dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
      setDragging(true);
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchRef.current = {
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        zoom,
      };
      dragRef.current = null;
    }
    event.preventDefault();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 2 && pinchRef.current) {
      const [a, b] = [...pointers.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchRef.current.distance > 0) {
        const target = clamp(
          pinchRef.current.zoom * (distance / pinchRef.current.distance),
          MIN_ZOOM,
          MAX_ZOOM,
        );
        setZoom(target);
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;
    setOffset(
      clampOffset(
        {
          x: drag.ox + (event.clientX - drag.x),
          y: drag.oy + (event.clientY - drag.y),
        },
        zoom,
      ),
    );
  };

  const endPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinchRef.current = null;
    if (pointers.current.size === 0) {
      dragRef.current = null;
      setDragging(false);
    }
  };

  const runReview = async (kind: 'rotate', delta: 90 | 180 | 270) => {
    if (!state.review?.onRotate || reviewBusy) return;
    setReviewBusy('rotate');
    setReviewError(null);
    try {
      const nextMeta = await state.review.onRotate(delta);
      if (nextMeta) setReviewMeta(nextMeta);
      setManualRotated(true);
      setUseOriginal(false);
      setStatus('loading');
      setNatural({ width: 0, height: 0 });
      setImageVersion((value) => value + 1);
      setConfirmed(Boolean(nextMeta?.confirmedAt));
      applyFit();
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : String(error));
    } finally {
      setReviewBusy(null);
    }
  };

  const runConfirm = async () => {
    if (!state.review?.onConfirm || reviewBusy) return;
    const wasManualRotated = manualRotated;
    setReviewBusy('confirm');
    setReviewError(null);
    try {
      const nextMeta = await state.review.onConfirm({ manualRotated });
      if (nextMeta) setReviewMeta(nextMeta);
      setConfirmed(true);
      // 手动纠正角度并已开始重新识别：关闭查看器，让用户看到任务进度。
      if (wasManualRotated) window.setTimeout(onClose, 600);
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : String(error));
    } finally {
      setReviewBusy(null);
    }
  };

  const toggleSource = () => {
    setUseOriginal((value) => !value);
    setStatus('loading');
    setNatural({ width: 0, height: 0 });
    setImageVersion((value) => value + 1);
  };

  const review = state.review;
  const orientationSummary = reviewMeta
    ? `${methodText(reviewMeta.method)} · ${confidenceText(reviewMeta.confidence)} · 已旋转 ${rotationText(reviewMeta.appliedRotation)}`
    : '';
  const sourceLabel = useOriginal
    ? review
      ? '当前显示：原图（未方向校正）'
      : '当前显示：原图'
    : review
      ? `当前显示：标准图（已方向校正${reviewMeta && reviewMeta.appliedRotation ? ` ${rotationText(reviewMeta.appliedRotation)}` : ''}）`
      : '当前显示：标准图';

  const toolbar = (
    <div className="image-viewer__toolbar">
      <button
        className="image-viewer__tool"
        title="缩小"
        aria-label="缩小"
        onClick={() => zoomAt(1 / 1.25)}
      >
        <ZoomOut />
      </button>
      <span className="image-viewer__zoom" aria-live="polite">
        {Math.round(zoom * 100)}%
      </span>
      <button className="image-viewer__tool" title="放大" aria-label="放大" onClick={() => zoomAt(1.25)}>
        <ZoomIn />
      </button>
      <span className="image-viewer__divider" />
      <button className="image-viewer__tool" title="适应窗口（快捷键 0）" aria-label="适应窗口" onClick={applyFit}>
        <Expand />
      </button>
      <button
        className="image-viewer__tool"
        title="原始大小（快捷键 1）"
        aria-label="原始大小"
        onClick={toggleOriginalSize}
      >
        <Maximize2 />
      </button>
      {review?.canRotate && review.onRotate && (
        <>
          <span className="image-viewer__divider" />
          <button
            className="image-viewer__tool"
            title="向左旋转 90°（只改标准图，原图保留）"
            aria-label="向左旋转 90 度"
            disabled={Boolean(reviewBusy)}
            onClick={() => void runReview('rotate', 270)}
          >
            {reviewBusy === 'rotate' ? <LoaderCircle className="spinner" /> : <RotateCcw />}
          </button>
          <button
            className="image-viewer__tool"
            title="向右旋转 90°（只改标准图，原图保留）"
            aria-label="向右旋转 90 度"
            disabled={Boolean(reviewBusy)}
            onClick={() => void runReview('rotate', 90)}
          >
            <RotateCw />
          </button>
          <button
            className="image-viewer__tool"
            title="旋转 180°"
            aria-label="旋转 180 度"
            disabled={Boolean(reviewBusy)}
            onClick={() => void runReview('rotate', 180)}
          >
            <span className="image-viewer__rotate-180">
              <RotateCw />
              <em>180</em>
            </span>
          </button>
        </>
      )}
      {state.originalSrc && (
        <>
          <span className="image-viewer__divider" />
          <button
            className={`image-viewer__tool image-viewer__tool--text${useOriginal ? ' is-active' : ''}`}
            title="在标准图（已方向校正）与导入原图（未校正）之间切换"
            onClick={toggleSource}
          >
            {useOriginal ? '原图（未校正）' : '标准图（已校正）'}
          </button>
        </>
      )}
      {review?.onConfirm && (
        <>
          <span className="image-viewer__divider" />
          <button
            className={`image-viewer__confirm${confirmed ? ' is-confirmed' : ''}`}
            disabled={Boolean(reviewBusy) || confirmed}
            title={
              confirmed
                ? '已使用当前角度'
                : manualRotated
                  ? '使用当前手动调整的角度，并重新识别这道题所在的图片'
                  : '确认系统标准图方向正常'
            }
            onClick={() => void runConfirm()}
          >
            {reviewBusy === 'confirm' ? (
              <LoaderCircle className="spinner" />
            ) : (
              <Check />
            )}
            {confirmed
              ? '已使用此角度'
              : manualRotated
                ? '使用这个角度并重新识别'
                : review.confirmLabel || '方向正确，使用这张'}
          </button>
        </>
      )}
      <span className="image-viewer__divider" />
      <button className="image-viewer__tool" title="关闭（Esc）" aria-label="关闭" onClick={onClose}>
        <X />
      </button>
    </div>
  );

  return createPortal(
    <div
      className="image-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={state.title || '图片查看器'}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="image-viewer__stage" ref={stageRef}>
        <div className="image-viewer__canvas" ref={canvasRef} style={{ width: base.width || 1, height: base.height || 1 }}>
          <div
            className="image-viewer__transform"
            style={{
              transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${zoom})`,
            }}
          >
            <img
              src={src}
              alt={state.title || state.caption || '图片预览'}
              draggable={false}
              className={`image-viewer__img${dragging ? ' is-dragging' : ''}`}
              style={{ visibility: status === 'ready' ? 'visible' : 'hidden' }}
              onLoad={(event) => {
                const image = event.currentTarget;
                setNatural({ width: image.naturalWidth, height: image.naturalHeight });
                setStatus('ready');
              }}
              onError={() => setStatus('error')}
            />
            {state.highlight && (
              <span
                className={`image-viewer__highlight is-${state.highlight.tone ?? 'accent'}`}
                style={{
                  left: `${Math.max(0, Math.min(1, state.highlight.bbox[0])) * 100}%`,
                  top: `${Math.max(0, Math.min(1, state.highlight.bbox[1])) * 100}%`,
                  width: `${Math.max(0.005, Math.min(1, state.highlight.bbox[2])) * 100}%`,
                  height: `${Math.max(0.005, Math.min(1, state.highlight.bbox[3])) * 100}%`,
                }}
              >
                {state.highlight.label && <em>{state.highlight.label}</em>}
              </span>
            )}
          </div>
        </div>
        <div
          className="image-viewer__interaction"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onDoubleClick={() => {
            const nearFit = Math.abs(zoom - 1) < 0.02;
            if (nearFit) toggleOriginalSize();
            else applyFit();
          }}
        />
        {status === 'loading' && (
          <div className="image-viewer__status">
            <LoaderCircle className="spinner" />
            <span>正在加载图片…</span>
          </div>
        )}
        {status === 'error' && (
          <div className="image-viewer__status is-error">
            <ImageOff />
            <strong>图片加载失败</strong>
            <span className="image-viewer__path">{sourceRel}</span>
            <button
              className="btn btn--soft btn--sm"
              onClick={() => {
                setStatus('loading');
                setNatural({ width: 0, height: 0 });
                setImageVersion((value) => value + 1);
              }}
            >
              重试
            </button>
          </div>
        )}
      </div>
      <div className="image-viewer__meta">
        <div className="image-viewer__meta-main">
          <strong className="truncate">{state.title || '图片预览'}</strong>
          <span className={`image-viewer__source${useOriginal ? ' is-original' : ''}`}>{sourceLabel}</span>
          {state.caption && <span className="truncate">{state.caption}</span>}
          {reviewMeta && (
            <span className="image-viewer__orientation-line">
              {orientationSummary}
              {confirmed ? ' · 已人工确认' : ' · 待确认'}
            </span>
          )}
          {reviewError && <span className="image-viewer__review-error">{reviewError}</span>}
        </div>
        {status === 'ready' && natural.width > 0 && (
          <span className="chip chip--xs">
            {natural.width} × {natural.height}
          </span>
        )}
      </div>
      {toolbar}
      <button className="image-viewer__close" aria-label="关闭" onClick={onClose}>
        <X />
      </button>
      <div className="image-viewer__hint">
        滚轮缩放 · 拖动平移 · 双击切换适应/原始大小 · Esc 关闭
        {review?.canRotate ? ' · 方向不对可直接旋转' : ''}
      </div>
    </div>,
    document.body,
  );
}
