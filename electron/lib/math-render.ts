/**
 * ATLAS · 统一数学公式渲染（Word 原生 OMML）
 *
 * 所有 Word 导出字段的数学内容必须经过本模块：
 * - `renderRichText()`  行内混排文本 → `TextRun | Math` 序列（独立公式块单独返回）
 * - `renderRichTextBlocks()` 文本块 / 独立公式块的段落级切分
 * - `renderFormulaField()` 整段公式字段（formula / latex 等）
 * - `renderMathNode()`  渲染已经构建好的 Math IR 节点
 * - `createDiagnosticsCollector()` 创建 MathIssue / 计数收集器
 *
 * 转换顺序（每步失败继续下一步，全部失败才降级）：
 *   normalizeMathSymbols → latexToMath
 *   → 原始 latex → latexToMath
 *   → plainMathToLatex → latexToMath
 *   → stripMathDelimiters → latexToMath
 *   → 失败：记录 MathIssue（owner / 原始表达式 / LaTeX / 阶段 / 原因），
 *     输出带 `⚠` 前缀的可读纯文本，并计入 degraded（禁止静默降级）。
 *
 * 相同 LaTeX 的转换结果做 LRU 缓存（≤1000 条，含失败缓存）。
 * 本模块只依赖 `docx` 与 `shared/*`，可以脱离 Electron 在纯 Node 中测试。
 */

import { Math as DocxMath, TextRun } from 'docx';
import type { IRunOptions } from 'docx';
import type { MathComponent } from 'docx/math';
import { latexToMath } from 'docx/math';
import {
  buildMathNodes,
  createMathDiagnostics,
  formatMathIssue,
  formatMathOwner,
  summarizeMathDiagnostics,
  type BuildMathOptions,
  type MathDiagnostics,
  type MathDiagnosticsCollector,
  type MathIssue,
  type MathNode,
  type MathOwner,
  type MathSegment,
} from '../../shared/math-ir';
import { normalizeMathSymbols, plainMathToLatex, stripMathDelimiters } from '../../shared/math';

/* ------------------------------------------------------------------ */
/* 对外类型                                                             */
/* ------------------------------------------------------------------ */

/** Word 段落里可以混排的数学 run：普通文字或原生公式。 */
export type MathRun = TextRun | DocxMath;

/** 文字样式（与 docx TextRun 的选项一致，但不允许直接塞文本）。 */
export type TextStyle = Omit<IRunOptions, 'text' | 'children' | 'break'>;

/** 段落级渲染块：text = 普通文字（可含行内公式），display = 独立公式。 */
export interface RichTextBlock {
  kind: 'text' | 'display';
  runs: MathRun[];
  nodeId: string;
}

/** 降级文本前缀：任何转换失败的公式都以它开头，Word 里一眼可见。 */
export const MATH_DEGRADED_PREFIX = '⚠ ';

/* ------------------------------------------------------------------ */
/* latexToPlainText（历史实现，从 export-word 迁入，行为保持兼容）        */
/* ------------------------------------------------------------------ */

const SUPERSCRIPT_CHARS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '−': '⁻',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPT_CHARS: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  i: 'ᵢ',
  j: 'ⱼ',
  o: 'ₒ',
  p: 'ₚ',
  t: 'ₜ',
  x: 'ₓ',
  n: 'ₙ',
};

/** 把一段 LaTeX 正文（不含 $ 定界符）转成可读纯文本。 */
export function latexExpressionToPlainText(expression: string): string {
  const convert = (value: string): string => {
    let out = value.trim();
    // 先处理嵌套较浅的分数与根号
    for (let i = 0; i < 3; i += 1) {
      out = out
        .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)')
        .replace(/\\dfrac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)')
        .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)');
    }
    out = out
      .replace(/\\text\{([^{}]*)\}/g, '$1')
      .replace(/\\mathrm\{([^{}]*)\}/g, '$1')
      .replace(/\\operatorname\{([^{}]*)\}/g, '$1')
      .replace(/\\(ge|geq)/g, '≥')
      .replace(/\\(le|leq)/g, '≤')
      .replace(/\\(ne|neq)/g, '≠')
      .replace(/\\approx/g, '≈')
      .replace(/\\times/g, '×')
      .replace(/\\cdot/g, '·')
      .replace(/\\pm/g, '±')
      .replace(/\\infty/g, '∞')
      .replace(/\\to|\\rightarrow/g, '→')
      .replace(/\\Rightarrow/g, '⇒')
      .replace(/\\Leftrightarrow/g, '⇔')
      .replace(/\\angle/g, '∠')
      .replace(/\\triangle/g, '△')
      .replace(/\\pi/g, 'π')
      .replace(/\\theta/g, 'θ')
      .replace(/\\alpha/g, 'α')
      .replace(/\\beta/g, 'β')
      .replace(/\\gamma/g, 'γ')
      .replace(/\\Delta/g, 'Δ')
      .replace(/\\sum/g, 'Σ')
      .replace(/\\int/g, '∫')
      .replace(/\\sin/g, 'sin')
      .replace(/\\cos/g, 'cos')
      .replace(/\\tan/g, 'tan')
      .replace(/\\ln/g, 'ln')
      .replace(/\\log/g, 'log')
      .replace(/\\lim/g, 'lim')
      .replace(/\\left|\\right/g, '')
      .replace(/\\[,;:! ]/g, ' ')
      .replace(/\\quad|\\qquad/g, '  ');
    out = out.replace(/\^\{([^{}]+)\}/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUPERSCRIPT_CHARS[char] ?? char)
        .join(''),
    );
    out = out.replace(/\^(-?[0-9A-Za-z])/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUPERSCRIPT_CHARS[char] ?? char)
        .join(''),
    );
    out = out.replace(/_\{([^{}]+)\}/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUBSCRIPT_CHARS[char] ?? char)
        .join(''),
    );
    out = out.replace(/_([0-9A-Za-z])/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUBSCRIPT_CHARS[char] ?? char)
        .join(''),
    );
    out = out
      .replace(/\\([a-zA-Z]+)/g, '')
      .replace(/[{}]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return out;
  };
  return convert(expression);
}

/**
 * 把可能含定界符的文本里的公式转成可读纯文本。
 * 被 `renderRichText` 的历史实现沿用，测试也会直接使用。
 */
export function latexToPlainText(input: string): string {
  if (typeof input !== 'string' || !input) return '';
  const convert = (value: string): string => latexExpressionToPlainText(value);
  return input
    .replace(/\$\$([\s\S]+?)\$\$/g, (_full, body: string) => convert(body))
    .replace(/\$([^$\n]+?)\$/g, (_full, body: string) => convert(body))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_full, body: string) => convert(body))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_full, body: string) => convert(body));
}

/* ------------------------------------------------------------------ */
/* LaTeX → OMML 转换 + LRU 缓存                                         */
/* ------------------------------------------------------------------ */

const MATH_CACHE_LIMIT = 1000;

interface MathCacheStats {
  size: number;
  limit: number;
  hits: number;
  misses: number;
  evictions: number;
}

interface MathCacheEntry {
  components: MathComponent[] | null;
  failures: string[];
}

const mathComponentsCache = new Map<string, MathCacheEntry>();
const mathCacheStats = { hits: 0, misses: 0, evictions: 0 };

/** 测试 / 诊断用：查看缓存命中情况。 */
export function getMathCacheStats(): MathCacheStats {
  return {
    size: mathComponentsCache.size,
    limit: MATH_CACHE_LIMIT,
    hits: mathCacheStats.hits,
    misses: mathCacheStats.misses,
    evictions: mathCacheStats.evictions,
  };
}

/** 清空公式转换缓存（测试隔离用）。 */
export function clearMathCache(): void {
  mathComponentsCache.clear();
  mathCacheStats.hits = 0;
  mathCacheStats.misses = 0;
  mathCacheStats.evictions = 0;
}

function cacheGet(key: string): { found: boolean; entry: MathCacheEntry | null } {
  if (mathComponentsCache.has(key)) {
    mathCacheStats.hits += 1;
    const entry = mathComponentsCache.get(key) ?? null;
    // LRU：命中后移到队尾
    mathComponentsCache.delete(key);
    if (entry) mathComponentsCache.set(key, entry);
    return { found: true, entry };
  }
  mathCacheStats.misses += 1;
  return { found: false, entry: null };
}

function cacheSet(key: string, entry: MathCacheEntry): void {
  if (mathComponentsCache.size >= MATH_CACHE_LIMIT) {
    const oldest = mathComponentsCache.keys().next().value as string | undefined;
    if (oldest !== undefined) {
      mathComponentsCache.delete(oldest);
      mathCacheStats.evictions += 1;
    }
  }
  mathComponentsCache.set(key, entry);
}

/**
 * 适配 docx latexToMath 的 LaTeX 修复：
 * - `aligned / align / gathered / split` 环境的 `&` 对齐符会原样变成正文里的 `&`，
 *   去掉环境外壳与对齐符后按多行公式渲染；
 * - `cases / matrix / array` 不改（docx 能正确转成 OMML 结构）。
 */
function repairLatexEnvironments(latex: string): string {
  return latex.replace(
    /\\begin\{(aligned|align\*?|alignedat|gathered|split)\}([\s\S]*?)\\end\{\1\}/g,
    (_full, _env: string, body: string) => body.replace(/&/g, '').trim(),
  );
}

/** 转换尝试的候选 LaTeX（按优先级去重）。 */
function conversionCandidates(latex: string): string[] {
  const trimmed = latex.trim();
  if (!trimmed) return [];
  const normalized = normalizeMathSymbols(trimmed);
  const repaired = repairLatexEnvironments(normalized);
  const candidates: string[] = [];
  const push = (value: string | null | undefined): void => {
    if (!value) return;
    const candidate = value.trim();
    if (!candidate) return;
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };
  push(repaired);
  push(normalized);
  push(trimmed);
  push(repairLatexEnvironments(trimmed));
  push(plainMathToLatex(normalized));
  push(plainMathToLatex(trimmed));
  push(stripMathDelimiters(normalized));
  push(stripMathDelimiters(trimmed));
  return candidates;
}

interface ConvertResult {
  components: MathComponent[] | null;
  /** 失败原因（按尝试顺序拼接，成功时为空）。 */
  failures: string[];
}

/** 把一段 LaTeX 转成 OMML 组件（带 LRU 缓存；失败也缓存）。 */
export function convertLatexToMathComponents(latex: string): ConvertResult {
  const key = typeof latex === 'string' ? latex.trim() : '';
  if (!key) return { components: null, failures: ['公式为空'] };
  const cached = cacheGet(key);
  if (cached.found) {
    const entry = cached.entry;
    if (!entry) return { components: null, failures: ['公式为空'] };
    return {
      components: entry.components,
      failures: entry.components ? [] : entry.failures.length > 0 ? entry.failures : ['该公式此前转换失败'],
    };
  }
  const failures: string[] = [];
  const candidates = conversionCandidates(key);
  let components: MathComponent[] | null = null;
  for (const candidate of candidates) {
    try {
      const children = latexToMath(candidate);
      if (Array.isArray(children) && children.length > 0) {
        components = children;
        break;
      }
      failures.push(`latexToMath 返回空（${clipForReason(candidate)}）`);
    } catch (error) {
      failures.push(`latexToMath 抛错（${clipForReason(candidate)}）：${errorMessage(error)}`);
    }
  }
  cacheSet(key, { components, failures: components ? [] : failures.slice(0, 4) });
  return { components, failures: components ? [] : failures.slice(0, 4) };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function clipForReason(value: string): string {
  return value.length > 80 ? `${value.slice(0, 80)}…` : value;
}

/* ------------------------------------------------------------------ */
/* 文本 run 工具                                                        */
/* ------------------------------------------------------------------ */

/** 把带换行的文本拆成 TextRun 序列（换行保留为 Word 软换行）。 */
export function splitTextRuns(text: string, style: TextStyle = {}): TextRun[] {
  const value = typeof text === 'string' ? text : '';
  const lines = value.split('\n');
  const runs: TextRun[] = [];
  lines.forEach((line, index) => {
    if (index === 0 && line === '') return;
    runs.push(
      new TextRun({
        ...style,
        ...(index > 0 ? { break: 1 } : {}),
        text: line,
      }),
    );
  });
  return runs;
}

function lineBreakRun(style: TextStyle): TextRun {
  return new TextRun({ ...style, text: '', break: 1 });
}

/* ------------------------------------------------------------------ */
/* 公式片段渲染                                                         */
/* ------------------------------------------------------------------ */

/** 立即把 Math 组件包成段落 run（每次新建 Math，XML 序列化互不影响）。 */
function mathRunFromComponents(components: MathComponent[]): DocxMath {
  return new DocxMath({ children: components });
}

/** 公式渲染失败时的可读文本（带 ⚠ 前缀，确保可见、无 $ / 反斜杠残留）。 */
function degradedTextRuns(segment: MathSegment, style: TextStyle): TextRun[] {
  const rawLatex = (segment.latex || stripMathDelimiters(segment.raw)).trim();
  let readable = latexExpressionToPlainText(rawLatex);
  if (!readable) readable = latexToPlainText(segment.raw);
  if (!readable) readable = segment.raw.trim();
  readable = readable.replace(/\$/g, '').replace(/\s{2,}/g, ' ').trim();
  const text = readable ? `${MATH_DEGRADED_PREFIX}${readable}` : `${MATH_DEGRADED_PREFIX}（无法显示的公式）`;
  return splitTextRuns(text, style);
}

interface SegmentRenderResult {
  runs: MathRun[];
  ok: boolean;
}

/**
 * 渲染单个公式片段，并写入诊断：
 * - 成功：formulas +1、rendered +1，返回 [Math]
 * - 失败：formulas +1、degraded +1、issues +1，返回带 ⚠ 的 TextRun
 */
function renderMathSegment(
  segment: MathSegment,
  node: MathNode,
  style: TextStyle,
  diagnostics: MathDiagnosticsCollector,
): SegmentRenderResult {
  diagnostics.recordFormula();
  const latex = (segment.latex || stripMathDelimiters(segment.raw)).trim();
  const result = convertLatexToMathComponents(latex);
  if (result.components) {
    diagnostics.recordRendered();
    return { ok: true, runs: [mathRunFromComponents(result.components)] };
  }
  diagnostics.recordDegraded({
    nodeId: node.id,
    owner: node.owner,
    raw: segment.raw,
    latex,
    reason: `公式无法转成 Word 原生 OMML：${result.failures.join('；') || '未知原因'}`,
    stage: 'convert',
  });
  return { ok: false, runs: degradedTextRuns(segment, style) };
}

/* ------------------------------------------------------------------ */
/* 节点 → 渲染块                                                        */
/* ------------------------------------------------------------------ */

/** 渲染节点里的所有段，并按 display 切块；不做 IR 解析、不重复计数。 */
function renderNodeBlocks(
  node: MathNode,
  style: TextStyle,
  diagnostics: MathDiagnosticsCollector,
): RichTextBlock[] {
  const blocks: RichTextBlock[] = [];
  let current: MathRun[] = [];

  const flushText = (): void => {
    if (current.length === 0) return;
    blocks.push({ kind: 'text', runs: current, nodeId: node.id });
    current = [];
  };

  for (const segment of node.segments) {
    if (segment.kind === 'text') {
      current.push(...splitTextRuns(segment.raw, style));
      continue;
    }
    const rendered = renderMathSegment(segment, node, style, diagnostics);
    if (segment.kind === 'display') {
      flushText();
      blocks.push({ kind: 'display', runs: rendered.runs, nodeId: node.id });
    } else {
      // 行内公式不能从中间断段：即使转换失败也接在当前文本块里
      current.push(...rendered.runs);
    }
  }
  flushText();
  return blocks;
}

/* ------------------------------------------------------------------ */
/* 对外渲染入口                                                         */
/* ------------------------------------------------------------------ */

/**
 * 渲染一段混排文本，返回行内 `TextRun | Math` 序列。
 *
 * 独立公式（`$$...$$` / `\[...\]` / 独占一行且像公式）在这里会前后加软换行，
 * 但仍处于同一个段落；需要「独立段落」的调用方请用 `renderRichTextBlocks()`。
 */
export function renderRichText(
  text: string,
  owner: MathOwner,
  style: TextStyle = {},
  diagnostics: MathDiagnosticsCollector = createMathDiagnostics(),
): MathRun[] {
  const blocks = renderRichTextBlocks(text, owner, style, diagnostics);
  const runs: MathRun[] = [];
  blocks.forEach((block, index) => {
    if (block.kind === 'display') {
      if (runs.length > 0) runs.push(lineBreakRun(style));
      runs.push(...block.runs);
      if (index < blocks.length - 1) runs.push(lineBreakRun(style));
    } else {
      runs.push(...block.runs);
    }
  });
  return runs;
}

/**
 * 渲染一段混排文本，返回段落级块：普通文本块 + 独立公式块。
 * 调用方（export-word）负责把 display 块放进独立 Paragraph。
 */
export function renderRichTextBlocks(
  text: string,
  owner: MathOwner,
  style: TextStyle = {},
  diagnostics: MathDiagnosticsCollector = createMathDiagnostics(),
  options: BuildMathOptions = {},
): RichTextBlock[] {
  const nodes = buildMathNodes(text, owner, { ...options, diagnostics });
  const blocks: RichTextBlock[] = [];
  for (const node of nodes) {
    blocks.push(...renderNodeBlocks(node, style, diagnostics));
  }
  return blocks;
}

/**
 * 渲染整段公式字段（formula / knowledgePoints.formula / notes.latex 等）。
 *
 * 整段优先按一条公式处理；含中文混排时退回 `renderRichText` 的切分逻辑。
 * 调用方可以把它放进带底纹的公式段落；如果是单条公式，输出会是纯 `[Math]`，
 * 即「独立段落内仅含 Math」。
 */
export function renderFormulaField(
  value: string,
  owner: MathOwner,
  style: TextStyle = {},
  diagnostics: MathDiagnosticsCollector = createMathDiagnostics(),
): MathRun[] {
  const text = typeof value === 'string' ? value : '';
  if (!text.trim()) return [];
  const blocks = renderRichTextBlocks(text, owner, style, diagnostics, { formula: true });
  const runs: MathRun[] = [];
  blocks.forEach((block, index) => {
    if (index > 0) runs.push(lineBreakRun(style));
    runs.push(...block.runs);
  });
  return runs;
}

/**
 * 渲染一个已经构建好的 Math IR 节点。
 * 节点应当由 `buildMathNodes` 创建（owner/segments 已就绪）。
 */
export function renderMathNode(
  node: MathNode,
  style: TextStyle = {},
  diagnostics: MathDiagnosticsCollector = createMathDiagnostics(),
): RichTextBlock[] {
  if (!node || !Array.isArray(node.segments) || node.segments.length === 0) return [];
  return renderNodeBlocks(node, style, diagnostics);
}

/**
 * 创建诊断收集器（math-render 的统一出口；实现来自 shared/math-ir）。
 */
export function createDiagnosticsCollector(): MathDiagnosticsCollector {
  return createMathDiagnostics();
}

/* ------------------------------------------------------------------ */
/* 再导出（方便 export-word / 测试只 import 一个模块）                   */
/* ------------------------------------------------------------------ */

export { summarizeMathDiagnostics, formatMathOwner, formatMathIssue };
export type { MathDiagnostics, MathDiagnosticsCollector, MathIssue, MathNode, MathOwner, MathSegment };
