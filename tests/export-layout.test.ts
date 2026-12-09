/**
 * v1.6.1 · ATLAS Word 报告排版规范回归测试
 *
 * 覆盖：
 * - 封面：大号 ATLAS 字标、报告标题、STUDY REPORT、双列元数据、品牌宣言；
 * - 正文：页眉报告名/日期、页脚页码、章节英文标识、楷体 + 加粗默认样式；
 * - 长标题不丢信息、封面页脚不挤占正文；
 * - 旧版「由 ATLAS 整理 · 拍照即笔记」不再出现。
 */

import fs from 'node:fs';
import type { TestContext } from './helpers';
import {
  docxVisibleText,
  makeTempDir,
  readDocxXml,
  readZipEntries,
  removeTempDir,
} from './helpers';
import { exportNotebookWord } from '../electron/lib/export-word';

function makeNotebook(name: string): any {
  return {
    id: 'layout-test',
    name,
    subject: 'other',
    customSubject: '管理学',
    kind: 'notes',
    bookName: '管理学原理',
    startPage: null,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    status: 'ready',
    createdAt: Date.UTC(2026, 11, 9, 2, 0, 0),
    updatedAt: Date.UTC(2026, 11, 9, 2, 0, 0),
    accent: null,
    sourceImages: [],
    sections: [
      {
        id: 's-1',
        heading: '计划的作用',
        level: 1,
        page: 115,
        items: [
          { id: 'i-1', type: 'text', content: '计划是管理者进行指挥的抓手。' },
          { id: 'i-2', type: 'bullet', content: '计划是降低未来不确定性的手段。' },
          { id: 'i-3', type: 'formula', content: 'x^2 + 1', latex: 'x^2+1', plain: 'x^2+1' },
        ],
      },
    ],
    questions: [
      {
        id: 'q-1',
        number: '1.1',
        page: 47,
        type: '简答题',
        original: '请说明计划的作用。',
        options: [],
        answerMissing: true,
        answer: '',
        steps: [{ title: '要点', explanation: '计划为组织提供方向。' }],
        knowledgePoints: [{ name: '计划职能', explanation: '计划是管理的基础。', formula: '' }],
        formulas: [],
        source: '',
        analysis: '计划为后续组织、领导、控制提供依据。',
        image: null,
        confidence: 'high',
        subjectKind: 'other',
        createdAt: 1,
      },
    ],
    highlights: [
      {
        id: 'h-1',
        text: '计划是管理的首要职能。',
        note: '重点',
        page: 115,
        book: '管理学原理',
        image: null,
        bbox: [0.1, 0.2, 0.5, 0.1],
        createdAt: 1,
      },
    ],
    stats: { images: 0, pages: 1, questions: 1, highlights: 1 },
  };
}

async function exportDocx(notebook: any): Promise<{ path: string; text: string; entries: Map<string, Buffer> }> {
  const outDir = makeTempDir('atlas-layout-');
  const result = await exportNotebookWord(notebook, {
    dataRoot: fs.existsSync('E:\\ATLAS') ? 'E:\\ATLAS' : process.cwd(),
    outDir,
  });
  const buffer = fs.readFileSync(result.path);
  return {
    path: result.path,
    text: docxVisibleText(readDocxXml(buffer)),
    entries: readZipEntries(buffer),
  };
}

function partText(entries: Map<string, Buffer>, partPrefix: string): string {
  const chunks: string[] = [];
  for (const [name, data] of entries) {
    if (!name.startsWith(partPrefix)) continue;
    chunks.push(docxVisibleText(data.toString('utf8')));
  }
  return chunks.join('\n');
}

export default async function run(t: TestContext): Promise<void> {
  const short = await exportDocx(makeNotebook('管理学'));
  t.section('封面：品牌标识与信息层级');
  for (const text of [
    'ATLAS',
    '管理学',
    'STUDY REPORT',
    'SUBJECT',
    'DATE',
    'PAGES',
    'SOURCE IMAGES',
    'QUESTIONS',
    'BOOK',
    'BOOK',
    '管理学原理',
  ]) {
    t.ok(short.text.includes(text), `封面应包含「${text}」`);
  }
  t.ok(partText(short.entries, 'word/footer').includes('记录所见，构建所知。'), '封面品牌宣言');
  t.ok(!short.text.includes('由 ATLAS 整理'), '旧版落款已移除');
  const coverFooter = partText(short.entries, 'word/footer');
  t.ok(coverFooter.includes('记录所见，构建所知。'), '品牌宣言在封面页脚');
  t.ok(partText(short.entries, 'word/header').includes('管理学'), '正文页眉含报告名');

  t.section('正文：章节、页眉页脚与字体规范');
  t.ok(short.text.includes('STUDY NOTES'), '章节英文标识');
  t.ok(short.text.includes('笔记精要'), '正文笔记标题');
  t.ok(short.text.includes('题目与解析'), '正文题目章节');
  t.ok(!short.text.includes('画书摘录'), '画书摘录章节已取消');
  t.ok(!short.text.includes('HIGHLIGHTS'), '封面不再展示画书统计');
  t.ok(short.text.includes('计划是降低未来不确定性的手段。'), '列表内容保留');
  t.ok(short.text.includes('请说明计划的作用。'), '题目内容保留');
  t.ok(short.text.includes('识别码') && short.text.includes('ATL-Q1'), '每道题输出稳定识别码');
  t.ok(
    !short.text.includes('听力音频不在图片中'),
    '数学/非听力题不应出现听力缺答案提示',
  );
  const footerRaw = [...short.entries]
    .filter(([name]) => /^word\/footer\d*\.xml$/.test(name))
    .map(([, data]) => data.toString('utf8'))
    .join('\n');
  t.ok(
    /w:instr="PAGE"|w:instrText[^>]*>\s*PAGE\s*</.test(footerRaw),
    '正文页脚有 PAGE 页码域',
  );
  const styles = short.entries.get('word/styles.xml')?.toString('utf8') ?? '';
  t.ok(styles.includes('w:eastAsia="楷体"'), '正文默认中文字体为楷体');
  t.ok(styles.includes('<w:b/>') && styles.includes('<w:bCs/>'), '正文默认加粗');
  const documentXml = short.entries.get('word/document.xml')?.toString('utf8') ?? '';
  const headerXml = [...short.entries]
    .filter(([name]) => /^word\/header\d*\.xml$/.test(name))
    .map(([, data]) => data.toString('utf8'))
    .join('\n');
  t.ok(documentXml.includes('<w:drawing'), '封面应嵌入新版品牌 Logo');
  t.ok(headerXml.includes('<w:drawing'), '正文页眉应嵌入小尺寸品牌 Logo');
  t.ok(documentXml.includes('w:eastAsia="微软雅黑"'), '封面使用现代无衬线中文字体');
  t.ok(documentXml.includes('w:ascii="Segoe UI"'), '封面使用现代无衬线西文字体');
  t.ok(documentXml.includes('STUDY REPORT'), '封面辅助标识写入文档');

  t.section('长标题：不丢信息且封面独立');
  const longTitle =
    '2026 年秋季学期管理学原理课程第十二章组织行为与激励理论复习笔记（含案例分析）';
  const long = await exportDocx(makeNotebook(`${longTitle}\n紧急补充`));
  t.ok(long.text.includes(longTitle), '长标题完整保留');
  t.ok(long.text.includes('紧急补充'), '标题第二行作为副标题保留');
  t.ok(!long.text.includes('由 ATLAS 整理'), '长标题封面也没有旧版落款');
  t.ok(partText(long.entries, 'word/footer').includes('记录所见，构建所知。'), '长标题封面宣言仍在页脚');
  // 清理临时目录（makeTempDir 生成在系统临时目录内）
  for (const item of [short, long]) {
    try {
      removeTempDir(fs.realpathSync(item.path).replace(/[\\/][^\\/]+$/, ''));
    } catch {
      /* 临时目录清理失败不影响断言 */
    }
  }
}
