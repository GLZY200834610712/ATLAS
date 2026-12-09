import { packager } from '@electron/packager';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, '.package', 'app');
const out = 'E:\\ATLAS\\01-程序';
const finalDir = path.join(out, 'ATLAS');

// 1. 清理 staging
fs.rmSync(path.join(root, '.package'), { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

// 2. 写入最小 package.json
fs.writeFileSync(
  path.join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'atlas',
      productName: 'ATLAS',
      version: '1.6.3',
      description: 'ATLAS · 把纸张，变成脉络。拍照笔记 / 理科题目 / 英语题 → Word 笔记与思维导图',
      main: 'main.cjs',
      author: 'ATLAS',
      license: 'MIT',
      private: true,
    },
    null,
    2,
  ),
  'utf8',
);

// 3. 复制构建产物
fs.copyFileSync(path.join(root, 'build', 'main.cjs'), path.join(stage, 'main.cjs'));
fs.copyFileSync(path.join(root, 'build', 'preload.cjs'), path.join(stage, 'preload.cjs'));
fs.cpSync(path.join(root, 'dist'), path.join(stage, 'dist'), { recursive: true });
fs.copyFileSync(path.join(root, 'assets', 'atlas-icon.png'), path.join(stage, 'atlas-icon.png'));

// 4. 打包
fs.rmSync(finalDir, { recursive: true, force: true });
console.log('[package] 开始打包，Electron zip 目录：E:\\ATLAS\\07-下载');
const paths = await packager({
  dir: stage,
  out,
  name: 'ATLAS',
  executableName: 'ATLAS',
  appVersion: '1.6.3',
  platform: 'win32',
  arch: 'x64',
  electronZipDir: 'E:\\ATLAS\\07-下载',
  electronVersion: '38.8.6',
  icon: path.join(root, 'assets', 'ATLAS.ico'),
  overwrite: true,
  asar: true,
  prune: false,
  derefSymlinks: false,
  win32metadata: {
    CompanyName: 'ATLAS',
    FileDescription: 'ATLAS 学习笔记',
    ProductName: 'ATLAS',
    OriginalFilename: 'ATLAS.exe',
    InternalName: 'ATLAS',
    LegalCopyright: 'ATLAS',
  },
});

console.log('[package] 完成：', paths);
// packager 输出通常是 out/ATLAS-win32-x64
const produced = paths[0];
if (produced && path.resolve(produced) !== path.resolve(finalDir)) {
  fs.rmSync(finalDir, { recursive: true, force: true });
  fs.renameSync(produced, finalDir);
}
console.log('[package] 最终目录：', finalDir);

// 根目录启动器（E:\ATLAS\ATLAS.exe）只负责拉起 01-程序\ATLAS\ATLAS.exe，
// 路径在重新打包后保持不变，无需每次重建；如需重建可运行：
//   powershell -ExecutionPolicy Bypass -File scripts\make-launcher.ps1
console.log('[package] 提示：根目录启动器无需重建（如缺失请运行 scripts/make-launcher.ps1）');


