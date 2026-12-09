# ATLAS 品牌资源（v1.6.3）

本目录所有 Logo 资源均来自用户提供的同一张 `atlas-logo-source.png` 母版，
由 `scripts/build-brand-assets.py` 去白底、裁切和分层生成，没有重新绘制图形。

- `atlas-logo-source.png`：用户提供的原始 Logo。
- `atlas-logo.png`：透明背景完整组合（图形 + ATLAS）。
- `atlas-logo.svg`：同母版位图的 SVG 包装（原图为光栅图，非重绘矢量）。
- `atlas-logo-black.png` / `atlas-logo-white.png`：黑白/反白版。
- `atlas-mark.png`：独立图形（不含 ATLAS 字样）。
- `atlas-mark.svg`：独立图形 SVG 包装。
- `book-vector.svg` / `book-vectors.json`：从原图提取的书本 SVG 矢量路径（开屏逐层遮罩使用）。
- `splash-knowledge-1..3.png`、`splash-letter-1..5.png`：知识结构与字母位图素材。
- `app-icon.png`：1024×1024 应用图标（白底圆角 + 原图图形）。
- `brand-geometry.json`：图形、字母的原始相对坐标，开屏按此比例组合。

重新生成：`python scripts/build-brand-assets.py`。

