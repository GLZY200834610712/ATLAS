/**
 * ATLAS · Word 导出（主进程）
 *
 * 把一本 Notebook 排成一份 A4 中文 Word 文档：
 * 封面 → 笔记精要 → 题目与解析（画书摘录不再进入 Word 报告，数据仍保留在笔记中）。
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
  Table,
  TableBorders,
  TableCell,
  TableRow,
  Tab,
  TabStopType,
  TextRun,
  VerticalAlign,
  WidthType,
  convertInchesToTwip,
} from 'docx';
import type { IParagraphOptions, ISectionOptions, IStylesOptions } from 'docx';
import { subjectMeta } from '../../shared/subjects';
import { questionCode } from '../../shared/question-code';
import {
  QUESTION_CATEGORIES,
  QUESTION_CATEGORY_EN,
  QUESTION_CATEGORY_LABEL,
  countQuestionsByCategory,
  normalizeCategoryList,
  planCategorySelection,
  type CategorySelectionPlan,
} from '../../shared/question-type';
import {
  createDiagnosticsCollector,
  formatMathIssue,
  formatMathOwner,
  renderFormulaField,
  renderRichText,
  renderRichTextBlocks,
  summarizeMathDiagnostics,
  type MathDiagnosticsCollector,
  type MathIssue,
  type MathOwner,
  type MathRun,
  type TextStyle,
} from './math-render';
import { verifyDocxMath, type MathExpectation } from './docx-verify';
import { estimatePageNumbersWith } from 'docx/layout';
import { BRAND_LOGO_PNG_BASE64, BRAND_MARK_PNG_BASE64 } from './brand-assets';
import type {
  ExportResult,
  FormulaItem,
  HighlightItem,
  KnowledgePoint,
  NoteItem,
  NoteSection,
  Notebook,
  QuestionCategory,
  QuestionItem,
  QuestionStep,
  SourceImage,
} from '../../shared/types';

/* ------------------------------------------------------------------ */
/* 版式常量                                                             */
/* ------------------------------------------------------------------ */

/** 用户要求：生成的笔记统一使用简体正楷（楷体）并加粗。 */
const FONT_BODY = '楷体';
/** 封面与页眉页脚使用现代无衬线字体，不和正文楷体规范混用。 */
const FONT_COVER = 'Segoe UI';
export const FONT_COVER_RUN = {
  ascii: FONT_COVER,
  hAnsi: FONT_COVER,
  eastAsia: '微软雅黑',
  cs: FONT_COVER,
  hint: 'eastAsia',
} as const;
/** 公式也统一用正楷，靠底纹区分，不改变字体。 */
const FONT_MONO = '楷体';
export const FONT_BODY_RUN = {
  ascii: FONT_BODY,
  hAnsi: FONT_BODY,
  eastAsia: FONT_BODY,
  cs: FONT_BODY,
  hint: 'eastAsia',
} as const;
const FONT_MONO_RUN = {
  ascii: FONT_MONO,
  hAnsi: FONT_MONO,
  eastAsia: FONT_BODY,
  cs: FONT_MONO,
} as const;

/** 深海军蓝：报告主标题与正文标题的主色。 */
export const NAVY = '0B1F3A';
/** ATLAS 品牌蓝：封面标识、章节编号、结构线。 */
export const BRAND_BLUE = '0A84FF';
/** 正文接近黑色，但比纯黑柔和。 */
export const INK = '1F2937';
export const INK_SOFT = '374151';
export const GRAY = '6B7280';
export const TERTIARY = '9CA3AF';
export const HAIRLINE = 'E5E7EB';
const MONO_BG = 'F5F5F7';

/** 正文 10.5pt（docx 的字号单位是半磅）。 */
const BODY_SIZE = 21;

/** A4：210mm × 297mm，换算成 twips。 */
export const PAGE_WIDTH = 11906;
export const PAGE_HEIGHT = 16838;
export const PAGE_MARGIN_X = convertInchesToTwip(1.1);
export const PAGE_MARGIN_TOP = convertInchesToTwip(1.15);
export const PAGE_MARGIN_BOTTOM = convertInchesToTwip(1.0);
/** 正文可用宽度，用于确定页脚右侧页码的制表位。 */
export const CONTENT_WIDTH = PAGE_WIDTH - PAGE_MARGIN_X * 2;

const QUESTION_IMAGE_MAX_WIDTH = 500;
const QUESTION_IMAGE_MAX_HEIGHT = 660;
const HIGHLIGHT_IMAGE_MAX_WIDTH = 360;
const HIGHLIGHT_IMAGE_MAX_HEIGHT = 480;

/** 品牌 Logo 由同一套 SVG 母版导出的透明 PNG；Word 只做等比嵌入。 */
function brandLogoPng(width: number, height: number): ImageRun {
  return new ImageRun({
    type: 'png',
    data: Buffer.from(BRAND_LOGO_PNG_BASE64, 'base64'),
    transformation: { width, height },
  });
}

export function brandMarkPng(width: number, height: number): ImageRun {
  return new ImageRun({
    type: 'png',
    data: Buffer.from(BRAND_MARK_PNG_BASE64, 'base64'),
    transformation: { width, height },
  });
}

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
export function limitText(value: unknown, maxLength = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).trimEnd()}\n…（内容过长，已截断）`;
}

/** 单行场景（标题、书名、题型、公式等）用：去掉换行并合并多余空白。 */
export function inlineText(value: unknown, maxLength = 200): string {
  return limitText(value, maxLength)
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ');
}

/** 页码只接受正整数，其余（null / 0 / NaN / 负数）一律视为未知。 */
export function pageNumber(value: unknown): number | null {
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
export function accentTextColor(accent: string): string {
  const red = parseInt(accent.slice(0, 2), 16);
  const green = parseInt(accent.slice(2, 4), 16);
  const blue = parseInt(accent.slice(4, 6), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  if (luminance <= 0.52) return accent;
  const scale = 0.52 / Math.max(luminance, 0.01);
  return hexFromRgb(red * scale, green * scale, blue * scale);
}

export function formatDate(timestamp: unknown): string {
  const value = Number(timestamp);
  const date = new Date(Number.isFinite(value) && value > 0 ? value : Date.now());
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}`;
}

/** 页数估算需要真实字体宽度；取 Windows 常见字体，缺字体时退回内置宽度表。 */
export function pageEstimationFonts(): Array<{ data: Uint8Array; name?: string }> {
  const candidates: Array<[string, string]> = [
    ['C:\\Windows\\Fonts\\simkai.ttf', '楷体'],
    ['C:\\Windows\\Fonts\\msyh.ttc', '微软雅黑'],
    ['C:\\Windows\\Fonts\\segoeui.ttf', 'Segoe UI'],
  ];
  const fonts: Array<{ data: Uint8Array; name?: string }> = [];
  for (const [file, name] of candidates) {
    try {
      if (fs.existsSync(file)) fonts.push({ data: fs.readFileSync(file), name });
    } catch {
      /* 字体不可读时让 docx 使用内置宽度表 */
    }
  }
  return fonts;
}

/** 与 electron/lib/paths.ts 保持一致的 Windows 文件名清洗（本模块要能脱离 Electron 独立打包）。 */
export function sanitizeFileName(name: unknown, fallback = 'ATLAS 笔记'): string {
  const cleaned = (typeof name === 'string' ? name : '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return (cleaned || fallback).slice(0, 80);
}

/** 生成不覆盖已有文件的路径：重名时依次追加 (2)、(3)… */
export function uniqueOutputPath(dir: string, base: string): string {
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

export interface ImageAsset extends ImageSize {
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
export function loadFirstImage(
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
export function findSourceImageRelPath(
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

export function imageParagraph(asset: ImageAsset, maxWidth: number, maxHeight: number): Paragraph {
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
/* 数学公式统一入口（v1.4 Track D）                                      */
/* ------------------------------------------------------------------ */

/** 段落属性（不含 children / text），用于 richParagraphs 的段落级样式。 */
export type ParagraphExtras = Omit<IParagraphOptions, 'children' | 'text'>;

/**
 * 行内混排入口：普通 TextRun + Word 原生公式（Math）。
 * 独立公式在段内用软换行隔开；需要独占段落的调用方用 `richParagraphs`。
 */
function richRuns(text: string, owner: MathOwner, ctx: RenderContext, style: TextStyle = {}): MathRun[] {
  return renderRichText(text, owner, style, ctx.diagnostics);
}

/**
 * 段落级入口：文本块 / 独立公式块各自成段。
 * display 公式（`$$...$$` / `\[...\]` / 独占一行）会得到「段落内仅含 Math」的
 * 独立段落；行内公式仍与文字混排在同一段。
 */
export function richParagraphs(
  text: string,
  owner: MathOwner,
  ctx: RenderContext,
  style: TextStyle = {},
  extras: ParagraphExtras = {},
): Paragraph[] {
  const blocks = renderRichTextBlocks(text, owner, style, ctx.diagnostics);
  const paragraphs: Paragraph[] = [];
  for (const block of blocks) {
    if (block.runs.length === 0) continue;
    paragraphs.push(new Paragraph({ ...extras, children: block.runs }));
  }
  return paragraphs;
}

/** 正文段落入口：带缩进 / 颜色 / 间距的 richParagraphs 封装。 */
export function bodyParagraphs(
  text: string,
  owner: MathOwner,
  ctx: RenderContext,
  options: { indent?: number; color?: string; size?: number; after?: number; before?: number } = {},
): Paragraph[] {
  return richParagraphs(text, owner, ctx, { color: options.color, size: options.size }, {
    ...(options.indent ? { indent: { left: options.indent } } : {}),
    spacing: { before: options.before ?? 0, after: options.after ?? 120 },
  });
}

/** 「【原题】」「【解题步骤】」这类小标题：加粗 + 强调色，并尽量和下一段同页。 */
export function fieldLabel(label: string, accentText: string): Paragraph {
  return new Paragraph({
    keepNext: true,
    spacing: { before: 260, after: 80 },
    children: [new TextRun({ text: label, bold: true, color: accentText, font: FONT_BODY_RUN })],
  });
}

/** 公式小方块：Word 原生公式 + 浅灰底纹；转不成公式时降级为带 ⚠ 的可读文本。 */
/**
 * 公式字段安全渲染：
 * 模型经常把「多段公式 + 中文说明」塞进同一个 latex 字段，例如
 * `$\\lim...=0$，$\\lim...=\\infty$`。整段交给 latexToMath 必然失败。
 * 这里先识别带 $...$ 的混合文本，按富文本拆分逐段渲染，避免产生低级转换错误。
 */
function formulaFieldRuns(
  value: string,
  owner: MathOwner,
  ctx: RenderContext,
  style: TextStyle,
): MathRun[] {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return [];
  const dollarCount = (text.match(/\$/g) ?? []).length;
  if (dollarCount >= 2) {
    const runs: MathRun[] = [];
    const blocks = renderRichTextBlocks(text, owner, style, ctx.diagnostics);
    blocks.forEach((block, index) => {
      if (block.runs.length === 0) return;
      if (index > 0) runs.push(new TextRun({ break: 1, ...style }));
      runs.push(...block.runs);
    });
    return runs;
  }
  return renderFormulaField(text, owner, style, ctx.diagnostics);
}

function formulaParagraphs(value: string, owner: MathOwner, ctx: RenderContext, indent = 240): Paragraph[] {
  const runs = formulaFieldRuns(
    value,
    owner,
    ctx,
    { font: FONT_MONO_RUN, size: 18, color: INK_SOFT },
  );
  if (runs.length === 0) return [];
  return [
    new Paragraph({
      shading: { fill: MONO_BG, type: ShadingType.CLEAR },
      indent: { left: indent, right: 200 },
      spacing: { before: 60, after: 140 },
      children: runs,
    }),
  ];
}

/** 极细的分隔线，用于题目/画书条目之间，保持克制的呼吸感。 */
export function hairlineParagraph(): Paragraph {
  return new Paragraph({
    spacing: { before: 60, after: 160 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: HAIRLINE, space: 6 } },
    children: [new TextRun({ text: '', size: 2 })],
  });
}

/* ------------------------------------------------------------------ */
/* 文档样式                                                             */
/* ------------------------------------------------------------------ */

export function documentStyles(): IStylesOptions {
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
          spacing: { line: 360, lineRule: LineRuleType.AUTO, before: 0, after: 140 },
          autoSpaceLatinAndEastAsianText: true,
          autoSpaceEastAsianText: true,
        },
      },
      title: {
        run: { font: FONT_BODY_RUN, size: 44, bold: true, color: NAVY },
        paragraph: { spacing: { before: 0, after: 120 }, keepNext: true, keepLines: true },
      },
      heading1: {
        run: { font: FONT_BODY_RUN, size: 34, bold: true, color: NAVY },
        paragraph: {
          spacing: { before: 400, after: 160 },
          keepNext: true,
          keepLines: true,
          outlineLevel: 0,
        },
      },
      heading2: {
        run: { font: FONT_BODY_RUN, size: 27, bold: true, color: NAVY },
        paragraph: {
          spacing: { before: 340, after: 120 },
          keepNext: true,
          keepLines: true,
          outlineLevel: 1,
        },
      },
      heading3: {
        run: { font: FONT_BODY_RUN, size: 24, bold: true, color: INK_SOFT },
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

/** 封面顶部：左上品牌信息 + 右上大号 ATLAS 字标（无边框网格）。 */
export function coverTopTable(): Table {
  const cellMargins = { top: 0, bottom: 0, left: 0, right: 0 };
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: TableBorders.NONE,
    rows: [
      new TableRow({
        cantSplit: true,
        children: [
          new TableCell({
            width: { size: 45, type: WidthType.PERCENTAGE },
            margins: cellMargins,
            verticalAlign: VerticalAlign.TOP,
            children: [
              new Paragraph({
                spacing: { before: 0, after: 0 },
                children: [brandLogoPng(170, 84)],
              }),
            ],
          }),
          new TableCell({
            width: { size: 55, type: WidthType.PERCENTAGE },
            margins: cellMargins,
            verticalAlign: VerticalAlign.TOP,
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                spacing: { before: 0, after: 0 },
                children: [
                  new TextRun({
                    text: 'ATLAS',
                    font: FONT_COVER_RUN,
                    bold: true,
                    italics: true,
                    size: 136,
                    color: 'D8E6FF',
                    characterSpacing: 10,
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  });
}

/** 封面元数据：英文小标签 + 中文单位值，双列 + 细竖分隔线。 */
export function coverMetaTable(
  rows: Array<Array<{ label: string; value: string }>>,
): Table {
  const cellMargins = { top: 0, bottom: 90, left: 0, right: 180 };
  const cell = (item: { label: string; value: string }, divider: boolean): TableCell =>
    new TableCell({
      width: { size: 50, type: WidthType.PERCENTAGE },
      margins: cellMargins,
      verticalAlign: VerticalAlign.TOP,
      ...(divider
        ? {
            borders: {
              right: { style: BorderStyle.SINGLE, size: 2, color: HAIRLINE },
            },
          }
        : {}),
      children: [
        new Paragraph({
          spacing: { before: 0, after: 20 },
          children: [
            new TextRun({
              text: item.label,
              size: 15,
              color: GRAY,
              characterSpacing: 30,
              font: FONT_COVER_RUN,
            }),
          ],
        }),
        new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [
            new TextRun({
              text: item.value,
              size: 21,
              bold: true,
              color: INK,
              font: FONT_COVER_RUN,
            }),
          ],
        }),
      ],
    });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: TableBorders.NONE,
    rows: rows.map(
      (row) =>
        new TableRow({
          cantSplit: true,
          children: row.map((item, index) => cell(item, index === 0)),
        }),
    ),
  });
}

/** 封面变体：progressive = 原有学习报告；classified = 题型分类报告（v1.7）。 */
type CoverVariant = 'progressive' | 'classified';

function buildCover(
  notebook: Partial<Notebook>,
  _accent: string,
  subjectName: string,
  stats: DocumentStats,
  reportPageLabel: string,
  variant: CoverVariant = 'progressive',
  categoryLabel = '',
): Array<Paragraph | Table> {
  // 标题允许数据里自带换行：第一行作主标题，其余行作副标题，不丢信息。
  const rawName = (limitText(notebook.name, 80) || 'ATLAS 笔记').replace(/\r/g, '');
  const titleLines = rawName
    .split(/\n+|\s+\/\s+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const name = titleLines[0] ?? 'ATLAS 笔记';
  const nameSubtitle = titleLines.slice(1).join(' ');
  // 按「中文按两格宽」估算标题长度，长标题自动缩字号，避免封面换行过多
  const displayWidth = Array.from(name).reduce(
    (total, char) => total + (char.charCodeAt(0) > 0xff ? 2 : 1),
    0,
  );
  // 按标题宽度分档，既保证短标题的视觉重量，也避免长标题只剩一两个字掉到下一行。
  const titleSize =
    displayWidth > 80
      ? 44
      : displayWidth > 56
        ? 48
        : displayWidth > 36
          ? 56
          : displayWidth > 24
            ? 64
            : displayWidth > 14
              ? 72
              : 80;
  const bookName = inlineText(notebook.bookName, 60);
  const subtitle = nameSubtitle || (bookName && bookName !== name ? bookName : '');
  const subtitleIsNameLine = Boolean(nameSubtitle);
  const created = formatDate(notebook.createdAt ?? notebook.updatedAt);

  const children: Array<Paragraph | Table> = [coverTopTable()];

  // 主标题：留出足够的视觉重量，同时用动态字号兼容短/长标题。
  children.push(
    new Paragraph({
      spacing: {
        before: convertInchesToTwip(0.7),
        after: subtitle ? 120 : 300,
        line: 300,
        lineRule: LineRuleType.AUTO,
      },
      keepLines: true,
      children: [
        new TextRun({ text: name, bold: true, size: titleSize, color: NAVY, font: FONT_COVER_RUN }),
      ],
    }),
  );

  if (subtitle) {
    children.push(
      new Paragraph({
        spacing: { before: 0, after: 300 },
        keepLines: true,
        children: [
          new TextRun({
            text: subtitle,
            size: subtitleIsNameLine ? Math.max(44, Math.round(titleSize * 0.72)) : 30,
            bold: true,
            color: BRAND_BLUE,
            font: FONT_COVER_RUN,
          }),
        ],
      }),
    );
  }

  // 短蓝线 + 英文辅助标识
  children.push(
    new Paragraph({
      spacing: { before: 80, after: 90 },
      indent: { right: convertInchesToTwip(4.4) },
      border: { bottom: { style: BorderStyle.SINGLE, size: 14, color: BRAND_BLUE, space: 2 } },
      children: [new TextRun({ text: '', size: 2 })],
    }),
  );
  children.push(
    new Paragraph({
      spacing: { before: 0, after: 300 },
      children: [
        new TextRun({
          text: variant === 'classified' ? 'CATEGORIZED REPORT' : 'STUDY REPORT',
          size: 17,
          color: BRAND_BLUE,
          characterSpacing: 60,
          font: FONT_COVER_RUN,
        }),
      ],
    }),
  );

  // v1.7：分类报告在蓝色短线之后增加一行题型标签，和递进报告一眼可分。
  if (variant === 'classified') {
    children.push(
      new Paragraph({
        spacing: { before: 0, after: 240 },
        keepLines: true,
        children: [
          new TextRun({
            text: categoryLabel || '未选择题型',
            size: 24,
            bold: true,
            color: BRAND_BLUE,
            font: FONT_COVER_RUN,
          }),
        ],
      }),
    );
  }

  // 元数据：保留现有全部统计字段，英文小标签 + 中文单位值，双列 + 细竖线。
  const metaRows: Array<Array<{ label: string; value: string }>> = [
    [
      { label: 'DATE', value: created || '—' },
      { label: 'SUBJECT', value: subjectName || '—' },
    ],
    [
      { label: 'PAGES', value: reportPageLabel },
      { label: 'SOURCE IMAGES', value: `${stats.images} 张` },
    ],
    [
      { label: 'QUESTIONS', value: `${stats.questions} 道` },
      { label: 'BOOK', value: bookName || '—' },
    ],
  ];
  // v1.7：分类报告多一行 CATEGORIES / REPORT TYPE（递进报告保持 v1.6.3 的 3 行元数据）。
  if (variant === 'classified') {
    metaRows.push([
      { label: 'CATEGORIES', value: categoryLabel || '—' },
      { label: 'REPORT TYPE', value: '题型分类报告' },
    ]);
  }
  children.push(coverMetaTable(metaRows));

  return children;
}

/** 封面页脚：品牌宣言固定在页面左下，长标题也不会把它挤出封面。 */
export function buildCoverFooter(): Footer {
  return new Footer({
    children: [
      new Paragraph({
        spacing: { before: 0, after: 80 },
        children: [
          new TextRun({
            // v1.7：三种文档封面统一改为「無限進步」（繁体，不得写「无限进步」）。
            text: '無限進步',
            size: 26,
            bold: true,
            color: NAVY,
            font: FONT_COVER_RUN,
          }),
        ],
      }),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* 笔记精要                                                             */
/* ------------------------------------------------------------------ */

export interface RenderContext {
  dataRoot: string;
  accent: string;
  accentText: string;
  /** 仅英语听力笔记本才展示“音频不在图片中”的缺答案提示，避免误伤数学题。 */
  listening: boolean;
  /** 整页原图，题干/出处截图缺失时用来兜底，避免报告里完全没有原题图 */
  sourceImages: SourceImage[];
  /** v1.4：全文档公式诊断收集器（计数 / MathIssue / 附录来源）。 */
  diagnostics: MathDiagnosticsCollector;
}

interface PartBlock {
  title: string;
  /** 章节英文辅助标识，例如 STUDY NOTES。 */
  eyebrow: string;
  subtitle: string;
  children: Paragraph[];
}

/* ---------------- 公式 owner 工厂（统一归属信息） ---------------- */

function questionOwner(
  question: Partial<QuestionItem> | undefined | null,
  field: string,
  paragraphIndex?: number,
): MathOwner {
  const owner: MathOwner = { type: 'question', field };
  if (question && typeof question.id === 'string' && question.id) owner.questionId = question.id;
  if (typeof paragraphIndex === 'number') owner.paragraphIndex = paragraphIndex;
  return owner;
}

function noteOwner(
  section: Partial<NoteSection> | undefined | null,
  item: Partial<NoteItem> | undefined | null,
  field: string,
): MathOwner {
  const owner: MathOwner = { type: 'note', field };
  if (section && typeof section.id === 'string' && section.id) owner.sectionId = section.id;
  if (item && typeof item.id === 'string' && item.id) owner.itemId = item.id;
  return owner;
}

function sectionOwner(section: Partial<NoteSection> | undefined | null, field: string): MathOwner {
  const owner: MathOwner = { type: 'section', field };
  if (section && typeof section.id === 'string' && section.id) owner.sectionId = section.id;
  return owner;
}

function formulaOwner(
  question: Partial<QuestionItem> | undefined | null,
  formula: Partial<FormulaItem> | undefined | null,
  field: string,
): MathOwner {
  const owner: MathOwner = { type: 'formula', field };
  if (question && typeof question.id === 'string' && question.id) owner.questionId = question.id;
  if (formula && typeof formula.id === 'string' && formula.id) owner.itemId = formula.id;
  return owner;
}

function highlightOwner(highlight: Partial<HighlightItem> | undefined | null, field: string): MathOwner {
  const owner: MathOwner = { type: 'highlight', field };
  if (highlight && typeof highlight.id === 'string' && highlight.id) owner.itemId = highlight.id;
  return owner;
}

function headingForLevel(level: unknown): (typeof HeadingLevel)[keyof typeof HeadingLevel] {
  const numeric = Number(level);
  if (!Number.isFinite(numeric) || numeric <= 1) return HeadingLevel.HEADING_1;
  if (numeric === 2) return HeadingLevel.HEADING_2;
  // level 3 及更深的层级统一收在第 3 级，避免无级可用的标题
  return HeadingLevel.HEADING_3;
}

function calloutParagraphs(content: string, owner: MathOwner, ctx: RenderContext): Paragraph[] {
  return richParagraphs(
    content,
    owner,
    ctx,
    { color: INK_SOFT },
    {
      shading: { fill: tint(ctx.accent, 0.08), type: ShadingType.CLEAR },
      border: { left: { style: BorderStyle.SINGLE, size: 18, color: ctx.accent, space: 8 } },
      indent: { left: 140, right: 160 },
      spacing: { before: 90, after: 170 },
    },
  );
}

function noteItemParagraphs(item: NoteItem, section: NoteSection | undefined, ctx: RenderContext): Paragraph[] {
  const content = limitText(item?.content);
  const type = item?.type;

  if (type === 'formula') {
    const formula = inlineText(item?.latex, 1200) || inlineText(item?.plain, 1200) || inlineText(item?.content);
    return formula ? formulaParagraphs(formula, noteOwner(section, item, 'items.formula'), ctx) : [];
  }
  if (!content) return [];
  const owner = noteOwner(section, item, `items.${type ?? 'text'}`);
  if (type === 'bullet') {
    const blocks = renderRichTextBlocks(content, owner, {}, ctx.diagnostics);
    const paragraphs: Paragraph[] = [];
    blocks.forEach((block, index) => {
      if (block.runs.length === 0) return;
      paragraphs.push(
        new Paragraph({
          ...(index === 0 ? { bullet: { level: 0 } } : { indent: { left: 360 } }),
          spacing: { after: 90 },
          children: block.runs,
        }),
      );
    });
    return paragraphs;
  }
  if (type === 'callout') return calloutParagraphs(content, owner, ctx);
  return bodyParagraphs(content, owner, ctx);
}

function buildNotesPart(notebook: Partial<Notebook>, ctx: RenderContext): PartBlock | null {
  const sections = objectItems<NoteSection>(notebook.sections);
  if (sections.length === 0) return null;

  const children: Paragraph[] = [];
  for (const section of sections) {
    const heading = inlineText(section?.heading, 120) || '未命名小节';
    const page = pageNumber(section?.page);
    const headingChildren: MathRun[] = richRuns(heading, sectionOwner(section, 'heading'), ctx);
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
      children.push(...noteItemParagraphs(item, section, ctx));
    }
  }

  return {
    title: '笔记精要',
    eyebrow: 'STUDY NOTES',
    subtitle: `共 ${sections.length} 个小节 · 按标题层级整理`,
    children,
  };
}

/* ------------------------------------------------------------------ */
/* 题目与解析                                                           */
/* ------------------------------------------------------------------ */

function stepParagraphs(
  steps: QuestionStep[],
  ctx: RenderContext,
  question: Partial<QuestionItem> | undefined,
): Paragraph[] {
  const children: Paragraph[] = [];
  steps.forEach((step, index) => {
    const title = inlineText(step?.title, 400);
    const explanation = limitText(step?.explanation);
    const numberRun = new TextRun({ text: `${index + 1}. `, bold: true, color: ctx.accentText });
    const titleOwner = questionOwner(question, 'steps.title', index);
    const explanationOwner = questionOwner(question, 'steps.explanation', index);

    if (!title) {
      // 没有小标题时，把编号和说明放在同一段
      if (!explanation) return;
      const blocks = renderRichTextBlocks(explanation, explanationOwner, { color: INK_SOFT }, ctx.diagnostics);
      blocks.forEach((block, blockIndex) => {
        if (block.runs.length === 0) return;
        children.push(
          new Paragraph({
            indent: blockIndex === 0 ? { left: 480, hanging: 240 } : { left: 480 },
            spacing: {
              before: blockIndex === 0 ? 90 : 60,
              after: blockIndex === blocks.length - 1 ? 130 : 80,
            },
            children: blockIndex === 0 ? [numberRun, ...block.runs] : block.runs,
          }),
        );
      });
      return;
    }

    children.push(
      new Paragraph({
        indent: { left: 480, hanging: 240 },
        spacing: { before: 100, after: explanation ? 40 : 130 },
        children: [numberRun, ...richRuns(title, titleOwner, ctx, { bold: true, color: INK })],
      }),
    );
    if (explanation) {
      children.push(
        ...richParagraphs(explanation, explanationOwner, ctx, { color: INK_SOFT }, {
          indent: { left: 480 },
          spacing: { after: 150 },
        }),
      );
    }
  });
  return children;
}

function knowledgeParagraphs(
  points: KnowledgePoint[],
  ctx: RenderContext,
  question: Partial<QuestionItem> | undefined,
): Paragraph[] {
  const children: Paragraph[] = [];
  points.forEach((point, index) => {
    const name = inlineText(point?.name, 120) || '知识点';
    const explanation = limitText(point?.explanation);
    const formula = inlineText(point?.formula, 600);
    const nameRuns = richRuns(name, questionOwner(question, 'knowledgePoints.name', index), ctx, {
      bold: true,
      color: INK,
    });
    const explanationBlocks = explanation
      ? renderRichTextBlocks(explanation, questionOwner(question, 'knowledgePoints.explanation', index), {}, ctx.diagnostics)
      : [];
    const firstRuns: MathRun[] = [...nameRuns];
    let restBlocks = explanationBlocks;
    if (explanation) {
      if (explanationBlocks.length > 0 && explanationBlocks[0].kind === 'text') {
        firstRuns.push(new TextRun({ text: '  ' }), ...explanationBlocks[0].runs);
        restBlocks = explanationBlocks.slice(1);
      }
    }
    children.push(
      new Paragraph({
        indent: { left: 240 },
        spacing: { before: 70, after: formula ? 40 : restBlocks.length > 0 ? 40 : 130 },
        children: firstRuns,
      }),
    );
    for (const block of restBlocks) {
      if (block.runs.length === 0) continue;
      children.push(
        new Paragraph({
          indent: { left: 240 },
          spacing: { after: block.kind === 'display' ? 150 : 130 },
          children: block.runs,
        }),
      );
    }
    if (formula) {
      children.push(
        new Paragraph({
          shading: { fill: MONO_BG, type: ShadingType.CLEAR },
          indent: { left: 320, right: 240 },
          spacing: { before: 40, after: 150 },
          children: [
            new TextRun({ text: '公式：', bold: true, color: GRAY, size: 19 }),
            ...formulaFieldRuns(
              formula,
              questionOwner(question, 'knowledgePoints.formula', index),
              ctx,
              { font: FONT_MONO_RUN, size: 18, color: INK_SOFT },
            ),
          ],
        }),
      );
    }
  });
  return children;
}

function formulaItemParagraphs(
  formulas: FormulaItem[],
  ctx: RenderContext,
  question: Partial<QuestionItem> | undefined,
): Paragraph[] {
  const children: Paragraph[] = [];
  formulas.forEach((formula, index) => {
    const name = inlineText(formula?.name, 120) || '公式';
    const latex = inlineText(formula?.latex, 1200) || inlineText(formula?.plain, 1200);
    const usage = limitText(formula?.usage, 1200);
    const runs: MathRun[] = richRuns(name, formulaOwner(question, formula, 'formulas.name'), ctx, {
      bold: true,
      color: INK,
    });
    if (latex) {
      runs.push(
        new TextRun({ text: '  ' }),
        ...formulaFieldRuns(
          latex,
          formulaOwner(question, formula, 'formulas.latex'),
          ctx,
          { font: FONT_MONO_RUN, size: 19, color: INK_SOFT },
        ),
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
      const usageBlocks = renderRichTextBlocks(usage, formulaOwner(question, formula, 'formulas.usage'), {}, ctx.diagnostics);
      usageBlocks.forEach((block, blockIndex) => {
        if (block.runs.length === 0) return;
        children.push(
          new Paragraph({
            indent: { left: 240 },
            spacing: { after: 140 },
            children:
              blockIndex === 0
                ? [new TextRun({ text: '说明：', bold: true, color: GRAY, size: 19 }), ...block.runs]
                : block.runs,
          }),
        );
      });
    }
  });
  return children;
}

/* ------------------------------------------------------------------ */
/* v1.4 Track B/F：题目截图状态展示                                      */
/* ------------------------------------------------------------------ */

type ExportScreenshotStatus = 'MATCHED' | 'RECOVERED' | 'PAGE_FALLBACK' | 'PENDING_REVIEW' | 'NOT_FOUND';

/** 取题目的最终截图状态：v1.4 字段优先，其次 trace，最后从旧 cropStatus 映射（不改变旧数据语义）。 */
function screenshotStatusOf(question: Partial<QuestionItem> | undefined | null): ExportScreenshotStatus | null {
  const status = question?.screenshotStatus ?? question?.trace?.screenshot?.status;
  if (
    status === 'MATCHED' ||
    status === 'RECOVERED' ||
    status === 'PAGE_FALLBACK' ||
    status === 'PENDING_REVIEW' ||
    status === 'NOT_FOUND'
  ) {
    return status;
  }
  switch (question?.cropStatus) {
    case 'verified':
      return 'MATCHED';
    case 'corrected':
    case 'repaired':
      return 'RECOVERED';
    case 'unverified':
      return 'PENDING_REVIEW';
    case 'failed':
      return 'NOT_FOUND';
    default:
      return null;
  }
}

const SCREENSHOT_STATUS_TEXT: Record<ExportScreenshotStatus, string> = {
  MATCHED: '精准截图（已通过独立校验）',
  RECOVERED: '自动恢复截图（已通过校验）',
  PAGE_FALLBACK: '整页兜底截图（非精准裁剪）',
  PENDING_REVIEW: '截图待人工核对（未通过精准校验）',
  NOT_FOUND: '未生成题目截图（源图缺失或无法读取）',
};

/**
 * 题目截图下方的状态提示：只对非精准状态明确提示，绝不把整页/待核对截图伪装成精准截图。
 * MATCHED / RECOVERED 是已校验的截图，不再加提示。
 */
function screenshotStatusNotice(question: Partial<QuestionItem> | undefined | null): Paragraph[] {
  const status = screenshotStatusOf(question);
  if (!status || status === 'MATCHED' || status === 'RECOVERED') return [];
  const detail = inlineText(question?.cropWarning ?? question?.trace?.screenshot?.note, 300);
  const isMissing = status === 'NOT_FOUND';
  const text = `截图状态：${SCREENSHOT_STATUS_TEXT[status]}${detail ? ` · ${detail}` : ''}`;
  return [
    new Paragraph({
      spacing: { before: 20, after: 160 },
      shading: { fill: isMissing ? 'FDECEC' : 'FFF4E5', type: ShadingType.CLEAR },
      border: {
        left: {
          style: BorderStyle.SINGLE,
          size: 18,
          color: isMissing ? 'C0392B' : 'FF9F0A',
          space: 5,
        },
      },
      indent: { left: 120, right: 120 },
      children: [new TextRun({ text, size: 18, color: isMissing ? 'A93226' : '8A5A00' })],
    }),
  ];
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
  if (question?.id) {
    children.push(
      new Paragraph({
        spacing: { before: 20, after: 120 },
        children: [
          new TextRun({
            text: `识别码  ${questionCode(question.id)}`,
            font: FONT_COVER_RUN,
            size: 16,
            color: GRAY,
            characterSpacing: 20,
          }),
        ],
      }),
    );
  }

  // 题干局部图片：文件不存在时静默跳过；缺失时回退到整页原图，避免完全没有原题图
  const pageImageRel = findSourceImageRelPath(ctx, question?.sourceImageId, page);
  const mainImage = loadFirstImage(ctx, [question?.image, pageImageRel]);
  if (mainImage) {
    children.push(imageParagraph(mainImage.asset, QUESTION_IMAGE_MAX_WIDTH, QUESTION_IMAGE_MAX_HEIGHT));
  }
  // v1.4 Track B/F：截图状态如实展示（PAGE_FALLBACK / PENDING_REVIEW / NOT_FOUND 明确提示）。
  children.push(...screenshotStatusNotice(question));
  // v1.5：人工截图若包含多个分离区域（分别附图），其余区域也插入文档，避免只导出第一张。
  const manualExtraImages = (question?.trace?.screenshot?.manual?.images ?? []).slice(1, 9);
  if (manualExtraImages.length > 0) {
    let added = 0;
    for (const rel of manualExtraImages) {
      const extra = loadFirstImage(ctx, [rel]);
      if (!extra) continue;
      children.push(imageParagraph(extra.asset, QUESTION_IMAGE_MAX_WIDTH, QUESTION_IMAGE_MAX_HEIGHT));
      added += 1;
    }
    if (added > 0) {
      children.push(
        new Paragraph({
          spacing: { after: 120 },
          children: [
            new TextRun({
              text: `（以上 ${added} 张为同一道题的人工框选截图区域）`,
              size: 17,
              color: GRAY,
            }),
          ],
        }),
      );
    }
  }

  const original = limitText(question?.original);
  const options = safeArray<unknown>(question?.options)
    .map((option) => inlineText(option, 600))
    .filter((option) => option.length > 0);
  if (original || options.length > 0) {
    children.push(fieldLabel('【原题】', ctx.accentText));
    if (original) children.push(...bodyParagraphs(original, questionOwner(question, 'original'), ctx));
    options.forEach((option, optionIndex) => {
      children.push(
        ...richParagraphs(option, questionOwner(question, 'options', optionIndex), ctx, { color: INK_SOFT }, {
          indent: { left: 240 },
          spacing: { after: 60 },
        }),
      );
    });
  }

  const steps = objectItems<QuestionStep>(question?.steps);
  if (steps.length > 0) {
    children.push(fieldLabel('【解题步骤】', ctx.accentText));
    children.push(...stepParagraphs(steps, ctx, question));
  }

  const answer = limitText(question?.answer);
  if (question?.answerMissing && ctx.listening) {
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
    const answerBlocks = renderRichTextBlocks(answer, questionOwner(question, 'answer'), {}, ctx.diagnostics);
    const visibleBlocks = answerBlocks.filter((block) => block.runs.length > 0);
    visibleBlocks.forEach((block, blockIndex) => {
      children.push(
        new Paragraph({
          shading: { fill: tint(ctx.accent, 0.1), type: ShadingType.CLEAR },
          border: { left: { style: BorderStyle.SINGLE, size: 24, color: ctx.accentText, space: 6 } },
          indent: { left: 140, right: 140 },
          spacing: { before: blockIndex === 0 ? 140 : 60, after: 220 },
          children:
            blockIndex === 0
              ? [
                  new TextRun({ text: '【答案】', bold: true, color: ctx.accentText }),
                  new TextRun({ text: '  ' }),
                  ...block.runs,
                ]
              : block.runs,
        }),
      );
    });
    if (visibleBlocks.length === 0) {
      children.push(
        new Paragraph({
          shading: { fill: tint(ctx.accent, 0.1), type: ShadingType.CLEAR },
          border: { left: { style: BorderStyle.SINGLE, size: 24, color: ctx.accentText, space: 6 } },
          indent: { left: 140, right: 140 },
          spacing: { before: 140, after: 220 },
          children: [new TextRun({ text: '【答案】', bold: true, color: ctx.accentText })],
        }),
      );
    }
  }

  const knowledge = objectItems<KnowledgePoint>(question?.knowledgePoints);
  if (knowledge.length > 0) {
    children.push(fieldLabel('【知识点】', ctx.accentText));
    children.push(...knowledgeParagraphs(knowledge, ctx, question));
  }

  const formulas = objectItems<FormulaItem>(question?.formulas);
  if (formulas.length > 0) {
    children.push(fieldLabel('【运用公式】', ctx.accentText));
    children.push(...formulaItemParagraphs(formulas, ctx, question));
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
    children.push(...bodyParagraphs(source, questionOwner(question, 'source'), ctx));
  }

  const analysis = limitText(question?.analysis);
  if (analysis) {
    children.push(fieldLabel('【解析】', ctx.accentText));
    children.push(...bodyParagraphs(analysis, questionOwner(question, 'analysis'), ctx));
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
    eyebrow: 'QUESTIONS & SOLUTIONS',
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

/** @deprecated v1.6.2 起 Word 报告不再渲染画书摘录；保留实现仅供旧格式参考。 */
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
      const quoteOwner = highlightOwner(highlight, 'text');
      const quoteBlocks = renderRichTextBlocks(quote, quoteOwner, { size: 22, color: INK_SOFT }, ctx.diagnostics);
      quoteBlocks.forEach((block, blockIndex) => {
        if (block.runs.length === 0) return;
        children.push(
          new Paragraph({
            indent: { left: 240 },
            border: { left: { style: BorderStyle.SINGLE, size: 12, color: tint(ctx.accent, 0.45), space: 8 } },
            spacing: {
              before: blockIndex === 0 ? 60 : 30,
              after: blockIndex === quoteBlocks.length - 1 ? 140 : 70,
            },
            children: block.runs,
          }),
        );
      });
    }

    const asset = loadImageAsset(ctx.dataRoot, highlight?.image);
    if (asset) {
      children.push(imageParagraph(asset, HIGHLIGHT_IMAGE_MAX_WIDTH, HIGHLIGHT_IMAGE_MAX_HEIGHT));
    }

    const note = limitText(highlight?.note);
    if (note) {
      const noteBlocks = renderRichTextBlocks(note, highlightOwner(highlight, 'note'), { color: INK_SOFT }, ctx.diagnostics);
      noteBlocks.forEach((block, blockIndex) => {
        if (block.runs.length === 0) return;
        children.push(
          new Paragraph({
            indent: { left: 240 },
            spacing: { after: blockIndex === noteBlocks.length - 1 ? 180 : 70 },
            children:
              blockIndex === 0
                ? [new TextRun({ text: '批注：', bold: true, color: GRAY, size: 19 }), ...block.runs]
                : block.runs,
          }),
        );
      });
    }
  });

  return {
    title: '画书摘录',
    eyebrow: 'HIGHLIGHTS',
    subtitle: `共 ${highlights.length} 条 · 按页码排列`,
    children,
  };
}

/* ------------------------------------------------------------------ */
/* 公式转换异常附录                                                     */
/* ------------------------------------------------------------------ */

/** 字段名 → 可读中文，供附录定位。 */
const MATH_FIELD_LABELS: Record<string, string> = {
  original: '题干',
  options: '选项',
  answer: '答案',
  source: '答案出处',
  analysis: '解析',
  'steps.title': '解题步骤标题',
  'steps.explanation': '解题步骤说明',
  'knowledgePoints.name': '知识点名称',
  'knowledgePoints.explanation': '知识点解释',
  'knowledgePoints.formula': '知识点公式',
  'formulas.name': '公式名称',
  'formulas.latex': '公式',
  'formulas.usage': '公式说明',
  'items.text': '笔记正文',
  'items.bullet': '笔记条目',
  'items.callout': '笔记提示',
  'items.formula': '笔记公式',
  heading: '小节标题',
  text: '画书文本',
  note: '画书批注',
};

function mathFieldLabel(field: string): string {
  if (MATH_FIELD_LABELS[field]) return MATH_FIELD_LABELS[field];
  if (field.startsWith('items.')) return '笔记条目';
  if (field.startsWith('steps.')) return '解题步骤';
  return field || '未知字段';
}

function findQuestionInfo(
  notebook: Partial<Notebook>,
  questionId: string | undefined,
): { ordinal: number | null; number: string } {
  const questions = objectItems<QuestionItem>(notebook.questions);
  if (!questionId) return { ordinal: null, number: '' };
  const index = questions.findIndex((question) => question && question.id === questionId);
  if (index < 0) return { ordinal: null, number: '' };
  return { ordinal: index + 1, number: inlineText(questions[index]?.number, 40) };
}

function findSectionTitle(notebook: Partial<Notebook>, sectionId: string | undefined): string {
  if (!sectionId) return '';
  const sections = objectItems<NoteSection>(notebook.sections);
  const section = sections.find((item) => item && item.id === sectionId);
  return section ? inlineText(section.heading, 80) : '';
}

function findHighlightOrdinal(notebook: Partial<Notebook>, itemId: string | undefined): number | null {
  if (!itemId) return null;
  const highlights = objectItems<HighlightItem>(notebook.highlights);
  const index = highlights.findIndex((item) => item && item.id === itemId);
  return index >= 0 ? index + 1 : null;
}

/** 把 MathIssue 的 owner 翻译成「第 N 题（题号 x）· 题干」这种可读位置。 */
function describeMathIssueLocation(issue: MathIssue, notebook: Partial<Notebook>): string {
  const owner = issue.owner;
  const fieldLabelText = mathFieldLabel(owner.field);
  const paragraph = typeof owner.paragraphIndex === 'number' ? ` · 段落 ${owner.paragraphIndex + 1}` : '';
  if (owner.type === 'question' || owner.type === 'formula') {
    const info = findQuestionInfo(notebook, owner.questionId);
    const prefix = info.ordinal
      ? `第 ${info.ordinal} 题${info.number ? `（题号 ${info.number}）` : ''}`
      : owner.questionId
        ? `题目 ${owner.questionId}`
        : '题目';
    return `${prefix} · ${fieldLabelText}${paragraph}`;
  }
  if (owner.type === 'note') {
    const heading = findSectionTitle(notebook, owner.sectionId);
    return `${heading ? `笔记「${heading}」` : '笔记'} · ${fieldLabelText}${paragraph}`;
  }
  if (owner.type === 'highlight') {
    const ordinal = findHighlightOrdinal(notebook, owner.itemId);
    return `${ordinal ? `画书第 ${ordinal} 条` : '画书'} · ${fieldLabelText}${paragraph}`;
  }
  return `${formatMathOwner(owner)} · ${fieldLabelText}`;
}

function clipIssueValue(value: string, maxLength = 300): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (text.length <= maxLength) return text || '（空）';
  return `${text.slice(0, maxLength)}…`;
}

/**
 * 文档末尾的「公式转换异常」附录：
 * 列出题目题号 / 段落 / 原始表达式 / LaTeX / 失败阶段与原因，明确标注「待修复」。
 * 只有出现 MathIssue 时才追加，不改变现有封面 / 笔记 / 题目 / 画书章节结构。
 */
function buildMathIssueAppendix(notebook: Partial<Notebook>, ctx: RenderContext): Paragraph[] {
  const issues = ctx.diagnostics.issues;
  if (issues.length === 0) return [];
  const degraded = ctx.diagnostics.degraded;
  const children: Paragraph[] = [];

  children.push(new Paragraph({ children: [new PageBreak()] }));
  children.push(
    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      children: [new TextRun({ text: '公式转换异常' })],
    }),
  );
  children.push(
    new Paragraph({
      spacing: { before: 40, after: 160 },
      children: [
        new TextRun({
          text: `本报告共有 ${issues.length} 条公式问题，其中 ${degraded} 条已降级为可读文本（正文中以 ⚠ 开头）。以下为待修复清单；其余内容不受影响。`,
          size: 19,
          color: GRAY,
        }),
      ],
    }),
  );

  issues.forEach((issue, index) => {
    children.push(
      new Paragraph({
        spacing: { before: 60, after: 60 },
        keepNext: true,
        children: [
          new TextRun({
            text: `${index + 1}. 待修复 · ${describeMathIssueLocation(issue, notebook)}`,
            bold: true,
            color: 'C77700',
          }),
        ],
      }),
    );
    children.push(
      new Paragraph({
        indent: { left: 240 },
        spacing: { after: 30 },
        children: [new TextRun({ text: `原始表达式：${clipIssueValue(issue.raw)}`, size: 19, color: INK_SOFT })],
      }),
    );
    if (issue.latex) {
      children.push(
        new Paragraph({
          indent: { left: 240 },
          spacing: { after: 30 },
          children: [new TextRun({ text: `LaTeX：${clipIssueValue(issue.latex)}`, size: 19, color: INK_SOFT })],
        }),
      );
    }
    children.push(
      new Paragraph({
        indent: { left: 240 },
        spacing: { after: 140 },
        children: [
          new TextRun({
            text: `原因（${issue.stage} 阶段）：${clipIssueValue(issue.reason, 500)}`,
            size: 19,
            color: GRAY,
          }),
        ],
      }),
    );
  });
  return children;
}

/* ------------------------------------------------------------------ */
/* v1.4 Track B/F：题目与原图溯源附录                                    */
/* ------------------------------------------------------------------ */

/** question_id 短码：与调试报告里的短码一致，便于人工对应。 */
function shortQuestionId(questionId: unknown): string {
  const compact = String(questionId ?? '').replace(/[^a-zA-Z0-9]/g, '');
  return (compact.slice(-6) || 'unknown').toUpperCase();
}

/**
 * 文末「题目与原图溯源」附录：题号 / question_id 短码 / 来源页与图片 / 截图状态 / 标准图坐标。
 * 只有存在 question.trace 数据时才输出；接在「公式转换异常」附录之后，不改动既有章节。
 */
function buildTraceAppendix(notebook: Partial<Notebook>): Paragraph[] {
  const questions = objectItems<QuestionItem>(notebook.questions).filter(
    (question) => Boolean(question?.trace),
  );
  if (questions.length === 0) return [];
  const sourceImages = objectItems<SourceImage>(notebook.sourceImages);
  const imageNameOf = (imageId: string | null | undefined): string => {
    if (!imageId) return '未知图片';
    const image = sourceImages.find((item) => item?.id === imageId);
    return inlineText(image?.fileName, 80) || `图片 ${String(imageId).slice(0, 8)}…`;
  };
  const children: Paragraph[] = [
    new Paragraph({ children: [new PageBreak()] }),
    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      children: [new TextRun({ text: '题目与原图溯源' })],
    }),
    new Paragraph({
      spacing: { before: 40, after: 160 },
      children: [
        new TextRun({
          text: `共 ${questions.length} 道题可追溯回原始照片与标准图截图区域；question_id 短码用于和调试报告对应。`,
          size: 19,
          color: GRAY,
        }),
      ],
    }),
  ];
  questions.forEach((question, index) => {
    const trace = question.trace;
    const page = pageNumber(trace?.sourcePage ?? question.page);
    const status = screenshotStatusOf(question);
    const statusText = status ? `（${SCREENSHOT_STATUS_TEXT[status]}）` : '';
    const parts = [
      `第 ${index + 1} 题`,
      `题号 ${inlineText(question.number, 40) || '未知'}`,
      `ID ${shortQuestionId(trace?.questionId ?? question.id)}`,
      page ? `第 ${page} 页` : '页码未知',
      `来源 ${imageNameOf(trace?.sourceImageId ?? question.sourceImageId)}`,
      `截图状态 ${status ?? '未记录'}${statusText}`,
    ];
    children.push(
      new Paragraph({
        spacing: { before: 40, after: 20 },
        children: [new TextRun({ text: parts.join(' · '), size: 19, color: INK_SOFT })],
      }),
    );
    const bbox = trace?.bbox ?? question.bbox;
    const attempts = trace?.screenshot?.attempts?.length ?? 0;
    if (bbox && bbox.length >= 4) {
      const rect = bbox.map((value) => Number(value).toFixed(3)).join(', ');
      children.push(
        new Paragraph({
          indent: { left: 240 },
          spacing: { after: 80 },
          children: [
            new TextRun({
              text: `标准图坐标 [${rect}]${attempts ? ` · 截图恢复尝试 ${attempts} 次` : ''}`,
              size: 17,
              color: GRAY,
            }),
          ],
        }),
      );
    }
  });
  return children;
}

/** 导出结果里的截图状态统计（与正文展示同源，避免两套口径）。 */
export function summarizeScreenshots(notebook: Partial<Notebook>): NonNullable<ExportResult['screenshots']> {
  const questions = objectItems<QuestionItem>(notebook.questions);
  const stats: NonNullable<ExportResult['screenshots']> = {
    total: questions.length,
    matched: 0,
    recovered: 0,
    pageFallback: 0,
    pendingReview: 0,
    notFound: 0,
  };
  for (const question of questions) {
    switch (screenshotStatusOf(question)) {
      case 'MATCHED':
        stats.matched += 1;
        break;
      case 'RECOVERED':
        stats.recovered += 1;
        break;
      case 'PAGE_FALLBACK':
        stats.pageFallback += 1;
        break;
      case 'PENDING_REVIEW':
        stats.pendingReview += 1;
        break;
      case 'NOT_FOUND':
        stats.notFound += 1;
        break;
      default:
        break;
    }
  }
  // 截图恢复报告路径（相对数据根）：优先取图片 cropAudit 报告，指向 validation/ 下的 JSON。
  for (const image of objectItems<SourceImage>(notebook.sourceImages)) {
    const reportRel = image?.cropAudit?.reportRel;
    if (typeof reportRel === 'string' && reportRel.trim()) {
      stats.reportPath = reportRel;
      break;
    }
  }
  return stats;
}

/* ------------------------------------------------------------------ */
/* 正文组织                                                             */
/* ------------------------------------------------------------------ */

function partHeaderParagraphs(ordinal: number, part: PartBlock, ctx: RenderContext): Paragraph[] {
  return [
    new Paragraph({
      spacing: { before: 0, after: 70 },
      keepNext: true,
      children: [
        new TextRun({
          text: String(ordinal).padStart(2, '0'),
          bold: true,
          size: 22,
          color: BRAND_BLUE,
          characterSpacing: 30,
          font: FONT_COVER_RUN,
        }),
        new TextRun({
          text: ' /  ',
          size: 18,
          color: TERTIARY,
          font: FONT_COVER_RUN,
        }),
        new TextRun({
          text: part.eyebrow,
          size: 16,
          color: GRAY,
          characterSpacing: 30,
          font: FONT_COVER_RUN,
        }),
      ],
    }),
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { before: 0, after: 90 },
      keepNext: true,
      keepLines: true,
      children: [new TextRun({ text: part.title, font: FONT_BODY_RUN, bold: true, color: NAVY })],
    }),
    new Paragraph({
      spacing: { after: 130 },
      keepNext: true,
      children: [new TextRun({ text: part.subtitle, size: 19, color: GRAY, font: FONT_BODY_RUN })],
    }),
    // 左侧短一截的品牌蓝分隔线
    new Paragraph({
      spacing: { after: 280 },
      indent: { right: convertInchesToTwip(4.2) },
      border: { bottom: { style: BorderStyle.SINGLE, size: 10, color: BRAND_BLUE, space: 2 } },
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

/** 把 PartBlock 列表排成正文：章节间 PageBreak，每章复用 partHeaderParagraphs。 */
function renderParts(parts: PartBlock[], ctx: RenderContext): Paragraph[] {
  const children: Paragraph[] = [];
  parts.forEach((part, index) => {
    if (index > 0) children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(...partHeaderParagraphs(index + 1, part, ctx));
    children.push(...part.children);
  });
  return children;
}

function buildBody(notebook: Partial<Notebook>, ctx: RenderContext): Paragraph[] {
  const parts: PartBlock[] = [];
  const notes = buildNotesPart(notebook, ctx);
  if (notes) parts.push(notes);
  const questions = buildQuestionsPart(notebook, ctx);
  if (questions) parts.push(questions);

  if (parts.length === 0) return emptyStateParagraphs();

  // v1.6.3：正文已有题目识别码与软件端检索，不再输出「题目与原图溯源」附录。
  return renderParts(parts, ctx);
}

/* ------------------------------------------------------------------ */
/* v1.7：题型分类报告                                                   */
/* ------------------------------------------------------------------ */

interface ClassifiedPlan {
  /** shared/question-type 的统一选择计划（分类报告与试卷共用同一套语义）。 */
  plan: CategorySelectionPlan;
  /** 实际非空的题型（按统一顺序）；未选中/为空的题型不生成章节。 */
  categories: QuestionCategory[];
  /** 收入文档的题目数。 */
  questions: number;
  /** 题型无法确定、未收入分类报告的题目数（不得静默丢弃）。 */
  skippedUncategorized: number;
}

/**
 * 计算分类报告要包含哪些题目。
 *
 * 语义全部来自 `shared/question-type`：
 * - 人工确认 > 已存题型 > 既有 type 文字 > 内容特征 > null（不猜测）；
 * - 题组整体归类，不拆散父子题；
 * - 未选中的题型不生成章节；全部选中的题型都没有题目时抛中文错误。
 */
function resolveClassifiedPlan(
  questions: QuestionItem[],
  requested: unknown,
  overrides: Record<string, QuestionCategory> | undefined,
): ClassifiedPlan {
  const requestedCategories = normalizeCategoryList(requested);
  if (requestedCategories.length === 0) {
    throw new Error('请至少选择一种题型');
  }
  const plan = planCategorySelection(questions, requestedCategories, { overrides });
  const categories = requestedCategories.filter((category) => plan.selectedCounts[category] > 0);
  if (categories.length === 0) {
    throw new Error('所选题型没有匹配的题目');
  }
  return {
    plan,
    categories,
    questions: plan.selectedQuestions.length,
    skippedUncategorized: plan.uncertainCount,
  };
}

/** 分类报告正文：笔记精要（若有）→ 每个选中且非空题型一个章节（题内渲染复用 questionParagraphs）。 */
function buildClassifiedBody(
  notebook: Partial<Notebook>,
  ctx: RenderContext,
  classified: ClassifiedPlan,
): Paragraph[] {
  const parts: PartBlock[] = [];
  const notes = buildNotesPart(notebook, ctx);
  if (notes) parts.push(notes);

  for (const category of classified.categories) {
    // selectedGroups 已按 notebook.questions 原始顺序排列；题组整体归档，不拆散父子题。
    const categoryQuestions: QuestionItem[] = [];
    for (const group of classified.plan.selectedGroups) {
      if (group.category !== category) continue;
      categoryQuestions.push(...group.questions);
    }
    if (categoryQuestions.length === 0) continue;

    const children: Paragraph[] = [];
    categoryQuestions.forEach((question, index) => {
      if (index > 0) children.push(hairlineParagraph());
      children.push(...questionParagraphs(question, index, ctx));
    });
    parts.push({
      title: QUESTION_CATEGORY_LABEL[category],
      eyebrow: QUESTION_CATEGORY_EN[category],
      subtitle: `共 ${categoryQuestions.length} 道题 · 保留原题、答案与解析`,
      children,
    });
  }

  if (parts.length === 0) return emptyStateParagraphs();
  return renderParts(parts, ctx);
}

/** 封面题型标签：`选择题 · 计算题 · 解答题`（按统一顺序完整列出，不省略）。 */
function categoryCoverLabel(categories: QuestionCategory[]): string {
  return categories.map((category) => QUESTION_CATEGORY_LABEL[category]).join(' · ');
}

/* ------------------------------------------------------------------ */
/* 页眉页脚 / 两个分节                                                  */
/* ------------------------------------------------------------------ */

export function buildHeader(notebook: Partial<Notebook>): Header {
  const fullName = inlineText(notebook.name, 80) || 'ATLAS 笔记';
  // 页眉空间有限：超长标题截断并加省略号，避免和右侧日期挤在一起。
  const nameChars = Array.from(fullName);
  const name = nameChars.length > 38 ? `${nameChars.slice(0, 38).join('')}…` : fullName;
  const date = formatDate(notebook.createdAt ?? notebook.updatedAt);
  return new Header({
    children: [
      new Paragraph({
        tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_WIDTH }],
        spacing: { before: 0, after: 70 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: HAIRLINE, space: 8 } },
        children: [
          brandMarkPng(52, 23),
          new TextRun({ text: '  ', font: FONT_COVER_RUN }),
          new TextRun({ text: name, size: 16, color: GRAY, font: FONT_COVER_RUN }),
          new TextRun({ children: [new Tab()] }),
          new TextRun({ text: date, size: 16, color: GRAY, font: FONT_COVER_RUN }),
        ],
      }),
    ],
  });
}

export function buildFooter(accentText: string, subjectName: string): Footer {
  return new Footer({
    children: [
      new Paragraph({
        tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_WIDTH }],
        spacing: { before: 0, after: 0 },
        border: { top: { style: BorderStyle.SINGLE, size: 4, color: HAIRLINE, space: 8 } },
        children: [
          new TextRun({
            text: 'ATLAS',
            bold: true,
            color: accentText,
            size: 16,
            characterSpacing: 20,
            font: FONT_COVER_RUN,
          }),
          new TextRun({ text: ` · ${subjectName}`, size: 16, color: GRAY, font: FONT_COVER_RUN }),
          new TextRun({ children: [new Tab()] }),
          new TextRun({ text: '— ', size: 16, color: TERTIARY, font: FONT_COVER_RUN }),
          new TextRun({
            children: [PageNumber.CURRENT],
            bold: true,
            size: 16,
            color: INK_SOFT,
            font: FONT_COVER_RUN,
          }),
          new TextRun({ text: ' —', size: 16, color: TERTIARY, font: FONT_COVER_RUN }),
        ],
      }),
    ],
  });
}

export type PageProperties = NonNullable<NonNullable<ISectionOptions['properties']>['page']>;

export function pageOptions(withPageNumbers: boolean): PageProperties {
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

interface SectionVariant {
  mode: 'progressive' | 'classified';
  /** classified 模式使用：实际收入文档的题型与题目。 */
  classified?: ClassifiedPlan;
}

function buildSections(
  notebook: Partial<Notebook>,
  ctx: RenderContext,
  subjectName: string,
  reportPageLabel: string,
  variant: SectionVariant = { mode: 'progressive' },
): ISectionOptions[] {
  const stats = summarizeNotebook(notebook);
  const cover = buildCover(
    notebook,
    ctx.accent,
    subjectName,
    variant.classified ? { ...stats, questions: variant.classified.questions } : stats,
    reportPageLabel,
    variant.mode,
    variant.classified ? categoryCoverLabel(variant.classified.categories) : '',
  );
  const body = variant.classified
    ? buildClassifiedBody(notebook, ctx, variant.classified)
    : buildBody(notebook, ctx);

  return [
    {
      // 封面单独成节：页脚只放品牌宣言，不显示页码；下一页开始正文
      properties: { type: SectionType.NEXT_PAGE, page: pageOptions(false) },
      footers: { default: buildCoverFooter() },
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

/** 导出后的公式诊断日志：warn 级别记录，不阻断文档生成。 */
export function logMathDiagnostics(
  summary: ReturnType<typeof summarizeMathDiagnostics>,
  verification: ReturnType<typeof verifyDocxMath>,
  reportPath: string,
): void {
  if (summary.issues.length > 0) {
    console.warn(
      `[atlas] Word 公式转换异常：共 ${summary.formulas} 条公式，成功 ${summary.rendered} 条，降级 ${summary.degraded} 条，问题 ${summary.issues.length} 条（附录「公式转换异常」已写入文档末尾）`,
    );
    for (const issue of summary.issues.slice(0, 20)) {
      console.warn(`[atlas]   ${formatMathIssue(issue)}`);
    }
    if (summary.issues.length > 20) {
      console.warn(`[atlas]   ……其余 ${summary.issues.length - 20} 条见 ${reportPath}`);
    }
  }
  if (!verification.ok) {
    console.warn(`[atlas] DOCX 公式校验未通过：${verification.issues.join('；')}`);
  }
  console.warn(
    `[atlas] 公式校验：oMath=${verification.oMath}（独立段落 ${verification.display} / 行内 ${verification.inline}），` +
      `$ 残留=${verification.strayDelimiters}，LaTeX 残留=${verification.latexLeaks}，Unicode 残留=${verification.unicodeMath}；报告 ${reportPath}`,
  );
}

/**
 * 导出一本笔记为 Word 文档（v1.7：递进报告 / 题型分类报告）。
 *
 * - 默认 `mode='progressive'`：与 v1.6.3 行为一致（唯一视觉差异是封面页脚宣传语「無限進步」）；
 * - `mode='classified'`：使用 shared/question-type 的统一分类计划，每个选中且非空的题型一个章节，
 *   章节内复用 questionParagraphs（原题/答案/步骤/解析/知识点/公式/页码/题号/识别码全部保留）。
 *
 * @param notebook 完整的笔记数据
 * @param options.dataRoot 数据根目录（notebook 里的图片路径都相对于它）
 * @param options.outDir 输出目录（函数内会自动创建）
 * @param options.mode 文档模式，缺省 progressive（旧调用完全向后兼容）
 * @param options.categories classified 模式包含的题型（至少一种）
 * @param options.categoryOverrides 人工确认的题型覆盖（key = questionId）
 * @returns 绝对路径、文件名与字节数；重名时文件名自动追加 (2)、(3)…
 */
export async function exportNotebookWord(
  notebook: Notebook,
  options: {
    dataRoot: string;
    outDir: string;
    mode?: 'progressive' | 'classified';
    categories?: QuestionCategory[];
    categoryOverrides?: Record<string, QuestionCategory>;
  },
): Promise<ExportResult> {
  const source = (notebook ?? {}) as Partial<Notebook>;
  const dataRoot = path.resolve(options?.dataRoot || '.');
  const outDir = path.resolve(
    options?.outDir || path.join(dataRoot, '04-输出', 'Word'),
  );
  const questions = objectItems<QuestionItem>(source.questions);

  // classified 先做校验：categories 为空/无匹配题目时抛出中文错误，不生成空文档。
  const classified = options?.mode === 'classified'
    ? resolveClassifiedPlan(questions, options?.categories, options?.categoryOverrides)
    : null;
  const mode: 'progressive' | 'classified' = classified ? 'classified' : 'progressive';
  const variant: SectionVariant = classified
    ? { mode: 'classified', classified }
    : { mode: 'progressive' };

  const subject = subjectMeta(source.subject ?? 'other');
  const subjectName = inlineText(source.customSubject, 40) || subject.name;
  const listening =
    source.kind === 'english' && /听力|listening/i.test(`${source.name ?? ''} ${source.analysisNote ?? ''}`);
  // 统一品牌色：正文结构、封面和章节标识都使用 ATLAS 品牌蓝。
  // 仍然保留 normalizeHex 的输入清洗能力，供旧数据/自定义 accent 的兼容路径使用。
  const accent = BRAND_BLUE;
  const baseCtx = {
    dataRoot,
    accent,
    accentText: accentTextColor(accent),
    listening,
    sourceImages: objectItems<SourceImage>(source.sourceImages),
  };

  const displayName = inlineText(source.name, 80) || 'ATLAS 笔记';
  const isClassified = classified !== null;
  const documentTitle = isClassified
    ? `${displayName} · ATLAS 题型分类报告`
    : `${displayName} · ATLAS 学习笔记`;
  const documentDescription = isClassified
    ? '由 ATLAS 自动导出的题型分类报告'
    : '由 ATLAS 自动导出的学习笔记';
  // 第一遍：用 docx 排版估算真实的报告页数。封面上的 PAGES 必须是最终 Word 页数，
  // 不能再用来源照片页数；估算结果会写死进第二遍的封面，Word 打开即正确。
  let estimatedPageCount: number | undefined;
  const estimator = estimatePageNumbersWith({ guess: true, fonts: pageEstimationFonts() });
  const captureEstimator = ((body: unknown, context: unknown) => {
    const result = estimator(body as never, context as never);
    if (typeof result.pageCount === 'number' && result.pageCount > 0) {
      estimatedPageCount = result.pageCount;
    }
    return result;
  }) as never;
  const firstContext: RenderContext = { ...baseCtx, diagnostics: createDiagnosticsCollector() };
  const firstDocument = new Document({
    creator: 'ATLAS',
    title: documentTitle,
    subject: subjectName,
    description: documentDescription,
    pageNumbers: captureEstimator,
    styles: documentStyles(),
    sections: buildSections(source, firstContext, subjectName, '— 页', variant),
  });
  await Packer.toBuffer(firstDocument);

  const reportPageLabel = estimatedPageCount ? `${estimatedPageCount} 页` : '— 页';
  const diagnostics = createDiagnosticsCollector();
  const ctx: RenderContext = { ...baseCtx, diagnostics };
  const document = new Document({
    creator: 'ATLAS',
    title: documentTitle,
    subject: subjectName,
    description: documentDescription,
    styles: documentStyles(),
    sections: buildSections(source, ctx, subjectName, reportPageLabel, variant),
  });

  const buffer = await Packer.toBuffer(document);
  // 分类报告固定文件名「<笔记名>-题型分类报告.docx」；递进报告保持 v1.6.3 的「<笔记名>.docx」。
  const outputBase = isClassified
    ? sanitizeFileName(`${displayName}-题型分类报告`)
    : sanitizeFileName(source.name);
  const target = uniqueOutputPath(outDir, outputBase);
  fs.writeFileSync(target, buffer);

  // v1.4：导出后自动做 DOCX 公式校验，写 <docx>.math-check.json，返回 ExportResult.math
  const mathSummary = summarizeMathDiagnostics(diagnostics);
  const expected: MathExpectation = {
    formulas: mathSummary.formulas,
    rendered: mathSummary.rendered,
    degraded: mathSummary.degraded,
    issues: mathSummary.issues.length,
    expectAppendix: mathSummary.issues.length > 0,
  };
  const verification = verifyDocxMath(buffer, expected);
  const reportPath = `${target}.math-check.json`;
  try {
    fs.writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          schema: 1,
          generatedAt: new Date().toISOString(),
          file: target,
          math: mathSummary,
          expectation: expected,
          verification,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  } catch (error) {
    console.warn(`[atlas] 写入公式校验报告失败：${error instanceof Error ? error.message : String(error)}`);
  }
  logMathDiagnostics(mathSummary, verification, reportPath);

  // v1.7：mode / categories / questions / skippedUncategorized 必须如实填写。
  const progressiveCounts = classified ? null : countQuestionsByCategory(questions).counts;
  const categories: QuestionCategory[] = classified
    ? classified.categories
    : QUESTION_CATEGORIES.filter((category) => (progressiveCounts?.[category] ?? 0) > 0);

  return {
    path: target,
    filename: path.basename(target),
    bytes: fs.statSync(target).size,
    mode,
    categories,
    questions: classified ? classified.questions : questions.length,
    // 分类报告不收入未分类题目，但数量必须显式返回，界面据此提示、不得静默丢弃。
    skippedUncategorized: classified ? classified.skippedUncategorized : 0,
    math: {
      formulas: mathSummary.formulas,
      rendered: mathSummary.rendered,
      degraded: mathSummary.degraded,
      issues: mathSummary.issues.length,
      reportPath,
    },
    // v1.4 Track B/F：题目截图状态统计与恢复报告位置（与正文截图状态提示同源）
    screenshots: summarizeScreenshots(
      classified ? { ...source, questions: classified.plan.selectedQuestions } : source,
    ),
  };
}

/* 供测试/诊断使用（模块内部也用它判断图片是否可嵌入）。 */
export type { ImageSize };
