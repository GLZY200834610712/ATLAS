import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Crop,
  Expand,
  Hand,
  Highlighter,
  LoaderCircle,
  RotateCcw,
  RotateCw,
  SquareDashed,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { ImageRegion, Notebook, SourceImage, UserMarking } from '@shared/types';
import { mediaUrl, cleanError } from '../lib/format';
import { useApp } from '../state/AppStore';
import { chipToneClass, orientationChip, orientationRecordLines, rotationLabel } from '../lib/v14';
import { LIMITS } from '@shared/limits';
import { isTaskActive, notebookBusyTextOf } from '@shared/task';
import '../styles/region-editor-zoom.css';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface DraftLine {
  x1: number;
  x2: number;
  y: number;
}

type DragMode =
  | { type: 'draw'; startX: number; startY: number }
  | { type: 'move'; id: string; offsetX: number; offsetY: number; snapshot: ImageRegion }
  | { type: 'resize'; id: string; startX: number; startY: number; snapshot: ImageRegion };

/** 缩放/平移视图：zoom=1 为适应窗口，x/y 是画布中心相对舞台中心的像素偏移。 */
interface ViewTransform {
  zoom: number;
  x: number;
  y: number;
}

interface PanDrag {
  startX: number;
  startY: number;
  originX: number;
  originY: number;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.25;
/** 滚轮灵敏度：每 100 单位 deltaY 约缩放 1.16 倍。 */
const WHEEL_ZOOM_SPEED = 0.0015;
const FIT_VIEW: ViewTransform = { zoom: 1, x: 0, y: 0 };

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampRect(rect: Rect): Rect {
  const x = Math.max(0, Math.min(0.99, rect.x));
  const y = Math.max(0, Math.min(0.99, rect.y));
  const w = Math.max(0.02, Math.min(1 - x, rect.w));
  const h = Math.max(0.02, Math.min(1 - y, rect.h));
  return { x, y, w, h };
}

export function RegionEditor({
  notebookId,
  image,
  onClose,
  onSaved,
  onUpdated,
  onBeforeMutate,
}: {
  notebookId: string;
  image: SourceImage;
  onClose: () => void;
  onSaved: (notebook: Notebook) => void;
  /** v1.4：旋转等主进程改动后刷新上层 notebook，但不关闭编辑器 */
  onUpdated?: (notebook: Notebook) => void;
  /** v1.4：调主进程前先把上层未落盘的编辑 flush 掉，避免旋转结果覆盖本地修改 */
  onBeforeMutate?: () => Promise<void>;
}) {
  const { toast, settings, taskOfNotebook } = useApp();
  const [currentImage, setCurrentImage] = useState<SourceImage>(image);
  const [mode, setMode] = useState<'region' | 'line'>('region');
  const [regions, setRegions] = useState<ImageRegion[]>(image.regions ?? []);
  const [markings, setMarkings] = useState<UserMarking[]>(image.markings ?? []);
  const [draft, setDraft] = useState<Rect | null>(null);
  const [draftLine, setDraftLine] = useState<DraftLine | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reading, setReading] = useState(false);
  const [rotating, setRotating] = useState<90 | 180 | 270 | null>(null);
  const [mediaVersion, setMediaVersion] = useState(0);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragMode | null>(null);
  const lineRef = useRef<{ startX: number; y: number } | null>(null);
  const [imageReady, setImageReady] = useState(false);
  const [view, setView] = useState<ViewTransform>(FIT_VIEW);
  const viewRef = useRef<ViewTransform>(FIT_VIEW);
  const [handMode, setHandMode] = useState(false);
  const [panning, setPanning] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<PanDrag | null>(null);
  const spaceRef = useRef(false);

  const applyView = useCallback((next: ViewTransform) => {
    viewRef.current = next;
    setView(next);
  }, []);

  /** 舞台可见区域 + 画布布局尺寸（未缩放的 rect）。画布未加载时返回 null。 */
  const measureZoomArea = useCallback(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return null;
    const canvasWidth = canvas.offsetWidth;
    const canvasHeight = canvas.offsetHeight;
    const viewWidth = stage.clientWidth;
    const viewHeight = stage.clientHeight;
    if (!canvasWidth || !canvasHeight || !viewWidth || !viewHeight) return null;
    const box = stage.getBoundingClientRect();
    // 画布是舞台里的 flex 居中子项，transform-origin 为画布中心，
    // 所以「画布布局中心」始终等于「舞台中心」，锚点与限位都按舞台中心算。
    return {
      centerX: box.left + box.width / 2,
      centerY: box.top + box.height / 2,
      viewWidth,
      viewHeight,
      canvasWidth,
      canvasHeight,
    };
  }, []);

  /** 限制平移范围：放大后画布可以贴边，但不能被完全拖出舞台。 */
  const clampView = useCallback(
    (next: ViewTransform): ViewTransform => {
      const zoom = clampNumber(next.zoom, MIN_ZOOM, MAX_ZOOM);
      const area = measureZoomArea();
      if (!area) return { zoom, x: 0, y: 0 };
      const limitX = Math.max(0, (area.canvasWidth * zoom - area.viewWidth) / 2);
      const limitY = Math.max(0, (area.canvasHeight * zoom - area.viewHeight) / 2);
      return {
        zoom,
        x: clampNumber(next.x, -limitX, limitX),
        y: clampNumber(next.y, -limitY, limitY),
      };
    },
    [measureZoomArea],
  );

  /** 以屏幕点为锚缩放：锚点下的图片内容尽量保持不动。 */
  const zoomTo = useCallback(
    (targetZoom: number, anchor?: { x: number; y: number }) => {
      const current = viewRef.current;
      const nextZoom = clampNumber(targetZoom, MIN_ZOOM, MAX_ZOOM);
      if (!Number.isFinite(nextZoom) || Math.abs(nextZoom - current.zoom) < 0.0005) return;
      let anchorX = 0;
      let anchorY = 0;
      if (anchor) {
        const area = measureZoomArea();
        if (area) {
          anchorX = anchor.x - area.centerX;
          anchorY = anchor.y - area.centerY;
        }
      }
      const ratio = nextZoom / current.zoom;
      // 屏幕位置 = 舞台中心 + 平移 + (归一化坐标 - 0.5) × 画布尺寸 × 缩放；
      // 令锚点在缩放前后落在同一屏幕位置，即可解出新的平移量。
      applyView(
        clampView({
          zoom: nextZoom,
          x: anchorX - (anchorX - current.x) * ratio,
          y: anchorY - (anchorY - current.y) * ratio,
        }),
      );
    },
    [applyView, clampView, measureZoomArea],
  );

  const stepZoom = useCallback(
    (factor: number) => {
      zoomTo(viewRef.current.zoom * factor);
    },
    [zoomTo],
  );

  const fitView = useCallback(() => applyView(FIT_VIEW), [applyView]);

  const toggleHandMode = () => {
    const next = !handMode;
    setHandMode(next);
    // 切换抓手时取消进行中的草稿/拖动，避免留下画到一半的残留。
    dragRef.current = null;
    lineRef.current = null;
    panRef.current = null;
    setPanning(false);
    setDraft(null);
    setDraftLine(null);
  };

  const activeTask = taskOfNotebook(notebookId);
  const busyHint = isTaskActive(activeTask) ? notebookBusyTextOf(activeTask) : null;
  /** v1.5：大量标记时分页显示，避免一次渲染几百个 DOM 造成卡顿。 */
  const [showAllRegions, setShowAllRegions] = useState(false);
  const [showAllMarkings, setShowAllMarkings] = useState(false);
  const orientation = orientationChip(currentImage);
  const orientationLines = orientationRecordLines(currentImage);
  const rotationBusy = rotating !== null;

  /**
   * 手动旋转一律走主进程 IPC（images.rotate）：主进程从原图重新生成标准图，
   * 并用 shared/coords 同步所有题目/画书/框选坐标，再重裁截图。
   * 前端不自行旋转图片，避免坐标与截图对不上。
   */
  const rotate = async (delta: 90 | 180 | 270) => {
    if (rotationBusy || saving) return;
    setRotating(delta);
    try {
      await onBeforeMutate?.();
      const updated = await window.atlas.images.rotate(notebookId, image.id, delta);
      const next = updated.sourceImages.find((row) => row.id === image.id);
      if (!next) throw new Error('主进程没有返回更新后的图片');
      setCurrentImage(next);
      setRegions(next.regions ?? []);
      setMarkings(next.markings ?? []);
      setDraft(null);
      setDraftLine(null);
      setSelected(null);
      dragRef.current = null;
      lineRef.current = null;
      panRef.current = null;
      setPanning(false);
      // 旋转后画布尺寸/方向都变了，缩放与平移重置为适应窗口。
      fitView();
      setImageReady(false);
      setMediaVersion((value) => value + 1);
      onUpdated?.(updated);
      toast('success', `已旋转 ${rotationLabel(delta)}`, '原图保留，标准图与题目坐标、截图已同步更新');
    } catch (error) {
      toast('error', '旋转图片失败', cleanError(error));
    } finally {
      setRotating(null);
    }
  };

  /** 滚轮缩放：必须用原生监听 + passive:false，否则无法 preventDefault，页面会跟着滚动。 */
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1;
      const delta = event.deltaY * unit;
      if (!delta) return;
      zoomTo(viewRef.current.zoom * Math.exp(-delta * WHEEL_ZOOM_SPEED), {
        x: event.clientX,
        y: event.clientY,
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  /** 键盘：+/- 缩放、0 适应窗口；按住空格可临时平移（输入框内不拦截）。 */
  useEffect(() => {
    const isEditable = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === ' ') {
        if (isEditable(event.target)) return;
        if (!event.repeat) {
          spaceRef.current = true;
          setSpaceHeld(true);
        }
        event.preventDefault();
        return;
      }
      if (isEditable(event.target)) return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        stepZoom(ZOOM_STEP);
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        stepZoom(1 / ZOOM_STEP);
      } else if (event.key === '0') {
        event.preventDefault();
        fitView();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== ' ') return;
      spaceRef.current = false;
      setSpaceHeld(false);
    };
    const onBlur = () => {
      spaceRef.current = false;
      setSpaceHeld(false);
      panRef.current = null;
      setPanning(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [fitView, stepZoom]);

  /** 舞台尺寸变化（窗口缩放 / 图片重新加载）后，把视图重新约束回可视范围。 */
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const current = viewRef.current;
      if (current.zoom === 1 && current.x === 0 && current.y === 0) return;
      applyView(clampView(current));
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [applyView, clampView]);

  useEffect(() => {
    if (!imageReady) return;
    const current = viewRef.current;
    if (current.zoom === 1 && current.x === 0 && current.y === 0) return;
    applyView(clampView(current));
  }, [applyView, clampView, imageReady]);

  const pointOf = (event: React.PointerEvent): { x: number; y: number } => {
    const box = canvasRef.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)),
    };
  };

  const startPan = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    panRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
    };
    setPanning(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    // 抓手模式、按住空格、鼠标中键：优先平移，不画框也不移动框。
    if (handMode || spaceRef.current || event.button === 1) {
      if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 1) return;
      startPan(event);
      return;
    }
    if (event.button !== 0) return;
    if (mode === 'line') {
      const point = pointOf(event);
      lineRef.current = { startX: point.x, y: point.y };
      setDraftLine({ x1: point.x, x2: point.x, y: point.y });
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    const target = event.target as HTMLElement;
    const regionId = target.closest<HTMLElement>('[data-region-id]')?.dataset.regionId;
    if (regionId) {
      const region = regions.find((row) => row.id === regionId);
      if (!region) return;
      setSelected(regionId);
      const point = pointOf(event);
      if (target.closest('[data-resize-handle]')) {
        dragRef.current = { type: 'resize', id: regionId, startX: point.x, startY: point.y, snapshot: region };
      } else {
        dragRef.current = {
          type: 'move',
          id: regionId,
          offsetX: point.x - region.x,
          offsetY: point.y - region.y,
          snapshot: region,
        };
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    const point = pointOf(event);
    dragRef.current = { type: 'draw', startX: point.x, startY: point.y };
    setDraft({ x: point.x, y: point.y, w: 0.001, h: 0.001 });
    setSelected(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (pan) {
      const current = viewRef.current;
      applyView(
        clampView({
          zoom: current.zoom,
          x: pan.originX + (event.clientX - pan.startX),
          y: pan.originY + (event.clientY - pan.startY),
        }),
      );
      return;
    }
    if (mode === 'line') {
      const start = lineRef.current;
      if (!start) return;
      const point = pointOf(event);
      setDraftLine({
        x1: Math.min(start.startX, point.x),
        x2: Math.max(start.startX, point.x),
        y: start.y,
      });
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;
    const point = pointOf(event);
    if (drag.type === 'draw') {
      const x = Math.min(drag.startX, point.x);
      const y = Math.min(drag.startY, point.y);
      setDraft({ x, y, w: Math.abs(point.x - drag.startX), h: Math.abs(point.y - drag.startY) });
      return;
    }
    if (drag.type === 'move') {
      const next = clampRect({
        x: point.x - drag.offsetX,
        y: point.y - drag.offsetY,
        w: drag.snapshot.w,
        h: drag.snapshot.h,
      });
      setRegions((prev) => prev.map((row) => (row.id === drag.id ? { ...row, ...next } : row)));
      return;
    }
    const next = clampRect({
      x: drag.snapshot.x,
      y: drag.snapshot.y,
      w: point.x - drag.snapshot.x,
      h: point.y - drag.snapshot.y,
    });
    setRegions((prev) => prev.map((row) => (row.id === drag.id ? { ...row, ...next } : row)));
  };

  const releaseCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (panRef.current) {
      panRef.current = null;
      setPanning(false);
      releaseCapture(event);
      return;
    }
    if (mode === 'line') {
      const line = draftLine;
      lineRef.current = null;
      setDraftLine(null);
      releaseCapture(event);
      if (!line || line.x2 - line.x1 < 0.025) return;
      const marking: UserMarking = {
        id: crypto.randomUUID(),
        x1: Number(line.x1.toFixed(4)),
        x2: Number(line.x2.toFixed(4)),
        y: Number(line.y.toFixed(4)),
        note: '',
        createdAt: Date.now(),
      };
      setMarkings((prev) => [...prev, marking].slice(0, LIMITS.markingsPerImage));
      return;
    }
    const drag = dragRef.current;
    dragRef.current = null;
    releaseCapture(event);
    if (drag?.type === 'draw') {
      const rect = draft;
      setDraft(null);
      if (!rect || rect.w < 0.025 || rect.h < 0.02) return;
      if (regions.length >= LIMITS.regionsPerImage) {
        toast('info', `最多框选 ${LIMITS.regionsPerImage} 个区域`, '可以删除已有框后再画一个');
        return;
      }
      const region: ImageRegion = {
        id: crypto.randomUUID(),
        ...clampRect(rect),
        createdAt: Date.now(),
      };
      setRegions((prev) => [...prev, region]);
      setSelected(region.id);
    }
  };

  const removeRegion = (id: string) => {
    setRegions((prev) => prev.filter((row) => row.id !== id));
    setSelected((current) => (current === id ? null : current));
  };

  const removeMarking = (id: string) => {
    setMarkings((prev) => prev.filter((row) => row.id !== id));
  };

  const updateMarkingNote = (id: string, note: string) => {
    setMarkings((prev) => prev.map((row) => (row.id === id ? { ...row, note } : row)));
  };

  const save = async () => {
    if (saving || rotationBusy) return;
    setSaving(true);
    try {
      let notebook = await window.atlas.images.saveAnnotations(notebookId, image.id, regions, markings);
      let readCount = 0;
      if (markings.length > 0 && settings?.hasApiKey) {
        setReading(true);
        try {
          notebook = await window.atlas.images.readMarkingTexts(notebookId, image.id);
          readCount = notebook.highlights.filter(
            (row) => row.sourceImageId === image.id && row.manual && !row.text.includes('手动划线的重点'),
          ).length;
        } catch (error) {
          toast('info', '划线已保存，但文字暂未自动读取', cleanError(error));
        } finally {
          setReading(false);
        }
      }
      onSaved(notebook);
      if (markings.length > 0) {
        toast(
          'success',
          readCount > 0 ? `已补录 ${markings.length} 处画书` : `已画 ${markings.length} 条横线`,
          readCount > 0
            ? '横线覆盖的文字已自动读取，可在「画书」页继续编辑'
            : settings?.hasApiKey
              ? '可以重新保存一次再读取文字'
              : '配置 API 后保存划线，会自动读取横线上的文字',
        );
      } else {
        toast(
          'success',
          regions.length ? `已框选 ${regions.length} 个区域` : '已恢复整页识别',
          regions.length ? '下次识别只处理框内内容' : '将识别整张图片',
        );
      }
      onClose();
    } catch (error) {
      toast('error', '保存标注失败', cleanError(error));
    } finally {
      setSaving(false);
      setReading(false);
    }
  };

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 70 }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !rotationBusy) onClose();
      }}
    >
      <div className="sheet" style={{ width: 'min(1040px, 94vw)' }}>
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title">框选与划线</h2>
            <p className="sheet__sub">
              框选：只让 ATLAS 识别并解答框内内容。划线：补上模型漏看的画书内容，保存后会读取横线覆盖的文字并补成画书摘录。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={rotationBusy} aria-label="关闭">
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
          <div className="v14-orient-bar">
            <div className="v14-orient-bar__main">
              <span className="v14-orient-bar__title">
                <RotateCw />
                图片方向
              </span>
              <span
                className={`chip ${chipToneClass(orientation.tone)} v14-orient-bar__chip`}
                title={orientation.title}
              >
                {orientation.label}
              </span>
              <span className="v14-orient-bar__meta" title={orientationLines.join('\n')}>
                {orientationLines[0]}
              </span>
            </div>
            <div className="v14-orient-bar__actions">
              <button
                className="btn btn--sm"
                title="向左旋转 90°"
                disabled={rotationBusy || saving}
                onClick={() => void rotate(270)}
              >
                {rotating === 270 ? <LoaderCircle className="spinner" /> : <RotateCcw />}
                向左 90°
              </button>
              <button
                className="btn btn--sm"
                title="向右旋转 90°"
                disabled={rotationBusy || saving}
                onClick={() => void rotate(90)}
              >
                {rotating === 90 ? <LoaderCircle className="spinner" /> : <RotateCw />}
                向右 90°
              </button>
              <button
                className="btn btn--sm"
                title="旋转 180°"
                disabled={rotationBusy || saving}
                onClick={() => void rotate(180)}
              >
                {rotating === 180 ? <LoaderCircle className="spinner" /> : <RotateCw />}
                180°
              </button>
            </div>
          </div>
          <div className="annotation-tools">
            <button
              className={`annotation-tool${mode === 'region' ? ' is-active' : ''}`}
              onClick={() => {
                setMode('region');
                setDraftLine(null);
                lineRef.current = null;
              }}
            >
              <SquareDashed />
              <span>
                <strong>框选区域</strong>
                <em>只识别框内</em>
              </span>
            </button>
            <button
              className={`annotation-tool${mode === 'line' ? ' is-active' : ''}`}
              onClick={() => {
                setMode('line');
                setDraft(null);
                dragRef.current = null;
              }}
            >
              <Highlighter />
              <span>
                <strong>画横线</strong>
                <em>补画书 + 自动读文字</em>
              </span>
            </button>
          </div>
          <div className="region-zoom-toolbar" role="toolbar" aria-label="缩放与平移">
            <div className="region-zoom-toolbar__group">
              <button
                className="region-zoom-btn"
                title="缩小（快捷键 -）"
                aria-label="缩小"
                disabled={!imageReady || view.zoom <= MIN_ZOOM + 0.001}
                onClick={() => stepZoom(1 / ZOOM_STEP)}
              >
                <ZoomOut />
              </button>
              <span className="region-zoom-toolbar__value" aria-live="polite">
                {Math.round(view.zoom * 100)}%
              </span>
              <button
                className="region-zoom-btn"
                title="放大（快捷键 +）"
                aria-label="放大"
                disabled={!imageReady || view.zoom >= MAX_ZOOM - 0.001}
                onClick={() => stepZoom(ZOOM_STEP)}
              >
                <ZoomIn />
              </button>
              <button
                className="region-zoom-btn region-zoom-btn--text"
                title="适应窗口（快捷键 0）"
                aria-label="适应窗口"
                disabled={!imageReady}
                onClick={fitView}
              >
                <Expand />
                适应
              </button>
            </div>
            <span className="region-zoom-toolbar__divider" />
            <button
              className={`region-zoom-btn region-zoom-btn--text${handMode ? ' is-active' : ''}`}
              title="抓手模式：在这一模式下拖动图片是平移；也可随时按住空格或鼠标中键拖动"
              aria-label="抓手"
              aria-pressed={handMode}
              disabled={!imageReady}
              onClick={toggleHandMode}
            >
              <Hand />
              抓手
            </button>
            <span className="region-zoom-toolbar__hint">
              {handMode ? '拖动图片平移 · 滚轮缩放' : '滚轮缩放 · 按住空格或中键拖动平移'}
            </span>
          </div>
          <div className="region-editor">
            <div
              className={`region-editor__stage region-zoom-stage${panning ? ' is-panning' : ''}`}
              ref={stageRef}
            >
              <div
                className={`region-canvas region-zoom-canvas${imageReady ? ' is-ready' : ''}${
                  mode === 'line' ? ' is-lining' : ''
                }${handMode || spaceHeld ? ' is-hand' : ''}${panning ? ' is-panning' : ''}`}
                ref={canvasRef}
                style={
                  view.zoom === 1 && view.x === 0 && view.y === 0
                    ? undefined
                    : {
                        transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`,
                      }
                }
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              >
                <img
                  src={`${mediaUrl(currentImage.relPath)}${mediaVersion ? `?v=${mediaVersion}` : ''}`}
                  alt={currentImage.fileName}
                  draggable={false}
                  onLoad={() => setImageReady(true)}
                />
                <div className="region-canvas__shade" />
                {regions.map((region, index) => (
                  <div
                    key={region.id}
                    data-region-id={region.id}
                    className={`region-box${selected === region.id ? ' is-selected' : ''}`}
                    style={{
                      left: `${region.x * 100}%`,
                      top: `${region.y * 100}%`,
                      width: `${region.w * 100}%`,
                      height: `${region.h * 100}%`,
                      pointerEvents: mode === 'region' && !handMode ? 'auto' : 'none',
                    }}
                  >
                    <span className="region-box__label">区域 {index + 1}</span>
                    <button
                      className="region-box__close"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        removeRegion(region.id);
                      }}
                      aria-label="删除框"
                    >
                      <X />
                    </button>
                    <span className="region-box__handle" data-resize-handle />
                  </div>
                ))}
                {markings.map((marking, index) => (
                  <span
                    key={marking.id}
                    className="marking-line"
                    style={{
                      left: `${marking.x1 * 100}%`,
                      top: `${marking.y * 100}%`,
                      width: `${(marking.x2 - marking.x1) * 100}%`,
                    }}
                  >
                    <em>{index + 1}</em>
                  </span>
                ))}
                {draft && (
                  <div
                    className="region-box is-draft"
                    style={{
                      left: `${draft.x * 100}%`,
                      top: `${draft.y * 100}%`,
                      width: `${draft.w * 100}%`,
                      height: `${draft.h * 100}%`,
                    }}
                  />
                )}
                {draftLine && (
                  <span
                    className="marking-line is-draft"
                    style={{
                      left: `${draftLine.x1 * 100}%`,
                      top: `${draftLine.y * 100}%`,
                      width: `${Math.max(0, draftLine.x2 - draftLine.x1) * 100}%`,
                    }}
                  />
                )}
                {!imageReady && (
                  <div className="region-canvas__loading">
                    <LoaderCircle className="spinner" />
                  </div>
                )}
              </div>
            </div>
            <div className="region-editor__side">
              <div className="region-editor__tip">
                {mode === 'region' ? <Crop /> : <Highlighter />}
                <div>
                  <strong>{mode === 'region' ? '拖动空白处画框' : '在文字下方拖出一条横线'}</strong>
                  <span>
                    {mode === 'region'
                      ? '拖动框内部可移动，拖右下角可缩放；点 × 删除。'
                      : '可以画多条；保存后会自动读取横线覆盖的文字，补录到画书页。'}
                  </span>
                </div>
              </div>

              {regions.length > 0 && (
                <div className="region-editor__list">
                  <div className="field__label">已框选 {regions.length} 个区域</div>
                  {(showAllRegions ? regions : regions.slice(0, 20)).map((region, index) => (
                    <button
                      key={region.id}
                      className={`region-chip${selected === region.id ? ' is-selected' : ''}`}
                      onClick={() => setSelected(region.id)}
                    >
                      <span>区域 {index + 1}</span>
                      <em>
                        {Math.round(region.x * 100)},{Math.round(region.y * 100)} · {Math.round(region.w * 100)}×{Math.round(region.h * 100)}
                      </em>
                    </button>
                  ))}
                  {regions.length > 20 && (
                    <button className="btn btn--ghost btn--sm" onClick={() => setShowAllRegions((value) => !value)}>
                      {showAllRegions ? '收起' : `显示全部 ${regions.length} 个`}
                    </button>
                  )}
                </div>
              )}

              {markings.length > 0 && (
                <div className="region-editor__list">
                  <div className="field__label">已画 {markings.length} 条横线</div>
                  {(showAllMarkings ? markings : markings.slice(0, 20)).map((marking, index) => (
                    <div className="marking-chip" key={marking.id}>
                      <span className="marking-chip__no">{index + 1}</span>
                      <input
                        className="marking-chip__input"
                        value={marking.note}
                        placeholder="补充文字（可选，保存时自动识别）"
                        maxLength={120}
                        onChange={(event) => updateMarkingNote(marking.id, event.target.value)}
                      />
                      <button className="icon-btn is-danger" onClick={() => removeMarking(marking.id)} title="删除这条横线">
                        <Trash2 />
                      </button>
                    </div>
                  ))}
                  {markings.length > 20 && (
                    <button className="btn btn--ghost btn--sm" onClick={() => setShowAllMarkings((value) => !value)}>
                      {showAllMarkings ? '收起' : `显示全部 ${markings.length} 条`}
                    </button>
                  )}
                </div>
              )}

              {regions.length === 0 && markings.length === 0 && (
                <p className="field__hint">还没有标注。框选只处理某一块；划线会补录成画书。</p>
              )}

              <div className="region-editor__meta">
                <span className="chip">第 {currentImage.page ?? '?'} 页</span>
                <span className="chip">{currentImage.fileName}</span>
                <span className="chip" title={orientationLines.join('\n')}>
                  方向 {rotationLabel(currentImage.orientation?.appliedRotation ?? 0)}
                </span>
              </div>
            </div>
          </div>
        </div>
        <div className="sheet__foot">
          <div className="row gap-8">
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => {
                setRegions([]);
                setSelected(null);
              }}
              disabled={!regions.length}
            >
              <RotateCcw />
              清除框选
            </button>
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => setMarkings([])}
              disabled={!markings.length}
            >
              <Undo2 />
              清除划线
            </button>
          </div>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={onClose} disabled={saving || rotationBusy}>
              取消
            </button>
            <button
              className="btn btn--primary"
              onClick={() => void save()}
              disabled={saving || rotationBusy || Boolean(busyHint)}
              title={busyHint ?? undefined}
            >
              {saving ? <LoaderCircle className="spinner" /> : <Crop />}
              {reading ? '正在读取划线文字…' : '保存标注'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
