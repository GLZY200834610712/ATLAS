/**
 * 题目识别码：由题目 UUID 稳定派生，不依赖数组顺序，重新识别/移动题目后仍可找回。
 * 展示格式：ATL-XXXXXXXXXXXX（12 位十六进制）
 */
export function questionCode(questionId: string | null | undefined): string {
  const raw = typeof questionId === 'string' ? questionId.replace(/[^0-9a-zA-Z]/g, '').toUpperCase() : '';
  if (!raw) return 'ATL-UNKNOWN';
  return `ATL-${raw.slice(0, 12)}`;
}

/** 允许用户输入带/不带 ATL- 前缀、大小写混合、带空格或连字符的识别码。 */
export function normalizeQuestionCode(input: string | null | undefined): string {
  const raw = typeof input === 'string' ? input.replace(/[^0-9a-zA-Z]/g, '').toUpperCase() : '';
  const body = raw.startsWith('ATL') ? raw.slice(3) : raw;
  return body ? `ATL-${body.slice(0, 12)}` : '';
}
