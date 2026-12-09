/**
 * ATLAS · DOCX 数学公式校验（纯 Node，不新增依赖）
 *
 * 直接在生成的 .docx 上做「事后校验」，确认 Math IR → math-render → Word 的
 * 链路没有静默降级：
 * - 用 `zlib.inflateRawSync` + ZIP 中央目录 / Local File Header 读取
 *   `word/document.xml`（以及 header / footer part，如果存在）；
 * - 统计 `<m:oMath>`、`<m:oMathPara>`、`<w:t>` 文本节点里的 `$` 残留、
 *   LaTeX 源码残留（`\frac` / `\sqrt` / `\lim` / `\int` …）、裸 `^` / `_{`、
 *   Unicode 公式残留（x²、√、∫、∑、≤、→ …）；
 * - 判定行内公式 / 独立公式：docx 9.16.2 不生成 `m:oMathPara`，独立公式的
 *   等价形态是「段落内只有 Math、没有任何可见文字」，校验按此口径统计；
 * - 与 Math IR 期望数量对齐（rendered / degraded / issues），任何不一致写入 issues。
 *
 * 注意：Word 文档末尾的「公式转换异常」附录里会原样列出失败公式的原始表达式
 * （可能含 `$` / `\frac`），它本来就是要给人看的诊断信息，因此附录段落的文本
 * 不计入 stray/latex/unicode 残留；附录是否存在单独通过 `appendixPresent` 报告。
 *
 * 本模块只用 node:zlib / node:fs，无第三方依赖，可被 CLI 与测试直接 import。
 */

import fs from 'node:fs';
import zlib from 'node:zlib';

/* ------------------------------------------------------------------ */
/* 类型                                                                 */
/* ------------------------------------------------------------------ */

/** 与 Math IR / ExportResult.math 对齐的期望值。 */
export interface MathExpectation {
  /** IR 统计的公式总数（= rendered + degraded）。 */
  formulas?: number;
  /** 成功渲染的原生公式数，应当等于 DOCX 里的 oMath 数。 */
  rendered?: number;
  /** 降级为可读文本的公式数（>0 时文档末尾必须有「公式转换异常」附录）。 */
  degraded?: number;
  /** MathIssue 数（>0 时应有附录）。 */
  issues?: number;
  /** 显式要求必须存在 / 不允许存在附录；不传时由 degraded/issues 推导。 */
  expectAppendix?: boolean;
  /**
   * 是否把正文 Unicode 公式符号（√ / ² / ∫ …）算作校验失败。
   * 默认 false：只作为 warning 记录（正文里的 √、平方符号可能是正常排版文字）；
   * 需要严格校验的 stem fixture 可显式传 true。
   */
  failOnUnicodeResidue?: boolean;
}

/** 校验结果。 */
export interface DocxMathVerification {
  ok: boolean;
  /** `<m:oMath>` 总数（Word 原生公式数）。 */
  oMath: number;
  /** `<m:oMathPara>` 数（docx 9.16.2 恒为 0；独立公式按独立段落判定）。 */
  oMathPara: number;
  /** 文档（含 header/footer）里的 `<w:t>` 文本节点总数。 */
  textNodes: number;
  /** 文本节点里未处理的 `$` / `\(` / `\[` 定界符残留数。 */
  strayDelimiters: number;
  /**
   * 文本节点里按「货币美元」识别、不计入 strayDelimiters 的 `$` 数量
   * （`$1.2`、`$ 3`、`\$5` 等；正文按原样保留）。
   */
  currencyDollars: number;
  /** 文本节点里 LaTeX 源码残留数（如 `\frac`、`\sqrt`）。 */
  latexLeaks: number;
  /** 文本节点里 Unicode 公式残留字符数（如 ²、√、∫）。 */
  unicodeMath: number;
  /** 行内公式数。 */
  inline: number;
  /** 独立公式数（独立段落内仅含 Math / 含 oMathPara）。 */
  display: number;
  /** 降级标记 “⚠” 的数量（应当 >= degraded）。 */
  degradedMarkers: number;
  /** 文档末尾是否存在「公式转换异常」附录。 */
  appendixPresent: boolean;
  /** 是否存在 Track D「公式转换异常」附录（expected.expectAppendix 对应用它判定）。 */
  mathAppendixPresent: boolean;
  /** 是否存在 Track B/F「题目与原图溯源」附录（其中的 question_id 等标识符不算正文残留）。 */
  traceAppendixPresent: boolean;
  /** 段落总数（document.xml）。 */
  paragraphs: number;
  /** word/media 图片文件数。 */
  media: number;
  /** 正文 `<w:drawing>`（嵌入图片引用）数。 */
  drawings: number;
  /** 校验发现的全部问题；空数组表示 ok。 */
  issues: string[];
  /** 非致命提示（不影响 ok），例如正文 Unicode 公式符号。 */
  warnings: string[];
  /** LaTeX 残留样例，便于报告定位。 */
  latexLeakSamples: string[];
  /** Unicode 残留样例。 */
  unicodeSamples: string[];
  /** 实际用于比对的期望值（便于写报告）。 */
  expected?: MathExpectation;
}

/* ------------------------------------------------------------------ */
/* ZIP 解析                                                             */
/* ------------------------------------------------------------------ */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/**
 * 读取 ZIP/DOCX 的中央目录，返回「文件名 → 解压后 Buffer」。
 * 只支持 store(0) / deflate(8)；遇到损坏数据抛错（由调用方转成校验失败）。
 */
export function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('不是有效的 DOCX/ZIP：文件太小');
  }
  let eocd = -1;
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 DOCX/ZIP：找不到 End of Central Directory');
  const total = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error(`ZIP 中央目录损坏（第 ${index} 项）`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error(`ZIP 本地文件头损坏：${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) {
      throw new Error(`ZIP 数据越界：${name}`);
    }
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new Error(`不支持的 ZIP 压缩方式 ${method}（${name}）`);
    if (uncompressedSize > 0 && data.length !== uncompressedSize) {
      throw new Error(`ZIP 解压大小不符：${name}（期望 ${uncompressedSize}，实际 ${data.length}）`);
    }
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 读取 DOCX 里所有 part 文本（默认 document + header/footer）。 */
export function readDocxParts(buffer: Buffer): Map<string, string> {
  const entries = readZipEntries(buffer);
  const parts = new Map<string, string>();
  for (const [name, data] of entries) {
    const isDocument = name === 'word/document.xml';
    const isHeaderFooter = /^word\/(?:header|footer)\d*\.xml$/.test(name);
    if (isDocument || isHeaderFooter) parts.set(name, data.toString('utf8'));
  }
  if (!parts.has('word/document.xml')) {
    throw new Error('DOCX 里没有 word/document.xml');
  }
  return parts;
}

/* ------------------------------------------------------------------ */
/* XML 文本提取                                                         */
/* ------------------------------------------------------------------ */

/** 解码 XML 实体（含数字实体）。 */
export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

interface ParagraphInfo {
  xml: string;
  text: string;
  mathCount: number;
  hasMathPara: boolean;
  /** 属于文档末尾附录（公式异常 / 题目溯源），不计入正文残留。 */
  appendix: boolean;
  mathAppendix: boolean;
  traceAppendix: boolean;
}

const PARAGRAPH_PATTERN = /<w:p(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/w:p>)/g;
const TEXT_NODE_PATTERN = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;

function textOfParagraph(paragraphXml: string): string {
  const chunks: string[] = [];
  const pattern = new RegExp(TEXT_NODE_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(paragraphXml)) !== null) chunks.push(decodeXmlEntities(match[1]));
  return chunks.join('');
}

function splitParagraphs(xml: string): ParagraphInfo[] {
  const paragraphs: ParagraphInfo[] = [];
  let inMathAppendix = false;
  let inTraceAppendix = false;
  const pattern = new RegExp(PARAGRAPH_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    const paragraphXml = match[0];
    const text = textOfParagraph(paragraphXml);
    const mathCount = countOccurrences(paragraphXml, /<m:oMath(?=[\s/>])/g);
    const hasMathPara = countOccurrences(paragraphXml, /<m:oMathPara(?=[\s/>])/g) > 0;
    // 文档末尾的附录整体不计入正文残留统计：
    // 「公式转换异常」（Track D）与「题目与原图溯源」（Track B/F，含 question_id 等标识符）。
    if (/公式转换异常/.test(text)) inMathAppendix = true;
    if (/题目与原图溯源/.test(text)) inTraceAppendix = true;
    paragraphs.push({
      xml: paragraphXml,
      text,
      mathCount,
      hasMathPara,
      appendix: inMathAppendix || inTraceAppendix,
      mathAppendix: inMathAppendix,
      traceAppendix: inTraceAppendix,
    });
  }
  return paragraphs;
}

function countOccurrences(source: string, pattern: RegExp): number {
  const matcher = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let count = 0;
  while (matcher.exec(source) !== null) count += 1;
  return count;
}

/* ------------------------------------------------------------------ */
/* 残留检测规则                                                         */
/* ------------------------------------------------------------------ */

/** 文本节点里 LaTeX 源码残留：\frac / \sqrt / \lim / \int 等命令。 */
const LATEX_COMMAND_LEAK = /\\[a-zA-Z]{2,}/g;

/**
 * 裸 `^` / `_{` 残留（只统计「基底 + 上/下标」的写法）。
 * 英文填空线 `______`、普通下划线不在这里计数。
 */
const BARE_SCRIPT_LEAK = /(?:[0-9A-Za-z)\]}])(?:\^\{|\^[0-9A-Za-z]|_\{|_[0-9A-Za-z])/g;

/** 英文标识符 token（`question_id`、`PENDING_REVIEW`）：下划线是命名的一部分。 */
const ENGLISH_IDENTIFIER_TOKEN = /\b[A-Za-z][A-Za-z0-9]*_[A-Za-z][A-Za-z0-9_]*\b/g;

/**
 * 统计裸上/下标残留；先把英文标识符（question_id / PENDING_REVIEW / image_id2…）
 * 里的下划线排除掉，避免溯源附录里的字段名被当成 LaTeX 下标。
 */
function countBareScriptLeaks(text: string): number {
  const masked = text.replace(ENGLISH_IDENTIFIER_TOKEN, ' ');
  return (masked.match(BARE_SCRIPT_LEAK) ?? []).length;
}

/**
 * 统计文本节点里的 `$` 残留：
 * - 货币美元（`$1.2`、`$ 3`、`\$5`）是正文，单独计数，不算数学定界符残留；
 * - 其余 `$`（数学定界符残留）计入 strayDelimiters。
 */
function countDollarResidue(text: string): { strayDollars: number; currencyDollars: number } {
  let strayDollars = 0;
  let currencyDollars = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '$') continue;
    // 转义的美元符号 `\$` 是正文
    if (index > 0 && text[index - 1] === '\\') {
      currencyDollars += 1;
      continue;
    }
    const rest = text.slice(index + 1);
    // 货币：$1.2 / $ 3 / $.5 / $,500（金额前允许空白）
    if (/^[.,]?\d/.test(rest) || /^\s+[.,]?\d/.test(rest)) {
      currencyDollars += 1;
      continue;
    }
    strayDollars += 1;
  }
  return { strayDollars, currencyDollars };
}

/**
 * Unicode 公式残留字符：上/下标数字、根号、积分、求和、无穷、比较符号、
 * 箭头、集合/希腊字母等。刻意排除 `°` / `′` / `″`（正文里的角度、英尺符号
 * 经常是正常文字，误报率高）。
 */
const UNICODE_MATH_RESIDUE =
  /[\u00b2\u00b3\u00b9\u2070\u2074-\u2079\u207f\u2071\u207a-\u207e\u2080-\u209c\u221a\u222b-\u2233\u2211\u220f\u2210\u221e\u2264\u2265\u2260\u2248\u2261\u223c\u2243\u226a\u226b\u221d\u00b1\u2213\u00d7\u00f7\u22c5\u2192\u2190\u2194\u21d2\u21d0\u21d4\u21a6\u2191\u2193\u2208\u2209\u2282\u2283\u2286\u2287\u222a\u2229\u2205\u2200\u2203\u2202\u2207\u2220\u25b3\u22a5\u2225\u2234\u2235\u2212\u03b1-\u03c9\u0393\u0394\u0398\u039b\u039e\u03a0\u03a3\u03a6\u03a8\u03a9]/g;

const DEGRADED_MARK = /⚠/g;

/* ------------------------------------------------------------------ */
/* 校验入口                                                             */
/* ------------------------------------------------------------------ */

function emptyResult(issues: string[]): DocxMathVerification {
  return {
    ok: false,
    oMath: 0,
    oMathPara: 0,
    textNodes: 0,
    strayDelimiters: 0,
    currencyDollars: 0,
    latexLeaks: 0,
    unicodeMath: 0,
    inline: 0,
    display: 0,
    degradedMarkers: 0,
    appendixPresent: false,
    mathAppendixPresent: false,
    traceAppendixPresent: false,
    paragraphs: 0,
    media: 0,
    drawings: 0,
    issues,
    warnings: [],
    latexLeakSamples: [],
    unicodeSamples: [],
  };
}

/**
 * 校验 DOCX 里的数学公式渲染结果。
 *
 * @param buffer 生成的 .docx 文件内容
 * @param expected 可选，与 Math IR / ExportResult.math 对齐的期望值
 */
export function verifyDocxMath(buffer: Buffer, expected?: MathExpectation): DocxMathVerification {
  let parts: Map<string, string>;
  let entries: Map<string, Buffer>;
  try {
    entries = readZipEntries(buffer);
    parts = readDocxParts(buffer);
  } catch (error) {
    return emptyResult([`无法解析 DOCX：${error instanceof Error ? error.message : String(error)}`]);
  }

  try {
    const documentXml = parts.get('word/document.xml') as string;
    const paragraphs = splitParagraphs(documentXml);
    const appendixPresent = paragraphs.some((paragraph) => paragraph.appendix);
    const mathAppendixPresent = paragraphs.some((paragraph) => paragraph.mathAppendix);
    const traceAppendixPresent = paragraphs.some((paragraph) => paragraph.traceAppendix);

    const issues: string[] = [];
    let oMath = 0;
    let oMathPara = 0;
    let inline = 0;
    let display = 0;
    let textNodes = 0;
    let strayDelimiters = 0;
    let currencyDollars = 0;
    let latexLeaks = 0;
    let unicodeMath = 0;
    let degradedMarkers = 0;
    const latexLeakSamples: string[] = [];
    const unicodeSamples: string[] = [];
    const warnings: string[] = [];

    const scanText = (text: string): void => {
      const stripped = text.trim();
      if (!stripped) return;
      const dollars = countDollarResidue(text);
      strayDelimiters += dollars.strayDollars + (text.match(/\\[()[\]]/g) ?? []).length;
      currencyDollars += dollars.currencyDollars;
      const latexMatches = text.match(LATEX_COMMAND_LEAK) ?? [];
      const bareScriptCount = countBareScriptLeaks(text);
      latexLeaks += latexMatches.length + bareScriptCount;
      if ((latexMatches.length > 0 || bareScriptCount > 0) && latexLeakSamples.length < 12) {
        latexLeakSamples.push(clipSample(text));
      }
      const unicodeMatches = text.match(UNICODE_MATH_RESIDUE) ?? [];
      unicodeMath += unicodeMatches.length;
      if (unicodeMatches.length > 0 && unicodeSamples.length < 12) {
        unicodeSamples.push(clipSample(text));
      }
      degradedMarkers += (text.match(DEGRADED_MARK) ?? []).length;
    };

    // word/document.xml：统计公式、段落、文字残留
    for (const paragraph of paragraphs) {
      oMath += paragraph.mathCount;
      oMathPara += paragraph.hasMathPara ? 1 : 0;
      if (paragraph.mathCount > 0) {
        if (paragraph.hasMathPara || paragraph.text.trim() === '') display += paragraph.mathCount;
        else inline += paragraph.mathCount;
      }
      const textMatches = paragraph.xml.match(new RegExp(TEXT_NODE_PATTERN.source, 'g')) ?? [];
      textNodes += textMatches.length;
      if (!paragraph.appendix) scanText(paragraph.text);
    }

    // header / footer：只查残留，不计公式数
    for (const [name, xml] of parts) {
      if (name === 'word/document.xml') continue;
      const headerParagraphs = splitParagraphs(xml);
      for (const paragraph of headerParagraphs) {
        const textMatches = paragraph.xml.match(new RegExp(TEXT_NODE_PATTERN.source, 'g')) ?? [];
        textNodes += textMatches.length;
        scanText(paragraph.text);
      }
    }

    // 结构自检
    if (oMath !== inline + display) {
      issues.push(`oMath 数 (${oMath}) 与行内/独立公式之和 (${inline}+${display}) 不一致`);
    }
    if (strayDelimiters > 0) issues.push(`文本节点里残留 ${strayDelimiters} 个未处理的数学定界符（$ / \\( / \\[）`);
    if (latexLeaks > 0) issues.push(`文本节点里残留 ${latexLeaks} 处 LaTeX 源码（如 \\frac / \\sqrt / 裸 ^_）`);
    // Unicode 公式符号（√ / ² / ³ / ∫…）：正文里可能只是普通排版文字，
    // 默认作为 warning 记录、不导致 ok=false；严格校验需显式传 failOnUnicodeResidue: true。
    if (unicodeMath > 0) {
      const message = `文本节点里有 ${unicodeMath} 个 Unicode 数学符号（如 √ / ² / ∫），默认仅提示；严格校验请传 failOnUnicodeResidue: true`;
      if (expected?.failOnUnicodeResidue === true) issues.push(message);
      else warnings.push(message);
    }
    // 期望值对齐
    if (expected) {
      if (typeof expected.rendered === 'number' && oMath !== expected.rendered) {
        issues.push(`原生公式数不一致：DOCX oMath=${oMath}，IR rendered=${expected.rendered}`);
      }
      if (typeof expected.formulas === 'number' && typeof expected.rendered === 'number' && typeof expected.degraded === 'number') {
        if (expected.formulas !== expected.rendered + expected.degraded) {
          issues.push(
            `IR 计数不自洽：formulas=${expected.formulas} ≠ rendered+degraded=${expected.rendered + expected.degraded}`,
          );
        }
      }
      // 文档本来就没有公式（英语/管理学等）不是错误：formulas=0 且 oMath=0 直接通过；
      // 只有「期望没有公式却出现 oMath」才提示。
      if (typeof expected.formulas === 'number' && expected.formulas === 0 && oMath > 0) {
        issues.push(`IR 期望无公式（formulas=0），但 DOCX 里出现 ${oMath} 个原生公式`);
      }
      const wantsAppendix =
        expected.expectAppendix === true ||
        (typeof expected.degraded === 'number' && expected.degraded > 0) ||
        (typeof expected.issues === 'number' && expected.issues > 0);
      if (wantsAppendix && !mathAppendixPresent) {
        issues.push('期望存在「公式转换异常」附录，但 DOCX 里没有找到（可能存在静默降级）');
      }
      if (expected.expectAppendix === false && mathAppendixPresent) {
        issues.push('期望没有公式附录，但 DOCX 里存在「公式转换异常」附录');
      }
      if (typeof expected.degraded === 'number' && expected.degraded > 0 && degradedMarkers < expected.degraded) {
        issues.push(`降级标记不足：文档里 ⚠ 标记 ${degradedMarkers} 个，期望至少 ${expected.degraded} 个`);
      }
    }

    const media = [...entries.keys()].filter((name) => name.startsWith('word/media/')).length;
    const drawings = countOccurrences(documentXml, /<w:drawing(?=[\s/>])/g);

    return {
      ok: issues.length === 0,
      oMath,
      oMathPara,
      textNodes,
      strayDelimiters,
      currencyDollars,
      latexLeaks,
      unicodeMath,
      inline,
      display,
      degradedMarkers,
      appendixPresent,
      mathAppendixPresent,
      traceAppendixPresent,
      paragraphs: paragraphs.length,
      media,
      drawings,
      issues,
      warnings,
      latexLeakSamples,
      unicodeSamples,
      ...(expected ? { expected } : {}),
    };
  } catch (error) {
    return emptyResult([`校验过程异常：${error instanceof Error ? error.message : String(error)}`]);
  }
}

/** 读取文件并校验（CLI / 测试便捷入口）。 */
export function verifyDocxFile(filePath: string, expected?: MathExpectation): DocxMathVerification {
  try {
    const buffer = fs.readFileSync(filePath);
    return verifyDocxMath(buffer, expected);
  } catch (error) {
    return emptyResult([`无法读取 DOCX 文件 ${filePath}：${error instanceof Error ? error.message : String(error)}`]);
  }
}

function clipSample(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}
