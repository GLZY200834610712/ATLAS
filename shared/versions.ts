/**
 * ATLAS v1.5 · 版本常量（缓存失效 / 溯源审计用）
 *
 * 规则：任何提示词、模型调用结构或缓存语义变化时，递增对应版本号，
 * 旧缓存会因版本不匹配自动失效，避免错误复用历史识别结果。
 */

/** 主识别 + 截图恢复等所有模型调用的提示词/结构版本。 */
export const PROMPT_VERSION = '2026-12-v1.5.0';

/** 图片方向本地算法版本（写入方向记录日志，便于排查历史数据）。 */
export const ORIENTATION_ALGO_VERSION = 'local-v1.4.2';

/** 截图六阶段恢复引擎版本。 */
export const CROP_ENGINE_VERSION = 'v1.5.0';

/** 人工截图数据语义版本。 */
export const MANUAL_SCREENSHOT_VERSION = 1;
