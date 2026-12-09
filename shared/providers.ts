import type { LlmProtocol } from './types';

export interface ProviderPreset {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  model: string;
  visionModel: string;
  note: string;
  tag: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    visionModel: 'deepseek-flash',
    note: '视觉与文本统一，识别手写与解题都很稳',
    tag: '推荐',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1-mini',
    visionModel: 'gpt-4.1',
    note: '官方接口，视觉识别稳定',
    tag: '推荐',
  },
  {
    id: 'qwen',
    name: '通义千问',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    visionModel: 'qwen-vl-max',
    note: '国内直连，视觉模型性价比高',
    tag: '国内',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-plus',
    visionModel: 'glm-4v-plus',
    note: '国内直连，中文手写识别好',
    tag: '国内',
  },
  {
    id: 'moonshot',
    name: 'Moonshot Kimi',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-latest',
    visionModel: 'kimi-latest',
    note: '兼容 OpenAI 协议',
    tag: '国内',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    visionModel: 'gemini-2.5-flash',
    note: '原生 Gemini 协议，图片识别强',
    tag: '海外',
  },
  {
    id: 'custom',
    name: '自定义接口',
    protocol: 'openai',
    baseUrl: '',
    model: '',
    visionModel: '',
    note: '任何 OpenAI 兼容的 Chat Completions 接口',
    tag: '自定义',
  },
];

export function presetOf(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}
