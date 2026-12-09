/**
 * ATLAS v1.4 · Track C · 题号解析（纯函数，主进程 / 渲染层 / 测试共用）
 *
 * 目标：不要只按字符串相等判断题号。教材/试卷里的题号写法非常杂：
 *   - 大题号：`1.`、`1.13`、`1-1`、`第 7 题`、`7`；
 *   - 小题号：`(1)`、`（1）`、`①`、`a)`、`A.`、`(i)`、`i.`、`1.13(1)`、`1.13（1）`；
 *   - 全角/半角混用：`１．１３（１）`。
 *
 * 本模块只做“文本 → 结构”的解析，不做层级/几何判断（那属于 shared/hierarchy.ts）。
 */

/** 题号书写风格。 */
export type QuestionNumberStyle =
  | 'main' // 1. / 1.13 / 7
  | 'main-dash' // 1-1 / 2-3
  | 'paren-digit' // (1) / （1） / 1.13(1)
  | 'circled-digit' // ① ② ③
  | 'letter' // a) / a. / A、
  | 'paren-letter' // (a) / （a）
  | 'roman' // i. / ii) / III、
  | 'paren-roman' // (i) / （iv）
  | 'unknown';

/** 解析结果。`main`/`subpart` 为规范化后的纯值（见 normalizeQuestionNumber）。 */
export interface ParsedQuestionNumber {
  /** 大题号，如 "1.13" / "7" / "1-1"；纯小题号时为 null。 */
  main: string | null;
  /** 小题号，如 "1" / "a" / "i"；大题号时为 null。数字/字母/罗马数字均已小写规范化。 */
  subpart: string | null;
  /** 0 = 大题号；1 = 常见小题（(1)、①、a)）；2 = 嵌套小题（(i)、i.）。 */
  levelHint: number;
  /** 用于比较/展示的规范形式："1.13" / "1.13(1)" / "(1)" / "(a)" / "(i)"。 */
  normalized: string;
  /** 原始输入（trim 后），无法解析时为 null。 */
  label: string | null;
  style: QuestionNumberStyle;
}

/** 没有解析出任何题号时的占位结果。 */
export function emptyQuestionNumber(label: string | null = null): ParsedQuestionNumber {
  return {
    main: null,
    subpart: null,
    levelHint: 0,
    normalized: '',
    label,
    style: 'unknown',
  };
}

const ROMAN_RE = /^(?:i{1,3}|iv|vi{0,3}|ix|x{1,3})$/i;
const CIRCLED_RE = /^[\u2460-\u2473]$/; // ①..⑳
const PAREN_DIGIT_CHAR_RE = /^[\u2474-\u2487]$/; // ⑴..⒇

const toHalfWidthMap: Record<string, string> = {
  '（': '(',
  '）': ')',
  '【': '[',
  '】': ']',
  '．': '.',
  '。': '.',
  '、': '.',
  '：': ':',
  '－': '-',
  '—': '-',
  '–': '-',
  '～': '~',
  '\u3000': ' ',
  '\u00a0': ' ',
};

/** 全角转半角（只处理题号相关字符，避免误伤中文正文）。 */
export function toHalfWidth(input: string): string {
  let output = '';
  for (const char of input) {
    const mapped = toHalfWidthMap[char];
    if (mapped !== undefined) {
      output += mapped;
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    // 全角 ASCII：数字 ０-９、字母 Ａ-Ｚ ａ-ｚ
    if (code >= 0xff10 && code <= 0xff19) {
      output += String.fromCharCode(code - 0xfee0);
      continue;
    }
    if ((code >= 0xff21 && code <= 0xff3a) || (code >= 0xff41 && code <= 0xff5a)) {
      output += String.fromCharCode(code - 0xfee0);
      continue;
    }
    output += char;
  }
  return output;
}

/** 圈号 / 带括号单字符数字 → 数值。 */
export function circledNumber(char: string | null | undefined): number | null {
  if (!char) return null;
  const code = char.codePointAt(0) ?? 0;
  if (code >= 0x2460 && code <= 0x2473) return code - 0x2460 + 1; // ①..⑳
  if (code >= 0x2474 && code <= 0x2487) return code - 0x2474 + 1; // ⑴..⒇
  if (code >= 0x2488 && code <= 0x249b) return code - 0x2488 + 1; // 1. .. 20.
  return null;
}

/** 数字段规范化：去前导 0、"001" → "1"。 */
function normalizeSegment(segment: string): string {
  if (!/^\d+$/.test(segment)) return segment;
  return String(Number(segment));
}

/** 大题号规范化：1.13.0 → 1.13.0 的各段去前导零；结尾点去掉。 */
function normalizeMain(raw: string): string {
  return raw
    .replace(/[.]+$/g, '')
    .replace(/\s+/g, '')
    .split(/([.-])/)
    .map((part) => (/^\d+$/.test(part) ? normalizeSegment(part) : part))
    .join('');
}

function classifySubpart(raw: string): { value: string; level: number; style: QuestionNumberStyle } {
  const text = toHalfWidth(raw).trim();
  if (/^\d{1,2}$/.test(text)) {
    return { value: normalizeSegment(text), level: 1, style: 'paren-digit' };
  }
  if (ROMAN_RE.test(text)) {
    return { value: text.toLowerCase(), level: 2, style: 'roman' };
  }
  if (/^[a-zA-Z]$/.test(text)) {
    return { value: text.toLowerCase(), level: 1, style: 'letter' };
  }
  // 圈号
  const circled = circledNumber(text);
  if (circled) {
    return { value: String(circled), level: 1, style: 'circled-digit' };
  }
  return { value: text.toLowerCase(), level: 1, style: 'unknown' };
}

function buildResult(
  label: string,
  main: string | null,
  subRaw: string | null,
  style: QuestionNumberStyle,
  explicitLevel?: number,
): ParsedQuestionNumber {
  if (subRaw == null) {
    return {
      main,
      subpart: null,
      levelHint: 0,
      normalized: main ?? '',
      label,
      style: main ? style : 'unknown',
    };
  }
  const sub = classifySubpart(subRaw);
  const level = explicitLevel ?? (style === 'circled-digit' ? 1 : sub.level);
  const finalSub = sub.value;
  const normalized = main ? `${main}(${finalSub})` : `(${finalSub})`;
  return {
    main,
    subpart: finalSub,
    levelHint: level,
    normalized,
    label,
    style: style === 'unknown' && sub.style !== 'unknown' ? sub.style : style,
  };
}

/**
 * 解析任意题号字符串。
 *
 * 示例：
 *   "1."        → { main:"1",   subpart:null, levelHint:0, normalized:"1" }
 *   "1.13"      → { main:"1.13",subpart:null, levelHint:0, normalized:"1.13" }
 *   "1.13(1)"   → { main:"1.13",subpart:"1",  levelHint:1, normalized:"1.13(1)" }
 *   "1.13（1）" → 同上
 *   "（1）"     → { main:null,  subpart:"1",  levelHint:1, normalized:"(1)" }
 *   "①"        → { main:null,  subpart:"1",  levelHint:1, normalized:"(1)" }
 *   "a)"        → { main:null,  subpart:"1"?  → "a", levelHint:1, normalized:"(a)" }
 *   "i."        → { main:null,  subpart:"i",  levelHint:2, normalized:"(i)" }
 *   "A."        → { main:null,  subpart:"a",  levelHint:1, normalized:"(a)" }
 *   "(i)"       → { main:null,  subpart:"i",  levelHint:2, normalized:"(i)" }
 *   "1-1"       → { main:"1-1", subpart:null, levelHint:0, normalized:"1-1" }
 */
export function parseQuestionNumber(input: unknown): ParsedQuestionNumber {
  const raw =
    typeof input === 'string'
      ? input.trim()
      : typeof input === 'number' && Number.isFinite(input)
        ? String(input)
        : '';
  if (!raw) return emptyQuestionNumber(null);
  const label = raw;
  let text = toHalfWidth(raw).replace(/\s+/g, ' ').trim();
  if (!text) return emptyQuestionNumber(label);

  // 去掉不影响题号语义的前缀/后缀（"题号："、"第"、"Q" 等）。
  text = text.replace(/^(?:题号|题目|题|编号)\s*[:：.]?\s*/, '');
  // "第 7 题" / "第7题"
  const di = text.match(/^第\s*(\d{1,4}(?:[.\-]\d{1,3})*)\s*题?/);
  if (di) {
    const main = normalizeMain(di[1]);
    if (main) return buildResult(label, main, null, main.includes('-') ? 'main-dash' : 'main');
  }
  // "Q7" / "Question 7:" / "Q1.13(1)"
  const qPrefix = text.match(/^(?:q|question)\s*[:：.]?\s*(\d{1,4}(?:[.\-]\d{1,3})*)(?:\s*[（(]\s*([0-9]{1,2}|[a-zA-Z]{1,3}|[ivxIVX]{1,6})\s*[）)])?/i);
  if (qPrefix) {
    const main = normalizeMain(qPrefix[1]);
    if (main) {
      if (qPrefix[2]) {
        const style = /^\d/.test(qPrefix[2]) ? 'paren-digit' : 'paren-letter';
        return buildResult(label, main, qPrefix[2], style);
      }
      return buildResult(label, main, null, main.includes('-') ? 'main-dash' : 'main');
    }
  }

  // A. 复合：大题号 + 括号子号（1.13(1) / 1.13（1） / 12(2) / 1-1(3)）
  const combined = text.match(
    /^(\d{1,4}(?:[.\-]\d{1,3})*)\s*[（(]\s*([0-9]{1,3}|[a-zA-Z]{1,4}|[ivxIVX]{1,6})\s*[）)]/,
  );
  if (combined) {
    const main = normalizeMain(combined[1]);
    const subRaw = combined[2];
    const style: QuestionNumberStyle = /^\d/.test(subRaw)
      ? 'paren-digit'
      : ROMAN_RE.test(subRaw)
        ? 'paren-roman'
        : 'paren-letter';
    if (main) return buildResult(label, main, subRaw, style);
  }

  // B. 三段式题号 1.13.1 / 8.2.1：最后一段视为小题号。
  const three = text.match(/^(\d{1,4}[.\-]\d{1,3})[.\-](\d{1,3})(?:\s|$|[^\d])/);
  if (three) {
    const main = normalizeMain(three[1]);
    if (main) return buildResult(label, main, three[2], 'paren-digit');
  }

  // C. 纯括号数字子号：(1) / （1）
  const parenDigit = text.match(/^[（(]\s*(\d{1,3})\s*[）)]/);
  if (parenDigit) return buildResult(label, null, parenDigit[1], 'paren-digit');

  // D. 圈号子号：① / ②
  const circledMatch = text.match(/^([\u2460-\u2473\u2474-\u2487])/);
  if (circledMatch) {
    const value = circledNumber(circledMatch[1]);
    if (value) return buildResult(label, null, String(value), 'circled-digit', 1);
  }

  // E. 括号罗马数字子号：(i) / （iv）
  const parenRoman = text.match(/^[（(]\s*([ivxIVX]{1,6})\s*[）)]/);
  if (parenRoman) {
    const sub = classifySubpart(parenRoman[1]);
    return {
      main: null,
      subpart: sub.value,
      levelHint: 2,
      normalized: `(${sub.value})`,
      label,
      style: 'paren-roman',
    };
  }

  // F. 括号字母子号：(a) / （A）
  const parenLetter = text.match(/^[（(]\s*([a-zA-Z])\s*[）)]/);
  if (parenLetter) {
    const sub = classifySubpart(parenLetter[1]);
    return {
      main: null,
      subpart: sub.value,
      levelHint: 1,
      normalized: `(${sub.value})`,
      label,
      style: 'paren-letter',
    };
  }

  // G. 罗马数字子号：i. / ii) / III、
  // 必须先于字母判断，否则 "i." 会被当成字母 a-z。
  const roman = text.match(/^([ivxIVX]{1,6})\s*[)）.、:：]/);
  if (roman && ROMAN_RE.test(roman[1])) {
    return buildResult(label, null, roman[1], 'roman');
  }

  // H. 字母子号：a) / a. / A、 / b：
  const letter = text.match(/^([a-zA-Z])\s*[)）.、:：]/);
  if (letter) return buildResult(label, null, letter[1], 'letter');

  // I. 大题号：1. / 1.13 / 1-1 / 7
  const mainOnly = text.match(/^(\d{1,4}(?:[.\-]\d{1,3})*)\s*[.)、:：]?\s*$/);
  if (mainOnly) {
    const main = normalizeMain(mainOnly[1]);
    if (main) return buildResult(label, main, null, main.includes('-') ? 'main-dash' : 'main');
  }

  // J. 兜底：任意位置的第一段题号（"Conversation 1 · 1"、"1.13 题"）。
  const any = text.match(/\d{1,4}(?:[.\-]\d{1,3})*/);
  if (any) {
    const main = normalizeMain(any[0]);
    if (main) return buildResult(label, main, null, main.includes('-') ? 'main-dash' : 'main');
  }

  return emptyQuestionNumber(label);
}

/** 取规范化的完整题号字符串（无法解析返回 ''）。 */
export function normalizeQuestionNumber(input: unknown): string {
  return parseQuestionNumber(input).normalized;
}

/** 取大题号（没有则 null）。 */
export function mainNumberOf(input: unknown): string | null {
  return parseQuestionNumber(input).main;
}

/** 取小题号（没有则 null）。 */
export function subNumberOf(input: unknown): string | null {
  return parseQuestionNumber(input).subpart;
}

/** 取层级提示（0 = 大题，1 = 小题，2 = 嵌套小题）。 */
export function questionLevelHint(input: unknown): number {
  return parseQuestionNumber(input).levelHint;
}

/** 只解析小题标签本身："（1）" → "1"；"①" → "1"；"a)" → "a"；"i." → "i"。 */
export function normalizeSubpartLabel(input: unknown): string | null {
  const parsed = parseQuestionNumber(input);
  if (parsed.subpart) return parsed.subpart;
  // 模型常单独给 "1"/"2"/"a"/"ii" 这种小题编号，parseQuestionNumber 会把它当成大题号；
  // 在“小题标签”语境下按小题 token 处理。
  const text = typeof input === 'string' ? input.trim() : '';
  if (/^\d{1,3}$/.test(text)) return normalizeSegment(text);
  if (/^[a-zA-Z]$/.test(text)) return text.toLowerCase();
  if (ROMAN_RE.test(text)) return text.toLowerCase();
  return null;
}

/** 组合出题号字符串。默认紧凑形式 "1.13(1)"；space=true 时 "1.13 (1)"。 */
export function formatQuestionNumber(
  main: string | null | undefined,
  subpart: string | null | undefined,
  options: { space?: boolean } = {},
): string {
  const mainValue = main == null ? '' : String(main).trim();
  const subValue = subpart == null ? '' : String(subpart).trim();
  if (mainValue && subValue) return `${mainValue}${options.space ? ' ' : ''}(${subValue})`;
  if (mainValue) return mainValue;
  if (subValue) return `(${subValue})`;
  return '';
}

/** 两个题号是否表示同一道题（主号 + 小题号都相同）。 */
export function questionNumbersMatch(a: unknown, b: unknown): boolean {
  const left = parseQuestionNumber(a);
  const right = parseQuestionNumber(b);
  if (!left.normalized || !right.normalized) return false;
  return left.main === right.main && left.subpart === right.subpart;
}

/** 两个题号是否属于同一道大题（主号相同且存在）。 */
export function isSameMainQuestion(a: unknown, b: unknown): boolean {
  const left = parseQuestionNumber(a);
  const right = parseQuestionNumber(b);
  if (!left.main || !right.main) return false;
  return left.main === right.main;
}

/** 两个题号的主号是否相同（其中一个 main 为 null 时按存在方比较，返回 false）。 */
export function sameMainNumber(a: unknown, b: unknown): boolean {
  return isSameMainQuestion(a, b);
}

export interface SubpartLabelHit {
  /** 规范化后的小题号："1" / "a" / "i"。 */
  subpart: string;
  /** 命中的原始文本："(1)" / "（1）" / "①"。 */
  raw: string;
  style: QuestionNumberStyle;
  /** 在正文中的字符下标。 */
  index: number;
}

export interface SubpartLabelOptions {
  /** 是否把 a) b) / (a) 也当作小题标签（默认 false：题干里 "A." 常是选项）。 */
  includeLetters?: boolean;
  /** 是否把 i. / (i) 也当作小题标签（默认 false）。 */
  includeRoman?: boolean;
  /** 最多返回个数，默认 20。 */
  limit?: number;
}

/**
 * 从题干文本中按出现顺序提取小题标签，并按小题号去重。
 *
 * 默认只识别数字括号（(1) （1））与圈号（①②），因为题干里 "A." 往往是选项、
 * "i." 往往是英文正文；需要时用 options 打开字母/罗马数字识别。
 */
export function subpartLabelsDetailed(
  text: unknown,
  options: SubpartLabelOptions = {},
): SubpartLabelHit[] {
  if (typeof text !== 'string' || !text) return [];
  const source = toHalfWidth(text);
  const hits: SubpartLabelHit[] = [];
  const seen = new Set<string>();
  const limit = Math.max(1, Math.min(60, options.limit ?? 20));

  const push = (subpart: string, raw: string, style: QuestionNumberStyle, index: number) => {
    if (seen.has(subpart)) return;
    seen.add(subpart);
    hits.push({ subpart, raw, style, index });
  };

  // 一次性扫描，保证顺序正确。先收集所有候选，再按 index 排序。
  const candidates: SubpartLabelHit[] = [];
  const parenDigitRe = /[（(]\s*(\d{1,3})\s*[）)]/g;
  for (const match of source.matchAll(parenDigitRe)) {
    candidates.push({
      subpart: normalizeSegment(match[1]),
      raw: match[0],
      style: 'paren-digit',
      index: match.index ?? 0,
    });
  }
  const circledRe = /[\u2460-\u2473\u2474-\u2487]/g;
  for (const match of source.matchAll(circledRe)) {
    const value = circledNumber(match[0]);
    if (!value) continue;
    candidates.push({
      subpart: String(value),
      raw: match[0],
      style: 'circled-digit',
      index: match.index ?? 0,
    });
  }
  if (options.includeLetters) {
    const letterRe = /(?:^|[\s；;。，,、：:])[（(]?\s*([a-zA-Z])\s*[）)]/g;
    for (const match of source.matchAll(letterRe)) {
      candidates.push({
        subpart: match[1].toLowerCase(),
        raw: match[0].trim(),
        style: 'letter',
        index: match.index ?? 0,
      });
    }
    const bareLetterRe = /(?:^|[\s；;。，,、：:\n])([a-zA-Z])[)）.、]/g;
    for (const match of source.matchAll(bareLetterRe)) {
      candidates.push({
        subpart: match[1].toLowerCase(),
        raw: match[0].trim(),
        style: 'letter',
        index: match.index ?? 0,
      });
    }
  }
  if (options.includeRoman) {
    const romanRe = /[（(]\s*([ivxIVX]{1,6})\s*[）)]/g;
    for (const match of source.matchAll(romanRe)) {
      if (!ROMAN_RE.test(match[1])) continue;
      candidates.push({
        subpart: match[1].toLowerCase(),
        raw: match[0],
        style: 'paren-roman',
        index: match.index ?? 0,
      });
    }
  }

  candidates.sort((left, right) => left.index - right.index);
  for (const candidate of candidates) {
    if (hits.length >= limit) break;
    push(candidate.subpart, candidate.raw, candidate.style, candidate.index);
  }
  return hits;
}

/** 从题干文本中按出现顺序提取小题号并去重："1.13 ... (1) (2) (3)" → ["1","2","3"]。 */
export function subpartLabels(text: unknown, options: SubpartLabelOptions = {}): string[] {
  return subpartLabelsDetailed(text, options).map((hit) => hit.subpart);
}

/** 判断字符串是否像“一个题号标签”（而不是普通正文）。 */
export function looksLikeQuestionNumber(input: unknown): boolean {
  const parsed = parseQuestionNumber(input);
  return Boolean(parsed.normalized) && parsed.label !== null;
}
