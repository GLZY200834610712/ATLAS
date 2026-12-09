import type { SubjectId, SubjectKind, SubjectMeta } from './types';

export const SUBJECTS: SubjectMeta[] = [
  { id: 'math', name: '数学', short: '数', kind: 'stem', color: '#3b82f6', gradient: ['#5fa8ff', '#3b6df6'] },
  { id: 'physics', name: '物理', short: '物', kind: 'stem', color: '#8b5cf6', gradient: ['#a78bfa', '#6d5df6'] },
  { id: 'chemistry', name: '化学', short: '化', kind: 'stem', color: '#10b981', gradient: ['#34d399', '#0a9f70'] },
  { id: 'biology', name: '生物', short: '生', kind: 'stem', color: '#14b8a6', gradient: ['#2dd4bf', '#0d9488'] },
  { id: 'english', name: '英语', short: '英', kind: 'english', color: '#f59e0b', gradient: ['#fbbf24', '#f97316'] },
  { id: 'chinese', name: '语文', short: '语', kind: 'notes', color: '#ef4444', gradient: ['#fb7185', '#e11d48'] },
  { id: 'other', name: '其他', short: '记', kind: 'notes', color: '#64748b', gradient: ['#94a3b8', '#64748b'] },
];

export function subjectMeta(id: SubjectId): SubjectMeta {
  return SUBJECTS.find((s) => s.id === id) ?? SUBJECTS[SUBJECTS.length - 1];
}

export function defaultKindFor(id: SubjectId): SubjectKind {
  return subjectMeta(id).kind;
}

/** 展示用学科名：用户自定义名称优先。 */
export function subjectLabel(id: SubjectId, customSubject?: string | null): string {
  const custom = (customSubject ?? '').trim();
  return custom || subjectMeta(id).name;
}

export const KIND_LABEL: Record<SubjectKind, string> = {
  notes: '笔记',
  stem: '理科题目',
  english: '英语题目',
};

export const KIND_DESC: Record<SubjectKind, string> = {
  notes: '把书页、手写笔记整理成结构化电子笔记，保留画书内容与页码。',
  stem: '先录原题，再给分步解析、步骤说明、知识点和运用公式。',
  english: '保留题目原图，直接给出答案、依据与出处。',
};
