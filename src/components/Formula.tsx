import { useMemo } from 'react';
import katex from 'katex';
import { stripLatexDelimiters } from '../lib/format';
import { wrapBareMath } from '@shared/math';

export function Formula({
  latex,
  plain,
  block = false,
  className,
}: {
  latex?: string;
  plain?: string;
  block?: boolean;
  className?: string;
}) {
  const html = useMemo(() => {
    const source = stripLatexDelimiters(latex || '');
    if (!source) return null;
    try {
      return katex.renderToString(source, {
        throwOnError: false,
        displayMode: block,
        output: 'html',
        strict: 'ignore',
      });
    } catch {
      return null;
    }
  }, [latex, block]);

  if (!html) {
    return <span className={`formula-plain${className ? ` ${className}` : ''}`}>{plain || latex || '—'}</span>;
  }
  return (
    <span
      className={`formula${block ? ' formula--block' : ''}${className ? ` ${className}` : ''}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

interface RichSegment {
  type: 'text' | 'math';
  value: string;
}

function parseRichText(text: string): RichSegment[] {
  const segments: RichSegment[] = [];
  // 历史数据/模型输出里有大量「打字公式」（x²、lim(x→∞)、1/x…），
  // 先在应用内也把它们包成 $...$，卡片里就能和 Word 一样渲染成 KaTeX。
  const source = wrapBareMath(text);
  // 支持 $...$ 与 \(...\) 两种行内公式写法
  const regex = /\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: source.slice(lastIndex, match.index) });
    }
    const latex = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (latex) segments.push({ type: 'math', value: latex });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < source.length) segments.push({ type: 'text', value: source.slice(lastIndex) });
  // 少数模型会丢掉 \( \)，只剩裸露的 LaTeX 命令；若命令之后没有中文，
  // 就把“前缀文字 + 公式”拆开渲染，避免在卡片里看到原始代码。
  if (segments.length === 1 && segments[0].type === 'text') {
    const firstCommand = source.search(/\\[a-zA-Z]+/);
    if (firstCommand > 0) {
      const suffix = source.slice(firstCommand).trim();
      if (!/[\u4e00-\u9fff]/.test(suffix)) {
        return [
          { type: 'text', value: source.slice(0, firstCommand) },
          { type: 'math', value: suffix },
        ];
      }
    }
  }
  return segments.length ? segments : [{ type: 'text', value: source }];
}

/** 把普通文字中的 $...$ 行内公式渲染出来，其余保持原文。 */
export function InlineRichText({ text }: { text: string }) {
  const segments = useMemo(() => parseRichText(text), [text]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === 'math' ? (
          <Formula key={`m-${index}`} latex={segment.value} />
        ) : (
          <span key={`t-${index}`}>{segment.value}</span>
        ),
      )}
    </>
  );
}
