import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  HighlightItem,
  MindMapNode,
  NoteItem,
  NoteSection,
  Notebook,
  QuestionItem,
  SourceImage,
} from '../../shared/types';
import { dataPaths } from './paths';
import { createNotebook, listNotebooks, loadNotebook, saveNotebook } from './notebooks';
import { cropRegion, importImageFile } from './images';
import { log } from './logger';

function now(): number {
  return Date.now();
}

function item(type: NoteItem['type'], content: string, extra?: Partial<NoteItem>): NoteItem {
  return { id: randomUUID(), type, content, ...extra };
}

function section(heading: string, page: number | null, items: NoteItem[], level = 1): NoteSection {
  return { id: randomUUID(), heading, level, items, sourceImageId: null, page };
}

function question(input: Partial<QuestionItem> & { original: string; number: string; page: number }): QuestionItem {
  return {
    id: randomUUID(),
    number: input.number,
    page: input.page,
    type: input.type ?? '解答题',
    original: input.original,
    options: input.options ?? [],
    answer: input.answer ?? '',
    steps: input.steps ?? [],
    knowledgePoints: input.knowledgePoints ?? [],
    formulas: input.formulas ?? [],
    source: input.source ?? '',
    analysis: input.analysis ?? '',
    image: input.image ?? null,
    sourceImageId: input.sourceImageId ?? null,
    bbox: input.bbox ?? null,
    confidence: input.confidence ?? 'high',
    subjectKind: input.subjectKind ?? 'stem',
    createdAt: now(),
  };
}

function step(title: string, explanation: string) {
  return { id: randomUUID(), title, explanation };
}

function point(name: string, explanation: string, formula?: string) {
  return { id: randomUUID(), name, explanation, ...(formula ? { formula } : {}) };
}

function formula(name: string, latex: string, plain: string, usage: string) {
  return { id: randomUUID(), name, latex, plain, usage };
}

function highlight(input: {
  text: string;
  note: string;
  page: number;
  book: string;
  bbox: [number, number, number, number];
  image?: string | null;
  sourceImageId?: string | null;
}): HighlightItem {
  return {
    id: randomUUID(),
    text: input.text,
    note: input.note,
    page: input.page,
    book: input.book,
    image: input.image ?? null,
    sourceImageId: input.sourceImageId ?? null,
    bbox: input.bbox,
    createdAt: now(),
  };
}

function mindMap(title: string, children: MindMapNode['children']): MindMapNode {
  return { id: randomUUID(), title, children };
}

function node(title: string, children: MindMapNode['children'] = []): MindMapNode {
  return { id: randomUUID(), title, children };
}

function requireDemoImage(subject: '数学' | '英语', file: string): string {
  const target = path.join(dataPaths().demoDir, '示例图片', subject, file);
  if (!fs.existsSync(target)) {
    throw new Error(`缺少示例图片：${target}`);
  }
  return target;
}

function importPages(
  notebook: Notebook,
  files: { file: string; page: number }[],
  subject: '数学' | '英语',
): SourceImage[] {
  return files.map(({ file, page }) => {
    const image = importImageFile(notebook.id, requireDemoImage(subject, file), page);
    image.status = 'done';
    image.analyzedAt = now();
    return image;
  });
}

function cropFor(
  notebookId: string,
  image: SourceImage,
  bbox: [number, number, number, number],
  label: string,
): string | null {
  return cropRegion(notebookId, image.relPath, bbox, `demo-${label}`, 'crops');
}

function mathNotebook(): Notebook {
  const notebook = createNotebook({
    name: '高等数学 · 导数与立体几何',
    subject: 'math',
    kind: 'stem',
    bookName: '高等数学（上册）',
    startPage: 46,
    pageStep: 1,
    questionHint: '重点看 P.47 第 7 题、P.52 第 12 题',
  });
  const images = importPages(
    notebook,
    [
      { file: 'math-01.jpg', page: 46 },
      { file: 'math-02.jpg', page: 47 },
      { file: 'math-03.jpg', page: 52 },
    ],
    '数学',
  );
  notebook.sourceImages = images;

  const page46 = section('3.2 函数的单调性与极值', 46, [
    item('text', '利用导数研究函数的单调性，是导数应用的重要内容。'),
    item('text', '定理 3.2.1（单调性判定定理）：设函数 f(x) 在闭区间 [a,b] 上连续，在开区间 (a,b) 内可导。'),
    item('bullet', '如果在 (a,b) 内 f′(x) > 0，那么 f(x) 在 [a,b] 上单调递增；'),
    item('bullet', '如果在 (a,b) 内 f′(x) < 0，那么 f(x) 在 [a,b] 上单调递减。'),
    item('callout', '注：若 f′(x) ≥ 0（或 ≤ 0），且等号仅在有限个点处成立，则上述结论仍然成立。'),
    item('formula', '单调性判定', {
      latex: "f'(x)>0\\ \\Rightarrow\\ f(x)\\ \\text{在}\\ [a,b]\\ \\text{上单调递增}",
      plain: 'f′(x) > 0 ⇒ f(x) 在 [a,b] 上单调递增',
    }),
  ]);
  const page46b = section('极值的必要条件和求极值步骤', 46, [
    item('text', '定理 3.2.2（极值的必要条件）：设函数 f(x) 在点 x₀ 的某邻域内可导，且在 x₀ 处取得极值，则 f′(x₀) = 0。使 f′(x) = 0 的点称为函数的驻点。'),
    item('callout', '注意：定理 3.2.2 的逆命题不成立。例如 f(x) = x³ 在 x = 0 处有 f′(0) = 0，但 x = 0 不是极值点。'),
    item('bullet', '求出导数 f′(x)，令 f′(x) = 0，求出全部驻点，并找出导数不存在的点。'),
    item('bullet', '判断这些点两侧 f′(x) 的符号：若左正右负，则取得极大值；若左负右正，则取得极小值。'),
  ]);

  const q7BBox: [number, number, number, number] = [0.08, 0.687, 0.84, 0.08];
  const q7 = question({
    number: '7',
    page: 47,
    type: '解答题',
    original:
      '已知函数 f(x) = x³ − 3ax + 1 在 x = 1 处取得极值，求 a 的值，并判断该极值是极大值还是极小值。',
    answer: 'a = 1，且 x = 1 处取得极小值 f(1) = −1。',
    steps: [
      step(
        '利用极值必要条件求参数',
        'f′(x) = 3x² − 3a。函数在 x = 1 处可导且取得极值，所以 f′(1) = 0，即 3 − 3a = 0，解得 a = 1。',
      ),
      step(
        '回代参数，检验极值类型',
        '当 a = 1 时，f′(x) = 3x² − 3 = 3(x − 1)(x + 1)。在 x = 1 左侧 f′(x) < 0，右侧 f′(x) > 0，所以函数先减后增，x = 1 为极小值点。',
      ),
      step(
        '求极值',
        'f(1) = 1³ − 3 × 1 + 1 = −1，因此极小值为 −1。',
      ),
      step(
        '结论',
        'a = 1；x = 1 是极小值点，极小值为 f(1) = −1。',
      ),
    ],
    knowledgePoints: [
      point(
        '可导函数极值的必要条件',
        '可导函数在极值点处的导数为 0，这是“极值点 ⇒ 驻点”的方向，常用来建立含参方程。',
        'f′(x₀) = 0',
      ),
      point(
        '一阶导数符号判别法',
        '在驻点两侧判断 f′(x) 的符号变化：左正右负为极大值，左负右正为极小值。',
      ),
      point(
        '含参三次函数',
        '把参数 a 代入 f′(x) 后因式分解，可以直观看到驻点两侧的符号。',
      ),
    ],
    formulas: [
      formula('幂函数求导', "(x^n)' = n x^{n-1}", '(xⁿ)′ = n·xⁿ⁻¹', '对 x³ 求导得到 3x²，对 −3ax 求导得到 −3a。'),
      formula('极值必要条件', "f'(x_0)=0", 'f′(x₀) = 0', '由 x = 1 是极值点列出 3 − 3a = 0。'),
      formula('一阶导数判别', "f'(x): +\\to 0 \\to -\\ \\Rightarrow\\ \\text{极大值}", 'f′(x)：+ → 0 → − ⇒ 极大值；− → 0 → + ⇒ 极小值', '用 x = 1 两侧的符号判断极值类型。'),
    ],
    bbox: q7BBox,
    sourceImageId: images[1].id,
    analysis: '这题的关键是“极值点必为驻点”，但求出参数后必须回代检验，否则只能说明候选点，不能说明极值类型。',
  });
  q7.image = cropFor(notebook.id, images[1], q7BBox, 'math-q7');

  const mathSections = [page46, page46b, section('例题 3.2.3：三次函数的单调区间与极值', 47, [
    item('text', '求 f(x) = x³ − 3x² + 2 的单调区间与极值。'),
    item('bullet', 'f′(x) = 3x² − 6x = 3x(x − 2)，令 f′(x) = 0 得 x = 0 或 x = 2。'),
    item('bullet', '列表判号：在 (−∞,0) 与 (2,+∞) 上 f′(x) > 0，函数递增；在 (0,2) 上 f′(x) < 0，函数递减。'),
    item('bullet', '极大值 f(0) = 2，极小值 f(2) = −2。'),
  ])];

  const q12BBox: [number, number, number, number] = [0.07, 0.255, 0.86, 0.335];
  const q12 = question({
    number: '12',
    page: 52,
    type: '解答题',
    original:
      '在长方体 ABCD-A₁B₁C₁D₁ 中，AB = 2，AD = 2，AA₁ = 3，求直线 A₁C 与平面 ABCD 所成角的正弦值。',
    answer: 'sin θ = 3√17 / 17。',
    steps: [
      step(
        '找斜线在平面内的射影',
        'A₁ 在底面 ABCD 上的射影是 A，所以直线 A₁C 在平面 ABCD 内的射影是 AC，直线 A₁C 与平面所成的角就是 ∠A₁CA。',
      ),
      step(
        '求底面矩形的对角线 AC',
        '底面 ABCD 中 AB = 2，AD = 2，所以 AC = √(AB² + AD²) = √(4 + 4) = 2√2。',
      ),
      step(
        '在直角三角形 A₁AC 中求斜边',
        'AA₁ 垂直于底面，所以 AA₁ ⊥ AC。A₁C = √(AA₁² + AC²) = √(9 + 8) = √17。',
      ),
      step(
        '利用正弦定义求线面角',
        'sin θ = A₁A / A₁C = 3 / √17 = 3√17 / 17，因此直线 A₁C 与平面 ABCD 所成角的正弦值为 3√17 / 17。',
      ),
    ],
    knowledgePoints: [
      point('直线与平面所成角的定义', '斜线与它在平面内的射影所成的锐角，就是这条直线与平面所成的角。'),
      point('射影的确定', '长方体中 A₁A 垂直于底面，所以 A 是 A₁ 在底面上的射影，A₁C 的射影是 AC。'),
      point('空间直角三角形的勾股关系', 'PA ⊥ 平面 α 且 A、B 在平面内时，PA、AB、PB 构成直角三角形。', 'PB² = PA² + AB²'),
    ],
    formulas: [
      formula('线面角的正弦', "\\sin\\theta = \\frac{A_1A}{A_1C}", 'sin θ = A₁A / A₁C', '垂线段是 AA₁，斜线段是 A₁C。'),
      formula('矩形对角线', "AC=\\sqrt{AB^2+AD^2}", 'AC = √(AB² + AD²)', '得到 AC = 2√2。'),
      formula('勾股定理', "A_1C^2 = AA_1^2 + AC^2", 'A₁C² = AA₁² + AC²', '求出 A₁C = √17。'),
    ],
    bbox: q12BBox,
    sourceImageId: images[2].id,
    analysis: '求线面角的核心是“射影 + 直角三角形”，不要直接对空间线段用正弦。题目中 AA₁ ⊥ 底面是找到射影的关键。',
  });
  q12.image = cropFor(notebook.id, images[2], q12BBox, 'math-q12');

  const hi1BBox: [number, number, number, number] = [0.16, 0.331, 0.76, 0.027];
  const hi2BBox: [number, number, number, number] = [0.16, 0.371, 0.76, 0.027];
  const hi3BBox: [number, number, number, number] = [0.16, 0.195, 0.42, 0.028];
  const hi4BBox: [number, number, number, number] = [0.09, 0.315, 0.67, 0.065];
  const highlights: HighlightItem[] = [
    highlight({
      text: '如果在 (a,b) 内 f′(x) > 0，那么 f(x) 在 [a,b] 上单调递增。',
      note: '黄色荧光笔 · 单调性判定核心',
      page: 46,
      book: '高等数学（上册）',
      bbox: hi1BBox,
      image: cropFor(notebook.id, images[0], hi1BBox, 'math-hi1'),
      sourceImageId: images[0].id,
    }),
    highlight({
      text: '如果在 (a,b) 内 f′(x) < 0，那么 f(x) 在 [a,b] 上单调递减。',
      note: '绿色荧光笔 · 与递增情形对照记忆',
      page: 46,
      book: '高等数学（上册）',
      bbox: hi2BBox,
      image: cropFor(notebook.id, images[0], hi2BBox, 'math-hi2'),
      sourceImageId: images[0].id,
    }),
    highlight({
      text: 'f′(x) = 3x² − 6x = 3x(x − 2)',
      note: '黄色荧光笔 · 先因式分解再判号，考试重点',
      page: 47,
      book: '高等数学（上册）',
      bbox: hi3BBox,
      image: cropFor(notebook.id, images[1], hi3BBox, 'math-hi3'),
      sourceImageId: images[1].id,
    }),
    highlight({
      text: '求直线 A₁C 与平面 ABCD 所成角的正弦值',
      note: '黄色荧光笔 · 关键条件；页边蓝笔写「找射影」',
      page: 52,
      book: '高等数学（上册）',
      bbox: hi4BBox,
      image: cropFor(notebook.id, images[2], hi4BBox, 'math-hi4'),
      sourceImageId: images[2].id,
    }),
  ];

  notebook.sections = [...mathSections, section('8.4 直线与平面所成的角', 52, [
    item('text', '直线与平面所成的角是空间角的一种，它的取值范围是 [0°,90°]。求线面角的关键，是找到直线在平面内的射影，再在直角三角形中计算。'),
    item('callout', '提示：一般先确定斜线在平面内的射影，再利用直角三角形中的正弦值计算。'),
    item('formula', '线面角的正弦', {
      latex: '\\sin\\theta = \\frac{\\text{垂直距离}}{\\text{斜线段长}}',
      plain: 'sin θ = 垂直距离 / 斜线段长',
    }),
  ])];
  notebook.questions = [q7, q12];
  notebook.highlights = highlights;
  notebook.usage = { promptTokens: 15830, completionTokens: 5120, calls: 3 };
  notebook.mindmap = mindMap('导数与立体几何', [
    node('单调性判定', [
      node('f′(x) > 0 → 递增'),
      node('f′(x) < 0 → 递减'),
      node('等号仅在有限点成立'),
    ]),
    node('极值', [
      node('必要条件 f′(x₀) = 0'),
      node('二阶导判别', [node('f″ > 0 → 极小值'), node('f″ < 0 → 极大值')]),
      node('不可导点也要检查'),
    ]),
    node('求极值步骤', [node('求导'), node('解 f′(x) = 0 找驻点'), node('判号 / 二阶导'), node('算极值')]),
    node('线面角', [
      node('找射影'),
      node('构造直角三角形'),
      node('sin θ = 垂距 / 斜边'),
    ]),
    node('易错点', [
      node('f′ = 0 只是候选点'),
      node('极值 ≠ 最值'),
      node('先看定义域'),
    ]),
  ]);
  notebook.mindmapAt = now();
  notebook.status = 'ready';
  return saveNotebook(notebook);
}

function englishNotebook(): Notebook {
  const notebook = createNotebook({
    name: '高中英语 · Unit 3 阅读与语法',
    subject: 'english',
    kind: 'english',
    bookName: '高中英语阅读训练 · Unit 3',
    startPage: 18,
    pageStep: 1,
    questionHint: 'P.18 阅读 1–3，P.19 语法填空 4–6',
  });
  const images = importPages(
    notebook,
    [
      { file: 'english-01.jpg', page: 18 },
      { file: 'english-02.jpg', page: 19 },
    ],
    '英语',
  );
  notebook.sourceImages = images;

  const q1BBox: [number, number, number, number] = [0.08, 0.445, 0.86, 0.15];
  const q2BBox: [number, number, number, number] = [0.08, 0.595, 0.86, 0.12];
  const q3BBox: [number, number, number, number] = [0.08, 0.725, 0.86, 0.135];
  const q4BBox: [number, number, number, number] = [0.08, 0.195, 0.85, 0.04];
  const q5BBox: [number, number, number, number] = [0.08, 0.247, 0.85, 0.045];
  const q6BBox: [number, number, number, number] = [0.08, 0.297, 0.85, 0.045];

  const questions: QuestionItem[] = [
    question({
      number: '1',
      page: 18,
      type: '阅读理解 · 主旨大意',
      original: 'What is the main idea of the passage?',
      options: [
        'A. Big changes are necessary for personal growth.',
        'B. Small habits repeated daily can lead to big improvement.',
        'C. Reading before bed is the best way to build a habit.',
        'D. People should avoid sudden bursts of effort.',
      ],
      answer: 'B. Small habits repeated daily can lead to big improvement.',
      source:
        '原文依据：The truth is that small habits, repeated every day, are far more powerful than sudden bursts of effort.（P.18 第 1 段）',
      analysis:
        'A 把“改变”绝对化为“必须是大改变”，与作者观点相反；C 将文中的一个例子当成主旨；D 曲解了作者对“突发努力”的比较，作者只是说小习惯更有力量，并未说必须避免突发努力。',
      steps: [
        step('定位主题句', '文章首段直接给出主旨句，后文用阅读和散步的例子支撑。'),
        step('同义替换', '选项 B 的 small habits repeated daily 对应原文 small habits, repeated every day；big improvement 对应 more powerful。'),
      ],
      knowledgePoints: [
        point('主旨大意题', '优先关注首段、末段和段落主题句，正确选项通常是原文主旨的同义改写。'),
        point('同义替换', 'small habits → repeated daily；more powerful → lead to big improvement。'),
      ],
      bbox: q1BBox,
      sourceImageId: images[0].id,
    }),
    question({
      number: '2',
      page: 18,
      type: '阅读理解 · 细节理解',
      original: 'Why are small habits easy to keep?',
      options: [
        'A. They take very little time and are hard to skip.',
        'B. They bring more excitement than big changes.',
        'C. They can be finished within a single day.',
        'D. They are often praised by other people.',
      ],
      answer: 'A. They take very little time and are hard to skip.',
      source:
        '原文依据：Small habits also protect us from failure, because they ask so little that we rarely find an excuse to skip them.（P.18 第 2 段）',
      analysis:
        '原文说小习惯“要求很少”，所以我们“很少找到借口跳过”，这与 A 的 take very little time / hard to skip 对应。B、C、D 在文中都没有依据。',
      steps: [
        step('定位关键词', '根据 easy to keep 回到原文寻找“容易坚持”的原因。'),
        step('核对选项', 'ask so little ⇒ take very little time；rarely find an excuse to skip ⇒ hard to skip。'),
      ],
      knowledgePoints: [
        point('细节理解题', '先根据题干关键词定位原文，再逐项比对，警惕无中生有和偷换概念。'),
        point('因果关系', 'because 引导原因状语从句，是本题答案的直接依据。'),
      ],
      bbox: q2BBox,
      sourceImageId: images[0].id,
    }),
    question({
      number: '3',
      page: 18,
      type: '阅读理解 · 推理判断',
      original: 'What does the author suggest we do in the end?',
      options: [
        'A. Start one small action and connect it to a routine.',
        'B. Wait for the right moment to change our lives.',
        'C. Spend a whole year reading as many books as possible.',
        'D. Give up big goals and focus on sudden effort.',
      ],
      answer: 'A. Start one small action and connect it to a routine.',
      source:
        '原文依据：Choose one small action, tie it to something you already do, and let time do the rest.（P.18 第 2 段末句）',
      analysis:
        '末句是作者的建议：选一个小行动，把它绑定到已有习惯上。tie it to something you already do 正是 A 中 connect it to a routine 的同义表达。',
      steps: [
        step('定位建议句', '关注文章结尾的情态动词祈使句 Choose…, tie…。'),
        step('识别同义改写', 'tie A to B → connect A to B；something you already do → routine。'),
      ],
      knowledgePoints: [
        point('推理判断题', '作者的建议常出现在结尾，注意祈使句和情态动词。'),
        point('词组 tie ... to ...', '把……与……联系起来；对应选项中的 connect ... to ...。'),
      ],
      bbox: q3BBox,
      sourceImageId: images[0].id,
    }),
    question({
      number: '4',
      page: 19,
      type: '语法填空',
      original: 'By the time he arrived, the meeting ______ (start).',
      options: [],
      answer: 'had started',
      source:
        '语法依据：By the time + 一般过去时从句，主句表示“过去的过去”，用过去完成时 had + 过去分词。教材 P.19 第 4 题。',
      analysis:
        '从句 he arrived 是一般过去时，主句动作“会议开始”发生在 arrived 之前，因此用过去完成时 had started。',
      knowledgePoints: [
        point('过去完成时', '表示在过去某一时间或动作之前已经完成的动作，结构为 had + 过去分词。'),
        point('By the time 句型', 'By the time + 过去时，主句常用过去完成时；By the time + 现在时，主句常用现在完成时。'),
      ],
      bbox: q4BBox,
      sourceImageId: images[1].id,
    }),
    question({
      number: '5',
      page: 19,
      type: '语法填空',
      original: 'The new library ______ (build) last year, and it is now open to the public.',
      options: [],
      answer: 'was built',
      source:
        '语法依据：last year 是一般过去时的时间标志；library 与 build 之间是被动关系，故用一般过去时的被动语态 was/were + 过去分词。教材 P.19 第 5 题。',
      analysis:
        '主语 The new library 是动作 build 的承受者，且时间是 last year，所以用一般过去时被动语态 was built。',
      knowledgePoints: [
        point('一般过去时的被动语态', '结构为 was/were + 过去分词，强调过去发生的被动动作。'),
        point('主谓一致', 'The new library 是单数，be 动词用 was。'),
      ],
      bbox: q5BBox,
      sourceImageId: images[1].id,
    }),
    question({
      number: '6',
      page: 19,
      type: '语法填空',
      original: 'I ______ (read) the book twice, so I can tell you the ending.',
      options: [],
      answer: 'have read',
      source:
        '语法依据：twice 强调“到目前为止”的阅读经历，且对现在有影响（所以能讲结局），用现在完成时 have/has + 过去分词。教材 P.19 第 6 题。',
      analysis:
        'twice 表示从过去到现在的经历，so I can tell you the ending 说明动作对现在有影响，因此用现在完成时 have read。',
      knowledgePoints: [
        point('现在完成时', '表示过去发生的动作对现在造成的影响，或从过去持续到现在的经历。'),
        point('时间状语 twice / so far / already', '这些词常与现在完成时连用。'),
      ],
      bbox: q6BBox,
      sourceImageId: images[1].id,
    }),
  ];

  for (const q of questions) {
    q.subjectKind = 'english';
    const image = q.sourceImageId === images[0].id ? images[0] : images[1];
    if (q.bbox) q.image = cropFor(notebook.id, image, q.bbox, `eng-q${q.number}`);
  }

  const e1BBox: [number, number, number, number] = [0.09, 0.148, 0.85, 0.07];
  const e2BBox: [number, number, number, number] = [0.09, 0.362, 0.85, 0.05];
  const e3BBox: [number, number, number, number] = [0.925, 0.19, 0.07, 0.15];
  const highlights: HighlightItem[] = [
    highlight({
      text: 'The truth is that small habits, repeated every day, are far more powerful than sudden bursts of effort.',
      note: '黄色荧光笔 · 主题句；页边红笔写「主题句」',
      page: 18,
      book: '高中英语阅读训练 · Unit 3',
      bbox: e1BBox,
      image: cropFor(notebook.id, images[0], e1BBox, 'eng-hi1'),
      sourceImageId: images[0].id,
    }),
    highlight({
      text: 'This is the compound interest of personal growth.',
      note: '绿色荧光笔 · 比喻：复利 = 长期积累',
      page: 18,
      book: '高中英语阅读训练 · Unit 3',
      bbox: e2BBox,
      image: cropFor(notebook.id, images[0], e2BBox, 'eng-hi2'),
      sourceImageId: images[0].id,
    }),
    highlight({
      text: '过去完成时？',
      note: '蓝色手写批注 · 提示第 4 题的时态判断',
      page: 19,
      book: '高中英语阅读训练 · Unit 3',
      bbox: e3BBox,
      image: cropFor(notebook.id, images[1], e3BBox, 'eng-hi3'),
      sourceImageId: images[1].id,
    }),
  ];

  notebook.sections = [
    section('The Power of Small Habits · 阅读精读', 18, [
      item('text', '主旨：小习惯每天重复，比一时的爆发更有力量。习惯小到可以立刻开始，因此更难放弃。'),
      item('bullet', 'habit n. 习惯；repeated adj. 反复的；bursts of effort 一时的努力'),
      item('bullet', 'compound interest 复利 → 文中比喻个人成长的长期积累'),
      item('callout', '主题句：The truth is that small habits, repeated every day, are far more powerful than sudden bursts of effort.'),
      item('text', '结尾行动建议：Choose one small action, tie it to something you already do, and let time do the rest.'),
    ]),
    section('语法填空：时态与语态', 19, [
      item('bullet', '过去完成时：had + 过去分词，表示“过去的过去”。'),
      item('bullet', '一般过去时被动语态：was/were + 过去分词，主语是动作承受者。'),
      item('bullet', '现在完成时：have/has + 过去分词，强调经历或对现在的影响。'),
      item('callout', 'TIP：先判断所缺成分，再根据时间状语确定时态；括号中给出动词时还要考虑语态和词形变化。'),
    ]),
  ];
  notebook.questions = questions;
  notebook.highlights = highlights;
  notebook.usage = { promptTokens: 9380, completionTokens: 3120, calls: 2 };
  notebook.mindmap = mindMap('Unit 3 脉络', [
    node('主题', [node('小习惯 × 每日重复'), node('复利式成长'), node('行动建议：绑定已有习惯')]),
    node('阅读策略', [node('主旨看首段主题句'), node('细节题定位原句'), node('选项警惕偷换概念')]),
    node('重点词汇', [node('habit 习惯'), node('bursts of effort 一时努力'), node('compound interest 复利'), node('tie ... to ... 把…绑定到…')]),
    node('语法', [node('过去完成时', [node('had + 过去分词'), node('By the time + 过去时')]), node('一般过去时被动', [node('was/were + 过去分词')]), node('现在完成时', [node('have/has + 过去分词'), node('twice / so far')])]),
    node('写作迁移', [node('举例 + 对比'), node('结尾给出可行动建议')]),
  ]);
  notebook.mindmapAt = now();
  notebook.status = 'ready';
  return saveNotebook(notebook);
}

export async function importDemoNotebooks(): Promise<Notebook[]> {
  try {
    const existing = listNotebooks().filter((row) =>
      ['高等数学 · 导数与立体几何', '高中英语 · Unit 3 阅读与语法'].includes(row.name),
    );
    if (existing.length === 2) {
      return existing
        .map((row) => loadNotebook(row.id))
        .filter((row): row is Notebook => Boolean(row));
    }
    const math = mathNotebook();
    const english = englishNotebook();
    const reloaded = [loadNotebook(math.id), loadNotebook(english.id)].filter(
      (row): row is Notebook => Boolean(row),
    );
    if (!reloaded.length) throw new Error('示例笔记本写入失败');
    log.info('示例笔记本已导入');
    return reloaded;
  } catch (error) {
    log.error(`导入示例失败：${String(error)}`);
    throw error;
  }
}
