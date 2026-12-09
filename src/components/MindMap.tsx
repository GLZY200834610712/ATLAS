import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Download,
  LoaderCircle,
  Maximize2,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { MindMapNode, Notebook } from '@shared/types';
import { useApp } from '../state/AppStore';
import { cleanError } from '../lib/format';

const BRANCH_COLORS = ['#0A84FF', '#7C5CFF', '#FF9F0A', '#30D158', '#64D2FF', '#FF375F', '#BF5AF2', '#FFD60A'];
const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';

let measureCanvas: HTMLCanvasElement | null = null;
let measureContext: CanvasRenderingContext2D | null = null;

function textWidth(text: string, font: string): number {
  if (typeof document === 'undefined') return text.length * 8;
  if (!measureCanvas) {
    measureCanvas = document.createElement('canvas');
    measureContext = measureCanvas.getContext('2d');
  }
  if (!measureContext) return text.length * 8;
  measureContext.font = font;
  return measureContext.measureText(text).width;
}

interface LaidNode {
  id: string;
  title: string;
  detail?: string;
  depth: number;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  side: -1 | 1;
  childCount: number;
  collapsed: boolean;
  parentId: string | null;
}

interface LaidLink {
  id: string;
  from: LaidNode;
  to: LaidNode;
  color: string;
}

interface Layout {
  nodes: LaidNode[];
  links: LaidLink[];
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
}

function wrapText(text: string, maxWidth: number, font: string, maxLines: number): string[] {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [''];
  // 中文逐字断行，英文尽量按单词断行
  const tokens = clean.match(/[\u4e00-\u9fff\u3000-\u303f]|[A-Za-z0-9'’.,;:!?()+\-−=<>×÷√%/]+|\s+/g) ?? [clean];
  const lines: string[] = [];
  let current = '';
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      if (current) current += ' ';
      continue;
    }
    const candidate = current + token;
    if (current && textWidth(candidate, font) > maxWidth) {
      lines.push(current.trimEnd());
      current = token;
      if (lines.length >= maxLines) break;
    } else {
      current = candidate;
    }
  }
  if (current && lines.length < maxLines) lines.push(current.trimEnd());
  if (lines.length >= maxLines) {
    const consumed = lines.join('').replace(/\s/g, '').length;
    if (consumed < clean.replace(/\s/g, '').length) {
      let last = lines[maxLines - 1];
      while (last && textWidth(`${last}…`, font) > maxWidth) last = last.slice(0, -1);
      lines[maxLines - 1] = `${last}…`;
    }
  }
  return lines.length ? lines : [''];
}

function nodeMetrics(
  node: MindMapNode,
  depth: number,
): {
  w: number;
  h: number;
  titleLines: string[];
  detailLines: string[];
  titleSize: number;
  titleWeight: number;
  lineHeight: number;
  padTop: number;
} {
  const widths = [258, 194, 180, 168, 160];
  const w = widths[Math.min(depth, widths.length - 1)];
  const titleSize = depth === 0 ? 17 : depth === 1 ? 14 : 13;
  const titleWeight = depth === 0 ? 700 : depth === 1 ? 600 : 500;
  const lineHeight = titleSize + 5;
  const padTop = depth === 0 ? 14 : 11;
  const textX = 20;
  const contentWidth = w - textX - 14;
  const titleFont = `${titleWeight} ${titleSize}px ${FONT_STACK}`;
  const titleLines = wrapText(node.title, contentWidth, titleFont, depth === 0 ? 3 : 2);
  const detailLines = node.detail
    ? wrapText(node.detail, contentWidth, `400 11px ${FONT_STACK}`, 2)
    : [];
  let h = padTop * 2 + titleLines.length * lineHeight;
  if (detailLines.length) h += 4 + detailLines.length * 14;
  h = Math.max(depth === 0 ? 60 : 44, h);
  return { w, h, titleLines, detailLines, titleSize, titleWeight, lineHeight, padTop };
}

function buildLayout(root: MindMapNode, collapsedSet: Set<string>): Layout {
  const nodes: LaidNode[] = [];
  const links: LaidLink[] = [];
  const gapY = 13;
  const gapX = 54;
  const xByDepth = new Map<number, number>();
  const widthBySideDepth = new Map<string, number>();
  const rootMetrics = nodeMetrics(root, 0);
  xByDepth.set(0, 0);

  const rootLaid: LaidNode = {
    id: root.id,
    title: root.title,
    detail: root.detail,
    depth: 0,
    x: 0,
    y: 0,
    w: rootMetrics.w,
    h: rootMetrics.h,
    color: '#0A84FF',
    side: 1,
    childCount: root.children.length,
    collapsed: false,
    parentId: null,
  };
  nodes.push(rootLaid);

  const children = root.children ?? [];
  const half = Math.ceil(children.length / 2);
  const sides: { child: MindMapNode; side: -1 | 1; color: string; index: number }[] = [];
  children.forEach((child, index) => {
    const side: -1 | 1 = index < half ? 1 : -1;
    sides.push({ child, side, color: BRANCH_COLORS[index % BRANCH_COLORS.length], index });
  });

  // 先测量每个分支的高度，再按顺序堆叠
  interface Measured {
    node: MindMapNode;
    side: -1 | 1;
    color: string;
    depth: number;
    h: number;
    children: Measured[];
    metrics: ReturnType<typeof nodeMetrics>;
    collapsed: boolean;
  }

  const measure = (node: MindMapNode, depth: number, side: -1 | 1, color: string): Measured => {
    const metrics = nodeMetrics(node, depth);
    const isCollapsed = collapsedSet.has(node.id);
    const kids = isCollapsed ? [] : (node.children ?? []).map((child) => measure(child, depth + 1, side, color));
    const childrenHeight = kids.reduce((sum, kid) => sum + kid.h, 0) + Math.max(0, kids.length - 1) * gapY;
    return {
      node,
      side,
      color,
      depth,
      h: Math.max(metrics.h, childrenHeight),
      children: kids,
      metrics,
      collapsed: isCollapsed,
    };
  };

  const measured = sides.map(({ child, side, color }) => measure(child, 1, side, color));

  // 计算每一层的中心 x
  for (let depth = 1; depth <= 4; depth += 1) {
    const prevW = depth === 1 ? rootMetrics.w : widthBySideDepth.get(`w-${depth - 1}`) ?? 170;
    const sample = measured.find((item) => item.depth === depth) ?? null;
    const w = sample ? sample.metrics.w : 160;
    widthBySideDepth.set(`w-${depth}`, w);
    xByDepth.set(depth, (xByDepth.get(depth - 1) ?? 0) + prevW / 2 + gapX + w / 2);
  }

  const place = (item: Measured, centerY: number, parent: LaidNode | null): void => {
    const x = xByDepth.get(item.depth)! * item.side;
    const laid: LaidNode = {
      id: item.node.id,
      title: item.node.title,
      detail: item.node.detail,
      depth: item.depth,
      x,
      y: centerY,
      w: item.metrics.w,
      h: item.metrics.h,
      color: item.color,
      side: item.side,
      childCount: (item.node.children ?? []).length,
      collapsed: item.collapsed,
      parentId: parent?.id ?? null,
    };
    nodes.push(laid);
    if (parent) links.push({ id: `${parent.id}-${laid.id}`, from: parent, to: laid, color: item.color });
    if (!item.children.length) return;
    const childrenHeight =
      item.children.reduce((sum, kid) => sum + kid.h, 0) + Math.max(0, item.children.length - 1) * gapY;
    let cursor = centerY - childrenHeight / 2;
    for (const child of item.children) {
      place(child, cursor + child.h / 2, laid);
      cursor += child.h + gapY;
    }
  };

  const right = measured.filter((item) => item.side === 1);
  const left = measured.filter((item) => item.side === -1);
  const stack = (items: Measured[]): number => {
    const total = items.reduce((sum, item) => sum + item.h, 0) + Math.max(0, items.length - 1) * gapY;
    let cursor = -total / 2;
    for (const item of items) {
      place(item, cursor + item.h / 2, rootLaid);
      cursor += item.h + gapY;
    }
    return total;
  };
  stack(right);
  stack(left);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x - node.w / 2);
    maxX = Math.max(maxX, node.x + node.w / 2);
    minY = Math.min(minY, node.y - node.h / 2);
    maxY = Math.max(maxY, node.y + node.h / 2);
  }
  const pad = 44;
  const width = maxX - minX + pad * 2;
  const height = maxY - minY + pad * 2;
  const offsetX = pad - minX;
  const offsetY = pad - minY;
  for (const node of nodes) {
    node.x += offsetX;
    node.y += offsetY;
  }
  return { nodes, links, width, height, offsetX, offsetY };
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function MindMap({
  notebook,
  onRegenerate,
  regenerating,
}: {
  notebook: Notebook;
  onRegenerate: () => void;
  regenerating: boolean;
}) {
  const { resolvedTheme, toast } = useApp();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [exporting, setExporting] = useState<'png' | 'svg' | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const panRef = useRef<{ pointerId: number; startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const [panning, setPanning] = useState(false);

  const mindmap = notebook.mindmap;
  const layout = useMemo(() => (mindmap ? buildLayout(mindmap, collapsed) : null), [mindmap, collapsed]);
  const dark = resolvedTheme === 'dark';
  const palette = {
    rootFrom: '#4FB0FF',
    rootTo: '#5E5CE6',
    card: dark ? '#1d1d23' : '#ffffff',
    card2: dark ? '#191920' : '#f7f7fa',
    stroke: dark ? 'rgba(255,255,255,0.12)' : 'rgba(20,20,26,0.09)',
    text: dark ? '#f2f2f6' : '#17171a',
    subtext: dark ? '#9d9da6' : '#6d6d74',
    rootText: '#ffffff',
  };

  const fit = useCallback(() => {
    const container = containerRef.current;
    if (!container || !layout) return;
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    const nextScale = Math.min((cw - 48) / layout.width, (ch - 48) / layout.height, 1.05);
    setScale(nextScale);
    setTranslate({ x: (cw - layout.width * nextScale) / 2, y: (ch - layout.height * nextScale) / 2 });
  }, [layout]);

  useLayoutEffect(() => {
    fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout?.width, layout?.height]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = container.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      setScale((prevScale) => {
        const factor = Math.exp(-event.deltaY * 0.0016);
        const next = Math.min(2.4, Math.max(0.22, prevScale * factor));
        setTranslate((prev) => ({
          x: mx - ((mx - prev.x) / prevScale) * next,
          y: my - ((my - prev.y) / prevScale) * next,
        }));
        return next;
      });
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => container.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => fit());
    observer.observe(container);
    return () => observer.disconnect();
  }, [fit]);

  const zoomBy = (factor: number) => {
    const container = containerRef.current;
    if (!container) return;
    const cx = container.clientWidth / 2;
    const cy = container.clientHeight / 2;
    const next = Math.min(2.4, Math.max(0.22, scale * factor));
    setTranslate((prev) => ({
      x: cx - ((cx - prev.x) / scale) * next,
      y: cy - ((cy - prev.y) / scale) * next,
    }));
    setScale(next);
  };

  const toggle = (node: LaidNode) => {
    if (!node.childCount) return;
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(node.id)) next.delete(node.id);
      else next.add(node.id);
      return next;
    });
  };

  const exportMap = async (format: 'png' | 'svg') => {
    if (!layout || !mindmap || exporting) return;
    setExporting(format);
    const previous = collapsed;
    const fullLayout = buildLayout(mindmap, new Set());
    try {
      setCollapsed(new Set());
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const source = svgRef.current;
      if (!source) throw new Error('思维导图画布未就绪');
      const clone = source.cloneNode(true) as SVGSVGElement;
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
      clone.setAttribute('width', String(fullLayout.width));
      clone.setAttribute('height', String(fullLayout.height));
      const svgText = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
      if (format === 'svg') {
        const result = await window.atlas.exporter.mindmapSvg(notebook.id, svgText);
        toast('success', '思维导图 SVG 已导出', result.filename, {
          label: '在文件夹中显示',
          onClick: () => void window.atlas.app.showItemInFolder(result.path),
        });
      } else {
        const dataUrl = await rasterizeSvg(svgText, fullLayout.width, fullLayout.height, dark);
        const result = await window.atlas.exporter.mindmapPng(notebook.id, dataUrl);
        toast('success', '思维导图 PNG 已导出', result.filename, {
          label: '在文件夹中显示',
          onClick: () => void window.atlas.app.showItemInFolder(result.path),
        });
      }
    } catch (error) {
      toast('error', '导出思维导图失败', cleanError(error));
    } finally {
      setCollapsed(previous);
      setExporting(null);
    }
  };

  if (!mindmap || !layout) {
    return (
      <div className="mindmap-empty">
        <div className="mindmap-empty__art">
          <span />
          <span />
          <span />
        </div>
        <h3>还没有思维导图</h3>
        <p>把整理好的笔记再压缩一层：用更短的概念和公式，串成一眼能看懂的知识脉络。</p>
        <button className="btn btn--primary btn--lg" onClick={onRegenerate} disabled={regenerating}>
          {regenerating ? <LoaderCircle className="spinner" /> : <RefreshCw />}
          生成思维导图
        </button>
        <span className="mindmap-empty__hint">会消耗一次文本模型调用 · 只摘要，不改变原笔记</span>
      </div>
    );
  }

  return (
    <div className="mindmap-wrap">
      <div className="mindmap-toolbar">
        <div className="row gap-8">
          <span className="chip chip--accent">
            {layout.nodes.length} 个节点 · {mindmap.children.length} 个分支
          </span>
          <span className="chip">点击节点可折叠</span>
        </div>
        <div className="row gap-4">
          <button className="icon-btn" onClick={() => zoomBy(0.86)} title="缩小">
            <ZoomOut />
          </button>
          <button className="icon-btn" onClick={() => zoomBy(1.16)} title="放大">
            <ZoomIn />
          </button>
          <button className="icon-btn" onClick={fit} title="适应窗口">
            <Maximize2 />
          </button>
          <span className="mindmap-toolbar__divider" />
          <button className="btn btn--sm" onClick={() => void exportMap('png')} disabled={Boolean(exporting)}>
            {exporting === 'png' ? <LoaderCircle className="spinner" /> : <Download />}
            PNG
          </button>
          <button className="btn btn--sm" onClick={() => void exportMap('svg')} disabled={Boolean(exporting)}>
            {exporting === 'svg' ? <LoaderCircle className="spinner" /> : <Download />}
            SVG
          </button>
          <button className="btn btn--sm btn--soft" onClick={onRegenerate} disabled={regenerating}>
            {regenerating ? <LoaderCircle className="spinner" /> : <RefreshCw />}
            重新生成
          </button>
        </div>
      </div>
      <div
        className={`mindmap-canvas${panning ? ' is-panning' : ''}`}
        ref={containerRef}
        onPointerDown={(event) => {
          if ((event.target as HTMLElement).closest('.mindmap-node')) return;
          panRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            baseX: translate.x,
            baseY: translate.y,
          };
          setPanning(true);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const pan = panRef.current;
          if (!pan) return;
          setTranslate({ x: pan.baseX + event.clientX - pan.startX, y: pan.baseY + event.clientY - pan.startY });
        }}
        onPointerUp={(event) => {
          panRef.current = null;
          setPanning(false);
          try {
            event.currentTarget.releasePointerCapture(event.pointerId);
          } catch {
            /* ignore */
          }
        }}
      >
        <div
          className="mindmap-layer"
          style={{ transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})` }}
        >
          <svg
            ref={svgRef}
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            style={{
              fontFamily:
                '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
            }}
          >
            <defs>
              <linearGradient id="atlas-root-grad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor={palette.rootFrom} />
                <stop offset="1" stopColor={palette.rootTo} />
              </linearGradient>
              <filter id="atlas-node-shadow" x="-20%" y="-40%" width="140%" height="200%">
                <feDropShadow dx="0" dy="5" stdDeviation="8" floodColor="#101014" floodOpacity={dark ? 0.4 : 0.1} />
              </filter>
            </defs>
            {layout.links.map((link) => {
              const from = link.from;
              const to = link.to;
              const fromX = from.x + (to.x >= from.x ? from.w / 2 : -from.w / 2);
              const toX = to.x + (to.x >= from.x ? -to.w / 2 : to.w / 2);
              const midX = fromX + (toX - fromX) * 0.52;
              return (
                <path
                  key={link.id}
                  d={`M ${fromX} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${toX} ${to.y}`}
                  fill="none"
                  stroke={link.color}
                  strokeOpacity={dark ? 0.55 : 0.42}
                  strokeWidth={2}
                  strokeLinecap="round"
                />
              );
            })}
            {layout.nodes.map((node) => {
              const metrics = nodeMetrics(
                { id: node.id, title: node.title, detail: node.detail, children: [] },
                node.depth,
              );
              const isRoot = node.depth === 0;
              const isBranch = node.depth === 1;
              const x = node.x - node.w / 2;
              const y = node.y - node.h / 2;
              const textX = 20;
              const titleY = metrics.padTop + metrics.titleSize;
              const detailY =
                metrics.padTop + metrics.titleLines.length * metrics.lineHeight + 2 + 11;
              return (
                <g
                  key={node.id}
                  className="mindmap-node"
                  transform={`translate(${x} ${y})`}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggle(node);
                  }}
                  style={{ cursor: node.childCount ? 'pointer' : 'default' }}
                >
                  <rect
                    width={node.w}
                    height={node.h}
                    rx={isRoot ? 19 : 13}
                    fill={isRoot ? 'url(#atlas-root-grad)' : isBranch ? palette.card : palette.card2}
                    stroke={isRoot ? 'rgba(255,255,255,0.22)' : palette.stroke}
                    filter={isRoot || isBranch ? 'url(#atlas-node-shadow)' : undefined}
                  />
                  {isBranch && (
                    <rect x={0} y={10} width={3.5} height={node.h - 20} rx={2} fill={node.color} />
                  )}
                  {!isRoot && !isBranch && (
                    <circle cx={14} cy={node.h / 2} r={3} fill={node.color} opacity={0.8} />
                  )}
                  <text
                    x={textX}
                    y={titleY}
                    fill={isRoot ? palette.rootText : palette.text}
                    fontSize={metrics.titleSize}
                    fontWeight={metrics.titleWeight}
                  >
                    {metrics.titleLines.map((line, index) => (
                      <tspan key={index} x={textX} dy={index === 0 ? 0 : metrics.lineHeight}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                  {metrics.detailLines.length > 0 && (
                    <text
                      x={textX}
                      y={detailY}
                      fill={isRoot ? 'rgba(255,255,255,0.78)' : palette.subtext}
                      fontSize={11}
                    >
                      {metrics.detailLines.map((line, index) => (
                        <tspan key={index} x={textX} dy={index === 0 ? 0 : 14}>
                          {line}
                        </tspan>
                      ))}
                    </text>
                  )}
                  {node.collapsed && node.childCount > 0 && (
                    <g transform={`translate(${node.w - 15} ${node.h / 2})`}>
                      <circle r={8} fill={node.color} opacity={0.15} />
                      <text textAnchor="middle" dominantBaseline="central" fontSize={9} fill={node.color} fontWeight={700}>
                        {node.childCount}
                      </text>
                    </g>
                  )}
                  {!node.collapsed && node.childCount > 0 && (
                    <g transform={`translate(${node.w - 13} ${node.h / 2})`} opacity={0.4}>
                      <ChevronDown size={12} color={isRoot ? '#ffffff' : palette.subtext} />
                    </g>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
        <div className="mindmap-hint">滚轮缩放 · 拖动平移 · 点击节点折叠</div>
      </div>
    </div>
  );
}

async function rasterizeSvg(svg: string, width: number, height: number, dark: boolean): Promise<string> {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('思维导图渲染失败'));
      image.src = url;
    });
    const cap = 4096;
    const ratio = Math.min(2, cap / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('画布不可用');
    context.fillStyle = dark ? '#0d0d10' : '#f7f7f9';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(url);
  }
}
