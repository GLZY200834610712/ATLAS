/**
 * ATLAS · Word 导出（主进程）
 *
 * 把一本 Notebook 排成一份 A4 中文 Word 文档：
 * 封面 → 笔记精要 → 题目与解析 → 画书摘录。
 * 封面单独成节、不带页脚；正文页脚左侧为「ATLAS · 学科」，右侧为真实页码。
 *
 * 本模块只依赖 Node 内置模块与 docx：不调用 Electron 的 nativeImage，
 * 图片宽高由 JPEG / PNG 文件头自行解析，因此可以在纯 Node 环境里测试。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  LineRuleType,
  PageBreak,
  PageNumber,
  Packer,
  Paragraph,
  SectionType,
  ShadingType,
  Tab,
  TabStopType,
  TextRun,
  Math as DocxMath,
  convertInchesToTwip,
} from 'docx';
import { latexToMath } from 'docx/math';
import type { IRunOptions, ISectionOptions, IStylesOptions } from 'docx';
import { subjectMeta } from '../../shared/subjects';
import { normalizeMathSymbols, plainMathToLatex, wrapBareMath } from '../../shared/math';
import type {
  ExportResult,
  FormulaItem,
  HighlightItem,
  KnowledgePoint,
  NoteItem,
  NoteSection,
  Notebook,
  QuestionItem,
  QuestionStep,
  SourceImage,
} from '../../shared/types';

/* ------------------------------------------------------------------ */
/* 版式常量                                                             */
/* ------------------------------------------------------------------ */

/** 用户要求：生成的笔记统一使用简体正楷（楷体）并加粗。 */
const FONT_BODY = '楷体';
/** 公式也统一用正楷，靠底纹区分，不改变字体。 */
const FONT_MONO = '楷体';
const FONT_BODY_RUN = {
  ascii: FONT_BODY,
  hAnsi: FONT_BODY,
  eastAsia: FONT_BODY,
  cs: FONT_BODY,
} as const;
const FONT_MONO_RUN = {
  ascii: FONT_MONO,
  hAnsi: FONT_MONO,
  eastAsia: FONT_BODY,
  cs: FONT_MONO,
} as const;

/** 深墨色，比纯黑柔和一点，接近苹果的墨色排版。 */
const INK = '1D1D1F';
const INK_SOFT = '3A3A3C';
const GRAY = '8E8E93';
const TERTIARY = 'AEAEB2';
const HAIRLINE = 'E5E5EA';
const MONO_BG = 'F5F5F7';

/** 正文 10.5pt（docx 的字号单位是半磅）。 */
const BODY_SIZE = 21;

/** A4：210mm × 297mm，换算成 twips。 */
const PAGE_WIDTH = 11906;
const PAGE_HEIGHT = 16838;
const PAGE_MARGIN_X = convertInchesToTwip(1.1);
const PAGE_MARGIN_TOP = convertInchesToTwip(1.15);
const PAGE_MARGIN_BOTTOM = convertInchesToTwip(1.0);
/** 正文可用宽度，用于确定页脚右侧页码的制表位。 */
const CONTENT_WIDTH = PAGE_WIDTH - PAGE_MARGIN_X * 2;

const QUESTION_IMAGE_MAX_WIDTH = 500;
const QUESTION_IMAGE_MAX_HEIGHT = 660;
const HIGHLIGHT_IMAGE_MAX_WIDTH = 360;
const HIGHLIGHT_IMAGE_MAX_HEIGHT = 480;

/** 超长文本保护：超过这个长度就截断，避免单段撑爆版式。 */
const MAX_TEXT = 4000;
/** 单张图片读取上限，防止误读超大文件。 */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* 通用小工具                                                           */
/* ------------------------------------------------------------------ */

function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** 过滤数组里非对象/空值，保证后续访问字段不会炸。 */
function objectItems<T>(value: unknown): T[] {
  return safeArray<T>(value).filter((item) => item !== null && typeof item === 'object') as T[];
}

function toCount(value: unknown): number {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
}

/** 统一换行符、去掉首尾空白并按需截断。 */
function limitText(value: unknown, maxLength = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).trimEnd()}\n…（内容过长，已截断）`;
}

const SUPERSCRIPTS: Record<string, string> = {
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

const SUBSCRIPTS: Record<string, string> = {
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

/** 把模型偶尔混进正文的 LaTeX 片段转成可读的纯文本，避免 Word 里出现 $...$。 */
function latexToPlainText(input: string): string {
  const convert = (expression: string): string => {
    let out = expression.trim();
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
        .map((char) => SUPERSCRIPTS[char] ?? char)
        .join(''),
    );
    out = out.replace(/\^(-?[0-9A-Za-z])/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUPERSCRIPTS[char] ?? char)
        .join(''),
    );
    out = out.replace(/_\{([^{}]+)\}/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUBSCRIPTS[char] ?? char)
        .join(''),
    );
    out = out.replace(/_([0-9A-Za-z])/g, (_full, body: string) =>
      Array.from(body)
        .map((char) => SUBSCRIPTS[char] ?? char)
        .join(''),
    );
    out = out
      .replace(/\\([a-zA-Z]+)/g, '')
      .replace(/[{}]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return out;
  };

  return input
    .replace(/\$\$([\s\S]+?)\$\$/g, (_full, body: string) => convert(body))
    .replace(/\$([^$\n]+?)\$/g, (_full, body: string) => convert(body))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_full, body: string) => convert(body))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_full, body: string) => convert(body));
}

/** 单行场景（标题、书名、题型、公式等）用：去掉换行并合并多余空白。 */
function inlineText(value: unknown, maxLength = 200): string {
  return limitText(value, maxLength)
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ');
}

/** 页码只接受正整数，其余（null / 0 / NaN / 负数）一律视为未知。 */
function pageNumber(value: unknown): number | null {
  const page = Number(value);
  if (!Number.isFinite(page) || page <= 0) return null;
  const rounded = Math.round(page);
  return rounded > 0 ? rounded : null;
}

function normalizeHex(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const candidate = value.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(candidate)) return candidate.toUpperCase();
  }
  return fallback.replace(/^#/, '').toUpperCase();
}

function hexFromRgb(red: number, green: number, blue: number): string {
  const channel = (value: number): string => {
    const clamped = Math.max(0, Math.min(255, Math.round(value)));
    return clamped.toString(16).padStart(2, '0');
  };
  return `${channel(red)}${channel(green)}${channel(blue)}`.toUpperCase();
}

/** 把强调色按比例混入白色，得到很浅的底纹色。keep=0.08 表示只保留 8% 强调色。 */
function tint(hex: string, keep: number): string {
  const ratio = Math.max(0, Math.min(1, keep));
  const red = parseInt(hex.slice(0, 2), 16);
  const green = parseInt(hex.slice(2, 4), 16);
  const blue = parseInt(hex.slice(4, 6), 16);
  return hexFromRgb(
    red * ratio + 255 * (1 - ratio),
    green * ratio + 255 * (1 - ratio),
    blue * ratio + 255 * (1 - ratio),
  );
}

/**
 * 强调色在文字上的版本：亮色（如英语的琥珀色）直接写字对比度不够，
 * 会按亮度压暗到可读区间；深色强调色保持原样。
 */
function accentTextColor(accent: string): string {
  const red = parseInt(accent.slice(0, 2), 16);
  const green = parseInt(accent.slice(2, 4), 16);
  const blue = parseInt(accent.slice(4, 6), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  if (luminance <= 0.52) return accent;
  const scale = 0.52 / Math.max(luminance, 0.01);
  return hexFromRgb(red * scale, green * scale, blue * scale);
}

function formatDate(timestamp: unknown): string {
  const value = Number(timestamp);
  const date = new Date(Number.isFinite(value) && value > 0 ? value : Date.now());
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** 与 electron/lib/paths.ts 保持一致的 Windows 文件名清洗（本模块要能脱离 Electron 独立打包）。 */
function sanitizeFileName(name: unknown, fallback = 'ATLAS 笔记'): string {
  const cleaned = (typeof name === 'string' ? name : '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return (cleaned || fallback).slice(0, 80);
}

/** 生成不覆盖已有文件的路径：重名时依次追加 (2)、(3)… */
function uniqueOutputPath(dir: string, base: string): string {
  fs.mkdirSync(dir, { recursive: true });
  let candidate = path.join(dir, `${base}.docx`);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${index}).docx`);
    index += 1;
    if (index > 999) break;
  }
  return candidate;
}

/** 把 notebook 里相对 dataRoot 的 POSIX 路径解析成绝对路径。 */
function resolveDataFile(dataRoot: string, relPath: unknown): string | null {
  if (typeof relPath !== 'string') return null;
  const relative = relPath.trim().replace(/\\/g, '/');
  if (!relative) return null;
  const parts = relative.split('/').filter((part) => part && part !== '.');
  if (parts.length === 0) return null;
  // 导出只读数据目录内部的文件，拒绝 .. 跳出根目录
  if (parts.some((part) => part === '..')) return null;
  return path.join(dataRoot, parts.join(path.sep));
}

/* ------------------------------------------------------------------ */
/* 图片：文件头解析 + 读取                                              */
/* ------------------------------------------------------------------ */

interface ImageSize {
  width: number;
  height: number;
}

interface ImageAsset extends ImageSize {
  data: Buffer;
  type: 'jpg' | 'png';
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 只解析 JPEG 的 SOF0/1/2（以及其余 SOF 变体）与 PNG 的 IHDR。
 * 不依赖 Electron nativeImage，方便单元测试；解析失败返回 null。
 */
export function readImageSize(buffer: Buffer): ImageSize | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return readJpegSize(buffer);
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return readPngSize(buffer);
  }
  return null;
}

function readJpegSize(buffer: Buffer): ImageSize | null {
  let offset = 2; // 跳过 SOI
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = buffer[offset + 1];
    // 允许 0xFF 填充字节
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1;
      marker = buffer[offset + 1];
    }
    // 无长度字段的标记：SOI、EOI、RSTn、TEM
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > buffer.length) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isStartOfFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 && // DHT
      marker !== 0xc8 && // JPG
      marker !== 0xcc; // DAC
    if (isStartOfFrame) {
      if (offset + 9 > buffer.length) return null;
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
}

function readPngSize(buffer: Buffer): ImageSize | null {
  // 8 字节签名 + 4 字节长度 + 4 字节 "IHDR"
  if (buffer.length < 24) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** JPEG 用 FFD8FF 开头；PNG 用标准 8 字节签名。 */
function sniffImageType(buffer: Buffer): 'jpg' | 'png' | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  return null;
}

/**
 * 读取一张相对 dataRoot 的图片。
 * 文件不存在、格式不支持、解析失败都返回 null（跳过而不是抛错）。
 */
function loadImageAsset(dataRoot: string, relPath: unknown): ImageAsset | null {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const absolute = resolveDataFile(dataRoot, relPath);
  if (!absolute) return null;
  try {
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) return null;
    const data = fs.readFileSync(absolute);
    const type = sniffImageType(data);
    if (!type) return null;
    const size = readImageSize(data) ?? { width: 0, height: 0 };
    return { data, type, width: size.width, height: size.height };
  } catch {
    return null;
  }
}

/**
 * 依次尝试若干候选相对路径，返回第一张能读出来的图片。
 * 用于题干/出处截图缺失时回退到整页原图。
 */
function loadFirstImage(
  ctx: RenderContext,
  candidates: unknown[],
): { asset: ImageAsset; relPath: string } | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const asset = loadImageAsset(ctx.dataRoot, candidate);
    if (asset) return { asset, relPath: candidate };
  }
  return null;
}

/** 从 notebook.sourceImages 里按 sourceImageId / 页码找整页图，供图片兜底使用。 */
function findSourceImageRelPath(
  ctx: RenderContext,
  sourceImageId: string | null | undefined,
  page: number | null,
): string | null {
  const images = ctx.sourceImages;
  if (!images.length) return null;
  if (sourceImageId) {
    const byId = images.find(
      (image) => image && image.id === sourceImageId && typeof image.relPath === 'string' && image.relPath,
    );
    if (byId) return byId.relPath;
  }
  if (page !== null) {
    const byPage = images.find(
      (image) => image && pageNumber(image.page) === page && typeof image.relPath === 'string' && image.relPath,
    );
    if (byPage) return byPage.relPath;
  }
  return null;
}

interface DisplaySize {
  width: number;
  height: number;
}

/** 按最大宽高等比缩放；解析不出尺寸时给 4:3 的默认显示尺寸。 */
function fitImageSize(asset: ImageAsset, maxWidth: number, maxHeight: number): DisplaySize {
  if (!asset.width || !asset.height) {
    const width = Math.min(maxWidth, 480);
    return { width, height: Math.round(width * 0.75) };
  }
  const ratio = Math.min(maxWidth / asset.width, maxHeight / asset.height, 1);
  return {
    width: Math.max(1, Math.round(asset.width * ratio)),
    height: Math.max(1, Math.round(asset.height * ratio)),
  };
}

function imageParagraph(asset: ImageAsset, maxWidth: number, maxHeight: number): Paragraph {
  const size = fitImageSize(asset, maxWidth, maxHeight);
  return new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 120, after: 220 },
    children: [
      new ImageRun({
        type: asset.type,
        data: asset.data,
        transformation: { width: size.width, height: size.height },
      }),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* 文本段落工具                                                         */
/* ------------------------------------------------------------------ */

type TextStyle = Omit<IRunOptions, 'text' | 'children' | 'break'>;

/**
 * 把一段 LaTeX 包成 Word 原生公式（OMML）；失败时返回 null，由调用方回退到纯文本。
 *
 * 先做一次 Unicode 数学符号归一化（π、−、≤、°、²…），这样历史数据里
 * `$x²$` 这种混进 LaTeX 的字符也能变成真正的上标；归一化后的版本失败时
 * 再退回原始字符串，尽量不丢公式。
 */
function mathFromLatex(value: string): DocxMath | null {
  const latex = value
    .trim()
    .replace(/^\$\$?/, '')
    .replace(/\$\$?$/, '')
    .replace(/^\\\(/, '')
    .replace(/\\\)$/, '')
    .replace(/^\\\[/, '')
    .replace(/\\\]$/, '')
    .trim();
  if (!latex) return null;
  const candidates = [normalizeMathSymbols(latex), latex];
  for (const candidate of candidates) {
    if (!candidate.trim()) continue;
    try {
      const children = latexToMath(candidate);
      if (children.length) return new DocxMath({ children });
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null;
}

/**
 * 兜底：把「没有 $ 包裹、也不是合法 LaTeX 的纯文本数学」转成 OMML。
 * 例如 a² - b² = (a-b)(a+b)、lim(x->∞) (1+1/x)^x = e、√x、1/x。
 * 只处理不含中文的整段式子；失败返回 null，由调用方保留纯文本。
 */
function mathFromLooseText(value: string): DocxMath | null {
  const text = value.trim();
  if (!text || text.length > 600) return null;
  if (/[\u4e00-\u9fff]/.test(text)) return null;
  const latex = plainMathToLatex(text);
  if (!latex) return null;
  try {
    const children = latexToMath(latex);
    return children.length ? new DocxMath({ children }) : null;
  } catch {
    return null;
  }
}

/**
 * 公式型字段（formula / knowledgePoints.formula / noteItem.formula）的统一转换：
 * - 已有 $...$、\(...\)、\[...\] 或反斜杠 LaTeX → 先按 LaTeX 转；
 * - 其余纯文本 → 先按「纯文本数学」转（避免 latexToMath 把 lim(x→∞) 当普通字符排进 OMML）；
 * - 都失败 → 返回 null，调用方回退到可读纯文本。
 */
function mathFromFormulaText(value: string): DocxMath | null {
  const text = value.trim();
  if (!text) return null;
  // 含中文的字段不整段塞进公式（例如「to+动词原形表目的」）；交给 lineRuns 做混排
  if (/[\u4e00-\u9fff]/.test(text)) return null;
  if (/\$|\\\(|\\\[|\\[a-zA-Z]/.test(text)) {
    return mathFromLatex(text) ?? mathFromLooseText(text);
  }
  return mathFromLooseText(text) ?? mathFromLatex(text);
}

const MATH_SEGMENT = /(\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]|\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g;

/**
 * 正文里的行内公式交给 Word 原生公式；普通文字仍然是楷体加粗。
 * 这一层取代了早期“把 LaTeX 粗暴替换成 limlimitsx”的纯文本方案。
 */
function inlineRuns(text: string, style: TextStyle = {}): (TextRun | DocxMath)[] {
  const output: (TextRun | DocxMath)[] = [];
  const lines = text.split('\n');
  lines.forEach((line, lineIndex) => {
    let atLineStart = lineIndex > 0;
    const segments = line.split(MATH_SEGMENT);
    for (const segment of segments) {
      if (!segment) continue;
      const isMath = segment.startsWith('$') || segment.startsWith('\\(') || segment.startsWith('\\[');
      const math = isMath ? mathFromLatex(segment) : null;
      if (math) {
        if (atLineStart) {
          output.push(new TextRun({ ...style, text: '', break: 1 }));
          atLineStart = false;
        }
        output.push(math);
        continue;
      }
      // 公式转换失败时，把 LaTeX/Unicode 公式退化成可读纯文本，避免 Word 里出现原始 $ 与反斜杠
      const fallback = isMath ? latexToPlainText(segment) : segment;
      output.push(
        new TextRun({
          ...style,
          ...(atLineStart ? { break: 1 } : {}),
          text: fallback,
        }),
      );
      atLineStart = false;
    }
  });
  return output.length ? output : [new TextRun({ ...style, text: '' })];
}

/** 把带换行的文本拆成若干 TextRun，保留原始换行（Word 里是软换行）。 */
function lineRuns(text: string, style: TextStyle = {}): (TextRun | DocxMath)[] {
  // 先把历史数据/模型输出里裸露的纯文本数学包成 $...$，再走原有的行内公式解析
  const normalized = wrapBareMath(text)
    .split('\n')
    .map((line) => {
      if (!line.includes('\\') || /\$|\\\(|\\\[/.test(line)) return line;
      const start = line.indexOf('\\');
      const prefix = line.slice(0, start);
      let suffix = line.slice(start).trim();
      let tail = '';
      const tailMatch = suffix.match(/[。；，、！？]+$/);
      if (tailMatch) {
        tail = tailMatch[0];
        suffix = suffix.slice(0, -tail.length).trim();
      }
      const cjk = suffix.search(/[\u4e00-\u9fff]/);
      if (cjk >= 0) {
        tail = suffix.slice(cjk) + tail;
        suffix = suffix.slice(0, cjk).trim();
      }
      if (!suffix) return line;
      return `${prefix}$${suffix}$${tail}`;
    })
    .join('\n');
  return inlineRuns(normalized, style);
}

function bodyText(
  text: string,
  options: { indent?: number; color?: string; size?: number; after?: number; before?: number } = {},
): Paragraph {
  return new Paragraph({
    children: lineRuns(text, { color: options.color, size: options.size }),
    ...(options.indent ? { indent: { left: options.indent } } : {}),
    spacing: { before: options.before ?? 0, after: options.after ?? 120 },
  });
}

/** 「【原题】」「【解题步骤】」这类小标题：加粗 + 强调色，并尽量和下一段同页。 */
function fieldLabel(label: string, accentText: string): Paragraph {
  return new Paragraph({
    keepNext: true,
    spacing: { before: 260, after: 80 },
    children: [new TextRun({ text: label, bold: true, color: accentText, font: FONT_BODY_RUN })],
  });
}

/** 公式小方块：Word 原生公式 + 浅灰底纹；转不成公式时才退回纯文本。 */
function formulaParagraph(text: string, indent = 240): Paragraph {
  const math = mathFromFormulaText(text);
  if (math) {
    return new Paragraph({
      shading: { fill: MONO_BG, type: ShadingType.CLEAR },
      indent: { left: indent, right: 200 },
      spacing: { before: 60, after: 140 },
      children: [math],
    });
  }
  return new Paragraph({
    shading: { fill: MONO_BG, type: ShadingType.CLEAR },
    indent: { left: indent, right: 200 },
    spacing: { before: 60, after: 140 },
    children: lineRuns(wrapBareMath(latexToPlainText(text)), {
      font: FONT_MONO_RUN,
      size: 18,
      color: INK_SOFT,
    }),
  });
}

/** 极细的分隔线，用于题目/画书条目之间，保持克制的呼吸感。 */
function hairlineParagraph(): Paragraph {
  return new Paragraph({
    spacing: { before: 60, after: 160 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: HAIRLINE, space: 6 } },
    children: [new TextRun({ text: '', size: 2 })],
  });
}

/* ------------------------------------------------------------------ */
/* 文档样式                                                             */
/* ------------------------------------------------------------------ */

function documentStyles(): IStylesOptions {
  return {
    default: {
      document: {
        run: {
          font: FONT_BODY_RUN,
          size: BODY_SIZE,
          bold: true,
          color: INK,
          language: { value: 'en-US', eastAsia: 'zh-CN' },
        },
        paragraph: {
          spacing: { line: 360, lineRule: LineRuleType.AUTO, before: 0, after: 120 },
          autoSpaceLatinAndEastAsianText: true,
          autoSpaceEastAsianText: true,
        },
      },
      title: {
        run: { font: FONT_BODY_RUN, size: 44, bold: true, color: INK },
        paragraph: { spacing: { before: 0, after: 120 }, keepNext: true, keepLines: true },
      },
      heading1: {
        run: { font: FONT_BODY_RUN, size: 32, bold: true, color: INK },
        paragraph: {
          spacing: { before: 400, after: 160 },
          keepNext: true,
          keepLines: true,
          outlineLevel: 0,
        },
      },
      heading2: {
        run: { font: FONT_BODY_RUN, size: 26, bold: true, color: INK },
        paragraph: {
          spacing: { before: 340, after: 120 },
          keepNext: true,
          keepLines: true,
          outlineLevel: 1,
        },
      },
      heading3: {
        run: { font: FONT_BODY_RUN, size: 23, bold: true, color: INK_SOFT },
        paragraph: {
          spacing: { before: 280, after: 100 },
          keepNext: true,
          keepLines: true,
          outlineLevel: 2,
        },
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/* 封面                                                                 */
/* ------------------------------------------------------------------ */

interface DocumentStats {
  images: number;
  pages: number;
  questions: number;
  highlights: number;
}

function coverMetaRow(label: string, value: string): Paragraph {
  return new Paragraph({
    tabStops: [{ type: TabStopType.LEFT, position: convertInchesToTwip(0.9) }],
    spacing: { before: 0, after: 60 },
    children: [
      new TextRun({ text: label, size: 18, color: GRAY }),
      new TextRun({ children: [new Tab()] }),
      new TextRun({ text: value, size: 20, color: INK_SOFT }),
    ],
  });
}

function buildCover(
  notebook: Partial<Notebook>,
  accent: string,
  subjectName: string,
  stats: DocumentStats,
): Paragraph[] {
  const name = inlineText(notebook.name, 80) || 'ATLAS 笔记';
  // 按「中文按两格宽」估算标题长度，长标题自动缩字号，避免封面换行过多
  const displayWidth = Array.from(name).reduce(
    (total, char) => total + (char.charCodeAt(0) > 0xff ? 2 : 1),
    0,
  );
  const titleSize = displayWidth > 52 ? 40 : displayWidth > 38 ? 48 : 56;
  const bookName = inlineText(notebook.bookName, 60);
  const created = formatDate(notebook.createdAt ?? notebook.updatedAt);

  const children: Paragraph[] = [];

  children.push(
    new Paragraph({
      spacing: { before: convertInchesToTwip(0.15), after: 120 },
      children: [
        new TextRun({
          text: 'ATLAS · 学习笔记',
          font: FONT_BODY_RUN,
          size: 17,
          color: GRAY,
          characterSpacing: 40,
        }),
      ],
    }),
  );

  children.push(
    new Paragraph({
      spacing: { before: 260, after: 300 },
      children: [new TextRun({ text: name, bold: true, size: titleSize, color: INK, font: FONT_BODY_RUN })],
    }),
  );

  const metaRows: Array<[string, string]> = [['学科', subjectName]];
  if (bookName) metaRows.push(['书名', bookName]);
  if (created) metaRows.push(['日期', created]);
  metaRows.push([
    '统计',
    `图片 ${stats.images} · 页数 ${stats.pages} · 题目 ${stats.questions} · 画书 ${stats.highlights}`,
  ]);
  for (const [label, value] of metaRows) children.push(coverMetaRow(label, value));

  // 强调色细分隔线
  children.push(
    new Paragraph({
      spacing: { before: 320, after: 0 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 10, color: accent, space: 2 } },
      children: [new TextRun({ text: '', size: 2 })],
    }),
  );

  // 底部落款：用固定间距把它推到封面下半页
  children.push(
    new Paragraph({
      spacing: { before: convertInchesToTwip(4.6), after: 0 },
      children: [
        new TextRun({
          text: '由 ATLAS 整理 · 拍照即笔记',
          size: 17,
          color: TERTIARY,
          characterSpacing: 30,
        }),
      ],
    }),
  );

  return children;
}

/* ------------------------------------------------------------------ */
/* 笔记精要                                                             */
/* ------------------------------------------------------------------ */

interface RenderContext {
  dataRoot: string;
  accent: string;
  accentText: string;
  /** 整页原图，题干/出处截图缺失时用来兜底，避免报告里完全没有原题图 */
  sourceImages: SourceImage[];
}

interface PartBlock {
  title: string;
  subtitle: string;
  children: Paragraph[];
}

function headingForLevel(level: unknown): (typeof HeadingLevel)[keyof typeof HeadingLevel] {
  const numeric = Number(level);
  if (!Number.isFinite(numeric) || numeric <= 1) return HeadingLevel.HEADING_1;
  if (numeric === 2) return HeadingLevel.HEADING_2;
  // level 3 及更深的层级统一收在第 3 级，避免无级可用的标题
  return HeadingLevel.HEADING_3;
}

function calloutParagraph(content: string, ctx: RenderContext): Paragraph {
  return new Paragraph({
    shading: { fill: tint(ctx.accent, 0.08), type: ShadingType.CLEAR },
    border: { left: { style: BorderStyle.SINGLE, size: 18, color: ctx.accent, space: 8 } },
    indent: { left: 140, right: 160 },
    spacing: { before: 90, after: 170 },
    children: lineRuns(content, { color: INK_SOFT }),
  });
}

function noteItemParagraphs(item: NoteItem, ctx: RenderContext): Paragraph[] {
  const content = limitText(item?.content);
  const type = item?.type;

  if (type === 'formula') {
    const formula = inlineText(item?.latex, 1200) || inlineText(item?.plain, 1200) || inlineText(item?.content);
    return formula ? [formulaParagraph(formula)] : [];
  }
  if (!content) return [];
  if (type === 'bullet') {
    return [
      new Paragraph({
        bullet: { level: 0 },
        spacing: { after: 90 },
        children: lineRuns(content),
      }),
    ];
  }
  if (type === 'callout') return [calloutParagraph(content, ctx)];
  return [bodyText(content)];
}

function buildNotesPart(notebook: Partial<Notebook>, ctx: RenderContext): PartBlock | null {
  const sections = objectItems<NoteSection>(notebook.sections);
  if (sections.length === 0) return null;

  const children: Paragraph[] = [];
  for (const section of sections) {
    const heading = inlineText(section?.heading, 120) || '未命名小节';
    const page = pageNumber(section?.page);
    const headingChildren: TextRun[] = [new TextRun({ text: heading })];
    if (page) {
      headingChildren.push(new TextRun({ text: `（第 ${page} 页）`, size: 18, color: GRAY }));
    }
    children.push(
      new Paragraph({
        heading: headingForLevel(section?.level),
        children: headingChildren,
      }),
    );
    for (const item of objectItems<NoteItem>(section?.items)) {
      children.push(...noteItemParagraphs(item, ctx));
    }
  }

  return {
    title: '笔记精要',
    subtitle: `共 ${sections.length} 个小节 · 按标题层级整理`,
    children,
  };
}

/* ------------------------------------------------------------------ */
/* 题目与解析                                                           */
/* ------------------------------------------------------------------ */

function stepParagraphs(steps: QuestionStep[], accentText: string): Paragraph[] {
  const children: Paragraph[] = [];
  steps.forEach((step, index) => {
    const title = inlineText(step?.title, 400);
    const explanation = limitText(step?.explanation);
    const numberRun = new TextRun({ text: `${index + 1}. `, bold: true, color: accentText });

    if (!title) {
      // 没有小标题时，把编号和说明放在同一段
      if (!explanation) return;
      children.push(
        new Paragraph({
          indent: { left: 480, hanging: 240 },
          spacing: { before: 90, after: 130 },
          children: [numberRun, ...lineRuns(explanation, { color: INK_SOFT })],
        }),
      );
      return;
    }

    children.push(
      new Paragraph({
        indent: { left: 480, hanging: 240 },
        spacing: { before: 100, after: explanation ? 40 : 130 },
        children: [numberRun, ...inlineRuns(title, { bold: true, color: INK })],
      }),
    );
    if (explanation) {
      children.push(
        new Paragraph({
          indent: { left: 480 },
          spacing: { after: 150 },
          children: lineRuns(explanation, { color: INK_SOFT }),
        }),
      );
    }
  });
  return children;
}

function knowledgeParagraphs(points: KnowledgePoint[]): Paragraph[] {
  const children: Paragraph[] = [];
  for (const point of points) {
    const name = inlineText(point?.name, 120) || '知识点';
    const explanation = limitText(point?.explanation);
    const formula = inlineText(point?.formula, 600);
    const runs: (TextRun | DocxMath)[] = inlineRuns(name, { bold: true, color: INK });
    if (explanation) {
      runs.push(new TextRun({ text: '  ' }), ...lineRuns(explanation, { color: INK_SOFT }));
    }
    children.push(
      new Paragraph({
        indent: { left: 240 },
        spacing: { before: 70, after: formula ? 40 : 130 },
        children: runs,
      }),
    );
    if (formula) {
      const formulaMath = mathFromFormulaText(formula);
      children.push(
        new Paragraph({
          shading: { fill: MONO_BG, type: ShadingType.CLEAR },
          indent: { left: 320, right: 240 },
          spacing: { before: 40, after: 150 },
          children: [
            new TextRun({ text: '公式：', bold: true, color: GRAY, size: 19 }),
            ...(formulaMath
              ? [formulaMath]
              : lineRuns(wrapBareMath(latexToPlainText(formula)), {
                  font: FONT_MONO_RUN,
                  size: 18,
                  color: INK_SOFT,
                })),
          ],
        }),
      );
    }
  }
  return children;
}

function formulaItemParagraphs(formulas: FormulaItem[]): Paragraph[] {
  const children: Paragraph[] = [];
  for (const formula of formulas) {
    const name = inlineText(formula?.name, 120) || '公式';
    const latex = inlineText(formula?.latex, 1200) || inlineText(formula?.plain, 1200);
    const usage = limitText(formula?.usage, 1200);
    const runs: (TextRun | DocxMath)[] = inlineRuns(name, { bold: true, color: INK });
    if (latex) {
      const formulaMath = mathFromFormulaText(latex);
      runs.push(
        new TextRun({ text: '  ' }),
        ...(formulaMath
          ? [formulaMath]
          : lineRuns(wrapBareMath(latexToPlainText(latex)), {
              font: FONT_MONO_RUN,
              size: 19,
              color: INK_SOFT,
            })),
      );
    }
    children.push(
      new Paragraph({
        indent: { left: 240 },
        spacing: { before: 70, after: usage ? 30 : 130 },
        children: runs,
      }),
    );
    if (usage) {
      children.push(
        new Paragraph({
          indent: { left: 240 },
          spacing: { after: 140 },
          children: [new TextRun({ text: '说明：', bold: true, color: GRAY, size: 19 }), ...lineRuns(usage, { color: INK_SOFT })],
        }),
      );
    }
  }
  return children;
}

function questionParagraphs(
  question: QuestionItem,
  index: number,
  ctx: RenderContext,
): Paragraph[] {
  const children: Paragraph[] = [];
  const page = pageNumber(question?.page);
  const type = inlineText(question?.type, 40);
  const number = inlineText(question?.number, 40);

  const meta: string[] = [];
  if (page) meta.push(`第 ${page} 页`);
  if (type) meta.push(type);
  if (number) meta.push(`题号 ${number}`);

  const titleRuns: TextRun[] = [new TextRun({ text: `第 ${index + 1} 题` })];
  if (meta.length > 0) {
    titleRuns.push(new TextRun({ text: `  ${meta.join(' · ')}`, size: 18, color: GRAY }));
  }
  children.push(
    new Paragraph({
      heading: HeadingLevel.HEADING_2,
      children: titleRuns,
    }),
  );

  // 题干局部图片：文件不存在时静默跳过；缺失时回退到整页原图，避免完全没有原题图
  const pageImageRel = findSourceImageRelPath(ctx, question?.sourceImageId, page);
  const mainImage = loadFirstImage(ctx, [question?.image, pageImageRel]);
  if (mainImage) {
    children.push(imageParagraph(mainImage.asset, QUESTION_IMAGE_MAX_WIDTH, QUESTION_IMAGE_MAX_HEIGHT));
  }

  const original = limitText(question?.original);
  const options = safeArray<unknown>(question?.options)
    .map((option) => inlineText(option, 600))
    .filter((option) => option.length > 0);
  if (original || options.length > 0) {
    children.push(fieldLabel('【原题】', ctx.accentText));
    if (original) children.push(bodyText(original));
    for (const option of options) {
      children.push(
        new Paragraph({
          indent: { left: 240 },
          spacing: { after: 60 },
          children: lineRuns(option, { color: INK_SOFT }),
        }),
      );
    }
  }

  const steps = objectItems<QuestionStep>(question?.steps);
  if (steps.length > 0) {
    children.push(fieldLabel('【解题步骤】', ctx.accentText));
    children.push(...stepParagraphs(steps, ctx.accentText));
  }

  const answer = limitText(question?.answer);
  if (question?.answerMissing) {
    children.push(
      new Paragraph({
        shading: { fill: 'FFF4E5', type: ShadingType.CLEAR },
        border: { left: { style: BorderStyle.SINGLE, size: 24, color: 'FF9F0A', space: 6 } },
        indent: { left: 140, right: 140 },
        spacing: { before: 140, after: 220 },
        children: [
          new TextRun({ text: '【答案】', bold: true, color: 'C77700' }),
          new TextRun({ text: '页面未写答案（听力音频不在图片中，系统未猜测答案）', color: INK_SOFT }),
        ],
      }),
    );
  } else if (answer) {
    children.push(
      new Paragraph({
        shading: { fill: tint(ctx.accent, 0.1), type: ShadingType.CLEAR },
        border: { left: { style: BorderStyle.SINGLE, size: 24, color: ctx.accentText, space: 6 } },
        indent: { left: 140, right: 140 },
        spacing: { before: 140, after: 220 },
        children: [
          new TextRun({ text: '【答案】', bold: true, color: ctx.accentText }),
          new TextRun({ text: '  ' }),
          ...lineRuns(answer),
        ],
      }),
    );
  }

  const knowledge = objectItems<KnowledgePoint>(question?.knowledgePoints);
  if (knowledge.length > 0) {
    children.push(fieldLabel('【知识点】', ctx.accentText));
    children.push(...knowledgeParagraphs(knowledge));
  }

  const formulas = objectItems<FormulaItem>(question?.formulas);
  if (formulas.length > 0) {
    children.push(fieldLabel('【运用公式】', ctx.accentText));
    children.push(...formulaItemParagraphs(formulas));
  }

  const source = limitText(question?.source);
  // 出处截图缺失时回退到题干图片 / 整页原图
  const sourceImage = loadFirstImage(ctx, [question?.sourceImage, question?.image, pageImageRel]);
  if (sourceImage && sourceImage.relPath !== mainImage?.relPath) {
    children.push(fieldLabel('【出处截图】', ctx.accentText));
    children.push(imageParagraph(sourceImage.asset, QUESTION_IMAGE_MAX_WIDTH, QUESTION_IMAGE_MAX_HEIGHT));
  }
  if (source) {
    children.push(fieldLabel('【答案出处】', ctx.accentText));
    children.push(bodyText(source));
  }

  const analysis = limitText(question?.analysis);
  if (analysis) {
    children.push(fieldLabel('【解析】', ctx.accentText));
    children.push(bodyText(analysis));
  }

  return children;
}

function buildQuestionsPart(notebook: Partial<Notebook>, ctx: RenderContext): PartBlock | null {
  const questions = objectItems<QuestionItem>(notebook.questions);
  if (questions.length === 0) return null;

  const isEnglish = notebook.kind === 'english';
  const children: Paragraph[] = [];
  questions.forEach((question, index) => {
    if (index > 0) children.push(hairlineParagraph());
    children.push(...questionParagraphs(question, index, ctx));
  });

  return {
    title: '题目与解析',
    subtitle: isEnglish
      ? `共 ${questions.length} 道题 · 保留题图与答案出处`
      : `共 ${questions.length} 道题 · 原题、步骤与知识点`,
    children,
  };
}

/* ------------------------------------------------------------------ */
/* 画书摘录                                                             */
/* ------------------------------------------------------------------ */

function sortHighlights(highlights: HighlightItem[]): HighlightItem[] {
  return [...highlights].sort((left, right) => {
    const leftPage = pageNumber(left?.page);
    const rightPage = pageNumber(right?.page);
    if (leftPage === null && rightPage === null) {
      return (Number(left?.createdAt) || 0) - (Number(right?.createdAt) || 0);
    }
    if (leftPage === null) return 1;
    if (rightPage === null) return -1;
    if (leftPage !== rightPage) return leftPage - rightPage;
    return (Number(left?.createdAt) || 0) - (Number(right?.createdAt) || 0);
  });
}

function buildHighlightsPart(notebook: Partial<Notebook>, ctx: RenderContext): PartBlock | null {
  const highlights = sortHighlights(objectItems<HighlightItem>(notebook.highlights));
  if (highlights.length === 0) return null;

  const children: Paragraph[] = [];
  highlights.forEach((highlight, index) => {
    if (index > 0) children.push(hairlineParagraph());

    const page = pageNumber(highlight?.page);
    const book = inlineText(highlight?.book, 60);
    const headingRuns: TextRun[] = [];
    if (page) {
      headingRuns.push(
        new TextRun({
          text: `第 ${page} 页`,
          bold: true,
          color: ctx.accentText,
          size: 19,
          shading: { fill: tint(ctx.accent, 0.14), type: ShadingType.CLEAR },
        }),
      );
    } else {
      headingRuns.push(new TextRun({ text: '页码未知', bold: true, color: GRAY, size: 19 }));
    }
    if (book) headingRuns.push(new TextRun({ text: `  ${book}`, size: 19, color: GRAY }));
    children.push(new Paragraph({ heading: HeadingLevel.HEADING_3, children: headingRuns }));

    const quote = limitText(highlight?.text);
    if (quote) {
      children.push(
        new Paragraph({
          indent: { left: 240 },
          border: { left: { style: BorderStyle.SINGLE, size: 12, color: tint(ctx.accent, 0.45), space: 8 } },
          spacing: { before: 60, after: 140 },
          children: lineRuns(quote, { size: 22, color: INK_SOFT }),
        }),
      );
    }

    const asset = loadImageAsset(ctx.dataRoot, highlight?.image);
    if (asset) {
      children.push(imageParagraph(asset, HIGHLIGHT_IMAGE_MAX_WIDTH, HIGHLIGHT_IMAGE_MAX_HEIGHT));
    }

    const note = limitText(highlight?.note);
    if (note) {
      children.push(
        new Paragraph({
          indent: { left: 240 },
          spacing: { after: 180 },
          children: [
            new TextRun({ text: '批注：', bold: true, color: GRAY, size: 19 }),
            ...lineRuns(note, { color: INK_SOFT }),
          ],
        }),
      );
    }
  });

  return {
    title: '画书摘录',
    subtitle: `共 ${highlights.length} 条 · 按页码排列`,
    children,
  };
}

/* ------------------------------------------------------------------ */
/* 正文组织                                                             */
/* ------------------------------------------------------------------ */

function partHeaderParagraphs(ordinal: number, part: PartBlock, ctx: RenderContext): Paragraph[] {
  return [
    new Paragraph({
      spacing: { before: 0, after: 60 },
      children: [
        new TextRun({
          text: String(ordinal).padStart(2, '0'),
          bold: true,
          size: 20,
          color: ctx.accentText,
          characterSpacing: 40,
        }),
      ],
    }),
    new Paragraph({
      heading: HeadingLevel.TITLE,
      children: [new TextRun({ text: part.title, font: FONT_BODY_RUN })],
    }),
    new Paragraph({
      spacing: { after: 120 },
      children: [new TextRun({ text: part.subtitle, size: 19, color: GRAY })],
    }),
    // 左侧短一截的强调色分隔线
    new Paragraph({
      spacing: { after: 260 },
      indent: { right: convertInchesToTwip(3.2) },
      border: { bottom: { style: BorderStyle.SINGLE, size: 8, color: ctx.accent, space: 2 } },
      children: [new TextRun({ text: '', size: 2 })],
    }),
  ];
}

function emptyStateParagraphs(): Paragraph[] {
  return [
    new Paragraph({
      spacing: { before: convertInchesToTwip(2.6), after: 160 },
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ text: '这页笔记还没有内容', bold: true, size: 28, color: INK })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [
        new TextRun({
          text: '拍下书页后，ATLAS 会自动整理成结构化笔记。',
          size: 20,
          color: GRAY,
        }),
      ],
    }),
  ];
}

function buildBody(notebook: Partial<Notebook>, ctx: RenderContext): Paragraph[] {
  const parts: PartBlock[] = [];
  const notes = buildNotesPart(notebook, ctx);
  if (notes) parts.push(notes);
  const questions = buildQuestionsPart(notebook, ctx);
  if (questions) parts.push(questions);
  const highlights = buildHighlightsPart(notebook, ctx);
  if (highlights) parts.push(highlights);

  if (parts.length === 0) return emptyStateParagraphs();

  const children: Paragraph[] = [];
  parts.forEach((part, index) => {
    if (index > 0) children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(...partHeaderParagraphs(index + 1, part, ctx));
    children.push(...part.children);
  });
  return children;
}

/* ------------------------------------------------------------------ */
/* 页眉页脚 / 两个分节                                                  */
/* ------------------------------------------------------------------ */

function buildHeader(notebook: Partial<Notebook>): Header {
  const name = inlineText(notebook.name, 60) || 'ATLAS 笔记';
  const date = formatDate(notebook.createdAt ?? notebook.updatedAt);
  return new Header({
    children: [
      new Paragraph({
        tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_WIDTH }],
        spacing: { before: 0, after: 0 },
        children: [
          new TextRun({ text: name, size: 16, color: GRAY, font: FONT_BODY_RUN }),
          new TextRun({ children: [new Tab()] }),
          new TextRun({ text: date, size: 16, color: GRAY, font: FONT_BODY_RUN }),
        ],
      }),
    ],
  });
}

function buildFooter(accentText: string, subjectName: string): Footer {
  return new Footer({
    children: [
      new Paragraph({
        tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_WIDTH }],
        spacing: { before: 0, after: 0 },
        border: { top: { style: BorderStyle.SINGLE, size: 4, color: HAIRLINE, space: 6 } },
        children: [
          new TextRun({ text: 'ATLAS', bold: true, color: accentText, size: 16, characterSpacing: 20 }),
          new TextRun({ text: ` · ${subjectName}`, size: 16, color: GRAY }),
          new TextRun({ children: [new Tab()] }),
          new TextRun({ children: [PageNumber.CURRENT], bold: true, size: 16, color: INK_SOFT }),
        ],
      }),
    ],
  });
}

type PageProperties = NonNullable<NonNullable<ISectionOptions['properties']>['page']>;

function pageOptions(withPageNumbers: boolean): PageProperties {
  return {
    size: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    margin: {
      top: PAGE_MARGIN_TOP,
      bottom: PAGE_MARGIN_BOTTOM,
      left: PAGE_MARGIN_X,
      right: PAGE_MARGIN_X,
      header: convertInchesToTwip(0.5),
      footer: convertInchesToTwip(0.42),
    },
    ...(withPageNumbers ? { pageNumbers: { start: 1 } } : {}),
  };
}

function buildSections(
  notebook: Partial<Notebook>,
  ctx: RenderContext,
  subjectName: string,
): ISectionOptions[] {
  const cover = buildCover(
    notebook,
    ctx.accent,
    subjectName,
    summarizeNotebook(notebook),
  );
  const body = buildBody(notebook, ctx);

  return [
    {
      // 封面单独成节，不挂页脚；下一页开始正文
      properties: { type: SectionType.NEXT_PAGE, page: pageOptions(false) },
      children: cover,
    },
    {
      properties: { page: pageOptions(true) },
      headers: { default: buildHeader(notebook) },
      footers: { default: buildFooter(ctx.accentText, subjectName) },
      children: body,
    },
  ];
}

/** 封面统计：优先按数组实时统计，缺失时退回 notebook.stats。 */
function summarizeNotebook(notebook: Partial<Notebook>): DocumentStats {
  const sourceImages = objectItems<{ page?: unknown }>(notebook.sourceImages);
  const questions = objectItems<QuestionItem>(notebook.questions);
  const highlights = objectItems<HighlightItem>(notebook.highlights);
  const pages = new Set<number>();
  for (const image of sourceImages) {
    const page = pageNumber(image?.page);
    if (page) pages.add(page);
  }
  for (const question of questions) {
    const page = pageNumber(question?.page);
    if (page) pages.add(page);
  }
  for (const highlight of highlights) {
    const page = pageNumber(highlight?.page);
    if (page) pages.add(page);
  }
  const stats = notebook.stats;
  return {
    images: Math.max(sourceImages.length, toCount(stats?.images)),
    pages: pages.size || toCount(stats?.pages),
    questions: Math.max(questions.length, toCount(stats?.questions)),
    highlights: Math.max(highlights.length, toCount(stats?.highlights)),
  };
}

/* ------------------------------------------------------------------ */
/* 导出入口                                                             */
/* ------------------------------------------------------------------ */

/**
 * 导出一本笔记为 Word 文档。
 *
 * @param notebook 完整的笔记数据
 * @param options.dataRoot 数据根目录（notebook 里的图片路径都相对于它）
 * @param options.outDir 输出目录（函数内会自动创建）
 * @returns 绝对路径、文件名与字节数；重名时文件名自动追加 (2)、(3)…
 */
export async function exportNotebookWord(
  notebook: Notebook,
  options: { dataRoot: string; outDir: string },
): Promise<ExportResult> {
  const source = (notebook ?? {}) as Partial<Notebook>;
  const dataRoot = path.resolve(options?.dataRoot || '.');
  const outDir = path.resolve(
    options?.outDir || path.join(dataRoot, '04-输出', 'Word'),
  );

  const subject = subjectMeta(source.subject ?? 'other');
  const subjectName = inlineText(source.customSubject, 40) || subject.name;
  const accent = normalizeHex(source.accent, subject.color);
  const ctx: RenderContext = {
    dataRoot,
    accent,
    accentText: accentTextColor(accent),
    sourceImages: objectItems<SourceImage>(source.sourceImages),
  };

  const displayName = inlineText(source.name, 80) || 'ATLAS 笔记';
  const document = new Document({
    creator: 'ATLAS',
    title: `${displayName} · ATLAS 学习笔记`,
    subject: subjectName,
    description: '由 ATLAS 自动导出的学习笔记',
    styles: documentStyles(),
    sections: buildSections(source, ctx, subjectName),
  });

  const buffer = await Packer.toBuffer(document);
  const target = uniqueOutputPath(outDir, sanitizeFileName(source.name));
  fs.writeFileSync(target, buffer);

  return {
    path: target,
    filename: path.basename(target),
    bytes: fs.statSync(target).size,
  };
}

/* 供测试/诊断使用（模块内部也用它判断图片是否可嵌入）。 */
export type { ImageSize };
