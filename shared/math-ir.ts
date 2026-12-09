/**
 * ATLAS · 统一数学公式中间表示（Math IR）
 *
 * 这是 v1.4 Word 导出链路的**唯一公式解析层**：把任意字段文本切成
 * `text / inline / display` 片段，并记录每条公式的来源、原始表达式、LaTeX
 * 与所属位置（题目 / 笔记小节 / 公式 / 画书）。
 *
 * 设计要点：
 * 1. **复用 `shared/math.ts`**：先用 `wrapBareMath()` 保护已有的 `$...$` 等定界
 *    公式，并把中英混排里裸露的纯文本数学包成 `$latex$`；本模块只负责二次切分、
 *    独立/行内判定、裸 LaTeX 补切、非法定界符侦测，不再另写一套公式识别。
 * 2. **不是一条正则**：逐字符扫描定界符（支持跨行 `$$...$$` / `\[...\]`），再对
 *    文本片段做「裸 LaTeX 命令补切」「旧式 `sqrt(x)` 兼容」「未闭合定界符侦测」。
 * 3. **纯函数**：不依赖 Node / DOM / Electron，不触碰任何 I/O。
 * 4. **不静默降级**：疑似公式但无法定界的片段会在本层记录 `MathIssue`
 *    （stage = parse），渲染层再记录 convert/render 阶段的问题。
 *
 * 对外 API：
 * - `buildMathNodes(text, owner, opts?)`：文本 → MathNode[]（每段文本一个节点）
 * - `countFormulas(nodes)`：统计公式片段数（inline + display）
 * - `createMathDiagnostics()`：收集器（formulas/rendered/degraded/issues）
 * - `summarizeMathDiagnostics()`：输出普通对象快照
 * - `formatMathOwner(owner)` / `formatMathIssue(issue)`：报告用可读位置
 */

import {
  hasBalancedDelimiters,
  isCurrencyDollarPair,
  looksLikeEnglishProse,
  looksLikeMathChunk,
  looksLikeRawLatex,
  normalizeMathSymbols,
  plainMathToLatex,
  stripMathDelimiters,
  wrapBareMath,
} from './math';

/* ------------------------------------------------------------------ */
/* 类型（与 PLAN-v1.4 §5.1 对齐）                                       */
/* ------------------------------------------------------------------ */

/** 公式所属的业务对象类型。 */
export type MathOwnerType = 'question' | 'note' | 'formula' | 'highlight' | 'section' | 'document';

/** 公式所属位置：题目 ID / 小节 ID / 条目 ID / 字段名 / 段落序号。 */
export interface MathOwner {
  type: MathOwnerType;
  questionId?: string;
  sectionId?: string;
  itemId?: string;
  /** 字段名，例如 original / options / answer / steps.title / knowledgePoints.formula */
  field: string;
  /** 同一字段内的段落序号（从 0 开始），便于定位。 */
  paragraphIndex?: number;
}

/** 公式片段的来源。 */
export type MathSegmentSource = 'delimited' | 'latex' | 'plain-converted' | 'text';

/** 一段文本被切分后的片段：普通文字 / 行内公式 / 独立公式。 */
export interface MathSegment {
  kind: 'text' | 'inline' | 'display';
  /** 原始片段（公式含定界符；text 为原文）。 */
  raw: string;
  /** 公式的 LaTeX 源码（text 片段为空字符串）。 */
  latex: string;
  /** 可读纯文本（text 片段为原文；公式片段可选保留原始纯文本）。 */
  plain?: string;
  source: MathSegmentSource;
}

/** 一段字段文本对应的 Math IR 节点。 */
export interface MathNode {
  id: string;
  owner: MathOwner;
  segments: MathSegment[];
}

/** 一条公式问题记录（不静默降级）。 */
export interface MathIssue {
  nodeId: string;
  owner: MathOwner;
  /** 原始表达式（尽量保留字段原文/公式原文）。 */
  raw: string;
  /** 尝试转换的 LaTeX（可能为空）。 */
  latex: string;
  reason: string;
  stage: 'parse' | 'convert' | 'render';
  /** ISO 时间戳。 */
  at: string;
}

/** 诊断汇总（与 ExportResult.math 对齐）。 */
export interface MathDiagnostics {
  /** 遇到的公式片段总数（= rendered + degraded）。 */
  formulas: number;
  /** 成功转成 Word 原生公式（OMML）的数量。 */
  rendered: number;
  /** 转不成 OMML、已降级为可读文本的数量。 */
  degraded: number;
  issues: MathIssue[];
}

/** 可写诊断收集器。 */
export interface MathDiagnosticsCollector extends MathDiagnostics {
  recordFormula(): void;
  recordRendered(): void;
  recordIssue(issue: Omit<MathIssue, 'at'> & { at?: string }): MathIssue;
  recordDegraded(issue: Omit<MathIssue, 'at'> & { at?: string }): MathIssue;
  snapshot(): MathDiagnostics;
}

/** `buildMathNodes` 的选项。 */
export interface BuildMathOptions {
  /** 段落序号，写入 owner.paragraphIndex。 */
  paragraphIndex?: number;
  /**
   * 整段公式字段模式（formula / knowledgePoints.formula / notes.latex 等）：
   * 整个字段优先按一条公式处理，允许 `\text{中文}` 里的中文不触发文本切分。
   */
  formula?: boolean;
  /** 独立公式默认按 display 处理（formula 字段使用）。 */
  forceDisplay?: boolean;
  /** 诊断收集器：用于记录 parse 阶段问题。 */
  diagnostics?: MathDiagnosticsCollector;
}

/* ------------------------------------------------------------------ */
/* 基础字符判断                                                         */
/* ------------------------------------------------------------------ */

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 视为「公式内合法字符」的 ASCII 集合，用于裸 LaTeX 命令向后吞参数。 */
const MATH_ASCII = /[0-9A-Za-z+\-*/=<>()[\]{}^_,.'|:;!]/;

/** 文本类 LaTeX 命令（参数里可能是中文/自然语言）。 */
const TEXT_LIKE_COMMANDS = new Set([
  'text',
  'textrm',
  'textnormal',
  'textup',
  'textmd',
  'textbf',
  'textit',
  'textsl',
  'textsf',
  'texttt',
  'emph',
  'mbox',
  'hbox',
  'operatorname',
]);

/**
 * 出现在普通文章里也基本可以判定是「公式起始」的强结构命令。
 * 只用于裸 LaTeX 补切时定位起点，避免把 Windows 路径 `C:\Users` 当成公式。
 */
const STRONG_LATEX_COMMAND = /^\\(?:frac|dfrac|tfrac|cfrac|binom|sqrt|sum|prod|coprod|int|iint|iiint|oint|lim|liminf|limsup|begin|end|left|right|middle|overline|underline|vec|overrightarrow|overleftarrow|hat|widehat|bar|tilde|dot|ddot|boxed|substack|stackrel|overset|underset|partial|nabla|infty|alpha|beta|gamma|delta|theta|lambda|mu|pi|rho|sigma|tau|phi|varphi|omega|Gamma|Delta|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|le|leq|ge|geq|ne|neq|approx|equiv|cong|sim|simeq|propto|pm|mp|times|div|cdot|ast|circ|to|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftarrow|Leftrightarrow|mapsto|in|notin|subset|supset|subseteq|supseteq|cup|cap|vee|wedge|neg|forall|exists|emptyset|varnothing|therefore|because|angle|triangle|perp|parallel|ldots|cdots|dots|vdots|ddots|quad|qquad|text|mathrm|mathbb|mathcal|mathscr|mathfrak|mathsf|mathtt|operatorname|displaystyle|limits|nolimits)(?![a-zA-Z])/;

const SUPERSCRIPT_CHAR = /[\u2070\u00b9\u00b2\u00b3\u2074-\u2079\u207f\u2071\u207a-\u207e]/;
const MATH_GLYPH_CHAR =
  /[\u00b2\u00b3\u2070-\u207f\u2080-\u209f\u221a\u222b\u222c\u222d\u222e\u2211\u220f\u2210\u221e\u2264\u2265\u2260\u2248\u00b1\u00d7\u00f7\u00b7\u2192\u2190\u2194\u21d2\u21d0\u21d4\u2208\u2209\u2282\u2283\u2286\u2287\u222a\u2229\u2205\u2200\u2203\u2202\u2207\u2220\u25b3\u22a5\u2225\u2234\u2235\u2212]/;

/* ------------------------------------------------------------------ */
/* 诊断收集器                                                           */
/* ------------------------------------------------------------------ */

export function createMathDiagnostics(): MathDiagnosticsCollector {
  const diagnostics: MathDiagnosticsCollector = {
    formulas: 0,
    rendered: 0,
    degraded: 0,
    issues: [],
    recordFormula(): void {
      diagnostics.formulas += 1;
    },
    recordRendered(): void {
      diagnostics.rendered += 1;
    },
    recordIssue(input): MathIssue {
      const issue: MathIssue = {
        ...input,
        at: input.at ?? new Date().toISOString(),
      };
      diagnostics.issues.push(issue);
      return issue;
    },
    recordDegraded(input): MathIssue {
      diagnostics.degraded += 1;
      return diagnostics.recordIssue(input);
    },
    snapshot(): MathDiagnostics {
      return {
        formulas: diagnostics.formulas,
        rendered: diagnostics.rendered,
        degraded: diagnostics.degraded,
        issues: diagnostics.issues.map((issue) => ({ ...issue })),
      };
    },
  };
  return diagnostics;
}

/** 输出诊断的普通对象快照（避免调用方误改收集器）。 */
export function summarizeMathDiagnostics(diagnostics: MathDiagnostics | undefined): MathDiagnostics {
  if (!diagnostics) return { formulas: 0, rendered: 0, degraded: 0, issues: [] };
  return {
    formulas: diagnostics.formulas | 0,
    rendered: diagnostics.rendered | 0,
    degraded: diagnostics.degraded | 0,
    issues: diagnostics.issues.map((issue) => ({ ...issue })),
  };
}

/* ------------------------------------------------------------------ */
/* 小工具                                                               */
/* ------------------------------------------------------------------ */

let nodeCounter = 0;

function nextNodeId(): string {
  nodeCounter += 1;
  return `math-node-${nodeCounter}`;
}

/** 可读的位置描述，用于日志 / Word 附录。 */
export function formatMathOwner(owner: MathOwner | undefined): string {
  if (!owner) return '未知位置';
  const parts: string[] = [];
  if (owner.type === 'question') parts.push('题目');
  else if (owner.type === 'note') parts.push('笔记');
  else if (owner.type === 'formula') parts.push('公式');
  else if (owner.type === 'highlight') parts.push('画书');
  else if (owner.type === 'section') parts.push('小节');
  else parts.push('文档');
  if (owner.questionId) parts.push(`questionId=${owner.questionId}`);
  if (owner.sectionId) parts.push(`sectionId=${owner.sectionId}`);
  if (owner.itemId) parts.push(`itemId=${owner.itemId}`);
  if (owner.field) parts.push(owner.field);
  if (typeof owner.paragraphIndex === 'number') parts.push(`paragraphIndex=${owner.paragraphIndex}`);
  return parts.join(' · ');
}

/** 单行化一条问题记录，用于控制台 warn。 */
export function formatMathIssue(issue: MathIssue): string {
  const parts = [
    `[${issue.stage}]`,
    formatMathOwner(issue.owner),
    `raw=${JSON.stringify(clip(issue.raw, 120))}`,
    `latex=${JSON.stringify(clip(issue.latex, 120))}`,
    `reason=${issue.reason}`,
  ];
  return parts.join(' ');
}

function clip(value: string, max: number): string {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function normalizeOwner(owner: MathOwner | undefined, opts: BuildMathOptions): MathOwner {
  const base: MathOwner = owner && typeof owner === 'object' ? { ...owner } : { type: 'document', field: 'text' };
  if (!base.field) base.field = 'text';
  if (typeof opts.paragraphIndex === 'number' && base.paragraphIndex === undefined) {
    base.paragraphIndex = opts.paragraphIndex;
  }
  return base;
}

/** 文本片段里的中文是否全部位于 `\text{...}` 之类命令参数内。 */
function hasCjkOutsideTextCommands(text: string): boolean {
  const masked = maskCjkInTextCommands(text).text;
  return CJK_CHAR.test(masked);
}

/* ------------------------------------------------------------------ */
/* 中文文本命令掩码：让 wrapBareMath 不把 \text{中文} 拆开              */
/* ------------------------------------------------------------------ */

interface MaskResult {
  /** 把 \text{中文} 的内容替换成 PUA 占位符后的文本。 */
  text: string;
  /** 把占位符还原成原文。 */
  restore: (value: string) => string;
}

const PLACEHOLDER_RE = /\uE000(\d+)\uE001/g;

function maskCjkInTextCommands(input: string): MaskResult {
  const store: string[] = [];
  const placeholder = (index: number): string => `\uE000${index}\uE001`;
  let output = '';
  let index = 0;
  while (index < input.length) {
    if (input[index] === '\\') {
      const command = /^\\([a-zA-Z]+)/.exec(input.slice(index));
      if (!command) {
        output += input.slice(index, index + 2);
        index += 2;
        continue;
      }
      output += command[0];
      index += command[0].length;
      if (TEXT_LIKE_COMMANDS.has(command[1].toLowerCase())) {
        // 最多吞 4 个花括号参数，只掩码其中含中文的内容
        for (let round = 0; round < 4; round += 1) {
          let cursor = index;
          while (cursor < input.length && input[cursor] === ' ') cursor += 1;
          if (input[cursor] !== '{') {
            output += input.slice(index, cursor);
            index = cursor;
            break;
          }
          const group = copyBalancedGroup(input, cursor);
          if (!group.found) break;
          const content = input.slice(cursor + 1, group.next - 1);
          if (CJK_CHAR.test(content)) {
            store.push(content);
            output += input.slice(index, cursor) + `{${placeholder(store.length - 1)}}`;
          } else {
            output += input.slice(index, group.next);
          }
          index = group.next;
        }
      }
      continue;
    }
    output += input[index];
    index += 1;
  }
  return {
    text: output,
    restore: (value: string): string =>
      value.replace(PLACEHOLDER_RE, (_full, digits: string) => store[Number(digits)] ?? ''),
  };
}

/** 从 position 开始复制一段配平的 `{...}`（含花括号）。 */
function copyBalancedGroup(input: string, position: number): { found: boolean; next: number } {
  if (input[position] !== '{') return { found: false, next: position };
  let depth = 0;
  let index = position;
  while (index < input.length) {
    const char = input[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      index += 1;
      if (depth === 0) return { found: true, next: index };
      continue;
    }
    index += 1;
  }
  return { found: false, next: input.length };
}

/* ------------------------------------------------------------------ */
/* 定界符扫描                                                           */
/* ------------------------------------------------------------------ */

interface DelimitedMatch {
  end: number;
  kind: 'inline' | 'display';
  inner: string;
  delimiter: '$$' | '$' | '\\(' | '\\[';
}

/** 在 position 处匹配一段完整的数学定界片段；找不到返回 null。 */
function matchDelimitedMath(text: string, position: number): DelimitedMatch | null {
  if (text.startsWith('$$', position)) {
    const end = text.indexOf('$$', position + 2);
    if (end !== -1) {
      return { end: end + 2, kind: 'display', inner: text.slice(position + 2, end), delimiter: '$$' };
    }
    return null;
  }
  if (text[position] === '$') {
    // 单 $ 行内公式：不跨空行，避免把两段正文误连起来
    let end = -1;
    let cursor = position + 1;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '$') {
        end = cursor;
        break;
      }
      if (char === '\n') {
        const rest = text.slice(cursor + 1);
        if (/^\s*\n/.test(rest)) break;
      }
      cursor += 1;
    }
    if (end !== -1) {
      // 货币金额对（$5 … $ 12.5）不是公式定界符
      if (isCurrencyDollarPair(text.slice(position + 1, end), text.slice(end + 1))) return null;
      return { end: end + 1, kind: 'inline', inner: text.slice(position + 1, end), delimiter: '$' };
    }
    return null;
  }
  if (text.startsWith('\\(', position)) {
    const end = text.indexOf('\\)', position + 2);
    if (end !== -1) {
      return { end: end + 2, kind: 'inline', inner: text.slice(position + 2, end), delimiter: '\\(' };
    }
    return null;
  }
  if (text.startsWith('\\[', position)) {
    const end = text.indexOf('\\]', position + 2);
    if (end !== -1) {
      return { end: end + 2, kind: 'display', inner: text.slice(position + 2, end), delimiter: '\\[' };
    }
    return null;
  }
  return null;
}

/** 计算 position 所在行的行首 / 行尾位置。 */
function lineBounds(text: string, start: number, end: number): { lineStart: number; lineEnd: number } {
  let lineStart = start;
  while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r') lineStart -= 1;
  let lineEnd = end;
  while (lineEnd < text.length && text[lineEnd] !== '\n' && text[lineEnd] !== '\r') lineEnd += 1;
  return { lineStart, lineEnd };
}

/** 片段是否独占一行（同一行前后只有空白），且行内不含中文。 */
function isStandaloneFormulaLine(
  text: string,
  start: number,
  end: number,
  inner: string,
  allowRawLatex: boolean,
): boolean {
  const { lineStart, lineEnd } = lineBounds(text, start, end);
  const before = text.slice(lineStart, start).trim();
  const after = text.slice(end, lineEnd).trim();
  if (before || after) return false;
  const line = text.slice(lineStart, lineEnd).trim();
  if (CJK_CHAR.test(line)) return false;
  if (allowRawLatex) return looksLikeRawLatex(inner) || looksLikeMathChunk(inner);
  return looksLikeMathChunk(inner) || looksLikeRawLatex(inner);
}

/* ------------------------------------------------------------------ */
/* 裸 LaTeX 补切                                                        */
/* ------------------------------------------------------------------ */

interface LatexRun {
  start: number;
  end: number;
  latex: string;
}

/**
 * 在一段普通文字里找「裸露 LaTeX 命令」：
 * `\frac{a}{b}`、`\sqrt[3]{x}`、`\int_0^1 f(x)\,dx`、`\lim_{x\to\infty}...`。
 *
 * wrapBareMath 已经能处理被中文/标点切开的裸 LaTeX，这里只兜底它没覆盖到的
 * 情况（例如命令后面跟着英文正文、或被掩码保护过的片段）。裁决保守：
 * 只取「命令 + 参数」，不向两侧吞英文单词。
 */
function findBareLatexRuns(piece: string): { runs: LatexRun[]; malformed: Array<{ start: number; end: number; reason: string }> } {
  const runs: LatexRun[] = [];
  const malformed: Array<{ start: number; end: number; reason: string }> = [];
  let index = 0;
  while (index < piece.length) {
    const slash = piece.indexOf('\\', index);
    if (slash === -1) break;
    const command = /^\\([a-zA-Z]+)/.exec(piece.slice(slash));
    if (!command) {
      index = slash + 2;
      continue;
    }
    // 已配平定界符里的公式不会出现在 text 片段中；这里只处理纯文本里的命令
    let cursor = slash + command[0].length;
    let argumentIssue = false;
    for (let round = 0; round < 6; round += 1) {
      let next = cursor;
      while (next < piece.length && piece[next] === ' ') next += 1;
      if (piece[next] === '[') {
        const close = piece.indexOf(']', next + 1);
        if (close === -1) {
          argumentIssue = true;
          cursor = next;
          break;
        }
        cursor = close + 1;
        continue;
      }
      if (piece[next] === '{') {
        const group = copyBalancedGroup(piece, next);
        if (!group.found) {
          argumentIssue = true;
          cursor = next;
          break;
        }
        cursor = group.next;
        continue;
      }
      break;
    }
    // 后缀 ^ / _
    for (let round = 0; round < 4; round += 1) {
      if (piece[cursor] !== '^' && piece[cursor] !== '_') break;
      cursor += 1;
      if (piece[cursor] === '{') {
        const group = copyBalancedGroup(piece, cursor);
        if (!group.found) {
          argumentIssue = true;
          break;
        }
        cursor = group.next;
      } else if (cursor < piece.length && MATH_ASCII.test(piece[cursor])) {
        cursor += 1;
      } else {
        break;
      }
    }
    // 命令后紧跟普通英文字母（如 \fracx）时不是合法 LaTeX
    const trailingLetter = piece[cursor] ?? '';
    const latex = piece.slice(slash, cursor).trim();
    if (argumentIssue) {
      malformed.push({
        start: slash,
        end: Math.min(piece.length, Math.max(cursor, slash + 2)),
        reason: 'LaTeX 命令的花括号/方括号未闭合或嵌套不配对',
      });
      // 把病态 LaTeX 也切成公式片段：渲染层转换失败后会降级为 ⚠ 可读文本，
      // 而不是把 `\frac{a}{b` 原样漏进 Word 正文。
      let end = slash;
      while (end < piece.length && end - slash < 300 && !CJK_CHAR.test(piece[end])) end += 1;
      runs.push({ start: slash, end, latex: piece.slice(slash, end).trim() });
      break;
    }
    if (/^[A-Za-z]/.test(trailingLetter) && !TEXT_LIKE_COMMANDS.has(command[1])) {
      index = cursor;
      continue;
    }
    if (latex && looksLikeRawLatex(latex)) {
      runs.push({ start: slash, end: cursor, latex });
    }
    index = Math.max(cursor, slash + 2);
  }
  return { runs, malformed };
}

/** 旧式纯文本函数写法：sqrt(x) / sqrt(x+1) → \sqrt{...}。 */
function findLegacySqrtRuns(
  piece: string,
  occupied: Array<{ start: number; end: number }>,
): LatexRun[] {
  const runs: LatexRun[] = [];
  const pattern = /(?<![A-Za-z\\])sqrt\s*\(\s*([^()]*)\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(piece)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (occupied.some((span) => start < span.end && end > span.start)) continue;
    const inner = match[1].trim();
    if (!inner || CJK_CHAR.test(inner)) continue;
    const innerLatex = plainMathToLatex(inner) ?? normalizeMathSymbols(inner);
    if (!innerLatex || !hasBalancedDelimiters(innerLatex)) continue;
    runs.push({ start, end, latex: `\\sqrt{${innerLatex}}` });
  }
  return runs;
}

/* ------------------------------------------------------------------ */
/* 文本片段切分                                                         */
/* ------------------------------------------------------------------ */

interface ParsedSegment {
  kind: 'text' | 'inline' | 'display';
  raw: string;
  latex: string;
  source: MathSegmentSource;
  /** 在所属文本片段内的起止（用于独立行判定，可选）。 */
  start?: number;
  end?: number;
}

/** 处理一段普通文字：侦测未闭合定界符、补切裸 LaTeX、兼容 sqrt(...)。 */
function parseTextPiece(
  piece: string,
  node: MathNode,
  options: {
    recordIssue: boolean;
    diagnostics?: MathDiagnosticsCollector;
    forceDisplay?: boolean;
    /** heading 等标题字段只接受显式定界公式，裸纯文本数学保持正文 */
    allowBareMath?: boolean;
  },
): ParsedSegment[] {
  if (!piece) return [];
  const pending: ParsedSegment[] = [];
  const addIssue = (at: string, reason: string): void => {
    if (!options.recordIssue || !options.diagnostics) return;
    options.diagnostics.recordIssue({
      nodeId: node.id,
      owner: node.owner,
      raw: clip(at, 300),
      latex: '',
      reason,
      stage: 'parse',
    });
  };

  let working = piece;
  // 1) 未闭合的定界符：记录问题，并把定界符从可见文本里去掉
  //    货币美元（`$1.2`、`$ 3`）是正文，不按数学定界符处理；
  //    连续下划线（`__`/`____`）是英文填空线，不是下标。
  const dollarCount = (working.match(/\$/g) ?? []).length;
  const currencyOnlyDollar =
    dollarCount === 1 && /\$\s*[.,]?\d/.test(working) && !/\$[^$]*\$/.test(working);
  const strayDollar = dollarCount >= 2 || (dollarCount === 1 && !currencyOnlyDollar);
  const strayOpen = /\\\(|\\\[|\\\)|\\\]/.test(working);
  if (strayDollar || strayOpen) {
    const withoutBlankLines = working.replace(/_{2,}/g, ' ');
    const suspicious =
      /\\[a-zA-Z]|[\^_]|[=<>]|[\u221a\u222b\u2211\u220f]/.test(withoutBlankLines) ||
      /[\u2070-\u209f]/.test(withoutBlankLines);
    if (suspicious) {
      const which = strayDollar ? '未闭合的 $ 数学定界符' : '未闭合的 \\( / \\[ 数学定界符';
      addIssue(working, which);
      working = working.replace(/\$/g, '').replace(/\\\(|\\\)|\\\[|\\\]/g, '');
    }
  }

  // 2) sqrt(x) 旧式写法
  const allowBareMath = options.allowBareMath !== false;
  const initialLatex = allowBareMath ? findBareLatexRuns(working) : { runs: [], malformed: [] };
  const occupied = initialLatex.runs.map((run) => ({ start: run.start, end: run.end }));
  const sqrtRuns = allowBareMath ? findLegacySqrtRuns(working, occupied) : [];
  const allRuns = [...initialLatex.runs, ...sqrtRuns].sort((left, right) => left.start - right.start);

  // 3) 按运行区间切成 text / formula
  let cursor = 0;
  const pushText = (value: string, start: number, end: number): void => {
    if (!value) return;
    pending.push({ kind: 'text', raw: value, latex: '', source: 'text', start, end });
  };

  for (const run of allRuns) {
    if (run.start < cursor) continue;
    pushText(working.slice(cursor, run.start), cursor, run.start);
    const isSqrt = sqrtRuns.includes(run);
    const raw = working.slice(run.start, run.end);
    const display =
      options.forceDisplay === true ||
      isStandaloneFormulaLine(working, run.start, run.end, run.latex, true);
    pending.push({
      kind: display ? 'display' : 'inline',
      raw,
      latex: run.latex,
      source: isSqrt ? 'plain-converted' : 'latex',
      start: run.start,
      end: run.end,
    });
    cursor = run.end;
  }
  pushText(working.slice(cursor), cursor, working.length);

  // 4) 仍未处理的「疑似公式但没定界」：整段尝试 plainMathToLatex（失败保持 text 并记录）
  for (const malformed of initialLatex.malformed) {
    addIssue(working.slice(malformed.start, Math.min(working.length, malformed.start + 120)), malformed.reason);
  }
  if (allowBareMath && allRuns.length === 0 && pending.every((segment) => segment.kind === 'text')) {
    const trimmed = working.trim();
    // 英文填空线（连续 2+ 下划线）不是公式，直接保持 text
    const hasBlankLine = /_{2,}/.test(trimmed);
    // 只尝试「明显的公式片段」：强 Unicode 数学符号 / 上下标。
    // 普通选项（B. x = -4）、英文说明（Find f'(x)）不在这里报 parse issue，避免附录误报。
    const suspicious =
      !hasBlankLine &&
      trimmed.length <= 200 &&
      !CJK_CHAR.test(trimmed) &&
      !/^[A-Za-z]\s*[.、．)）]/.test(trimmed) &&
      (SUPERSCRIPT_CHAR.test(trimmed) || /[\^_]/.test(trimmed) || MATH_GLYPH_CHAR.test(trimmed));
    if (suspicious && looksLikeMathChunk(trimmed)) {
      // 先按纯文本数学转；失败则用「归一化后的近似 LaTeX」兜底交给渲染层，
      // 渲染层若仍失败会记录 convert issue 并降级（禁止静默漏成正文）。
      const latex = plainMathToLatex(trimmed) ?? normalizeMathSymbols(trimmed);
      if (latex) {
        const offset = working.indexOf(trimmed);
        const convertedSegment: ParsedSegment = {
          kind: 'inline',
          raw: trimmed,
          latex,
          source: 'plain-converted',
          start: offset,
          end: offset + trimmed.length,
        };
        return [
          ...pending.filter((segment) => segment.kind === 'text' && segment.start !== undefined && segment.end !== undefined && (segment.end <= offset || segment.start >= offset + trimmed.length)),
          convertedSegment,
        ].sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
      }
      addIssue(trimmed, '疑似公式但没有数学定界符，且无法安全转换为 LaTeX');
    }
  }

  return mergeTextSegments(pending);
}

function mergeTextSegments(segments: ParsedSegment[]): ParsedSegment[] {
  const merged: ParsedSegment[] = [];
  for (const segment of segments) {
    if (!segment.raw) continue;
    const previous = merged[merged.length - 1];
    if (segment.kind === 'text' && previous && previous.kind === 'text') {
      previous.raw += segment.raw;
      previous.end = segment.end;
      continue;
    }
    merged.push({ ...segment });
  }
  return merged;
}

/* ------------------------------------------------------------------ */
/* 整段公式字段模式                                                     */
/* ------------------------------------------------------------------ */

/** 公式字段的整段识别：去掉定界符后仍像一条 LaTeX / 纯文本公式。 */
function tryWholeFormula(
  text: string,
  masked: string,
): { raw: string; latex: string; source: MathSegmentSource } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const hadDelimiters = /^(?:\$\$|\$|\\\(|\\\[)/.test(trimmed) && /(?:\$\$|\$|\\\)|\\\])\s*$/.test(trimmed);
  const inner = stripMathDelimiters(trimmed);
  if (!inner) return null;
  const maskedInner = maskCjkInTextCommands(inner).text;
  // \text{中文} 之外还有中文 → 是混排正文，交给普通切分
  if (CJK_CHAR.test(maskedInner)) return null;
  if (looksLikeRawLatex(maskedInner)) {
    return { raw: trimmed, latex: inner, source: hadDelimiters ? 'delimited' : 'latex' };
  }
  // 含 LaTeX 命令但没通过白名单（未知命令 / 病态嵌套）：仍然按公式处理，
  // 交给 math-render 记录 convert issue 并降级，禁止把 `\foo{...}` 静默漏成正文。
  if (/\\[a-zA-Z]/.test(maskedInner)) {
    return { raw: trimmed, latex: inner, source: hadDelimiters ? 'delimited' : 'latex' };
  }
  if (looksLikeMathChunk(maskedInner)) {
    const plainLatex = plainMathToLatex(maskedInner) ?? plainMathToLatex(inner);
    if (plainLatex) {
      return { raw: trimmed, latex: plainLatex, source: hadDelimiters ? 'delimited' : 'plain-converted' };
    }
    // ASCII 数学本身大多就是合法 LaTeX，交给渲染层尝试；失败会记录 convert issue 并降级。
    const approximate = normalizeMathSymbols(inner);
    if (approximate) {
      return { raw: trimmed, latex: approximate, source: hadDelimiters ? 'delimited' : 'plain-converted' };
    }
  }
  // 公式字段兜底：含上下标/等式的短表达式（英文词启发式会挡掉 `(xe^y)' = …`）。
  // 纯英文句子仍保持 text，不误转。
  if (!looksLikeEnglishProse(maskedInner) && /[\^_]/.test(maskedInner) && /[A-Za-z0-9]/.test(maskedInner)) {
    return {
      raw: trimmed,
      latex: normalizeMathSymbols(inner),
      source: hadDelimiters ? 'delimited' : 'plain-converted',
    };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* buildMathNodes                                                       */
/* ------------------------------------------------------------------ */

/**
 * 把一段字段文本构建成 Math IR 节点。
 *
 * 步骤：
 * 1. `\text{中文}` 的 CJK 内容先做掩码（避免 wrapBareMath 从中间切开公式）；
 * 2. 调 `wrapBareMath()` 保护已有定界公式、包装裸纯文本数学；
 * 3. 扫描 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`，记录 inline/display；
 * 4. 文本片段里补切裸 LaTeX、兼容 `sqrt(x)`、侦测未闭合定界符；
 * 5. 合并相邻 text 片段，返回节点（入参为空时返回 []）。
 */
export function buildMathNodes(text: string, owner: MathOwner, opts: BuildMathOptions = {}): MathNode[] {
  const source = typeof text === 'string' ? text : '';
  if (!source.trim()) return [];

  const node: MathNode = { id: nextNodeId(), owner: normalizeOwner(owner, opts), segments: [] };
  const { text: maskedText, restore } = maskCjkInTextCommands(source);

  // 整段公式字段：整段作为一条公式
  if (opts.formula) {
    const whole = tryWholeFormula(source, maskedText);
    if (whole) {
      node.segments.push({
        kind: opts.forceDisplay === false ? 'inline' : 'display',
        raw: whole.raw,
        latex: whole.latex,
        source: whole.source,
      });
      return [node];
    }
  }

  // 标题字段只接受显式 $...$ / \(...\) / \[...\] 公式；裸纯文本数学保持正文。
  const allowBareMath = node.owner.field !== 'heading';
  const wrapped = allowBareMath ? wrapBareMath(maskedText) : maskedText;
  const segments: ParsedSegment[] = [];

  // 文本按连续片段累积（不能逐字符处理，否则 sqrt(x) / 裸 LaTeX 无法识别）
  let textBuffer = '';
  const flushText = (): void => {
    if (!textBuffer) return;
    segments.push({ kind: 'text', raw: restore(textBuffer), latex: '', source: 'text' });
    textBuffer = '';
  };

  let cursor = 0;
  while (cursor < wrapped.length) {
    const match = matchDelimitedMath(wrapped, cursor);
    if (!match) {
      textBuffer += wrapped[cursor];
      cursor += 1;
      continue;
    }
    flushText();
    const rawRestored = restore(wrapped.slice(cursor, match.end));
    const innerRestored = restore(match.inner);
    const display =
      match.kind === 'display' ||
      isStandaloneFormulaLine(wrapped, cursor, match.end, match.inner, true) ||
      opts.forceDisplay === true;
    // 已有定界符 / wrapBareMath 新包装的纯文本数学
    const existedInSource = source.includes(rawRestored);
    let segmentSource: MathSegmentSource = 'delimited';
    if (!existedInSource) {
      segmentSource = /\\[a-zA-Z]/.test(innerRestored) && looksLikeRawLatex(innerRestored)
        ? 'latex'
        : 'plain-converted';
    }
    segments.push({
      kind: display ? 'display' : 'inline',
      raw: rawRestored,
      latex: innerRestored,
      source: segmentSource,
      start: cursor,
      end: match.end,
    });
    cursor = match.end;
  }
  flushText();

  // 处理 text 片段
  const finalSegments: MathSegment[] = [];
  for (const segment of segments) {
    if (segment.kind !== 'text') {
      finalSegments.push({
        kind: segment.kind,
        raw: segment.raw,
        latex: segment.latex,
        source: segment.source,
      });
      continue;
    }
    const parsed = parseTextPiece(segment.raw, node, {
      recordIssue: true,
      diagnostics: opts.diagnostics,
      forceDisplay: opts.forceDisplay,
      // 标题字段（section heading）默认不做裸公式转换：只有显式 $...$ 才转，
      // 避免 "Unit 2 · CONVERSATION 2" / "A · B" 这类标题被误当公式。
      allowBareMath,
    });
    for (const item of parsed) {
      finalSegments.push({
        kind: item.kind,
        raw: item.raw,
        latex: item.kind === 'text' ? '' : item.latex,
        ...(item.kind === 'text' ? { plain: item.raw } : {}),
        source: item.source,
      });
    }
  }

  node.segments = mergeMathSegments(finalSegments);
  if (node.segments.length === 0) return [];
  return [node];
}

function mergeMathSegments(segments: MathSegment[]): MathSegment[] {
  const merged: MathSegment[] = [];
  for (const segment of segments) {
    if (!segment.raw) continue;
    const previous = merged[merged.length - 1];
    if (segment.kind === 'text' && previous && previous.kind === 'text') {
      previous.raw += segment.raw;
      previous.plain = previous.raw;
      continue;
    }
    merged.push({ ...segment });
  }
  return merged;
}

/* ------------------------------------------------------------------ */
/* 统计 / 汇总                                                          */
/* ------------------------------------------------------------------ */

/** 统计节点里的公式片段数（inline + display）。 */
export function countFormulas(nodes: MathNode[]): number {
  let total = 0;
  for (const node of nodes) {
    for (const segment of node.segments) {
      if (segment.kind === 'inline' || segment.kind === 'display') total += 1;
    }
  }
  return total;
}

/** 统计节点里独立公式 / 行内公式数量。 */
export function countFormulaKinds(nodes: MathNode[]): { inline: number; display: number } {
  let inline = 0;
  let display = 0;
  for (const node of nodes) {
    for (const segment of node.segments) {
      if (segment.kind === 'inline') inline += 1;
      else if (segment.kind === 'display') display += 1;
    }
  }
  return { inline, display };
}

/** 过滤出所有公式片段（带节点与 owner），便于测试统计。 */
export function collectFormulaSegments(
  nodes: MathNode[],
): Array<{ node: MathNode; segment: MathSegment }> {
  const output: Array<{ node: MathNode; segment: MathSegment }> = [];
  for (const node of nodes) {
    for (const segment of node.segments) {
      if (segment.kind !== 'text') output.push({ node, segment });
    }
  }
  return output;
}

/** 节点里是否含公式。 */
export function hasFormulas(nodes: MathNode[]): boolean {
  return countFormulas(nodes) > 0;
}
