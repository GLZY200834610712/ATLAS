// 一次性验证：用真实打包程序 + 真实数据根查询设置（不解密、不打印明文 Key），确认 API Key 仍在。
// 用法：node scripts/verify-api-key.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';

const exe = 'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe';
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: exe,
  env,
  timeout: 120000,
});

try {
  const page = await app.firstWindow({ timeout: 60000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(2500);
  const info = await page.evaluate(() => window.atlas.app.info());
  const settings = await page.evaluate(() => window.atlas.settings.get());
  console.log(JSON.stringify({
    version: info.version,
    packaged: info.packaged,
    dataRoot: info.dataRoot,
    hasApiKey: settings.hasApiKey,
    hasStoredKey: settings.hasStoredKey,
    apiKeyError: settings.apiKeyError,
    apiKeyPreviewTail: settings.apiKeyPreview,
    provider: settings.api.provider,
    model: settings.api.model,
    visionModel: settings.api.visionModel,
    baseUrl: settings.api.baseUrl,
  }, null, 2));
} finally {
  await app.close();
}
