/**
 * ATLAS v1.5 · 人工截图编辑器
 *
 * 从来源原图/标准图出发，允许用户自行框选并生成某道题的原题截图：
 * - 中央显示图片，默认适应窗口，支持滚轮/双指缩放、拖动平移、一键适应/原始大小；
 * - 拖动空白处画框；拖动框内部移动；拖四角缩放；删除、撤销、重做；
 * - 所有屏幕坐标统一换算回图片归一化坐标（0~1），放大/缩小/平移后仍精确；
 * - 支持多个分离区域：合并为一张（combined）或分别成图（separate）；
 * - 保存时写回 QuestionTrace.screenshot.manual，人工结果优先于自动识别。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Crop,
  GalleryHorizontalEnd,
  GalleryVerticalEnd,
  Image as ImageIcon,
  LoaderCircle,
  Maximize2,
  Move,
  Redo2,
  RotateCcw,
  SquareDashed,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { BBox, ManualCropRegion, Notebook, QuestionItem } from '@shared/types';
import { LIMITS } from '@shared/limits';
import { mediaUrl, cleanError } from '../lib/format';
import { useApp } from '../state/AppStore';
import { isTaskActive, notebookBusyTextOf } from '@shared/task';

interface Rect {
  id?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

type Corner = 'nw' | 'ne' | 'sw' | 'se';
type Mode = 'draw' | 'pan';

const MIN_REGION = 0.008;

function clampRect(rect: Rect): Rect {
  const x = Math.max(0, Math.min(1 - MIN_REGION, rect.x));
  const y = Math.max(0, Math.min(1 - MIN_REGION, rect.y));
  const w = Math.max(MIN_REGION, Math.min(1 - x, rect.w));
  const h = Math.max(MIN_REGION, Math.min(1 - y, rect.h));
  return { x, y, w, h };
}

function unionOf(regions: Rect[]): Rect | null {
  if (!regions.length) return null;
  const left = Math.min(...regions.map((row) => row.x));
  const top = Math.min(...regions.map((row) => row.y));
  const right = Math.max(...regions.map((row) => row.x + row.w));
  const bottom = Math.max(...regions.map((row) => row.y + row.h));
  return { x: left, y: top, w: right - left, h: bottom - top };
}

interface DragState {
  kind: 'draw' | 'move' | 'resize';
  id?: string;
  corner?: Corner;
  start: { x: number; y: number };
  snapshot?: Rect;
  draft?: Rect;
}

export function ScreenshotEditor({
  notebook,
  question,
  onClose,
  onSaved,
  beforeMutate,
  startBlank = false,
}: {
  notebook: Notebook;
  question: QuestionItem;
  onClose: () => void;
  onSaved: (notebook: Notebook) => void;
  beforeMutate?: () => Promise<void>;
  /** 重新解题流程：打开时清空原有自动/人工框，要求用户重新框选。 */
  startBlank?: boolean;
}) {
  const { toast, taskOfNotebook } = useApp();
  const activeTask = taskOfNotebook(notebook.id);
  const busyHint = isTaskActive(activeTask) ? notebookBusyTextOf(activeTask) : null;
  const imageId = question.trace?.sourceImageId ?? question.screenshotSourceImageId ?? question.sourceImageId;
  const image = useMemo(
    () => notebook.sourceImages.find((row) => row.id === imageId) ?? null,
    [imageId, notebook.sourceImages],
  );
  const existing = question.trace?.screenshot.manual;
  const initialRegions = useMemo<Rect[]>(() => {
    if (startBlank) return [];
    const source =
      existing?.regions?.length
        ? existing.regions
        : question.trace?.screenshot.bbox
          ? [question.trace.screenshot.bbox]
          : question.bbox
            ? [question.bbox]
            : [];
    return source.map((bbox, index) => {
      const [x, y, w, h] = bbox as BBox;
      return { id: `auto-${index}`, ...clampRect({ x, y, w, h }) };
    });
  }, [existing?.regions, question.bbox, question.trace?.screenshot.bbox, startBlank]);

  const [regions, setRegions] = useState<Rect[]>(initialRegions);
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('draw');
  const [layout, setLayout] = useState<'combined' | 'separate'>(
    existing?.layout === 'separate' ? 'separate' : 'combined',
  );
  const [useOriginal, setUseOriginal] = useState(
    startBlank ? Boolean(image?.originalRelPath) : Boolean(existing?.useOriginal),
  );
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [base, setBase] = useState({ w: 0, h: 0 });
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [imageReady, setImageReady] = useState(false);
  const [imageError, setImageError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<Rect | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const [history, setHistory] = useState<{ past: Rect[][]; future: Rect[][] }>({ past: [], future: [] });
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ distance: number; zoom: number; mid: { x: number; y: number } } | null>(null);
  const panRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const regionRects = useRef<Rect[]>([]);
  regionRects.current = regions;

  const sourceRel =
    useOriginal && image?.originalRelPath ? image.originalRelPath : image?.relPath ?? null;
  const rotationKey = `${image?.orientation?.appliedRotation ?? 0}-${image?.width}x${image?.height}`;

  /** 图片显示基础尺寸：适应窗口（不放大超过容器），真实缩放由 zoom 控制。 */
  const computeBase = useCallback(() => {
    const stage = stageRef.current?.getBoundingClientRect();
    if (!stage || !natural.w || !natural.h) return;
    const padding = 40;
    const fit = Math.min(
      (stage.width - padding) / natural.w,
      (stage.height - padding) / natural.h,
    );
    const scale = Math.max(0.02, Math.min(1.5, fit));
    setBase({ w: Math.max(20, natural.w * scale), h: Math.max(20, natural.h * scale) });
  }, [natural.h, natural.w]);

  useEffect(() => {
    if (imageReady) computeBase();
  }, [computeBase, imageReady]);

  useEffect(() => {
    const onResize = () => computeBase();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [computeBase]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!saving) onClose();
        return;
      }
      if (event.key === ' ') {
        event.preventDefault();
        setSpaceDown(true);
      }
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selected && !['INPUT', 'TEXTAREA'].includes((event.target as HTMLElement)?.tagName)) {
          event.preventDefault();
          removeSelected();
        }
      }
      if (event.key === '+' || event.key === '=') zoomBy(1.2);
      if (event.key === '-') zoomBy(1 / 1.2);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ') setSpaceDown(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, saving, selected]);

  const commit = (next: Rect[]) => {
    setHistory((prev) => ({ past: [...prev.past.slice(-49), regionRects.current], future: [] }));
    setRegions(next);
  };

  const undo = () => {
    setHistory((prev) => {
      if (!prev.past.length) return prev;
      const past = [...prev.past];
      const previous = past.pop() as Rect[];
      setRegions(previous);
      return { past, future: [regionRects.current, ...prev.future].slice(0, 50) };
    });
  };

  const redo = () => {
    setHistory((prev) => {
      if (!prev.future.length) return prev;
      const [next, ...future] = prev.future;
      setRegions(next);
      return { past: [...prev.past, regionRects.current].slice(-50), future };
    });
  };

  const removeSelected = () => {
    if (!selected) return;
    commit(regions.filter((row) => row.id !== selected));
    setSelected(null);
  };

  const resetToAuto = () => {
    commit(initialRegions.length ? initialRegions : []);
    setSelected(null);
  };

  const zoomBy = (factor: number) => {
    setZoom((prev) => Math.max(0.2, Math.min(6, prev * factor)));
  };

  const fitView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const pointerToNorm = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  };

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const stage = stageRef.current?.getBoundingClientRect();
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!stage || !rect) {
      zoomBy(event.deltaY < 0 ? 1.12 : 1 / 1.12);
      return;
    }
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    setZoom((prev) => {
      const next = Math.max(0.2, Math.min(6, prev * factor));
      // 以指针为锚：保持指针下的图片点不动。
      const pointOffsetX = event.clientX - (rect.left + rect.width / 2);
      const pointOffsetY = event.clientY - (rect.top + rect.height / 2);
      setPan((prevPan) => {
        const localX = (pointOffsetX - prevPan.x) / prev;
        const localY = (pointOffsetY - prevPan.y) / prev;
        return {
          x: prevPan.x + localX * (prev - next),
          y: prevPan.y + localY * (prev - next),
        };
      });
      return next;
    });
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (saving) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchRef.current = {
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        zoom,
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
      dragRef.current = null;
      setDraft(null);
      return;
    }
    if (pointers.current.size > 1) return;
    const target = event.target as HTMLElement;
    const regionId = target.closest<HTMLElement>('[data-editor-region]')?.dataset.editorRegion;
    const handle = target.closest<HTMLElement>('[data-editor-handle]')?.dataset.editorHandle as Corner | undefined;
    const start = pointerToNorm(event.clientX, event.clientY);
    if (mode === 'pan' || spaceDown || event.button === 1) {
      panRef.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
      event.preventDefault();
      return;
    }
    if (regionId) {
      const snapshot = regions.find((row) => row.id === regionId);
      if (!snapshot) return;
      setSelected(regionId);
      dragRef.current = handle
        ? { kind: 'resize', id: regionId, corner: handle, start, snapshot }
        : { kind: 'move', id: regionId, start, snapshot };
      event.preventDefault();
      return;
    }
    if (event.button !== 0) return;
    if (regions.length >= LIMITS.manualCropRegions) {
      toast('info', `最多 ${LIMITS.manualCropRegions} 个框`, '可以删除已有框后再画');
      return;
    }
    dragRef.current = { kind: 'draw', start };
    setDraft({ x: start.x, y: start.y, w: 0, h: 0 });
    setSelected(null);
    event.preventDefault();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 2 && pinchRef.current) {
      const [a, b] = [...pointers.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchRef.current.distance > 0) {
        setZoom(
          Math.max(0.2, Math.min(6, pinchRef.current.zoom * (distance / pinchRef.current.distance))),
        );
      }
      return;
    }
    if (panRef.current) {
      setPan({
        x: panRef.current.panX + (event.clientX - panRef.current.x),
        y: panRef.current.panY + (event.clientY - panRef.current.y),
      });
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;
    const point = pointerToNorm(event.clientX, event.clientY);
    if (drag.kind === 'draw') {
      const rect = clampRect({
        x: Math.min(drag.start.x, point.x),
        y: Math.min(drag.start.y, point.y),
        w: Math.abs(point.x - drag.start.x),
        h: Math.abs(point.y - drag.start.y),
      });
      setDraft(rect);
      return;
    }
    if (!drag.snapshot || !drag.id) return;
    if (drag.kind === 'move') {
      const next = clampRect({
        x: drag.snapshot.x + (point.x - drag.start.x),
        y: drag.snapshot.y + (point.y - drag.start.y),
        w: drag.snapshot.w,
        h: drag.snapshot.h,
      });
      setRegions((prev) => prev.map((row) => (row.id === drag.id ? { ...row, ...next } : row)));
      return;
    }
    const snapshot = drag.snapshot;
    const right = snapshot.x + snapshot.w;
    const bottom = snapshot.y + snapshot.h;
    let left = snapshot.x;
    let top = snapshot.y;
    let newRight = right;
    let newBottom = bottom;
    if (drag.corner === 'nw') {
      left = Math.min(point.x, right - MIN_REGION);
      top = Math.min(point.y, bottom - MIN_REGION);
    } else if (drag.corner === 'ne') {
      newRight = Math.max(point.x, snapshot.x + MIN_REGION);
      top = Math.min(point.y, bottom - MIN_REGION);
    } else if (drag.corner === 'sw') {
      left = Math.min(point.x, right - MIN_REGION);
      newBottom = Math.max(point.y, snapshot.y + MIN_REGION);
    } else {
      newRight = Math.max(point.x, snapshot.x + MIN_REGION);
      newBottom = Math.max(point.y, snapshot.y + MIN_REGION);
    }
    const next = clampRect({
      x: Math.max(0, left),
      y: Math.max(0, top),
      w: Math.min(1, newRight) - Math.max(0, left),
      h: Math.min(1, newBottom) - Math.max(0, top),
    });
    setRegions((prev) => prev.map((row) => (row.id === drag.id ? { ...row, ...next } : row)));
  };

  const endPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinchRef.current = null;
    if (pointers.current.size === 0) panRef.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag?.kind === 'draw') {
      const rect = draft;
      setDraft(null);
      if (!rect || rect.w < MIN_REGION || rect.h < MIN_REGION) return;
      const region = { id: `r-${Date.now()}-${regions.length}`, ...clampRect(rect) };
      commit([...regions, region]);
      setSelected(region.id ?? null);
      return;
    }
    if (drag && (drag.kind === 'move' || drag.kind === 'resize') && drag.snapshot) {
      // 拖动过程中直接改 regions；结束时把结果压入撤销栈。
      setHistory((prev) => ({ past: [...prev.past.slice(-49), regionRects.current], future: [] }));
      setRegions((prev) => [...prev]);
    }
  };

  const submit = async () => {
    if (saving) return;
    if (!image) {
      toast('error', '找不到来源图片', '无法生成人工截图');
      return;
    }
    if (!regions.length) {
      toast('info', '先在图片上框出题目区域');
      return;
    }
    setSaving(true);
    try {
      await beforeMutate?.();
      const result = await window.atlas.questions.manualCrop(notebook.id, {
        questionId: question.id,
        imageId: image.id,
        regions: regions.map((row, index) => ({
          id: row.id ?? `r-${index}`,
          x: row.x,
          y: row.y,
          w: row.w,
          h: row.h,
        })) as ManualCropRegion[],
        layout,
        useOriginal: useOriginal && Boolean(image.originalRelPath),
        confirm: true,
      });
      onSaved(result.notebook);
      toast(
        'success',
        '已保存人工截图',
        layout === 'separate' ? `共 ${result.images.length} 张，已关联到第 ${question.number} 题` : '已关联到当前题目，导出 Word 时会使用它',
      );
      onClose();
    } catch (error) {
      toast('error', '保存人工截图失败', cleanError(error));
      setSaving(false);
    }
  };

  const union = unionOf(regions);
  const previewRegions = layout === 'combined' ? (union ? [union] : []) : regions;

  if (!image) {
    return createPortal(
      <div className="overlay" style={{ zIndex: 77 }} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
        <div className="sheet" style={{ width: 'min(520px, 92vw)' }}>
          <div className="sheet__head">
            <div>
              <h2 className="sheet__title">找不到来源图片</h2>
              <p className="sheet__sub">这道题没有关联的原始照片，无法人工框选截图。</p>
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

  return createPortal(
    <div
      className="overlay"
      style={{ zIndex: 77 }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div className="sheet manual-crop-sheet" role="dialog" aria-modal="true" aria-label="人工截图编辑器">
        <div className="sheet__head">
          <div>
            <h2 className="sheet__title">人工框选原题截图</h2>
            <p className="sheet__sub">
              第 {question.number} 题{question.page ? `（P.${question.page}）` : ''} · {image.fileName}
              。拖动空白处画框，拖框内部移动，拖四角缩放；滚轮缩放、空白处拖动（或按住空格）平移。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={saving} aria-label="关闭">
            <X />
          </button>
        </div>

        <div className="sheet__body manual-crop-body">
          {busyHint && (
            <div className="busy-guard-banner" style={{ flexBasis: '100%' }}>
              <LoaderCircle className="spinner" />
              <span>{busyHint}</span>
            </div>
          )}
          <div className="manual-crop-main">
            <div className="manual-crop-toolbar">
              <button
                className={`annotation-tool annotation-tool--sm${mode === 'draw' ? ' is-active' : ''}`}
                onClick={() => setMode('draw')}
                title="框选模式：拖动空白处画框"
              >
                <SquareDashed />
                <span>框选</span>
              </button>
              <button
                className={`annotation-tool annotation-tool--sm${mode === 'pan' ? ' is-active' : ''}`}
                onClick={() => setMode('pan')}
                title="移动模式：拖动图片平移"
              >
                <Move />
                <span>移动图片</span>
              </button>
              <span className="manual-crop-toolbar__divider" />
              <button className="image-viewer__tool manual-crop-tool" title="缩小" onClick={() => zoomBy(1 / 1.2)}>
                <ZoomOut />
              </button>
              <span className="manual-crop-zoom">{Math.round(zoom * 100)}%</span>
              <button className="image-viewer__tool manual-crop-tool" title="放大" onClick={() => zoomBy(1.2)}>
                <ZoomIn />
              </button>
              <button className="image-viewer__tool manual-crop-tool" title="适应窗口" onClick={fitView}>
                <Maximize2 />
              </button>
              <span className="manual-crop-toolbar__divider" />
              <button
                className="image-viewer__tool manual-crop-tool"
                title="撤销（Ctrl/⌘+Z）"
                onClick={undo}
                disabled={!history.past.length}
              >
                <Undo2 />
              </button>
              <button
                className="image-viewer__tool manual-crop-tool"
                title="重做（Ctrl/⌘+Shift+Z）"
                onClick={redo}
                disabled={!history.future.length}
              >
                <Redo2 />
              </button>
              <button className="image-viewer__tool manual-crop-tool" title="重置为系统估计范围" onClick={resetToAuto}>
                <RotateCcw />
              </button>
              <button
                className="image-viewer__tool manual-crop-tool"
                title="删除选中框（Delete）"
                onClick={removeSelected}
                disabled={!selected}
              >
                <Trash2 />
              </button>
              {image.originalRelPath && (
                <>
                  <span className="manual-crop-toolbar__divider" />
                  <button
                    className={`image-viewer__tool manual-crop-tool manual-crop-tool--text${useOriginal ? ' is-active' : ''}`}
                    title="从导入时的原图裁剪（不做方向校正）；默认使用标准图"
                    onClick={() => {
                      setUseOriginal((value) => !value);
                      setImageReady(false);
                      setNatural({ w: 0, h: 0 });
                      setPan({ x: 0, y: 0 });
                      setZoom(1);
                    }}
                  >
                    <ImageIcon />
                    {useOriginal ? '原图' : '标准图'}
                  </button>
                </>
              )}
            </div>

            <div
              className={`manual-crop-stage is-${mode}${spaceDown ? ' is-panning' : ''}`}
              ref={stageRef}
              onWheel={onWheel}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endPointer}
              onPointerCancel={endPointer}
            >
              {sourceRel && (
                <div
                  className="manual-crop-canvas"
                  ref={canvasRef}
                  style={{
                    width: base.w || undefined,
                    height: base.h || undefined,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  }}
                >
                  <img
                    key={`${sourceRel}-${rotationKey}`}
                    src={`${mediaUrl(sourceRel)}${rotationKey ? `?v=${rotationKey}` : ''}`}
                    alt={image.fileName}
                    draggable={false}
                    onLoad={(event) => {
                      const node = event.currentTarget;
                      setNatural({ w: node.naturalWidth, h: node.naturalHeight });
                      setImageReady(true);
                      setImageError(false);
                    }}
                    onError={() => setImageError(true)}
                  />
                  {(question.trace?.screenshot.bbox || question.bbox) && !regions.length && (
                    <span
                      className="v14-guide-box"
                      style={(() => {
                        const bbox = question.trace?.screenshot.bbox ?? question.bbox;
                        if (!bbox) return {};
                        return {
                          left: `${bbox[0] * 100}%`,
                          top: `${bbox[1] * 100}%`,
                          width: `${bbox[2] * 100}%`,
                          height: `${bbox[3] * 100}%`,
                        };
                      })()}
                    >
                      <em className="v14-guide-box__label">系统估计范围</em>
                    </span>
                  )}
                  {regions.map((region, index) => (
                    <div
                      key={region.id}
                      data-editor-region={region.id}
                      className={`manual-crop-box${selected === region.id ? ' is-selected' : ''}`}
                      style={{
                        left: `${region.x * 100}%`,
                        top: `${region.y * 100}%`,
                        width: `${region.w * 100}%`,
                        height: `${region.h * 100}%`,
                      }}
                    >
                      <span className="manual-crop-box__label">{index + 1}</span>
                      {(['nw', 'ne', 'sw', 'se'] as Corner[]).map((corner) => (
                        <span
                          key={corner}
                          data-editor-handle={corner}
                          className={`manual-crop-box__handle is-${corner}`}
                        />
                      ))}
                    </div>
                  ))}
                  {draft && (
                    <div
                      className="manual-crop-box is-draft"
                      style={{
                        left: `${draft.x * 100}%`,
                        top: `${draft.y * 100}%`,
                        width: `${draft.w * 100}%`,
                        height: `${draft.h * 100}%`,
                      }}
                    />
                  )}
                </div>
              )}
              {!imageReady && !imageError && (
                <div className="region-canvas__loading">
                  <LoaderCircle className="spinner" />
                  正在读取图片…
                </div>
              )}
              {imageError && (
                <div className="manual-crop-error">
                  <ImageIcon />
                  <strong>图片加载失败</strong>
                  <span>{sourceRel}</span>
                  <button
                    className="btn btn--sm btn--soft"
                    onClick={() => {
                      setImageError(false);
                      setImageReady(false);
                    }}
                  >
                    重试
                  </button>
                </div>
              )}
            </div>
          </div>

          <aside className="manual-crop-side">
            <div className="manual-crop-side__section">
              <div className="field__label">已框选 {regions.length} / {LIMITS.manualCropRegions} 个区域</div>
              <div className="manual-crop-list">
                {regions.map((region, index) => (
                  <div
                    key={region.id}
                    className={`manual-crop-chip${selected === region.id ? ' is-selected' : ''}`}
                    onClick={() => setSelected(region.id ?? null)}
                  >
                    <span className="manual-crop-chip__no">{index + 1}</span>
                    <span className="manual-crop-chip__meta">
                      {Math.round(region.x * 100)},{Math.round(region.y * 100)} ·{' '}
                      {Math.round(region.w * 100)}×{Math.round(region.h * 100)}
                    </span>
                    <button
                      className="icon-btn is-danger"
                      title="删除这个框"
                      onClick={(event) => {
                        event.stopPropagation();
                        commit(regions.filter((row) => row.id !== region.id));
                      }}
                    >
                      <X />
                    </button>
                  </div>
                ))}
                {!regions.length && <p className="field__hint">还没有框。请在左侧图片上拖动鼠标画出题目区域。</p>}
              </div>
            </div>

            <div className="manual-crop-side__section">
              <div className="field__label">多区域如何附图</div>
              <div className="manual-crop-layout">
                <button
                  className={`manual-crop-layout__option${layout === 'combined' ? ' is-active' : ''}`}
                  onClick={() => setLayout('combined')}
                >
                  <GalleryVerticalEnd />
                  <span>
                    <strong>合并为一张</strong>
                    <em>按区域合成一张截图</em>
                  </span>
                </button>
                <button
                  className={`manual-crop-layout__option${layout === 'separate' ? ' is-active' : ''}`}
                  onClick={() => setLayout('separate')}
                >
                  <GalleryHorizontalEnd />
                  <span>
                    <strong>分别附图</strong>
                    <em>每个框各一张，都绑定本题</em>
                  </span>
                </button>
              </div>
            </div>

            <div className="manual-crop-side__section">
              <div className="field__label">裁剪预览</div>
              <div className={`manual-crop-previews is-${layout}`}>
                {previewRegions.map((region, index) => (
                  <div className="manual-crop-preview" key={`${region.x}-${region.y}-${index}`}>
                    {sourceRel && natural.w > 0 && (
                      <img
                        src={`${mediaUrl(sourceRel)}${rotationKey ? `?v=${rotationKey}` : ''}`}
                        alt={`裁剪预览 ${index + 1}`}
                        draggable={false}
                        style={{
                          position: 'absolute',
                          width: `${(100 / Math.max(region.w, 0.001)).toFixed(2)}%`,
                          height: `${(100 / Math.max(region.h, 0.001)).toFixed(2)}%`,
                          left: `${(-region.x / Math.max(region.w, 0.001) * 100).toFixed(2)}%`,
                          top: `${(-region.y / Math.max(region.h, 0.001) * 100).toFixed(2)}%`,
                          maxWidth: 'none',
                        }}
                      />
                    )}
                    <span className="manual-crop-preview__label">{layout === 'combined' ? '合并结果' : `图 ${index + 1}`}</span>
                  </div>
                ))}
                {!previewRegions.length && <p className="field__hint">画框后这里会显示最终的裁剪效果。</p>}
              </div>
            </div>

            <div className="manual-crop-side__note">
              <Crop />
              <span>
                人工框选的截图会优先于自动识别结果；之后旋转图片会同步重裁，重新识别也不会覆盖。
              </span>
            </div>
          </aside>
        </div>

        <div className="sheet__foot">
          <div className="manual-crop-foot-info">
            <span className="chip">第 {question.number} 题</span>
            {question.screenshotStatus && <span className="chip">{question.screenshotStatus}</span>}
            <span className="chip">{layout === 'combined' ? '合并附图' : '分别附图'}</span>
          </div>
          <div className="sheet__foot-actions">
            <button className="btn" onClick={onClose} disabled={saving}>
              取消
            </button>
            <button
              className="btn btn--primary"
              onClick={() => void submit()}
              disabled={saving || !regions.length || Boolean(busyHint)}
              title={busyHint ?? undefined}
            >
              {saving ? <LoaderCircle className="spinner" /> : <Check />}
              {saving ? '正在保存…' : '保存人工截图'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
