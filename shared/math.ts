/**
 * ATLAS · 数学公式转换（主进程与渲染进程共用）
 *
 * 目标：把模型/历史数据里「打字出来的数学」变成 LaTeX，再交给 Word（docx
 * latexToMath，OMML）或 KaTeX 渲染成原生公式。
 *
 * 本模块必须是纯函数模块：不依赖 Node / DOM / Electron，也不要在运行时做
 * 任何 I/O，这样 electron 主进程的 esbuild 与渲染层的 vite 都能直接引用。
 *
 * 对外 API：
 * - normalizeMathSymbols(text)：Unicode 数学符号 → LaTeX（² → ^{2}、√x → \sqrt{x} …）
 * - plainMathToLatex(expr)：一段纯文本数学 → LaTeX；不像公式 / 无法转换时返回 null
 * - wrapBareMath(text)：把一段中英混排文字里「裸露的公式」包成 $...$
 * - looksLikeMathChunk(text)：判断一段文字是否像公式（测试与外部复用）
 * - stripMathDelimiters(text)：去掉 $...$ / $$...$$ / \(...\) / \[...\] 外壳
 * - hasMathMarkers(text)：是否含有数学标记（测试用）
 *
 * 设计原则（conservative）：宁可漏转，不要误伤。英文句子、日期、版本号、
 * 页码编号、普通中文都不能被当成公式。
 */

/* ------------------------------------------------------------------ */
/* 基础正则与常量                                                       */
/* ------------------------------------------------------------------ */

/** CJK 汉字（含兼容区）。 */
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 中文与中文标点、全角字符：wrapBareMath 在这里切开普通文字。 */
const CJK_BOUNDARY = /[\u3000-\u303f\uff00-\uffef\u2010-\u2027\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 明显的数学符号（不含 ASCII 的 + - = 等，那些要结合上下文判断）。 */
const MATH_GLYPH = new RegExp(
  '[²³⁴⁵⁶⁷⁸⁹⁰¹ⁿⁱˣʸᵃᵇᶜᵈᵉᶠᵍʰʲᵏˡᵐᵒᵖʳˢᵗᵘᵛʷᶻ' +
    '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑᵢⱼₒₚₜₓₙ' +
    '√∫∬∭∮∑∏∐∞≤≥≠≈≡≅∼≃≪≫∝±∓×÷·⋅→←↔⇒⇐⇔↦∈∉⊂⊃⊆⊇∪∩∅∀∃∂∇' +
    '∠△⊥∥∴∵°′″−∨∧¬]',
);

/** 上标字符 → 普通字符。 */
const SUPERSCRIPT_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
  '⁺': '+',
  '⁻': '-',
  '⁼': '=',
  '⁽': '(',
  '⁾': ')',
  'ⁿ': 'n',
  'ⁱ': 'i',
  'ᵃ': 'a',
  'ᵇ': 'b',
  'ᶜ': 'c',
  'ᵈ': 'd',
  'ᵉ': 'e',
  'ᶠ': 'f',
  'ᵍ': 'g',
  'ʰ': 'h',
  'ʲ': 'j',
  'ᵏ': 'k',
  'ˡ': 'l',
  'ᵐ': 'm',
  'ᵒ': 'o',
  'ᵖ': 'p',
  'ʳ': 'r',
  'ˢ': 's',
  'ᵗ': 't',
  'ᵘ': 'u',
  'ᵛ': 'v',
  'ʷ': 'w',
  'ˣ': 'x',
  'ʸ': 'y',
  'ᶻ': 'z',
};

/** 下标字符 → 普通字符。 */
const SUBSCRIPT_MAP: Record<string, string> = {
  '₀': '0',
  '₁': '1',
  '₂': '2',
  '₃': '3',
  '₄': '4',
  '₅': '5',
  '₆': '6',
  '₇': '7',
  '₈': '8',
  '₉': '9',
  '₊': '+',
  '₋': '-',
  '₌': '=',
  '₍': '(',
  '₎': ')',
  'ₐ': 'a',
  'ₑ': 'e',
  'ₕ': 'h',
  'ᵢ': 'i',
  'ⱼ': 'j',
  'ₖ': 'k',
  'ₗ': 'l',
  'ₘ': 'm',
  'ₙ': 'n',
  'ₒ': 'o',
  'ₚ': 'p',
  'ᵣ': 'r',
  'ₛ': 's',
  'ₜ': 't',
  'ᵤ': 'u',
  'ᵥ': 'v',
  'ₓ': 'x',
};

/** Unicode 数学符号 → LaTeX 片段（° 与 √ 单独处理）。 */
const SYMBOL_MAP: Record<string, string> = {
  '∞': '\\infty',
  '∫': '\\int',
  '∬': '\\iint',
  '∭': '\\iiint',
  '∮': '\\oint',
  '∑': '\\sum',
  '∏': '\\prod',
  '∐': '\\coprod',
  '≤': '\\le',
  '≥': '\\ge',
  '≠': '\\ne',
  '≈': '\\approx',
  '≡': '\\equiv',
  '≅': '\\cong',
  '∼': '\\sim',
  '≃': '\\simeq',
  '≪': '\\ll',
  '≫': '\\gg',
  '∝': '\\propto',
  '±': '\\pm',
  '∓': '\\mp',
  '×': '\\times',
  '÷': '\\div',
  '·': '\\cdot',
  '⋅': '\\cdot',
  '∙': '\\cdot',
  '−': '-',
  '→': '\\to',
  '←': '\\leftarrow',
  '↔': '\\leftrightarrow',
  '⇒': '\\Rightarrow',
  '⇐': '\\Leftarrow',
  '⇔': '\\Leftrightarrow',
  '↦': '\\mapsto',
  '↑': '\\uparrow',
  '↓': '\\downarrow',
  '∈': '\\in',
  '∉': '\\notin',
  '⊂': '\\subset',
  '⊃': '\\supset',
  '⊆': '\\subseteq',
  '⊇': '\\supseteq',
  '∪': '\\cup',
  '∩': '\\cap',
  '∅': '\\varnothing',
  '∀': '\\forall',
  '∃': '\\exists',
  '∂': '\\partial',
  '∇': '\\nabla',
  '∴': '\\therefore',
  '∵': '\\because',
  '∠': '\\angle',
  '△': '\\triangle',
  '⊥': '\\perp',
  '∥': '\\parallel',
  '∣': '\\mid',
  '∨': '\\vee',
  '∧': '\\wedge',
  '¬': '\\neg',
  '′': "'",
  '″': "''",
  '‴': "'''",
  '°': '^{\\circ}',
  'α': '\\alpha',
  'β': '\\beta',
  'γ': '\\gamma',
  'δ': '\\delta',
  'ε': '\\varepsilon',
  'ζ': '\\zeta',
  'η': '\\eta',
  'θ': '\\theta',
  'ι': '\\iota',
  'κ': '\\kappa',
  'λ': '\\lambda',
  'μ': '\\mu',
  'ν': '\\nu',
  'ξ': '\\xi',
  'π': '\\pi',
  'ρ': '\\rho',
  'σ': '\\sigma',
  'ς': '\\varsigma',
  'τ': '\\tau',
  'υ': '\\upsilon',
  'φ': '\\varphi',
  'χ': '\\chi',
  'ψ': '\\psi',
  'ω': '\\omega',
  'Γ': '\\Gamma',
  'Δ': '\\Delta',
  'Θ': '\\Theta',
  'Λ': '\\Lambda',
  'Ξ': '\\Xi',
  'Π': '\\Pi',
  'Σ': '\\Sigma',
  'Φ': '\\Phi',
  'Ψ': '\\Psi',
  'Ω': '\\Omega',
};

/** 命令参数里是普通文字（可能含中文/符号），normalize 时原样跳过。 */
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

/** 常见的数学函数名（小写），用于「sinx → \sin x」这类粘连写法。 */
const FUNCTION_NAMES = [
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'ln',
  'log',
  'lg',
  'exp',
];

const FUNCTION_NAME_SET = new Set(FUNCTION_NAMES);

/**
 * 数学里常见、但看起来像英文单词的 token。
 * `lim(x->inf)` 这种旧式写法不能被「lim + inf = 两个英文词」误判成英文散文。
 */
const MATH_WORD_TOKENS = new Set([
  'lim',
  'liminf',
  'limsup',
  'max',
  'min',
  'sup',
  'inf',
  'det',
  'gcd',
  'arg',
  'dim',
  'ker',
  'hom',
  'mod',
  'bmod',
  'pmod',
  'deg',
  'rank',
  'tr',
  'sec',
  'csc',
  'cot',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
]);

/** 常见的两字母英文单词：它们出现在公式里几乎不可能，用于识别英文散文。 */
const COMMON_SHORT_ENGLISH_WORDS = new Set([
  'is',
  'it',
  'to',
  'in',
  'on',
  'of',
  'or',
  'as',
  'at',
  'by',
  'be',
  'do',
  'go',
  'no',
  'so',
  'up',
  'us',
  'we',
  'he',
  'me',
  'my',
  'if',
  'an',
  'am',
]);

/**
 * 「像英文散文的词」：≥3 个字母，或常见的两字母英文单词。
 * 两字母的数学变量（xe、xy、dx…）不算散文词，避免把公式误判成英文。
 */
function isSuspiciousEnglishWord(word: string): boolean {
  const lower = word.toLowerCase();
  if (lower.length >= 3) return true;
  return COMMON_SHORT_ENGLISH_WORDS.has(lower);
}

/** 形如英文、但其实是常见英文单词的「函数前缀词」，避免 sine → \sin e。 */
const ENGLISH_FUNCTION_WORDS = new Set([
  'since',
  'sine',
  'sines',
  'cosine',
  'cosines',
  'tangent',
  'tangents',
  'secant',
  'secants',
  'cosecant',
  'single',
  'singly',
  'expo',
  'export',
  'exports',
  'expense',
  'logan',
  'loge',
  'logy',
  'sinus',
  'sinew',
]);

/** 无元音的英文短词：这些虽然「长得像变量」，但不能当公式。 */
const ENGLISH_VOWELLESS_WORDS = new Set([
  'by',
  'my',
  'cry',
  'dry',
  'fly',
  'fry',
  'gym',
  'ply',
  'pry',
  'shy',
  'sky',
  'sly',
  'spy',
  'thy',
  'try',
  'why',
  'wry',
  'nth',
  'hmm',
  'shh',
  'psst',
  'tty',
  'nvm',
  'lynx',
  'myth',
]);

/** 1~2 个字母 / 字母 的除号，且不像英文缩写时，才当分数。 */
const LETTER_FRACTION_STOP_WORDS = new Set([
  'and/or',
  'he/she',
  'she/he',
  'his/her',
  'w/o',
  'w/',
  'a/m',
  'a/p',
  'b/s',
]);

/** 大运算符（前缀操作符）：求 \sum \frac{...} 时把它从分子里提出来。 */
const PREFIX_LATEX = /^\\(?:int|iint|iiint|iiiint|oint|oiint|sum|prod|coprod|lim|liminf|limsup|max|min|sup|inf|det|gcd)(?![a-zA-Z])/;

/** docx latexToMath 支持的 LaTeX 命令名（用于判断一段文字是不是「裸 LaTeX」）。 */
const KNOWN_LATEX_COMMANDS = new Set([
  'frac',
  'dfrac',
  'tfrac',
  'cfrac',
  'sfrac',
  'binom',
  'dbinom',
  'tbinom',
  'sqrt',
  'lim',
  'liminf',
  'limsup',
  'sum',
  'prod',
  'coprod',
  'int',
  'iint',
  'iiint',
  'iiiint',
  'oint',
  'oiint',
  'oiiint',
  'left',
  'right',
  'middle',
  'big',
  'Big',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'bigg',
  'Bigg',
  'overline',
  'underline',
  'vec',
  'overrightarrow',
  'overleftarrow',
  'hat',
  'widehat',
  'bar',
  'tilde',
  'widetilde',
  'dot',
  'ddot',
  'acute',
  'grave',
  'check',
  'breve',
  'mathring',
  'overbrace',
  'underbrace',
  'overset',
  'underset',
  'stackrel',
  'boxed',
  'cancel',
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
  'mathrm',
  'mathup',
  'mathnormal',
  'mathit',
  'mathbf',
  'boldsymbol',
  'bm',
  'pmb',
  'mathbb',
  'mathcal',
  'mathscr',
  'mathfrak',
  'mathsf',
  'mathtt',
  'operatorname',
  'textcolor',
  'color',
  'phantom',
  'hphantom',
  'vphantom',
  'smash',
  'substack',
  'begin',
  'end',
  'displaystyle',
  'textstyle',
  'scriptstyle',
  'scriptscriptstyle',
  'limits',
  'nolimits',
  'nonumber',
  'notag',
  'tag',
  'quad',
  'qquad',
  'space',
  'thinspace',
  'medspace',
  'thickspace',
  'enspace',
  'negthinspace',
  'negmedspace',
  'negthickspace',
  'hspace',
  'pmod',
  'bmod',
  'mod',
  'pod',
  'not',
  'infty',
  'partial',
  'nabla',
  'forall',
  'exists',
  'emptyset',
  'varnothing',
  'therefore',
  'because',
  'angle',
  'triangle',
  'perp',
  'parallel',
  'mid',
  'vert',
  'Vert',
  'lvert',
  'rvert',
  'lVert',
  'rVert',
  'langle',
  'rangle',
  'lceil',
  'rceil',
  'lfloor',
  'rfloor',
  'lbrace',
  'rbrace',
  'lbrack',
  'rbrack',
  'le',
  'leq',
  'ge',
  'geq',
  'ne',
  'neq',
  'approx',
  'equiv',
  'cong',
  'sim',
  'simeq',
  'll',
  'gg',
  'propto',
  'pm',
  'mp',
  'times',
  'div',
  'cdot',
  'ast',
  'star',
  'circ',
  'bullet',
  'degree',
  'prime',
  'to',
  'rightarrow',
  'leftarrow',
  'leftrightarrow',
  'Rightarrow',
  'Leftarrow',
  'Leftrightarrow',
  'longrightarrow',
  'longleftarrow',
  'longleftrightarrow',
  'Longrightarrow',
  'Longleftarrow',
  'Longleftrightarrow',
  'mapsto',
  'uparrow',
  'downarrow',
  'updownarrow',
  'in',
  'notin',
  'subset',
  'supset',
  'subseteq',
  'supseteq',
  'cup',
  'cap',
  'vee',
  'wedge',
  'neg',
  'ldots',
  'cdots',
  'dots',
  'vdots',
  'ddots',
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'ln',
  'log',
  'lg',
  'exp',
  'det',
  'gcd',
  'max',
  'min',
  'sup',
  'inf',
  'arg',
  'dim',
  'ker',
  'hom',
  'alpha',
  'beta',
  'gamma',
  'delta',
  'epsilon',
  'varepsilon',
  'zeta',
  'eta',
  'theta',
  'vartheta',
  'iota',
  'kappa',
  'lambda',
  'mu',
  'nu',
  'xi',
  'pi',
  'rho',
  'sigma',
  'varsigma',
  'tau',
  'upsilon',
  'phi',
  'varphi',
  'chi',
  'psi',
  'omega',
  'Gamma',
  'Delta',
  'Theta',
  'Lambda',
  'Xi',
  'Pi',
  'Sigma',
  'Phi',
  'Psi',
  'Omega',
  'frac',
  'over',
  'atop',
  'choose',
  'brace',
  'brack',
]);

/* ------------------------------------------------------------------ */
/* 小工具                                                               */
/* ------------------------------------------------------------------ */

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** 读一段「上标/下标连续字符」并映射成普通字符。 */
function readScriptRun(
  input: string,
  start: number,
  map: Record<string, string>,
): { text: string; next: number } {
  let index = start;
  let text = '';
  while (index < input.length && map[input[index]] !== undefined) {
    text += map[input[index]];
    index += 1;
  }
  return { text, next: index };
}

/** 从 position 开始复制一段 { ... }（含花括号），支持转义与嵌套。 */
function copyBalancedBraces(
  input: string,
  position: number,
): { text: string; next: number; found: boolean } {
  let index = position;
  // 允许命令和花括号之间有空格
  while (index < input.length && input[index] === ' ') index += 1;
  if (input[index] !== '{') return { text: '', next: position, found: false };
  const start = index;
  let depth = 0;
  while (index < input.length) {
    const char = input[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      index += 1;
      if (depth === 0) return { text: input.slice(start, index), next: index, found: true };
      continue;
    }
    index += 1;
  }
  return { text: '', next: position, found: false };
}

/** 在字符串里找与 open 配对的右括号位置（跳过转义字符）。 */
function findMatchingBracket(input: string, start: number): number {
  const open = input[start];
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : '';
  if (!close) return -1;
  let depth = 0;
  for (let index = start; index < input.length; index += 1) {
    const char = input[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 花括号、圆括号、方括号是否配平（忽略转义字符与 $ 外壳里的内容不影响）。 */
export function hasBalancedDelimiters(text: string): boolean {
  const stack: string[] = [];
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') stack.push(char);
    else if (char === ')' || char === ']' || char === '}') {
      if (stack.pop() !== pairs[char]) return false;
    }
  }
  return stack.length === 0;
}

/** 删除成对的数学定界符外壳（$...$、$$...$$、\(...\)、\[...\]）。 */
export function stripMathDelimiters(text: string): string {
  if (typeof text !== 'string') return '';
  let output = text.trim();
  // 允许前后出现多层定界符
  for (let round = 0; round < 3; round += 1) {
    const before = output;
    output = output
      .replace(/^\$\$([\s\S]*)\$\$$/, '$1')
      .replace(/^\$([\s\S]*)\$$/, '$1')
      .replace(/^\\\(([\s\S]*)\\\)$/, '$1')
      .replace(/^\\\[([\s\S]*)\\\]$/, '$1')
      .trim();
    if (output === before) break;
  }
  return output;
}

/** 是否含有明显的数学标记（不判断上下文）。 */
export function hasMathMarkers(text: string): boolean {
  if (typeof text !== 'string' || !text) return false;
  if (MATH_GLYPH.test(text)) return true;
  if (/\\[a-zA-Z]+|[\^_]/.test(text)) return true;
  // 等式 / 不等式 / 行列式 / 分号分隔的方程组（英文散文会在 convertPlainChunk 里被 prose 规则挡掉）
  if (/[=<>|;]/.test(text)) return true;
  // 分数：1/x、a/b、sinx/tanx、d/dx
  if (/(?:\d+\s*\/\s*[\dA-Za-z(])|(?:[A-Za-z)]\s*\/\s*[A-Za-z(])/.test(text)) return true;
  // 旧式函数调用：sqrt(x)、abs(x)、sin(x)…
  if (/(?:^|[^A-Za-z])(?:sqrt|abs|arcsin|arccos|arctan|sin|cos|tan|cot|csc|sec|ln|log|lg|exp)\s*\(/.test(text)) {
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Unicode 数学符号 → LaTeX                                             */
/* ------------------------------------------------------------------ */

/** 把 √ 后面的一个「原子」吃掉并包成 \sqrt{...}。 */
function consumeSqrtArgument(input: string, position: number): { text: string; next: number } {
  let index = position;
  while (index < input.length && input[index] === ' ') index += 1;
  if (index >= input.length) return { text: '\\sqrt{}', next: index };
  const char = input[index];
  if (char === '{') {
    const group = copyBalancedBraces(input, index);
    if (group.found) return { text: '\\sqrt' + normalizeMathSymbols(group.text), next: group.next };
    return { text: '\\sqrt{}', next: index };
  }
  if (char === '[') {
    // 形如 √[3]{x} 的 n 次根
    const close = findMatchingBracket(input, index);
    if (close > index) {
      const degree = input.slice(index + 1, close).trim();
      let next = close + 1;
      while (next < input.length && input[next] === ' ') next += 1;
      if (input[next] === '{') {
        const group = copyBalancedBraces(input, next);
        if (group.found) {
          return {
            text: `\\sqrt[${normalizeMathSymbols(degree)}]${normalizeMathSymbols(group.text)}`,
            next: group.next,
          };
        }
      }
      return { text: `\\sqrt[${degree}]{}`, next };
    }
  }
  if (char === '(') {
    const close = findMatchingBracket(input, index);
    if (close > index) {
      const inner = input.slice(index + 1, close);
      // 递归归一化括号内部的嵌套根号/上下标（√(1+√x) → \sqrt{1+\sqrt{x}}）
      return { text: `\\sqrt{${normalizeMathSymbols(inner)}}`, next: close + 1 };
    }
  }
  // 数字串 / 单个字母 / 一段 LaTeX 命令
  if (/[0-9]/.test(char)) {
    const match = /^[0-9]+(?:\.[0-9]+)?/.exec(input.slice(index));
    if (match) return { text: `\\sqrt{${match[0]}}`, next: index + match[0].length };
  }
  if (char === '\\') {
    const match = /^\\([a-zA-Z]+|.)/.exec(input.slice(index));
    if (match) return { text: `\\sqrt{${match[0]}}`, next: index + match[0].length };
  }
  if (SUPERSCRIPT_MAP[char] !== undefined || SUBSCRIPT_MAP[char] !== undefined) {
    const run = SUPERSCRIPT_MAP[char] !== undefined
      ? readScriptRun(input, index, SUPERSCRIPT_MAP)
      : readScriptRun(input, index, SUBSCRIPT_MAP);
    return { text: `\\sqrt{${run.text}}`, next: run.next };
  }
  if (char.charCodeAt(0) > 0x7f || /[A-Za-z]/.test(char)) {
    // 单个字母或单个 Unicode 数学字符（如 √π）
    const codePoint = input.codePointAt(index) ?? 0;
    const size = isHighSurrogate(codePoint) ? 2 : 1;
    const atom = input.slice(index, index + size);
    const mapped = SYMBOL_MAP[atom];
    return { text: `\\sqrt{${mapped ?? atom}}`, next: index + size };
  }
  return { text: '\\sqrt{}', next: index };
}

/**
 * 追加一段 LaTeX 命令后，如果原文字符串的下一个字符是英文字母，
 * 补一个空格。否则 πx / ∫e^t 会被拼成 \pix、\inte 这类不存在的命令。
 */
function commandSeparator(input: string, nextIndex: number, latex: string): string {
  if (!/[A-Za-z]$/.test(latex)) return '';
  const nextChar = input[nextIndex] ?? '';
  return /[A-Za-z]/.test(nextChar) ? ' ' : '';
}

/**
 * Unicode 数学符号 → LaTeX。
 *
 * 例：`x² + √(1+x) ≥ 0` → `x^{2} + \sqrt{1+x} \ge 0`；
 * 已经是 LaTeX 的文本会原样保留，`\text{...}` 里的内容不会被改写。
 */
export function normalizeMathSymbols(input: string): string {
  if (typeof input !== 'string' || !input) return input ?? '';
  let output = '';
  let index = 0;
  while (index < input.length) {
    const char = input[index];

    if (char === '\\') {
      const command = /^\\([a-zA-Z]+)/.exec(input.slice(index));
      if (!command) {
        // 转义字符（\{、\%、\( 等）原样复制
        output += input.slice(index, index + 2);
        index += 2;
        continue;
      }
      const name = command[1];
      output += `\\${name}`;
      index += 1 + name.length;
      if (TEXT_LIKE_COMMANDS.has(name)) {
        // 命令参数保持原样（可能包含中文），避免把正文里的字符转成数学符号
        for (let round = 0; round < 4; round += 1) {
          const group = copyBalancedBraces(input, index);
          if (!group.found) break;
          output += group.text;
          index = group.next;
        }
      }
      if (/[A-Za-z]/.test(input[index] ?? '')) output += ' ';
      continue;
    }

    if (SUPERSCRIPT_MAP[char] !== undefined) {
      const run = readScriptRun(input, index, SUPERSCRIPT_MAP);
      output += `^{${run.text}}`;
      index = run.next;
      continue;
    }
    if (SUBSCRIPT_MAP[char] !== undefined) {
      const run = readScriptRun(input, index, SUBSCRIPT_MAP);
      output += `_{${run.text}}`;
      index = run.next;
      continue;
    }
    if (char === '√') {
      const sqrt = consumeSqrtArgument(input, index + 1);
      output += sqrt.text;
      index = sqrt.next;
      continue;
    }

    const mapped = SYMBOL_MAP[char];
    if (mapped !== undefined) {
      output += mapped + commandSeparator(input, index + 1, mapped);
      index += 1;
      continue;
    }

    output += char;
    index += 1;
  }
  return output;
}

/* ------------------------------------------------------------------ */
/* 纯文本数学 → LaTeX：词法分析                                         */
/* ------------------------------------------------------------------ */

type Token =
  | { kind: 'number'; text: string }
  | { kind: 'ident'; text: string }
  | { kind: 'command'; text: string }
  | { kind: 'group'; open: string; inner: Token[] }
  | { kind: 'operator'; text: string }
  | { kind: 'mult' }
  | { kind: 'slash' }
  | { kind: 'caret' }
  | { kind: 'subscript' }
  | { kind: 'prime' }
  | { kind: 'bar' };

const OPEN_TO_CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** 把预处理后的纯文本切成 token；结构不合法返回 null。 */
function tokenizeMath(input: string): Token[] | null {
  let index = 0;

  const readTokens = (until?: string): Token[] | null => {
    const tokens: Token[] = [];
    // 刚读完 ^ 或 _ 时，后一个字母串只取第一个字母：
    // 纯文本 e^tdt 应读作 e^{t}dt，而不是 e^{tdt}
    let takeSingleLetter = false;
    while (index < input.length) {
      const char = input[index];
      if (until && char === until) {
        index += 1;
        return tokens;
      }
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
        index += 1;
        continue;
      }
      const singleLetter = takeSingleLetter;
      takeSingleLetter = false;
      if (char === '\\') {
        const match = /^\\([a-zA-Z]+|.)/.exec(input.slice(index));
        if (!match) return null;
        tokens.push({ kind: 'command', text: match[0] });
        index += match[0].length;
        continue;
      }
      if (char === '$') return null;
      if (char === '^') {
        tokens.push({ kind: 'caret' });
        takeSingleLetter = true;
        index += 1;
        continue;
      }
      if (char === '_') {
        tokens.push({ kind: 'subscript' });
        takeSingleLetter = true;
        index += 1;
        continue;
      }
      if (char === "'" || char === '’') {
        tokens.push({ kind: 'prime' });
        index += 1;
        continue;
      }
      if (char === '/') {
        tokens.push({ kind: 'slash' });
        index += 1;
        continue;
      }
      if (char === '*' || char === '×') {
        tokens.push({ kind: 'mult' });
        index += 1;
        continue;
      }
      if (char === '|' || char === '∣') {
        tokens.push({ kind: 'bar' });
        index += 1;
        continue;
      }
      const open = OPEN_TO_CLOSE[char];
      if (open) {
        index += 1;
        const inner = readTokens(open);
        if (!inner) return null;
        tokens.push({ kind: 'group', open: char, inner });
        continue;
      }
      if (char === ')' || char === ']' || char === '}') return null;
      if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(input[index + 1] ?? ''))) {
        const match = /^[0-9]*\.?[0-9]+/.exec(input.slice(index));
        if (!match) return null;
        tokens.push({ kind: 'number', text: match[0] });
        index += match[0].length;
        continue;
      }
      if (/[A-Za-z]/.test(char)) {
        const match = (singleLetter ? /^[A-Za-z]/ : /^[A-Za-z]+/).exec(input.slice(index));
        if (!match) return null;
        tokens.push({ kind: 'ident', text: match[0] });
        index += match[0].length;
        continue;
      }
      if ('+-=<>,'.includes(char)) {
        tokens.push({ kind: 'operator', text: char });
        index += 1;
        continue;
      }
      if (char === ';' || char === ':') {
        tokens.push({ kind: 'operator', text: char === ';' ? ';' : ':' });
        index += 1;
        continue;
      }
      if (char === '~') {
        tokens.push({ kind: 'command', text: '\\sim' });
        index += 1;
        continue;
      }
      // 其余字符（百分号、中文、杂字符…）一律放弃，退回纯文本
      return null;
    }
    if (until) return null;
    return tokens;
  };

  return readTokens();
}

/* ------------------------------------------------------------------ */
/* 纯文本数学 → LaTeX：语法转换                                         */
/* ------------------------------------------------------------------ */

interface FactorResult {
  text: string;
  next: number;
}

const FUNCTION_NAMES_BY_LENGTH = [...FUNCTION_NAMES].sort((a, b) => b.length - a.length);

/** 把一个「字母串」拆成函数名 + 变量，例如 sinx → \sin x、lnx → \ln x。 */
function expandIdentifier(text: string): string {
  const lower = text.toLowerCase();
  if (ENGLISH_FUNCTION_WORDS.has(lower)) return text;
  for (const name of FUNCTION_NAMES_BY_LENGTH) {
    if (!lower.startsWith(name)) continue;
    const rest = text.slice(name.length);
    if (!rest) return `\\${name}`;
    // 函数后面紧跟单个变量字母（sinx / lnx / tanx）或数字（ln2）
    if (/^[A-Za-z]$/.test(rest) || /^[A-Za-z][A-Za-z]?$/.test(rest)) {
      return `\\${name} ${rest}`;
    }
    if (/^[0-9]/.test(rest)) return `\\${name} ${rest}`;
    return text;
  }
  return text;
}

/** 去掉包住整个式子的圆括号：\left(...\right) 或 (...) 或 (...)。 */
function stripOuterParens(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('\\left(') && trimmed.endsWith('\\right)')) {
    return trimmed.slice('\\left('.length, trimmed.length - '\\right)'.length);
  }
  if (trimmed.startsWith('(') && trimmed.endsWith(')') && hasBalancedDelimiters(trimmed.slice(1, -1))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** 拼接 LaTeX 片段：控制词和后续字母/命令之间补空格，避免 \lnx 这种非法命令。 */
function joinLatexParts(parts: string[]): string {
  let output = '';
  for (const part of parts) {
    if (!part) continue;
    if (!output) {
      output = part;
      continue;
    }
    const needsSpace =
      (/\\[a-zA-Z]+$/.test(output) && /^[a-zA-Z\\]/.test(part)) ||
      (/\\[a-zA-Z]+$/.test(output) && part.startsWith('\\frac')) ||
      (/[0-9A-Za-z]$/.test(output) && /^\\[a-zA-Z]/.test(part) && /^\\[a-zA-Z]+$/.test(part));
    output += `${needsSpace ? ' ' : ''}${part}`;
  }
  return output;
}

function isPrefixOperator(text: string): boolean {
  return PREFIX_LATEX.test(text);
}

/** 读一个指数/下标参数：{...}、单个因子、带符号的因子。 */
function readScriptArgument(tokens: Token[], start: number): FactorResult | null {
  const token = tokens[start];
  if (!token) return null;
  if (token.kind === 'group') {
    const inner = emitExpression(token.inner);
    if (inner === null || !inner) return null;
    return { text: inner, next: start + 1 };
  }
  if (token.kind === 'operator' && (token.text === '-' || token.text === '+')) {
    const next = readFactor(tokens, start + 1, false);
    if (!next) return null;
    return { text: `${token.text}${next.text}`, next: next.next };
  }
  // 上/下标参数只取一个原子，不能把后面的 ^ / _ 也吞进来
  // （否则 `\int_0^1` 会被读成 `\int_{0^{1}}`）
  return readFactor(tokens, start, false);
}

/** 读一个「原子 + 后缀（'、^、_）」。 */
function readFactor(tokens: Token[], start: number, allowSuffix = true): FactorResult | null {
  const token = tokens[start];
  if (!token) return null;
  let text = '';
  let next = start + 1;

  switch (token.kind) {
    case 'number':
      text = token.text;
      break;
    case 'ident': {
      if (/^lim$/i.test(token.text)) {
        text = '\\lim';
        const following = tokens[next];
        if (following && following.kind === 'group' && (following.open === '(' || following.open === '{')) {
          const inner = emitExpression(following.inner);
          if (inner === null) return null;
          text += `_{${inner}}`;
          next += 1;
        }
      } else {
        text = expandIdentifier(token.text);
      }
      break;
    }
    case 'command': {
      const command = token.text;
      if (command === '\\sqrt') {
        const argument = tokens[next];
        if (!argument) return null;
        if (argument.kind === 'group') {
          const inner = emitExpression(argument.inner);
          if (inner === null) return null;
          text = `\\sqrt{${inner}}`;
          next += 1;
        } else {
          const factor = readFactor(tokens, next);
          if (!factor) return null;
          text = `\\sqrt{${stripOuterParens(factor.text)}}`;
          next = factor.next;
        }
        break;
      }
      if (command === '\\lim') {
        text = '\\lim';
        const following = tokens[next];
        if (following && following.kind === 'group') {
          const inner = emitExpression(following.inner);
          if (inner === null) return null;
          text += `_{${inner}}`;
          next += 1;
        }
        break;
      }
      // 结构化命令（带多个参数、或需要原样保留的）不支持从纯文本推断
      if (
        /^\\(?:frac|dfrac|tfrac|binom|left|right|begin|end|text|mathrm|mathbf|mathit|mathbb|mathcal|operatorname|overline|underline|vec|hat|bar|tilde|stackrel|overset|underset|boxed|hspace|color|textcolor|phantom|substack|tag)$/.test(
          command,
        )
      ) {
        return null;
      }
      text = command;
      break;
    }
    case 'group': {
      const inner = emitExpression(token.inner);
      if (inner === null) return null;
      if (token.open === '(') text = `\\left(${inner}\\right)`;
      else if (token.open === '[') text = `\\left[${inner}\\right]`;
      else text = inner;
      break;
    }
    case 'bar':
      text = '|';
      break;
    default:
      return null;
  }

  if (!allowSuffix) return { text, next };

  // 后缀：导数撇号、上标、下标
  for (let guard = 0; guard < 8; guard += 1) {
    const following = tokens[next];
    if (!following) break;
    if (following.kind === 'prime') {
      text += "'";
      next += 1;
      continue;
    }
    if (following.kind === 'caret' || following.kind === 'subscript') {
      const argument = readScriptArgument(tokens, next + 1);
      if (!argument) return null;
      text += following.kind === 'caret' ? `^{${argument.text}}` : `_{${argument.text}}`;
      next = argument.next;
      continue;
    }
    break;
  }

  return { text, next };
}

/** 把一个「没有 + - = 等低优先级运算符」的乘积/除法片段转成 LaTeX。 */
function emitProduct(tokens: Token[]): string | null {
  const parts: string[] = [];
  let index = 0;
  let guard = 0;
  while (index < tokens.length) {
    guard += 1;
    if (guard > 400) return null;
    const token = tokens[index];
    if (token.kind === 'mult') {
      parts.push('\\cdot');
      index += 1;
      continue;
    }
    if (token.kind === 'slash') {
      const denominator = readFactor(tokens, index + 1);
      if (!denominator) return null;
      const numeratorParts = parts.splice(0, parts.length);
      const prefix: string[] = [];
      while (numeratorParts.length > 0 && isPrefixOperator(numeratorParts[0])) {
        prefix.push(numeratorParts.shift() as string);
      }
      if (numeratorParts.length === 0) return null;
      const numerator =
        numeratorParts.length === 1
          ? stripOuterParens(numeratorParts[0])
          : joinLatexParts(numeratorParts);
      if (!numerator) return null;
      const fraction = `\\frac{${numerator}}{${stripOuterParens(denominator.text)}}`;
      parts.push(joinLatexParts([...prefix, fraction]));
      index = denominator.next;
      continue;
    }
    const factor = readFactor(tokens, index);
    if (!factor) return null;
    parts.push(factor.text);
    index = factor.next;
  }
  return joinLatexParts(parts);
}

/** 把 token 序列转成 LaTeX；按 + - = < > 等拆段，段内再处理乘除。 */
function emitExpression(tokens: Token[]): string | null {
  const segments: Token[][] = [];
  const operators: string[] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.kind === 'operator') {
      segments.push(current);
      operators.push(token.text);
      current = [];
      continue;
    }
    current.push(token);
  }
  segments.push(current);

  let output = '';
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex];
    if (segment.length > 0) {
      const latex = emitProduct(segment);
      if (latex === null) return null;
      output = joinLatexParts([output, latex]);
    }
    if (segmentIndex < operators.length) {
      const operator = operators[segmentIndex];
      if (output && !/[\s]$/.test(output) && /[A-Za-z0-9}\]]$/.test(output) && /^[=<>]$/.test(operator)) {
        output += operator;
      } else {
        output += operator;
      }
    }
  }
  return output;
}

/* ------------------------------------------------------------------ */
/* 纯文本数学 → LaTeX：入口                                             */
/* ------------------------------------------------------------------ */

/** 英文句子/词组的启发式判断（避免把 The Power of Small Habits 当公式）。 */
function looksLikeEnglishWords(text: string): boolean {
  const words = text.match(/[A-Za-z]{2,}/g) ?? [];
  let suspicious = 0;
  let longSuspicious = 0;
  for (const word of words) {
    const lower = word.toLowerCase();
    if (FUNCTION_NAME_SET.has(lower)) continue;
    if (MATH_WORD_TOKENS.has(lower)) continue;
    if (ENGLISH_FUNCTION_WORDS.has(lower)) {
      suspicious += 1;
      longSuspicious += 1;
      continue;
    }
    // sinx / tanx / lnx 这类「函数 + 单变量」仍算数学词
    if (FUNCTION_NAMES_BY_LENGTH.some((name) => lower.startsWith(name) && lower.length <= name.length + 1)) {
      continue;
    }
    // xy、dx、dt 这类无元音短变量算数学词
    if (/^[a-z]{1,3}$/.test(lower) && !/[aeiou]/.test(lower) && !ENGLISH_VOWELLESS_WORDS.has(lower)) continue;
    // 两字母数学变量（xe、ax…）不是英文散文
    if (!isSuspiciousEnglishWord(lower)) continue;
    suspicious += 1;
    if (word.length >= 5) longSuspicious += 1;
  }
  if (suspicious >= 2) return true;
  if (longSuspicious >= 1) return true;
  return false;
}

/** 纯文本预处理：全角转半角、ASCII 运算符转 LaTeX、Unicode 符号转 LaTeX。 */
function preprocessPlainMath(expr: string): string {
  let text = expr
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/［/g, '[')
    .replace(/］/g, ']')
    .replace(/｛/g, '{')
    .replace(/｝/g, '}')
    .replace(/＝/g, '=')
    .replace(/＋/g, '+')
    .replace(/－/g, '-')
    .replace(/＜/g, '<')
    .replace(/＞/g, '>')
    .replace(/，/g, ',')
    .replace(/；/g, ';')
    .replace(/：/g, ':')
    .replace(/／/g, '/')
    .replace(/＊/g, '*')
    .replace(/／/g, '/');
  // 常见 ASCII 记号 → LaTeX 运算符（顺序重要：长的先替换）
  text = text
    .replace(/<=>/g, '\\Leftrightarrow ')
    .replace(/<->/g, '\\leftrightarrow ')
    .replace(/=>/g, '\\Rightarrow ')
    .replace(/->/g, '\\to ')
    .replace(/<-/g, '\\leftarrow ')
    .replace(/<=/g, '\\le ')
    .replace(/>=/g, '\\ge ')
    .replace(/!=/g, '\\ne ')
    .replace(/==/g, '=')
    .replace(/~/g, '\\sim ');
  return normalizeMathSymbols(text);
}

/* ------------------------------------------------------------------ */
/* 旧式结构化写法：矩阵 / 分段函数 / 方程组                              */
/* ------------------------------------------------------------------ */

/** 纯文本公式原子 → LaTeX（矩阵单元格、cases 行等小片段使用）。 */
function emitPlainCell(cell: string): string | null {
  const trimmed = cell.trim();
  if (!trimmed) return null;
  const tokens = tokenizeMath(trimmed);
  if (!tokens || tokens.length === 0) return null;
  const latex = emitExpression(tokens);
  return latex ? latex.replace(/\s+/g, ' ').trim() : null;
}

/**
 * 旧式行列式 / 矩阵：`|1 2; 3 4|`、`|a b; c d|` →
 * `\begin{vmatrix}1&2\\3&4\end{vmatrix}`。
 * 不含 `;` 的 `|x|` 仍然按绝对值处理，不会命中。
 */
function legacyDeterminantToLatex(text: string): string | null {
  const match = /^\|([^|]+)\|$/.exec(text);
  if (!match) return null;
  const body = match[1];
  if (!body.includes(';')) return null;
  const rows = body
    .split(';')
    .map((row) => row.trim())
    .filter(Boolean);
  if (rows.length < 2) return null;
  const latexRows: string[] = [];
  for (const row of rows) {
    const cells = row.split(/[\s,]+/).filter(Boolean);
    if (cells.length < 2) return null;
    const latexCells: string[] = [];
    for (const cell of cells) {
      if (!/^[0-9A-Za-z+\-*/^_().]+$/.test(cell)) return null;
      const latex = emitPlainCell(cell);
      if (!latex) return null;
      latexCells.push(latex);
    }
    latexRows.push(latexCells.join('&'));
  }
  return `\\begin{vmatrix}${latexRows.join('\\\\')}\\end{vmatrix}`;
}

/**
 * 旧式分段函数 / 方程组：
 * - `f(x)={x^2 (x≥0); -x (x<0)}` → `f(x)=\begin{cases}x^{2}&x\ge 0\\-x&x<0\end{cases}`
 * - `x+y=2; x-y=0` → `\begin{cases}x+y=2\\x-y=0\end{cases}`
 */
function legacyCasesToLatex(text: string): string | null {
  const piecewise = /^(.+?)=\{([^{}]*;[^{}]*)\}$/.exec(text);
  if (piecewise) {
    const lhsLatex = emitPlainCell(piecewise[1]);
    if (!lhsLatex) return null;
    const rowTexts = piecewise[2]
      .split(';')
      .map((row) => row.trim())
      .filter(Boolean);
    if (rowTexts.length < 2) return null;
    const rows: string[] = [];
    for (const rowText of rowTexts) {
      const conditioned = /^(.+?)\(([^()]*)\)\s*$/.exec(rowText);
      if (conditioned) {
        const expression = emitPlainCell(conditioned[1]);
        const condition = emitPlainCell(conditioned[2]);
        if (!expression || !condition) return null;
        rows.push(`${expression} & ${condition}`);
        continue;
      }
      if (!/[<>]|\\le|\\ge/.test(rowText)) return null;
      const expression = emitPlainCell(rowText);
      if (!expression) return null;
      rows.push(expression);
    }
    if (!rows.some((row) => row.includes('&'))) return null;
    return `${lhsLatex}=\\begin{cases}${rows.join('\\\\')}\\end{cases}`;
  }

  // 方程组：多个等式的 `;` 分隔写法
  if (!text.includes(';') || text.includes('|')) return null;
  const parts = text
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  if (!parts.every((part) => part.includes('=') || /[<>]|\\le|\\ge/.test(part))) return null;
  const rows: string[] = [];
  for (const part of parts) {
    const latex = emitPlainCell(part);
    if (!latex) return null;
    rows.push(latex);
  }
  return `\\begin{cases}${rows.join('\\\\')}\\end{cases}`;
}

/** 旧式结构化写法统一入口：命中返回 LaTeX，不命中返回 null。 */
function legacyStructureToLatex(preprocessed: string): string | null {
  return legacyDeterminantToLatex(preprocessed) ?? legacyCasesToLatex(preprocessed);
}

/**
 * 把一段纯文本数学转成 LaTeX；不像公式、含中文或无法安全转换时返回 null。
 *
 * 例：
 * - `e^(2x)` → `e^{2x}`
 * - `1/x` → `\frac{1}{x}`
 * - `(1+1/x)^(x+5)` → `\left(1+\frac{1}{x}\right)^{x+5}`
 * - `lim(x→∞) (1+1/x)^x` → `\lim_{x\to\infty}\left(1+\frac{1}{x}\right)^{x}`
 * - `sinx/tanx` → `\frac{\sin x}{\tan x}`
 */
export function plainMathToLatex(expr: string): string | null {
  if (typeof expr !== 'string') return null;
  const text = expr.trim();
  if (!text || text.length > 600) return null;
  // 连续下划线是英文填空线/占位线，不是数学表达式
  if (/_{2,}/.test(text)) return null;
  if (CJK_CHAR.test(text) || CJK_BOUNDARY.test(text)) return null;
  if (looksLikeEnglishWords(text)) return null;

  const preprocessed = preprocessPlainMath(text);
  const structured = legacyStructureToLatex(preprocessed);
  if (structured) return structured;
  const tokens = tokenizeMath(preprocessed);
  if (!tokens || tokens.length === 0) return null;
  const latex = emitExpression(tokens);
  if (!latex) return null;
  const cleaned = latex.replace(/\s+/g, ' ').trim();

  // 校验：不能有中文、不能有未配平的括号、不能有残缺的控制词
  if (!cleaned || CJK_CHAR.test(cleaned)) return null;
  if (!hasBalancedDelimiters(cleaned)) return null;
  if (cleaned.endsWith('\\')) return null;
  // 所有控制词都必须是 docx latexToMath 认识的（也顺带挡掉 \inte 这种粘连错误）
  const commands = cleaned.match(/\\[a-zA-Z]+/g) ?? [];
  if (!commands.every((command) => KNOWN_LATEX_COMMANDS.has(command.slice(1)))) return null;
  // 只有运算符/空壳的输入不算公式（例如 "= = ="）
  if (!/[0-9A-Za-z\\]/.test(cleaned.replace(/\\[a-zA-Z]+/g, ''))) {
    if (!/\\[a-zA-Z]+/.test(cleaned)) return null;
  }
  return cleaned;
}

/* ------------------------------------------------------------------ */
/* 判断一段文字是否像公式                                               */
/* ------------------------------------------------------------------ */

interface RejectState {
  rejected: boolean;
  reason?: string;
}

const URL_LIKE = /(?:https?:\/\/|www\.|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:^|\s)[A-Za-z]:[\\/]|\\\\[A-Za-z])/;
const DATE_LIKE =
  /^(?:\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2})?日?|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}月\d{1,2}日)$/;
const VERSION_LIKE = /^v?\d+(?:\.\d+){2,}(?:[-+][\w.]*)?$/i;
const PURE_NUMBER_LIKE = /^[+-]?[\d,]+(?:\.\d+)?%?$/;
const TIME_LIKE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const PHONE_LIKE = /^\+?\d[\d\s-]{6,}$/;

/** 明显不是公式的片段。 */
export function isNonMathText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (URL_LIKE.test(trimmed)) return true;
  if (DATE_LIKE.test(trimmed) || TIME_LIKE.test(trimmed) || PHONE_LIKE.test(trimmed)) return true;
  if (VERSION_LIKE.test(trimmed)) return true;
  if (PURE_NUMBER_LIKE.test(trimmed)) return true;
  if (/^[.,;:!?%°\s-]+$/.test(trimmed)) return true;
  return false;
}

/** 取一段文字里的「英文词」样本，用于判断是不是英文散文。 */
function englishWordsIn(text: string): string[] {
  return (text.match(/[A-Za-z]{2,}/g) ?? []).filter((word) => {
    const lower = word.toLowerCase();
    if (FUNCTION_NAME_SET.has(lower)) return false;
    if (MATH_WORD_TOKENS.has(lower)) return false;
    if (FUNCTION_NAMES_BY_LENGTH.some((name) => lower.startsWith(name) && lower.length <= name.length + 1)) {
      return false;
    }
    // dx、dt、dv 这类无元音短变量算数学词，不是英文
    if (/^[a-z]{1,3}$/.test(lower) && !/[aeiou]/.test(lower) && !ENGLISH_VOWELLESS_WORDS.has(lower)) return false;
    return true;
  });
}

/**
 * 英文散文/句子判定（公式字段兜底用）：
 * ≥2 个明显的英文词，或 1 个 ≥5 字母的英文词。
 * 两字母数学变量（xe、ax…）不算英文词。
 */
export function looksLikeEnglishProse(text: string): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const words = englishWordsIn(trimmed).filter(isSuspiciousEnglishWord);
  if (words.length >= 2) return true;
  if (words.length === 1 && words[0].length >= 5) return true;
  return false;
}

/** 强的 Unicode 数学符号（出现这些基本可以判定为公式）。 */
function hasStrongGlyph(text: string): boolean {
  return MATH_GLYPH.test(text);
}

/** 是否像一个裸 LaTeX 片段（命令都能被 docx latexToMath 识别、括号配平）。 */
export function looksLikeRawLatex(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || CJK_CHAR.test(trimmed)) return false;
  if (!/\\[a-zA-Z]/.test(trimmed)) return false;
  if (!hasBalancedDelimiters(trimmed)) return false;
  // 行内换行 `\\` 不是命令（例如 cases 环境里的 `\\x-1` 不能读成 \x）
  const withoutLineBreaks = trimmed.replace(/\\\\/g, '  ');
  const commands = withoutLineBreaks.match(/\\[a-zA-Z]+/g) ?? [];
  if (commands.length === 0) return false;
  if (!commands.every((command) => KNOWN_LATEX_COMMANDS.has(command.slice(1)))) return false;
  // Windows 路径、URL 之类的排除（用去掉行内换行后的文本，避免把 `\\x` 误判成 UNC 路径）
  if (URL_LIKE.test(withoutLineBreaks)) return false;
  return true;
}

/**
 * 判断一段文字（不含已有 $...$）是否像一个公式。
 *
 * 规则刻意保守：英文句子/日期/版本号/编号返回 false。
 */
export function looksLikeMathChunk(text: string): boolean {
  const original = text.trim();
  if (!original) return false;
  if (original.length > 600) return false;
  // 连续 2 个以上下划线 = 英文填空线 / 占位线，不是数学下标；判定前先压成空格
  const trimmed = original.replace(/_{2,}/g, ' ').trim();
  if (!trimmed) return false;
  if (CJK_CHAR.test(trimmed)) return false;
  if (isNonMathText(trimmed)) return false;
  if (looksLikeRawLatex(trimmed)) return true;

  const strongGlyph = hasStrongGlyph(trimmed);
  // 1) Unicode 数学符号：∞、√、∫、≤、π、²…（° 需要至少一个数字/字母陪衬）
  if (strongGlyph) {
    if (trimmed === '°' || /^[°′″−·×÷]+$/.test(trimmed)) return false;
    // 带「·」等强符号但明显是英文散文（≥2 个非数学英文词）时不转公式：
    // 例如章节标题 "Unit 2 · CONVERSATION 2"。
    if (englishWordsIn(trimmed).length >= 2) return false;
    // 间隔号 `·`：两侧有空格的短字母（"A · B"）是正文分隔符，不是乘法。
    // 真正的乘法（a·b、f(x)·g(x)）两侧没有空格或含括号/数字，仍会转公式。
    if (trimmed.includes('·')) {
      const withoutDot = trimmed.replace(/·/g, '');
      const spacedDot = /[A-Za-z0-9]\s+·|·\s+[A-Za-z0-9]/.test(trimmed);
      if (spacedDot && /^[A-Za-z\s]+$/.test(withoutDot) && !/[0-9+\-=<>^_]/.test(withoutDot)) return false;
    }
    return true;
  }

  // 带花括号的上下标几乎一定是公式：e^{ax}、a_{n}
  if (/(?:[A-Za-z0-9)\]}])\s*(?:\^|_)\{/.test(trimmed)) return true;

  // 英文散文判定：两个以上可疑英文词，或一个较长的可疑英文词
  const words = englishWordsIn(trimmed);
  // 英文散文：两个以上可疑英文词，或一个较长的可疑英文词（没有数学符号兜底）
  if (words.length >= 2) return false;
  if (words.length === 1 && words[0].length >= 5 && !strongGlyph) return false;

  // 2) 上下标必须「基底 + 紧随其后的上/下标」：x^2、e^y、x_1、a_{n}
  //    单纯的 `_` / `______` 不算数学。
  if (/(?:[A-Za-z0-9)\]}])\s*\^(?:[0-9A-Za-z({+\-])/.test(trimmed)) return true;
  if (/(?:[A-Za-z0-9)\]}])\s*_(?:[0-9A-Za-z{])/.test(trimmed)) return true;

  // 3) 极限写法 lim(...)、\lim
  if (/(?:^|[^A-Za-z])lim\s*[_{(（]/i.test(trimmed)) return true;
  if (/\\lim/.test(trimmed)) return true;

  // 4) 函数名粘连：sinx / tanx / lnx / arcsin2x / ln(1+x)
  if (/(?:^|[^A-Za-z])(?:arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|csc|sec|ln|log|lg|exp)(?=[(]|\s*[a-z](?![a-z])|\d)/.test(trimmed)) {
    return true;
  }

  // 5) 等式 / 不等式：两侧都要有内容，且不是英文句子
  if (/[=<>]/.test(trimmed)) {
    if (/[0-9A-Za-z)\]}]/.test(trimmed) && /[0-9A-Za-z(\[{]/.test(trimmed)) return true;
  }

  // 6) 分数：1/x、1/4、8/x、dy/dx
  if (/\d+\s*\/\s*[\dA-Za-z(]/.test(trimmed)) return true;
  if (/[A-Za-z0-9)\]}]\s*\/\s*\d/.test(trimmed)) return true;
  if (/\bd[a-z]\s*\/\s*d[a-z]\b/.test(trimmed)) return true;
  const letterFraction = /^([A-Za-z]{1,2})\s*\/\s*([A-Za-z]{1,2})$/.exec(trimmed);
  if (letterFraction && !LETTER_FRACTION_STOP_WORDS.has(trimmed.toLowerCase())) return true;

  // 7) 区间 / 坐标：[0,9]、(1,2)
  if (/^[\[(]\s*[+-]?[\d.]+\s*,\s*[+-]?[\d.]+\s*[\])]$/.test(trimmed)) return true;

  // 8) 绝对值：|x|、|x-1|
  if (/^\|[^|]+\|$/.test(trimmed) && /[A-Za-z0-9]/.test(trimmed)) return true;

  // 9) 导数撇号：f'(x)、y′
  if (/[′]/.test(trimmed)) return true;
  if (/[A-Za-z0-9)\]]'\s*(?:\(|[+\-=]|$)/.test(trimmed)) return true;

  // 10) 下标柱：y|_{x=1}
  if (/\|_/.test(trimmed)) return true;

  return false;
}

/**
 * 判断「纯字母短片段」是否像数学变量（xy、ab、dx…）。
 * 只有紧邻中文时才会启用，避免把英语单词/选项字母转成公式。
 */
function looksLikeBareVariable(text: string): boolean {
  const trimmed = text.trim();
  // 单个希腊字母（α/β/π…）在中文旁边几乎总是数学变量，不是英文标签
  if (/^[\u0370-\u03ff]$/.test(trimmed)) return true;
  // 只认两个及以上字母的变量（xy、dx、dt）；单个字母太容易是英文标签/选项
  if (!/^[a-z]{2,4}$/.test(trimmed)) return false;
  if (/[aeiou]/.test(trimmed)) return false;
  if (ENGLISH_VOWELLESS_WORDS.has(trimmed)) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* wrapBareMath                                                         */
/* ------------------------------------------------------------------ */

interface DelimitedMatch {
  end: number;
}

/**
 * 判断一对 `$...$` 是否其实是被当成定界符的「货币金额 + 普通文字」：
 * `$5 and the total is $ 12.5`、`$1.2 million` 这类不是数学公式。
 * 只有内部完全没有数学证据（运算符 / 上下标 / LaTeX / 数学符号）时才判定为货币。
 */
export function isCurrencyDollarPair(inner: string, followingText = ''): boolean {
  const text = typeof inner === 'string' ? inner : '';
  if (!text) return false;
  const startsWithAmount = /^[.,]?\d/.test(text) || /^\s+[.,]?\d/.test(text);
  if (!startsWithAmount) return false;
  const hasMathEvidence =
    /[\\^_=<>√∫∑∏∞≤≥≠≈±×÷]/.test(text) || /[0-9]\s*[+\-*/]\s*[0-9A-Za-z(]/.test(text);
  if (hasMathEvidence) return false;
  // 只有「闭合 $ 后面紧跟另一个金额数字」时才像货币区间（from $5 to $10）；
  // 中文数学里的 `$2$` 闭合后是汉字/空格/标点，不是货币。
  return /^\s*[.,]?\d/.test(followingText);
}

/** 从 position 开始匹配一段已有的数学定界片段，找不到返回 null。 */
function matchDelimitedMath(text: string, position: number): DelimitedMatch | null {
  if (text.startsWith('$$', position)) {
    const end = text.indexOf('$$', position + 2);
    if (end !== -1) return { end: end + 2 };
    return null;
  }
  if (text[position] === '$') {
    const end = text.indexOf('$', position + 1);
    if (end !== -1 && !text.slice(position + 1, end).includes('\n')) {
      // 货币金额对（$5 … $ 12.5）不是公式定界符
      if (isCurrencyDollarPair(text.slice(position + 1, end), text.slice(end + 1))) return null;
      return { end: end + 1 };
    }
    return null;
  }
  if (text.startsWith('\\(', position)) {
    const end = text.indexOf('\\)', position + 2);
    if (end !== -1) return { end: end + 2 };
    return null;
  }
  if (text.startsWith('\\[', position)) {
    const end = text.indexOf('\\]', position + 2);
    if (end !== -1) return { end: end + 2 };
    return null;
  }
  return null;
}

/** 开头的「(1)」「(a)」「（2）」小题编号：保留为普通文字，只转换后面的公式。 */
const LEADING_ITEM_NUMBER = /^[(（]\s*[A-Za-z0-9]{1,3}\s*[)）]\s*/;

/** 转换一个普通片段；不转换返回 null。 */
function convertPlainChunk(chunk: string, adjacentCjk: boolean): string | null {
  const trimmed = chunk.trim();
  if (!trimmed) return null;
  if (trimmed.includes('$')) return null;
  if (CJK_CHAR.test(trimmed)) return null;

  // 先剥掉开头的小题编号，编号保留为文字
  const itemMatch = LEADING_ITEM_NUMBER.exec(trimmed);
  if (itemMatch && itemMatch[0].length < trimmed.length) {
    const rest = trimmed.slice(itemMatch[0].length);
    const converted = convertPlainChunk(rest, adjacentCjk);
    if (!converted) return null;
    return `${itemMatch[0]}${converted}`;
  }

  if (isNonMathText(trimmed)) return null;

  if (looksLikeRawLatex(trimmed)) {
    const normalized = normalizeMathSymbols(trimmed);
    if (CJK_CHAR.test(normalized)) return null;
    return `$${normalized}$`;
  }

  if (!looksLikeMathChunk(trimmed) && !(adjacentCjk && looksLikeBareVariable(trimmed))) {
    return null;
  }

  const latex = plainMathToLatex(trimmed);
  if (!latex) return null;
  return `$${latex}$`;
}

/**
 * 保护已有的 $...$ / $$...$$ / \(...\) / \[...\] 片段，把其余文字里
 * 裸露的纯文本数学包成 $latex$。
 *
 * 幂等：对已经是 `...$公式$...` 的文本再调用一次结果不变。
 */
export function wrapBareMath(text: string): string {
  if (typeof text !== 'string' || !text) return text;
  // 快速返回：既没有数学标记、也没有中文（英文句子）
  if (!hasMathMarkers(text) && !CJK_CHAR.test(text) && !/\d\s*\/\s*\d/.test(text)) return text;

  const output: string[] = [];
  let buffer = '';
  let bufferLeftCjk = false;
  let index = 0;

  const flush = (rightCjk: boolean): void => {
    if (!buffer) return;
    const core = buffer.trim();
    if (!core) {
      output.push(buffer);
      buffer = '';
      return;
    }
    const leading = buffer.match(/^\s*/)?.[0] ?? '';
    const trailing = buffer.match(/\s*$/)?.[0] ?? '';
    const converted = convertPlainChunk(core, bufferLeftCjk || rightCjk);
    output.push(converted ? `${leading}${converted}${trailing}` : buffer);
    buffer = '';
  };

  while (index < text.length) {
    const delimited = matchDelimitedMath(text, index);
    if (delimited) {
      flush(false);
      output.push(text.slice(index, delimited.end));
      bufferLeftCjk = false;
      index = delimited.end;
      continue;
    }
    const char = text[index];
    if (char === '\n' || char === '\r') {
      flush(false);
      output.push(char);
      bufferLeftCjk = false;
      index += 1;
      continue;
    }
    if (CJK_BOUNDARY.test(char)) {
      flush(true);
      output.push(char);
      bufferLeftCjk = true;
      index += 1;
      continue;
    }
    buffer += char;
    index += 1;
  }
  flush(false);
  return output.join('');
}
