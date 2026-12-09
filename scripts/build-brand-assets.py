#!/usr/bin/env python
"""基于用户提供的 ATLAS Logo 原图生成统一品牌资源。

原则：不重新绘制 Logo，只从原图去白底、裁切、分离图形/字母，保证所有场景
（开屏、Word、应用图标）使用同一张母版。

输入：src/assets/brand/atlas-logo-source.png
输出：同目录透明 PNG、开屏分阶段 PNG、app-icon.png、brand-geometry.json
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
BRAND = ROOT / "src" / "assets" / "brand"
SRC = BRAND / "atlas-logo-source.png"
NAVY = (11, 42, 90)  # 原图深海军蓝近似值
PAD = 12


def transparent_source() -> Image.Image:
    rgb = Image.open(SRC).convert("RGB")
    arr = np.asarray(rgb, dtype=np.int16)
    # 去白底：以最暗通道计算覆盖率，保留抗锯齿边缘，不改变图形比例。
    darkness = (255 - arr.min(axis=2)).astype(np.float32)
    alpha = np.clip((darkness - 6) * 255 / 210, 0, 255).astype(np.uint8)
    out = np.zeros((arr.shape[0], arr.shape[1], 4), dtype=np.uint8)
    out[..., 0] = NAVY[0]
    out[..., 1] = NAVY[1]
    out[..., 2] = NAVY[2]
    out[..., 3] = alpha
    return Image.fromarray(out, "RGBA")


def recolor(image: Image.Image, color: tuple[int, int, int]) -> Image.Image:
    arr = np.array(image)
    arr[..., 0] = color[0]
    arr[..., 1] = color[1]
    arr[..., 2] = color[2]
    return Image.fromarray(arr, "RGBA")


def bbox_alpha(image: Image.Image, threshold: int = 8) -> tuple[int, int, int, int]:
    alpha = np.array(image)[..., 3]
    ys, xs = np.where(alpha > threshold)
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def crop_with_pad(image: Image.Image, box: tuple[int, int, int, int], pad: int = 8) -> Image.Image:
    width, height = image.size
    x0, y0, x1, y1 = box
    return image.crop(
        (
            max(0, x0 - pad),
            max(0, y0 - pad),
            min(width, x1 + pad),
            min(height, y1 + pad),
        )
    )


def components(mask: np.ndarray, offset_x: int, offset_y: int) -> list[dict]:
    height, width = mask.shape
    seen = np.zeros_like(mask, dtype=bool)
    result: list[dict] = []
    for yy in range(height):
        for xx in range(width):
            if not mask[yy, xx] or seen[yy, xx]:
                continue
            stack = [(yy, xx)]
            seen[yy, xx] = True
            points: list[tuple[int, int]] = []
            while stack:
                cy, cx = stack.pop()
                points.append((cy, cx))
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < height and 0 <= nx < width and mask[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            stack.append((ny, nx))
            ys = [p[0] for p in points]
            xs = [p[1] for p in points]
            result.append(
                {
                    "x0": min(xs) + offset_x,
                    "y0": min(ys) + offset_y,
                    "x1": max(xs) + offset_x + 1,
                    "y1": max(ys) + offset_y + 1,
                    "area": len(points),
                    "points": [(cy + offset_y, cx + offset_x) for cy, cx in points],
                }
            )
    return result


def component_image(source: Image.Image, comp: dict, canvas: tuple[int, int, int, int]) -> Image.Image:
    """把同一画布区域内的单个连通块抠出来，保持绝对坐标不变。"""
    x0, y0, x1, y1 = canvas
    width, height = x1 - x0, y1 - y0
    mask = np.zeros((height, width), dtype=np.uint8)
    for cy, cx in comp["points"]:
        mask[cy - y0, cx - x0] = 255
    layer = source.crop(canvas)
    alpha = np.array(layer)[..., 3]
    alpha = (alpha.astype(np.uint16) * mask.astype(np.uint16) // 255).astype(np.uint8)
    out = np.array(layer)
    out[..., 3] = alpha
    return Image.fromarray(out, "RGBA")


def main() -> None:
    source = transparent_source()
    source_rgb = np.asarray(Image.open(SRC).convert("RGB"))
    dark = source_rgb.min(axis=2) < 180
    full_box = bbox_alpha(source, threshold=24)
    # 找图形与文字之间的空行，按行切分，不依赖硬编码坐标。
    rows = dark.sum(axis=1)
    runs: list[tuple[int, int]] = []
    start = None
    for y, value in enumerate(rows):
        if value > 0 and start is None:
            start = y
        elif value == 0 and start is not None:
            runs.append((start, y - 1))
            start = None
    if start is not None:
        runs.append((start, len(rows) - 1))
    runs = [run for run in runs if run[1] - run[0] > 30]
    if len(runs) < 2:
        raise SystemExit("未能从原图分离图形与文字")
    mark_y0, mark_y1 = runs[0]
    word_y0, word_y1 = runs[-1]

    mark_rows = dark[mark_y0 : mark_y1 + 1]
    mark_xs = np.where(mark_rows.any(axis=0))[0]
    mark_x0, mark_x1 = int(mark_xs.min()), int(mark_xs.max()) + 1
    mark_box = (mark_x0, mark_y0, mark_x1, mark_y1 + 1)
    mark_mask = dark[mark_y0 : mark_y1 + 1, mark_x0:mark_x1]

    word_rows = dark[word_y0 : word_y1 + 1]
    word_xs = np.where(word_rows.any(axis=0))[0]
    word_x0, word_x1 = int(word_xs.min()), int(word_xs.max()) + 1
    word_box = (word_x0, word_y0, word_x1, word_y1 + 1)
    word_mask = dark[word_y0 : word_y1 + 1, word_x0:word_x1]

    logo = crop_with_pad(source, full_box, PAD)
    logo.save(BRAND / "atlas-logo.png")
    recolor(logo, (255, 255, 255)).save(BRAND / "atlas-logo-white.png")
    recolor(logo, (17, 17, 17)).save(BRAND / "atlas-logo-black.png")

    mark = crop_with_pad(source, mark_box, 6)
    mark.save(BRAND / "atlas-mark.png")
    recolor(mark, (255, 255, 255)).save(BRAND / "atlas-mark-white.png")
    recolor(mark, (17, 17, 17)).save(BRAND / "atlas-mark-black.png")

    mark_canvas = mark_box
    mark_width, mark_height = mark_box[2] - mark_box[0], mark_box[3] - mark_box[1]
    mark_parts = components(mark_mask, mark_box[0], mark_box[1])
    mark_parts = [part for part in mark_parts if part["area"] > 50]
    # 书本由 scripts/build-book-vectors.py 从原图提取为 SVG 路径；
    # 这里只保留知识结构位图（原图节点/连接线，不重绘）。
    knowledge_parts = [
        part for part in mark_parts if part["y0"] < mark_y0 + int(mark_height * 0.48)
    ]
    # 知识结构按原图连通块拆成中心/左右三组，开屏里可依次出现，但仍不重绘。
    knowledge_parts.sort(key=lambda part: part["area"], reverse=True)
    for index, part in enumerate(knowledge_parts[:3], start=1):
        knowledge = Image.new("RGBA", (mark_width, mark_height), (0, 0, 0, 0))
        knowledge.alpha_composite(component_image(source, part, mark_canvas))
        knowledge.save(BRAND / f"splash-knowledge-{index}.png")

    # 字母按连通块分离，保留原图中的真实间距和字形。
    word_width, word_height = word_box[2] - word_box[0], word_box[3] - word_box[1]
    letters = components(word_mask, word_box[0], word_box[1])
    letters = [part for part in letters if part["area"] > 200]
    letters.sort(key=lambda part: part["x0"])
    if len(letters) != 5:
        raise SystemExit(f"ATLAS 应分离出 5 个字母，实际 {len(letters)}")
    letter_payload = []
    for index, part in enumerate(letters):
        glyph = crop_with_pad(source, (part["x0"], part["y0"], part["x1"], part["y1"]), 3)
        name = f"splash-letter-{index + 1}.png"
        glyph.save(BRAND / name)
        letter_payload.append(
            {
                "file": name,
                "x": part["x0"] - word_x0,
                "y": word_y0 - mark_y0,
                "w": part["x1"] - part["x0"],
                "h": part["y1"] - part["y0"],
            }
        )

    # 应用图标：白底圆角 + 原图 mark，居中放大。
    icon = Image.new("RGB", (1024, 1024), (255, 255, 255))
    draw = ImageDraw.Draw(icon)
    draw.rounded_rectangle((0, 0, 1023, 1023), radius=232, fill=(255, 255, 255))
    mark_canvas_img = Image.new("RGBA", (mark_width, mark_height), (0, 0, 0, 0))
    mark_canvas_img.alpha_composite(source.crop(mark_box))
    target_w = 760
    target_h = round(mark_height * target_w / mark_width)
    scaled = mark_canvas_img.resize((target_w, target_h), Image.LANCZOS)
    icon.paste(scaled, ((1024 - target_w) // 2, (1024 - target_h) // 2), scaled)
    icon.save(BRAND / "app-icon.png")

    geometry = {
        "source": "atlas-logo-source.png",
        "full": {"w": full_box[2] - full_box[0], "h": full_box[3] - full_box[1]},
        "mark": {
            "w": mark_width,
            "h": mark_height,
            "x": mark_box[0] - full_box[0],
            "y": mark_box[1] - full_box[1],
        },
        "word": {
            "w": word_width,
            "h": word_height,
            "x": word_box[0] - full_box[0],
            "y": word_box[1] - full_box[1],
        },
        "letters": letter_payload,
    }
    (BRAND / "brand-geometry.json").write_text(json.dumps(geometry, ensure_ascii=False, indent=2), "utf8")

    # 供文档/外部分发的 SVG 包装（图像来自同一张母版；不是重绘路径）。
    import base64

    logo_b64 = base64.b64encode((BRAND / "atlas-logo.png").read_bytes()).decode()
    mark_b64 = base64.b64encode((BRAND / "atlas-mark.png").read_bytes()).decode()
    (BRAND / "atlas-logo.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {geometry["full"]["w"]} {geometry["full"]["h"]}">'
        f'<image width="{geometry["full"]["w"]}" height="{geometry["full"]["h"]}" href="data:image/png;base64,{logo_b64}"/></svg>',
        "utf8",
    )
    (BRAND / "atlas-mark.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {mark_width} {mark_height}">'
        f'<image width="{mark_width}" height="{mark_height}" href="data:image/png;base64,{mark_b64}"/></svg>',
        "utf8",
    )
    print(json.dumps(geometry, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
