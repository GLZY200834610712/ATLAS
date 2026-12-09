#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ATLAS 测试 fixture 生成器（v1.4 Track E）。

用法（Windows，项目内没有在 PATH 里的 python）：
    <该 Python 绝对路径> scripts/make-fixtures.py

生成到 tests/fixtures/ 的内容（全部可复现，随机数固定 seed）：
    orientation/   合成页面 + 0/90/180/270、低清、低光、±3° 倾斜版本 + manifest.json
    gray/          8-bit 行优先 .gray 原始灰度数据（合成方向集 + 真实页面 0/90/180/270）+ manifest.json
    exif/          EXIF Orientation=1..8 的 JPEG（每个 tag 一张）+ 异常样本 + manifest.json
    real/          真实示例页缩放（长边 900）后的彩色基准图
    data/          最小 dataRoot：03-数据/notebooks/<id>/images 下的小页面/裁剪图
    notebooks/     math-fixture.json / trace-fixture.json / scope-fixture.json
    math/          expressions.json（wrapBareMath / plainMathToLatex 基线输入集）
    models/        analysis-raw.json（normalizeAnalysis 基线输入）
    manifest.json  全部 fixture 的索引

注意：
- 不生成 tests/fixtures/baseline/（基线快照由 tests/baseline.test.ts 采集，属冻结产物）；
- 生成前会清空上面这些「生成产物」目录，避免残留旧文件；
- 只依赖 Pillow（numpy 可选，用于低光噪声；缺失时退化为纯 Pillow 实现）。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import shutil
import sys
import zlib
from datetime import datetime, timezone
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

try:
    import numpy as np
except Exception:  # pragma: no cover - numpy 缺失时退化
    np = None


# ----------------------------------------------------------------------------
# 路径与常量
# ----------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
SAMPLES = Path("E:/ATLAS/08-示例/示例图片")
FONT_DIR = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"

SEED = 20261207
FIXED_TS = 1765017600000  # 2025-12-06T16:00:00Z，保证 JSON 稳定

INK = (32, 32, 35)
INK_SOFT = (72, 72, 74)
GRAY = (132, 132, 134)
LIGHT_GRAY = (200, 200, 202)
PAPER = (252, 251, 248)
RULE_BLUE = (186, 200, 214)
MARGIN_RED = (206, 160, 160)

GENERATED_DIRS = [
    "orientation",
    "gray",
    "exif",
    "real",
    "data",
    "notebooks",
    "math",
    "models",
]

FONT_CANDIDATES = {
    "regular": ["msyh.ttc", "msyh.ttf", "simsun.ttc", "simhei.ttf"],
    "bold": ["msyhbd.ttc", "simhei.ttf", "msyh.ttc", "simsun.ttc"],
    "kai": ["simkai.ttf", "simsun.ttc", "msyh.ttc"],
    "song": ["simsun.ttc", "msyh.ttc"],
}
_font_cache: dict[tuple[str, int], ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}
_font_used: list[str] = []


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def log(message: str) -> None:
    print(f"[fixtures] {message}", flush=True)


def get_font(role: str, size: int):
    key = (role, size)
    if key in _font_cache:
        return _font_cache[key]
    chosen: ImageFont.FreeTypeFont | ImageFont.ImageFont | None = None
    for name in FONT_CANDIDATES.get(role, FONT_CANDIDATES["regular"]):
        candidate = FONT_DIR / name
        if not candidate.exists():
            continue
        try:
            chosen = ImageFont.truetype(str(candidate), size)
            entry = f"{role}:{name}"
            if entry not in _font_used:
                _font_used.append(entry)
            break
        except Exception:
            continue
    if chosen is None:
        chosen = ImageFont.load_default()
        if "fallback:load_default" not in _font_used:
            _font_used.append("fallback:load_default")
    _font_cache[key] = chosen
    return chosen


def text_width(draw: ImageDraw.ImageDraw, text: str, font) -> float:
    try:
        return draw.textlength(text, font=font)
    except Exception:
        return float(len(text) * getattr(font, "size", 10))


def wrap_text(draw: ImageDraw.ImageDraw, text: str, font, max_width: float) -> list[str]:
    lines: list[str] = []
    current = ""
    for char in text:
        candidate = current + char
        if current and text_width(draw, candidate, font) > max_width:
            lines.append(current)
            current = char
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def draw_paragraph(
    draw: ImageDraw.ImageDraw,
    x: int,
    y: int,
    width: int,
    text: str,
    font,
    fill=INK_SOFT,
    line_height: int = 34,
) -> int:
    for line in wrap_text(draw, text, font, width):
        draw.text((x, y), line, font=font, fill=fill)
        y += line_height
    return y


def new_page(width: int, height: int, color=PAPER) -> Image.Image:
    return Image.new("RGB", (width, height), color)


def save_jpeg(image: Image.Image, rel_path: str, quality: int = 78) -> Path:
    target = FIXTURES / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    image.convert("RGB").save(target, "JPEG", quality=quality, optimize=True)
    return target


def resize_long_edge(image: Image.Image, long_edge: int) -> Image.Image:
    width, height = image.size
    scale = long_edge / float(max(width, height))
    if scale >= 1.0:
        return image.copy()
    return image.resize((max(1, round(width * scale)), max(1, round(height * scale))), Image.Resampling.LANCZOS)


def rotate_cw(image: Image.Image, angle: int) -> Image.Image:
    """顺时针旋转 angle 度（PIL 的 rotate 正角是逆时针）。"""
    if angle % 360 == 0:
        return image.copy()
    return image.rotate(-angle, expand=True, resample=Image.Resampling.BICUBIC, fillcolor=(255, 255, 255))


def add_lowlight(image: Image.Image, seed: int) -> Image.Image:
    if np is not None:
        array = np.asarray(image.convert("RGB"), dtype=np.float32) * 0.42
        rng = np.random.default_rng(seed)
        array = array + rng.normal(0.0, 8.0, array.shape)
        array = np.clip(array, 0, 255).astype("uint8")
        result = Image.fromarray(array)
        return result.filter(ImageFilter.GaussianBlur(0.6))
    result = ImageEnhance.Brightness(image).enhance(0.45)
    return result.filter(ImageFilter.GaussianBlur(0.6))


def tilt(image: Image.Image, degrees: float) -> Image.Image:
    return image.rotate(degrees, expand=False, resample=Image.Resampling.BICUBIC, fillcolor=(255, 255, 255))


# ----------------------------------------------------------------------------
# 合成页面
# ----------------------------------------------------------------------------


def draw_fraction(draw: ImageDraw.ImageDraw, x: int, y: int, numerator: str, denominator: str, font) -> int:
    width_n = text_width(draw, numerator, font)
    width_d = text_width(draw, denominator, font)
    width = max(width_n, width_d) + 12
    draw.text((x + (width - width_n) / 2, y), numerator, font=font, fill=INK)
    line_y = y + 34
    draw.line([(x, line_y), (x + width, line_y)], fill=INK, width=2)
    draw.text((x + (width - width_d) / 2, line_y + 6), denominator, font=font, fill=INK)
    return int(width)


def draw_sqrt(draw: ImageDraw.ImageDraw, x: int, y: int, content: str, font) -> int:
    width = text_width(draw, content, font) + 26
    points = [
        (x, y + 25),
        (x + 8, y + 25),
        (x + 16, y + 38),
        (x + 28, y),
        (x + width, y),
    ]
    draw.line(points, fill=INK, width=2)
    draw.text((x + 32, y + 8), content, font=font, fill=INK)
    return int(width) + 10


def draw_integral(draw: ImageDraw.ImageDraw, x: int, y: int, lower: str, upper: str, body: str, font) -> int:
    draw.text((x, y + 12), "∫", font=get_font("regular", 54), fill=INK)
    draw.text((x + 8, y + 40), lower, font=font, fill=INK)
    draw.text((x + 8, y), upper, font=font, fill=INK)
    draw.text((x + 46, y + 18), body, font=font, fill=INK)
    return int(text_width(draw, body, font) + 60)


def draw_matrix(draw: ImageDraw.ImageDraw, x: int, y: int, rows: list[str], font) -> int:
    cell_h = 30
    width = max(text_width(draw, row, font) for row in rows) + 36
    height = cell_h * len(rows) + 12
    draw.line([(x, y), (x, y + height)], fill=INK, width=2)
    draw.line([(x + 8, y), (x + 8, y + height)], fill=INK, width=1)
    draw.line([(x + width, y), (x + width, y + height)], fill=INK, width=2)
    draw.line([(x + width - 8, y), (x + width - 8, y + height)], fill=INK, width=1)
    for index, row in enumerate(rows):
        draw.text((x + 18, y + 6 + index * cell_h), row, font=font, fill=INK)
    return int(width) + 12


def draw_table(
    draw: ImageDraw.ImageDraw,
    x: int,
    y: int,
    col_widths: list[int],
    rows: list[list[str]],
    font,
    line_height: int = 30,
    header_fill=(238, 238, 242),
) -> int:
    row_height = line_height + 18
    total_width = sum(col_widths)
    total_height = row_height * len(rows)
    draw.rectangle([x, y, x + total_width, y + total_height], outline=(120, 120, 124), width=2)
    for row_index, row in enumerate(rows):
        top = y + row_index * row_height
        if row_index == 0:
            draw.rectangle([x + 1, top + 1, x + total_width - 1, top + row_height - 1], fill=header_fill)
        draw.line([(x, top), (x + total_width, top)], fill=(150, 150, 154), width=1)
        cursor = x
        for col_index, width in enumerate(col_widths):
            if col_index > 0:
                draw.line([(cursor, top), (cursor, top + row_height)], fill=(150, 150, 154), width=1)
            cell = row[col_index] if col_index < len(row) else ""
            draw.text((cursor + 10, top + 9), cell, font=font, fill=INK)
            cursor += width
    draw.line([(x, y + total_height), (x + total_width, y + total_height)], fill=(120, 120, 124), width=2)
    return int(total_height)


def page_cn_01() -> Image.Image:
    """竖版中文练习页：标题、段落、1./1.13/(1)(2)(3)(4)、表格、公式近似图形、页边距、页码。"""
    width, height = 720, 1018
    image = new_page(width, height)
    draw = ImageDraw.Draw(image)
    f_title = get_font("bold", 30)
    f_heading = get_font("bold", 24)
    f_body = get_font("regular", 20)
    f_math = get_font("regular", 22)
    f_small = get_font("regular", 15)

    margin = 62
    y = 46
    draw.text((margin, y), "第 3 页 · 微积分练习", font=f_title, fill=INK)
    y += 44
    draw.text((margin, y), "姓名：＿＿＿＿＿＿     日期：2026-12-07", font=f_small, fill=GRAY)
    y += 30
    draw.line([(margin, y), (width - margin, y)], fill=(168, 168, 170), width=2)
    y += 22

    draw.text((margin, y), "一、计算题", font=f_heading, fill=INK)
    y += 38
    y = draw_paragraph(
        draw,
        margin,
        y,
        width - margin * 2,
        "本页练习题覆盖四则运算、上下标、分式、根号、极限与积分。请写出必要的推导过程，结果保留两位小数。",
        f_body,
        INK_SOFT,
        30,
    )
    y += 14

    draw.text((margin, y), "1. 计算下列各题：", font=f_math, fill=INK)
    y += 34
    left_items = ["(1) 12 + 3 × 4 = ＿＿＿＿", "(2) 2^5 - 4^2 = ＿＿＿＿", "(3) (a + b)^2 = ＿＿＿＿", "(4) 1/4 x + 4x^4 = ＿＿＿＿"]
    for item in left_items:
        x = margin + 24
        draw.text((x, y), item, font=f_math, fill=INK_SOFT)
        y += 30
    y += 8

    draw.text((margin, y), "1.13 (1)(2)(3)(4)", font=f_heading, fill=INK)
    y += 34
    sub_items = [
        "(1) 求 f(x) = x^2 + 2x + 1 的导数 f'(x)",
        "(2) 求极限 lim(x→∞) (1 + 1/x)^x",
        "(3) 计算积分 ∫ x^2 dx，并说明积分常数",
        "(4) 解方程 x^2 - 4x + 3 = 0",
    ]
    for item in sub_items:
        draw.text((margin + 24, y), item, font=f_math, fill=INK_SOFT)
        y += 30
    y += 12

    # 公式近似图形：分式 / 根号 / 积分 / 矩阵
    formula_y = y
    cursor = margin + 10
    cursor += draw_fraction(draw, cursor, formula_y, "a + b", "a - b", f_math) + 46
    cursor += draw_sqrt(draw, cursor, formula_y + 2, "1 + x^2", f_math) + 34
    cursor += draw_integral(draw, cursor, formula_y - 6, "0", "1", "x^2 dx", f_math) + 30
    draw_matrix(draw, cursor, formula_y - 4, ["1  2", "3  4"], f_math)
    y = formula_y + 92

    draw.text((margin, y), "表 1  常用函数对照", font=f_heading, fill=INK)
    y += 32
    y += draw_table(
        draw,
        margin,
        y,
        [150, 220, 120, 150],
        [
            ["函数 f(x)", "定义域", "导数 f'(x)", "备注"],
            ["x^2", "(-∞, +∞)", "2x", "多项式"],
            ["sin x", "(-∞, +∞)", "cos x", "周期 2π"],
            ["ln x", "(0, +∞)", "1/x", "x > 0"],
            ["√x", "[0, +∞)", "1/(2√x)", "根式"],
        ],
        f_body,
    )
    y += 18

    draw.text((margin, y), "二、证明题", font=f_heading, fill=INK)
    y += 34
    y = draw_paragraph(
        draw,
        margin,
        y,
        width - margin * 2,
        "1.14 证明：对任意实数 a、b，都有 a^2 - b^2 = (a - b)(a + b)。（提示：展开右边）",
        f_math,
        INK_SOFT,
        30,
    )

    draw.line([(margin, height - 76), (width - margin, height - 76)], fill=(190, 190, 192), width=1)
    page_text = "— 3 —"
    page_width = text_width(draw, page_text, f_small)
    draw.text(((width - page_width) / 2, height - 58), page_text, font=f_small, fill=GRAY)
    return image


def page_table_landscape() -> Image.Image:
    """横版原生表格页：宽表格内容本来就是横排，不应强制横转竖。"""
    width, height = 1018, 720
    image = new_page(width, height)
    draw = ImageDraw.Draw(image)
    f_title = get_font("bold", 28)
    f_heading = get_font("bold", 22)
    f_body = get_font("regular", 18)
    f_small = get_font("regular", 14)

    margin = 58
    y = 42
    draw.text((margin, y), "表 2  实验数据汇总表（横向页）", font=f_title, fill=INK)
    y += 40
    y = draw_paragraph(
        draw,
        margin,
        y,
        width - margin * 2,
        "本页内容天然横排：共 9 列宽表格。方向校正时不应为了适配竖版而把本页旋转 90°。",
        f_body,
        INK_SOFT,
        26,
    )
    y += 10

    headers = ["序号", "实验组", "温度/℃", "压强/kPa", "体积/mL", "质量/g", "时长/s", "误差/%", "结论"]
    rows = [headers]
    for index in range(7):
        rows.append(
            [
                str(index + 1),
                f"Group-{chr(65 + index)}",
                str(20 + index * 3),
                f"{100 + index * 2.5:.1f}",
                str(50 + index * 7),
                f"{12.5 + index * 0.8:.1f}",
                str(30 + index * 5),
                f"{0.2 + index * 0.1:.1f}",
                "通过" if index % 2 == 0 else "复测",
            ]
        )
    col_widths = [64, 120, 96, 106, 100, 96, 90, 90, 90]
    y += draw_table(draw, margin, y, col_widths, rows, f_body, line_height=26)
    y += 26
    y = draw_paragraph(
        draw,
        margin,
        y,
        width - margin * 2,
        "备注：横向页的页边距、标题与表头都按横排设计；若被旋转 90°，表格将无法阅读。",
        f_small,
        GRAY,
        24,
    )

    draw.line([(margin, height - 62), (width - margin, height - 62)], fill=(190, 190, 192), width=1)
    page_text = "— 附页 A —"
    page_width = text_width(draw, page_text, f_small)
    draw.text(((width - page_width) / 2, height - 46), page_text, font=f_small, fill=GRAY)
    return image


def page_book_spread() -> Image.Image:
    """双页书照片：左右两页并排，中间有书脊阴影。"""
    width, height = 1200, 850
    background = Image.new("RGB", (width, height), (206, 199, 187))
    draw_bg = ImageDraw.Draw(background)
    # 桌面纹理（确定性、低对比，避免 JPEG 过大）
    rng = random.Random(SEED + 7)
    for _ in range(180):
        x0 = rng.randint(0, width)
        y0 = rng.randint(0, height)
        draw_bg.line([(x0, y0), (x0 + rng.randint(20, 160), y0 + rng.randint(-3, 3))], fill=(198, 191, 179), width=1)

    left_box = (80, 70, 590, 780)
    right_box = (610, 70, 1120, 780)
    for box in (left_box, right_box):
        draw_bg.rectangle([box[0] - 5, box[1] - 4, box[2] + 5, box[3] + 4], fill=(196, 186, 170))
        draw_bg.rectangle(box, fill=(252, 250, 244))

    f_title = get_font("kai", 24)
    f_body = get_font("kai", 18)
    f_small = get_font("song", 14)

    def fill_page(box, title: str, lines: list[str], page_label: str) -> None:
        x0, y0, x1, y1 = box
        pad = 36
        draw_bg.text((x0 + pad, y0 + 30), title, font=f_title, fill=INK)
        y = y0 + 78
        for line in lines:
            draw_bg.text((x0 + pad, y), line, font=f_body, fill=INK_SOFT)
            y += 32
        label_width = text_width(draw_bg, page_label, f_small)
        draw_bg.text(((x0 + x1 - label_width) / 2, y1 - 42), page_label, font=f_small, fill=GRAY)

    fill_page(
        left_box,
        "第一章  函数与极限",
        [
            "函数是描述变量之间关系的基本工具。",
            "设 D 是一个非空实数集合，若对每个 x ∈ D，",
            "按对应法则 f 都有唯一确定的 y 与之对应，",
            "则称 f 为定义在 D 上的函数。",
            "极限描述的是变量无限接近时的趋势：",
            "lim(x→a) f(x) = A 表示当 x 无限接近 a 时，",
            "f(x) 无限接近 A。",
            "注意：极限与函数在该点是否有定义无关。",
        ],
        "— 12 —",
    )
    fill_page(
        right_box,
        "第二章  导数与微分",
        [
            "导数刻画函数在一点处的瞬时变化率：",
            "f'(x) = lim(Δx→0) [f(x+Δx) - f(x)] / Δx。",
            "基本求导公式：",
            "(x^n)' = n x^(n-1)，(sin x)' = cos x，",
            "(e^x)' = e^x，(ln x)' = 1/x。",
            "复合函数求导使用链式法则：",
            "dy/dx = dy/du · du/dx。",
        ],
        "— 13 —",
    )

    # 书脊阴影
    gutter = 600
    for offset in range(-14, 15):
        alpha = max(0.0, 0.30 * (1 - abs(offset) / 15))
        color = int(252 - 60 * alpha)
        draw_bg.line([(gutter + offset, 74), (gutter + offset, 776)], fill=(color, color, color), width=1)

    image = background.rotate(0.8, expand=False, resample=Image.Resampling.BICUBIC, fillcolor=(206, 199, 187))
    vignette = Image.new("L", (width, height), 0)
    draw_v = ImageDraw.Draw(vignette)
    draw_v.rectangle([0, 0, width, height], fill=60)
    draw_v.rectangle([60, 40, width - 60, height - 40], fill=0)
    vignette = vignette.filter(ImageFilter.GaussianBlur(60))
    dark = ImageEnhance.Brightness(image).enhance(0.82)
    image = Image.composite(dark, image, vignette)
    return image


def page_handwritten() -> Image.Image:
    """手写风格线条页：横线、波浪线、圈画、箭头、不规则笔迹。"""
    width, height = 720, 1018
    image = new_page(width, height, color=(250, 248, 240))
    draw = ImageDraw.Draw(image)
    rng = random.Random(SEED + 11)
    f_small = get_font("regular", 13)

    margin_left = 82
    for line_index in range(18):
        y = 90 + line_index * 48
        draw.line([(margin_left, y), (width - 66, y)], fill=RULE_BLUE, width=1)
    draw.line([(margin_left - 10, 70), (margin_left - 10, height - 60)], fill=MARGIN_RED, width=1)

    # 标题与正文笔迹
    draw.text((margin_left + 30, 52), "手写笔记 · 导数与积分", font=get_font("kai", 24), fill=(40, 44, 60))

    lines_text = [
        "x² 的导数是 2x；∫ x dx = x²/2 + C",
        "lim(x→∞) (1+1/x)^x = e",
        "注意：先化简，再求导，别漏符号",
        "f'(x₀) = lim(Δx→0) [f(x₀+Δx)-f(x₀)] / Δx",
    ]
    for text_index, line_text in enumerate(lines_text):
        x = margin_left + 16
        y = 100 + text_index * 96
        for char in line_text:
            char_font = get_font("kai", rng.randint(21, 26))
            jitter_y = rng.randint(-2, 3)
            draw.text((x, y + jitter_y), char, font=char_font, fill=(44, 48, 66))
            x += max(10, text_width(draw, char, char_font) + rng.randint(-1, 2))

    # 波浪下划线
    def wavy(x_start: int, x_end: int, y: int, amplitude: int, step: int, color) -> None:
        points = []
        x = x_start
        phase = 0.0
        while x <= x_end:
            points.append((x, y + amplitude * math.sin(phase)))
            x += step
            phase += 0.7
        draw.line(points, fill=color, width=2)

    for row in range(5):
        wavy(margin_left + 14, width - 120 - rng.randint(0, 80), 132 + row * 96, rng.randint(2, 5), 7, (58, 84, 120))
    for row in range(3):
        wavy(margin_left + 40, width - 160 - rng.randint(0, 100), 196 + row * 96, rng.randint(3, 6), 9, (160, 70, 70))

    # 圈画与箭头
    draw.ellipse([margin_left + 250, 88, margin_left + 420, 148], outline=(196, 60, 54), width=3)
    arrow_start = (width - 200, 250)
    arrow_end = (width - 96, 205)
    draw.line([arrow_start, arrow_end], fill=(52, 54, 60), width=2)
    draw.line([arrow_end, (arrow_end[0] - 12, arrow_end[1] + 4)], fill=(52, 54, 60), width=2)
    draw.line([arrow_end, (arrow_end[0] - 4, arrow_end[1] + 13)], fill=(52, 54, 60), width=2)

    # 零散涂写与擦痕
    for _ in range(40):
        x0 = rng.randint(margin_left, width - 90)
        y0 = rng.randint(88, height - 100)
        x1 = x0 + rng.randint(-18, 26)
        y1 = y0 + rng.randint(-10, 12)
        draw.line([(x0, y0), (x1, y1)], fill=(120, 116, 110), width=1)

    draw.text((margin_left, height - 52), "笔记整理：大肥鱼", font=f_small, fill=GRAY)
    return image


PAGES = [
    {
        "id": "page-cn-01",
        "kind": "portrait_text",
        "description": "竖版中文练习页：标题/段落/题号 1. 与 1.13 (1)(2)(3)(4)/表格/公式近似图形/页码",
        "landscapeContent": False,
        "painter": page_cn_01,
    },
    {
        "id": "page-table-landscape",
        "kind": "landscape_table",
        "description": "横版原生宽表格页：内容本身就是横排，测试“不要强制横转竖”",
        "landscapeContent": True,
        "painter": page_table_landscape,
    },
    {
        "id": "page-book-spread",
        "kind": "book_spread",
        "description": "双页书照片：左右两页 + 书脊阴影 + 轻微倾斜",
        "landscapeContent": False,
        "painter": page_book_spread,
    },
    {
        "id": "page-handwritten",
        "kind": "handwritten_lines",
        "description": "手写风格线条页：横线、波浪线、圈画、箭头、笔迹",
        "landscapeContent": False,
        "painter": page_handwritten,
    },
]


# ----------------------------------------------------------------------------
# 方向测试集 + 灰度集 + EXIF
# ----------------------------------------------------------------------------


def build_orientation_set() -> dict:
    log("生成方向测试集（合成页面 0/90/180/270、低清、低光、±3° 倾斜）")
    entries: list[dict] = []
    pages_meta: list[dict] = []

    for page in PAGES:
        page_id = page["id"]
        base = page["painter"]()
        width, height = base.size
        upright_rel = f"orientation/pages/{page_id}__rot000.jpg"
        save_jpeg(base, upright_rel, quality=80)
        pages_meta.append(
            {
                "id": page_id,
                "kind": page["kind"],
                "description": page["description"],
                "width": width,
                "height": height,
                "landscapeContent": page["landscapeContent"],
                "uprightFile": upright_rel,
            }
        )

        for angle in (0, 90, 180, 270):
            rotated = rotate_cw(base, angle)
            rel = f"orientation/pages/{page_id}__rot{angle:03d}.jpg"
            if angle == 0:
                save_jpeg(rotated, rel, quality=80)
            else:
                save_jpeg(rotated, rel, quality=78)
            entries.append(
                {
                    "file": rel,
                    "pageId": page_id,
                    "kind": page["kind"],
                    "category": "rotation",
                    "trueRotation": angle,
                    "expectedAppliedRotation": (360 - angle) % 360,
                    "width": rotated.size[0],
                    "height": rotated.size[1],
                    "landscapeContent": page["landscapeContent"],
                    "uprightFile": upright_rel,
                    "note": "trueRotation=把正立页顺时针旋转的角度",
                }
            )

        lowres = resize_long_edge(base, 500)
        rel = f"orientation/pages/{page_id}__lowres.jpg"
        save_jpeg(lowres, rel, quality=72)
        entries.append(
            {
                "file": rel,
                "pageId": page_id,
                "kind": page["kind"],
                "category": "lowres",
                "trueRotation": 0,
                "expectedAppliedRotation": 0,
                "width": lowres.size[0],
                "height": lowres.size[1],
                "landscapeContent": page["landscapeContent"],
                "uprightFile": upright_rel,
                "longEdge": max(lowres.size),
                "note": "长边 500 的低分辨率版本",
            }
        )

        lowlight = add_lowlight(base, SEED + len(entries))
        rel = f"orientation/pages/{page_id}__lowlight.jpg"
        save_jpeg(lowlight, rel, quality=74)
        entries.append(
            {
                "file": rel,
                "pageId": page_id,
                "kind": page["kind"],
                "category": "lowlight",
                "trueRotation": 0,
                "expectedAppliedRotation": 0,
                "width": lowlight.size[0],
                "height": lowlight.size[1],
                "landscapeContent": page["landscapeContent"],
                "uprightFile": upright_rel,
                "note": "压暗到约 42% 亮度 + 高斯噪声",
            }
        )

        for degrees in (3, -3):
            tilted = tilt(base, degrees)
            suffix = "p3" if degrees > 0 else "n3"
            rel = f"orientation/pages/{page_id}__tilt_{suffix}.jpg"
            save_jpeg(tilted, rel, quality=78)
            entries.append(
                {
                    "file": rel,
                    "pageId": page_id,
                    "kind": page["kind"],
                    "category": "tilt",
                    "trueRotation": 0,
                    "expectedAppliedRotation": 0,
                    "tiltDegrees": degrees,
                    "width": tilted.size[0],
                    "height": tilted.size[1],
                    "landscapeContent": page["landscapeContent"],
                    "uprightFile": upright_rel,
                    "note": f"轻微倾斜 {degrees:+d}°",
                }
            )

    return {
        "schema": 1,
        "generatedAt": now_iso(),
        "generator": "scripts/make-fixtures.py",
        "fontsUsed": list(_font_used),
        "semantics": {
            "trueRotation": "把正立（视觉正确）页面顺时针旋转多少度得到该文件，取值 0/90/180/270。",
            "expectedAppliedRotation": "把该文件转回正立需要顺时针旋转的角度 =(360-trueRotation)%360；即方向算法应给出的 appliedRotation。",
            "landscapeContent": "版面内容本身是横向（宽表/横向排版）；即使文件恰好是横向也不应为了竖排而旋转。",
            "uprightFile": "该页的正立基准版本（__rot000.jpg）。",
        },
        "pages": pages_meta,
        "entries": entries,
        "realPages": [],  # 由 build_gray_set 填充
    }


def build_gray_set(orientation_manifest: dict, skip_real: bool = False) -> dict:
    log("生成 .gray 灰度数据（合成方向集 450 长边；真实页面长边 900）")
    entries: list[dict] = []
    real_pages: list[dict] = []

    def save_gray(image: Image.Image, rel: str) -> tuple[int, int]:
        gray = image.convert("L")
        data = gray.tobytes()
        target = FIXTURES / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return gray.size

    # 合成页：竖版 + 横版各 4 个旋转；竖版另加低光与 ±3° 倾斜
    gray_pages = {}
    for page in PAGES:
        if page["id"] not in ("page-cn-01", "page-table-landscape"):
            continue
        base = page["painter"]()
        gray_pages[page["id"]] = (page, resize_long_edge(base, 450))

    for page_id, (page, base450) in gray_pages.items():
        for angle in (0, 90, 180, 270):
            rotated = rotate_cw(base450, angle)
            rel = f"gray/synthetic/{page_id}__rot{angle:03d}.gray"
            width, height = save_gray(rotated, rel)
            entries.append(
                {
                    "file": rel,
                    "pageId": page_id,
                    "kind": page["kind"],
                    "category": "synthetic-rotation",
                    "rotation": angle,
                    "expectedAppliedRotation": (360 - angle) % 360,
                    "width": width,
                    "height": height,
                    "longEdge": max(width, height),
                    "landscapeContent": page["landscapeContent"],
                    "note": "450 长边合成页；应用本地检测会再缩到 ≤320，因此也覆盖低清场景",
                }
            )

    cn_page, cn_base450 = gray_pages["page-cn-01"]
    lowlight = resize_long_edge(add_lowlight(cn_page["painter"](), SEED + 101), 450)
    width, height = save_gray(lowlight, "gray/synthetic/page-cn-01__lowlight.gray")
    entries.append(
        {
            "file": "gray/synthetic/page-cn-01__lowlight.gray",
            "pageId": "page-cn-01",
            "kind": "portrait_text",
            "category": "synthetic-lowlight",
            "rotation": 0,
            "expectedAppliedRotation": 0,
            "width": width,
            "height": height,
            "longEdge": max(width, height),
            "landscapeContent": False,
            "note": "压暗 + 噪声后的灰度图",
        }
    )

    for degrees in (3, -3):
        suffix = "p3" if degrees > 0 else "n3"
        tilted = resize_long_edge(tilt(cn_page["painter"](), degrees), 450)
        rel = f"gray/synthetic/page-cn-01__tilt_{suffix}.gray"
        width, height = save_gray(tilted, rel)
        entries.append(
            {
                "file": rel,
                "pageId": "page-cn-01",
                "kind": "portrait_text",
                "category": "synthetic-tilt",
                "rotation": 0,
                "expectedAppliedRotation": 0,
                "tiltDegrees": degrees,
                "width": width,
                "height": height,
                "longEdge": max(width, height),
                "landscapeContent": False,
                "note": f"轻微倾斜 {degrees:+d}° 的灰度图",
            }
        )

    # 真实页面：math-01 / math-02 / english-01 缩放长边 900，再生成 0/90/180/270 灰度
    real_sources = [] if skip_real else [
        ("math-01", SAMPLES / "数学" / "math-01.jpg"),
        ("math-02", SAMPLES / "数学" / "math-02.jpg"),
        ("english-01", SAMPLES / "英语" / "english-01.jpg"),
    ]
    for real_id, source_path in real_sources:
        if not source_path.exists():
            log(f"跳过缺失的真实示例图：{source_path}")
            continue
        with Image.open(source_path) as opened:
            original_size = opened.size
            color = opened.convert("RGB")
        scaled = resize_long_edge(color, 900)
        color_rel = f"real/{real_id}__color.jpg"
        save_jpeg(scaled, color_rel, quality=82)
        gray_files: dict[str, str] = {}
        for angle in (0, 90, 180, 270):
            rotated = rotate_cw(scaled, angle)
            rel = f"gray/real/{real_id}__rot{angle:03d}.gray"
            width, height = save_gray(rotated, rel)
            gray_files[str(angle)] = rel
            entries.append(
                {
                    "file": rel,
                    "pageId": real_id,
                    "kind": "real_page",
                    "category": "real-rotation",
                    "rotation": angle,
                    "expectedAppliedRotation": (360 - angle) % 360,
                    "width": width,
                    "height": height,
                    "longEdge": max(width, height),
                    "landscapeContent": False,
                    "source": source_path.as_posix(),
                    "note": "真实示例页（长边 900）的灰度版本",
                }
            )
        real_pages.append(
            {
                "id": real_id,
                "source": source_path.as_posix(),
                "originalWidth": original_size[0],
                "originalHeight": original_size[1],
                "colorFile": color_rel,
                "scaledWidth": scaled.size[0],
                "scaledHeight": scaled.size[1],
                "grayFiles": gray_files,
            }
        )

    orientation_manifest["realPages"] = real_pages
    return {
        "schema": 1,
        "generatedAt": now_iso(),
        "generator": "scripts/make-fixtures.py",
        "format": {
            "type": "raw",
            "dtype": "uint8",
            "channels": 1,
            "layout": "row-major",
            "note": "文件字节数必须等于 width*height；0=黑，255=白。用 tests/helpers.ts 的 loadGrayFixture(entry) 读取。",
        },
        "semantics": {
            "rotation": "把正立图顺时针旋转多少度得到该灰度数据",
            "expectedAppliedRotation": "转回正立需要的顺时针角度 =(360-rotation)%360",
        },
        "entries": entries,
        "realPages": real_pages,
    }


def build_exif_set() -> dict:
    log("生成 EXIF Orientation=1..8 测试图")
    width, height = 360, 270
    base = Image.new("RGB", (width, height), (250, 250, 248))
    draw = ImageDraw.Draw(base)
    draw.rectangle([10, 10, width - 11, height - 11], outline=(20, 20, 20), width=3)
    f_big = get_font("bold", 90)
    f_small = get_font("regular", 18)
    # 大写 F：明确指示“上”方向
    draw.rectangle([34, 40, 58, 190], fill=(20, 20, 20))
    draw.rectangle([34, 40, 150, 62], fill=(20, 20, 20))
    draw.rectangle([34, 100, 120, 122], fill=(20, 20, 20))
    draw.text((180, 30), "TOP", font=f_small, fill=(200, 30, 30))
    # 顶部箭头
    draw.line([(300, 60), (300, 20)], fill=(20, 20, 20), width=3)
    draw.polygon([(300, 12), (292, 30), (308, 30)], fill=(20, 20, 20))
    # 四角不对称色块，方便肉眼确认是否转正
    draw.rectangle([12, 12, 52, 52], fill=(210, 40, 40))
    draw.rectangle([width - 52, 12, width - 12, 52], fill=(30, 80, 200))
    draw.rectangle([12, height - 52, 52, height - 12], fill=(30, 160, 80))
    draw.ellipse([width - 52, height - 52, width - 12, height - 12], fill=(230, 170, 30))
    draw.text((150, height - 46), "EXIF", font=f_small, fill=(60, 60, 60))

    display_rotation = {1: 0, 2: 0, 3: 180, 4: 180, 5: 90, 6: 90, 7: 270, 8: 270}
    mirror = {1: False, 2: True, 3: False, 4: True, 5: True, 6: False, 7: True, 8: False}
    descriptions = {
        1: "正常（无变换）",
        2: "水平镜像",
        3: "旋转 180°",
        4: "垂直镜像",
        5: "镜像后顺时针 90°",
        6: "顺时针 90°（常见手机竖拍）",
        7: "镜像后顺时针 270°",
        8: "顺时针 270°",
    }
    entries = []
    for tag in range(1, 9):
        exif = Image.Exif()
        exif[0x0112] = tag
        rel = f"exif/exif-orientation-{tag:02d}.jpg"
        target = FIXTURES / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        base.save(target, "JPEG", quality=88, exif=exif)
        entries.append(
            {
                "file": rel,
                "exifOrientation": tag,
                "description": descriptions[tag],
                "mirror": mirror[tag],
                "displayRotationClockwise": display_rotation[tag],
                "width": width,
                "height": height,
            }
        )

    # 异常样本：无 EXIF、tag 非法、文件截断
    no_exif_rel = "exif/exif-no-orientation.jpg"
    base.save(FIXTURES / no_exif_rel, "JPEG", quality=88)

    invalid_exif = Image.Exif()
    invalid_exif[0x0112] = 99
    invalid_rel = "exif/exif-invalid-tag.jpg"
    base.save(FIXTURES / invalid_rel, "JPEG", quality=88, exif=invalid_exif)

    source_bytes = (FIXTURES / "exif/exif-orientation-06.jpg").read_bytes()
    truncated_rel = "exif/exif-truncated.jpg"
    truncated_target = FIXTURES / truncated_rel
    truncated_target.write_bytes(source_bytes[:680])

    return {
        "schema": 1,
        "generatedAt": now_iso(),
        "generator": "scripts/make-fixtures.py",
        "note": "每个 tag 一张 JPEG，画面为明显的“上方向”F + 四角不同颜色。EXIF 语义见各条之 displayRotationClockwise（标准 EXIF 规范）。",
        "entries": entries,
        "extras": [
            {"file": no_exif_rel, "exifOrientation": None, "description": "没有 Orientation tag，应解析为 null"},
            {"file": invalid_rel, "exifOrientation": 99, "description": "非法 tag=99，应解析为 null 或按 1 处理（不得抛错）"},
            {"file": truncated_rel, "exifOrientation": None, "description": "截断的 JPEG（680 字节），解析必须返回 null 且不抛错"},
        ],
    }


# ----------------------------------------------------------------------------
# 小页面 / 裁剪图（最小 dataRoot）
# ----------------------------------------------------------------------------


def small_page(width: int, height: int, title: str, lines: list[str]) -> Image.Image:
    image = Image.new("RGB", (width, height), (250, 249, 245))
    draw = ImageDraw.Draw(image)
    f_title = get_font("bold", 15)
    f_body = get_font("regular", 10)
    draw.rectangle([6, 6, width - 7, height - 7], outline=(120, 120, 124), width=1)
    draw.text((14, 14), title, font=f_title, fill=INK)
    y = 44
    for line in lines:
        draw.text((14, y), line, font=f_body, fill=INK_SOFT)
        y += 18
    draw.text((width - 46, height - 24), "fixture", font=f_body, fill=GRAY)
    return image


def small_crop(width: int, height: int, label: str) -> Image.Image:
    image = Image.new("RGB", (width, height), (252, 251, 248))
    draw = ImageDraw.Draw(image)
    f = get_font("regular", 11)
    f_title = get_font("bold", 12)
    draw.rectangle([3, 3, width - 4, height - 4], outline=(150, 150, 154), width=1)
    draw.text((10, 8), label, font=f_title, fill=INK)
    for index in range(max(2, height // 26)):
        draw.text((10, 28 + index * 16), f"第 {index + 1} 行：题干 / 选项 / 公式示例 {index + 1}", font=f, fill=INK_SOFT)
    return image


def build_data_images() -> dict:
    log("生成最小 dataRoot 小页面/裁剪图")
    index: dict[str, list[dict]] = {"notebooks": {}}

    def register(notebook_id: str, rel: str, width: int, height: int, description: str) -> None:
        index["notebooks"].setdefault(notebook_id, []).append(
            {"relPath": rel, "width": width, "height": height, "description": description}
        )

    # fixture-math
    base = "data/03-数据/notebooks/fixture-math/images"
    save_jpeg(
        small_page(300, 400, "第 1 页 · 公式练习", ["1. 计算 (a+b)/(a-b)", "1.13 (1) x^2+2x+1=0", "(2) lim(x→∞) (1+1/x)^x", "(3) ∫ x^2 dx", "表 1 常用公式对照"]),
        f"{base}/page-1.jpg",
        quality=82,
    )
    register("fixture-math", f"{base}/page-1.jpg", 300, 400, "第 1 页整页图")
    save_jpeg(
        small_page(300, 400, "第 2 页 · 行列式与方程组", ["1.14 解方程组", "1.15 计算行列式", "1.16 求导并化简"]),
        f"{base}/page-2.jpg",
        quality=82,
    )
    register("fixture-math", f"{base}/page-2.jpg", 300, 400, "第 2 页整页图")
    crops = [
        ("crop-1.jpg", 300, 180, "crop-1 · 原题"),
        ("crop-2.jpg", 320, 200, "crop-2 · 原题+选项"),
        ("crop-3.jpg", 300, 220, "crop-3 · 解题步骤"),
        ("crop-4.jpg", 280, 160, "crop-4 · 表格公式"),
    ]
    for name, width, height, label in crops:
        save_jpeg(small_crop(width, height, label), f"{base}/{name}", quality=82)
        register("fixture-math", f"{base}/{name}", width, height, label)

    # fixture-trace
    base = "data/03-数据/notebooks/fixture-trace/images"
    save_jpeg(
        small_page(300, 400, "第 11 页 · 多题密集页", ["1.1 正常 bbox", "1.2 缺 bbox", "1.3 bbox 越界", "1.4 crop 缺失", "1.5 题号题干分离", "1.6 方向不一致"]),
        f"{base}/page-1.jpg",
        quality=82,
    )
    register("fixture-trace", f"{base}/page-1.jpg", 300, 400, "第 11 页整页图（标准方向）")
    save_jpeg(
        small_page(400, 300, "第 12 页 · 横向页", ["2.1 横向页面题目", "2.2 方向快照不一致"]),
        f"{base}/page-2.jpg",
        quality=82,
    )
    register("fixture-trace", f"{base}/page-2.jpg", 400, 300, "第 12 页整页图（标准图为横向，原图为竖向 300×400 旋转 90°）")
    trace_crops = [
        ("crop-1.jpg", 320, 180, "crop-1 · 正常题"),
        ("crop-2.jpg", 300, 220, "crop-2 · 复杂公式"),
        ("crop-3.jpg", 360, 160, "crop-3 · 双栏题"),
        ("crop-4.jpg", 280, 200, "crop-4 · 图形表格"),
    ]
    for name, width, height, label in trace_crops:
        save_jpeg(small_crop(width, height, label), f"{base}/{name}", quality=82)
        register("fixture-trace", f"{base}/{name}", width, height, label)
    original_base = "data/03-数据/notebooks/fixture-trace/originals"
    save_jpeg(
        small_page(300, 400, "第 11 页原图", ["原图（未做方向校正）", "1.1 正常 bbox", "1.2 缺 bbox"]),
        f"{original_base}/page-1.jpg",
        quality=82,
    )
    save_jpeg(
        small_page(300, 400, "第 12 页原图（竖向）", ["原图为竖向 300×400", "EXIF 已烘焙", "方向记录 appliedRotation=90"]),
        f"{original_base}/page-2.jpg",
        quality=82,
    )
    register("fixture-trace", f"{original_base}/page-1.jpg", 300, 400, "第 11 页原图（与标准图相同）")
    register("fixture-trace", f"{original_base}/page-2.jpg", 300, 400, "第 12 页原图（竖向，标准图为旋转 90° 后的 400×300）")

    # fixture-scope
    base = "data/03-数据/notebooks/fixture-scope/images"
    save_jpeg(
        small_page(300, 400, "第 21 页 · 1.13 题组", ["1.13 已知 f(x)=x^2-2x+3", "(1) 求最小值", "(2) 求对称轴", "(3) 求 f(0)", "(4) 画图像", "1.14 相邻题目"]),
        f"{base}/page-1.jpg",
        quality=82,
    )
    register("fixture-scope", f"{base}/page-1.jpg", 300, 400, "第 21 页整页图（1.13 题组 + 相邻 1.14）")

    return index


# ----------------------------------------------------------------------------
# Notebook fixture 构造
# ----------------------------------------------------------------------------


def base_notebook(
    notebook_id: str,
    name: str,
    source_images: list[dict],
    sections: list[dict],
    questions: list[dict],
    highlights: list[dict],
    page_count: int = 1,
) -> dict:
    return {
        "id": notebook_id,
        "notebookId": notebook_id,
        "name": name,
        "subject": "math",
        "customSubject": "",
        "kind": "stem",
        "bookName": "微积分练习册",
        "startPage": 1,
        "pageStep": 1,
        "questionHint": "",
        "analysisNote": "",
        "recognizeHandwriting": True,
        "includeNotes": True,
        "accent": "#3A6DF0",
        "createdAt": FIXED_TS,
        "updatedAt": FIXED_TS + 60000,
        "status": "ready",
        "stats": {
            "images": len(source_images),
            "analyzed": len(source_images),
            "pages": page_count,
            "questions": len(questions),
            "highlights": len(highlights),
            "sections": len(sections),
            "tokens": 12345,
        },
        "usage": {"promptTokens": 8000, "completionTokens": 4000, "calls": 2},
        "lastError": None,
        "sourceImages": source_images,
        "sections": sections,
        "questions": questions,
        "highlights": highlights,
        "mindmap": {
            "id": "fixture-mm-root",
            "title": "微积分",
            "children": [
                {"id": "fixture-mm-1", "title": "极限", "children": []},
                {"id": "fixture-mm-2", "title": "导数", "children": []},
                {"id": "fixture-mm-3", "title": "积分", "children": []},
            ],
        },
        "mindmapAt": FIXED_TS + 30000,
        "scope": None,
    }


def make_source_image(
    image_id: str,
    rel_path: str,
    width: int,
    height: int,
    page: int,
    orientation: dict | None = None,
    original_rel_path: str | None = None,
) -> dict:
    image = {
        "id": image_id,
        "fileName": rel_path.rsplit("/", 1)[-1],
        "relPath": rel_path,
        "thumbRelPath": None,
        "width": width,
        "height": height,
        "page": page,
        "status": "done",
        "error": None,
        "regions": [],
        "markings": [],
        "addedAt": FIXED_TS,
        "analyzedAt": FIXED_TS + 10000,
        "orientationChecked": True,
    }
    if original_rel_path is not None:
        image["originalRelPath"] = original_rel_path
        image["originalWidth"] = width
        image["originalHeight"] = height
    if orientation is not None:
        image["orientation"] = orientation
    return image


def orientation_record(applied: int, original_size: tuple[int, int], standard_size: tuple[int, int]) -> dict:
    return {
        "exifOrientation": None,
        "exifRotation": 0,
        "appliedRotation": applied,
        "detectedRotation": applied,
        "method": "local" if applied else "none",
        "confidence": "high",
        "candidateScores": [
            {"rotation": 0, "score": 0.1 if applied else 0.92, "rank": 1 if applied == 0 else 2},
            {"rotation": applied or 90, "score": 0.92 if applied else 0.1, "rank": 2 if applied == 0 else 1},
        ],
        "decision": "auto" if applied else "none",
        "ambiguous180": False,
        "originalSize": {"width": original_size[0], "height": original_size[1]},
        "standardSize": {"width": standard_size[0], "height": standard_size[1]},
        "checkedAt": FIXED_TS + 5000,
        "userOverride": False,
        "log": [
            {"at": FIXED_TS + 1000, "action": "import", "detail": "EXIF 已烘焙"},
            {"at": FIXED_TS + 5000, "action": "orient", "rotation": applied, "detail": "fixture 方向记录"},
        ],
    }


FORMULA_CLASSES = [
    {
        "id": "arithmetic",
        "name": "四则运算",
        "latex": "12+3\\times 4=24",
        "plain": "12 + 3 × 4 = 24",
        "plain_ascii": "12 + 3 * 4 = 24",
        "original_cn": "计算 12 + 3 × 4 的值。",
        "answer_cn": "24",
    },
    {
        "id": "superscript",
        "name": "上下标",
        "latex": "x^{2}+y^{2}=r^{2}",
        "plain": "x^2 + y^2 = r^2",
        "plain_ascii": "x^2 + y^2 = r^2",
        "original_cn": "写出圆方程 x^2 + y^2 = r^2 并指出圆心。",
        "answer_cn": "圆心 (0, 0)，半径 r",
    },
    {
        "id": "fraction",
        "name": "分式",
        "latex": "\\frac{a}{b}",
        "plain": "\\frac{a}{b}",
        "plain_ascii": "(a+b)/(a-b)",
        "original_cn": "化简分式 (a+b)/(a-b)，并写出 LaTeX。",
        "answer_cn": "\\frac{a+b}{a-b}",
    },
    {
        "id": "nested_sqrt",
        "name": "根号嵌套",
        "latex": "\\sqrt{1+\\sqrt{1+x}}",
        "plain": "√(1+√(1+x))",
        "plain_ascii": "sqrt(1+sqrt(1+x))",
        "original_cn": "判断函数 √(1+√(1+x)) 的定义域。",
        "answer_cn": "x ≥ -1",
    },
    {
        "id": "quadratic",
        "name": "一元二次方程",
        "latex": "x^{2}+2x+1=0",
        "plain": "x^2 + 2x + 1 = 0",
        "plain_ascii": "x^2 + 2x + 1 = 0",
        "original_cn": "解方程 x^2 + 2x + 1 = 0。",
        "answer_cn": "x = -1（二重根）",
    },
    {
        "id": "polynomial",
        "name": "多项式",
        "latex": "3x^{3}-2x^{2}+5x-7",
        "plain": "3x^3 - 2x^2 + 5x - 7",
        "plain_ascii": "3x^3-2x^2+5x-7",
        "original_cn": "求多项式 3x^3 - 2x^2 + 5x - 7 的导数。",
        "answer_cn": "9x^2 - 4x + 5",
    },
    {
        "id": "inequality",
        "name": "不等式",
        "latex": "x^{2}-4x+3>0",
        "plain": "x^2 - 4x + 3 > 0",
        "plain_ascii": "x^2 - 4x + 3 > 0",
        "original_cn": "解不等式 x^2 - 4x + 3 > 0。",
        "answer_cn": "x < 1 或 x > 3",
    },
    {
        "id": "exp_log",
        "name": "指数与对数",
        "latex": "\\ln x+e^{x}=2",
        "plain": "ln(x) + e^x = 2",
        "plain_ascii": "ln(x) + e^x = 2",
        "original_cn": "解方程 ln(x) + e^x = 2（数值近似）。",
        "answer_cn": "x ≈ 0.44",
    },
    {
        "id": "trig",
        "name": "三角函数",
        "latex": "\\frac{\\sin x}{\\tan x}",
        "plain": "sin(x)/tan(x)",
        "plain_ascii": "sinx/tanx",
        "original_cn": "化简 sin(x)/tan(x)。",
        "answer_cn": "cos x",
    },
    {
        "id": "limit",
        "name": "极限",
        "latex": "\\lim_{x\\to\\infty}(1+\\frac{1}{x})^{x+5}",
        "plain": "lim(x→∞) (1+1/x)^(x+5)",
        "plain_ascii": "lim(x->inf) (1+1/x)^(x+5)",
        "original_cn": "求极限 lim(x→∞) (1+1/x)^(x+5)。",
        "answer_cn": "e",
    },
    {
        "id": "derivative",
        "name": "导数与微分",
        "latex": "\\frac{d}{dx}(x^{2})",
        "plain": "d/dx(x^2)",
        "plain_ascii": "d/dx(x^2)",
        "original_cn": "求 d/dx(x^2) 并解释几何意义。",
        "answer_cn": "2x",
    },
    {
        "id": "integral",
        "name": "不定积分与定积分",
        "latex": "\\int_{0}^{1}x^{2}dx",
        "plain": "∫_0^1 x^2 dx",
        "plain_ascii": "∫f(x)dx",
        "original_cn": "计算定积分 ∫_0^1 x^2 dx，并写出不定积分 ∫f(x)dx。",
        "answer_cn": "1/3 + C",
    },
    {
        "id": "series",
        "name": "求和与连乘",
        "latex": "\\sum_{n=1}^{\\infty}\\frac{1}{n^{2}}",
        "plain": "∑_{n=1}^{∞} 1/n^2",
        "plain_ascii": "∑(1/n^2)",
        "original_cn": "求级数 ∑_{n=1}^{∞} 1/n^2 的和。",
        "answer_cn": "π^2/6",
    },
    {
        "id": "matrix_det",
        "name": "矩阵与行列式",
        "latex": "\\begin{vmatrix}1&2\\\\3&4\\end{vmatrix}",
        "plain": "|1 2; 3 4|",
        "plain_ascii": "|1 2; 3 4|",
        "original_cn": "计算行列式 |1 2; 3 4|。",
        "answer_cn": "-2",
    },
    {
        "id": "equation_system",
        "name": "方程组",
        "latex": "\\begin{cases}x+y=2\\\\x-y=0\\end{cases}",
        "plain": "x+y=2; x-y=0",
        "plain_ascii": "x+y=2; x-y=0",
        "original_cn": "解方程组 x+y=2; x-y=0。",
        "answer_cn": "x=1, y=1",
    },
    {
        "id": "piecewise",
        "name": "分段函数",
        "latex": "f(x)=\\begin{cases}x^{2},&x\\ge 0\\\\-x,&x<0\\end{cases}",
        "plain": "f(x)={x^2 (x≥0); -x (x<0)}",
        "plain_ascii": "f(x)={x^2, x>=0; -x, x<0}",
        "original_cn": "讨论分段函数 f(x)={x^2 (x≥0); -x (x<0)} 的连续性。",
        "answer_cn": "在 x=0 处连续",
    },
    {
        "id": "multi_line",
        "name": "多行推导",
        "latex": "a^{2}-b^{2}=(a-b)(a+b)",
        "plain": "a^2 - b^2 = (a-b)(a+b)",
        "plain_ascii": "a^2-b^2=(a-b)(a+b)",
        "original_cn": "证明 a^2 - b^2 = (a-b)(a+b)，并写出完整推导。",
        "answer_cn": "展开右边即得",
    },
    {
        "id": "greek",
        "name": "希腊字母",
        "latex": "\\alpha+\\beta=\\frac{\\pi}{2}",
        "plain": "α + β = π/2",
        "plain_ascii": "α + β = π/2",
        "original_cn": "已知 α + β = π/2，求 sin(α+β)。",
        "answer_cn": "1",
    },
    {
        "id": "mixed_cn_en",
        "name": "中英混排",
        "latex": "f(x)=x^{2}",
        "plain": "f'(x) = 2x",
        "plain_ascii": "f'(x)=2x",
        "original_cn": "设 f(x)=x^2，find f'(x) and determine monotonicity。",
        "answer_cn": "f'(x) = 2x，在 R 上单调递增",
    },
    {
        "id": "table_formula",
        "name": "表格公式",
        "latex": "\\begin{array}{cc}a&b\\\\c&d\\end{array}",
        "plain": "|a b; c d|",
        "plain_ascii": "|a b; c d|",
        "original_cn": "填写表格：把 |a b; c d| 的每个元素填入下表。",
        "answer_cn": "见表格",
    },
]


def build_math_fixture() -> dict:
    log("生成 Notebook fixture：math-fixture（20 类公式）")
    images_base = "03-数据/notebooks/fixture-math/images"
    crops = [f"{images_base}/crop-{index}.jpg" for index in range(1, 5)]
    source_images = [
        make_source_image(
            "fixture-math-img-1",
            f"{images_base}/page-1.jpg",
            300,
            400,
            1,
            orientation_record(0, (300, 400), (300, 400)),
        ),
        make_source_image(
            "fixture-math-img-2",
            f"{images_base}/page-2.jpg",
            300,
            400,
            2,
            orientation_record(0, (300, 400), (300, 400)),
        ),
    ]

    types = ["解答题", "填空题", "选择题", "证明题", "计算题"]
    questions: list[dict] = []
    for index, formula in enumerate(FORMULA_CLASSES, start=1):
        page = 1 if index <= 10 else 2
        source_image_id = "fixture-math-img-1" if page == 1 else "fixture-math-img-2"
        # 图片引用覆盖多种情况：正常裁剪、缺 image（回退整页）、image 指向不存在的文件
        if index <= 12:
            image = crops[(index - 1) % 4]
        elif index <= 16:
            image = None
        elif index <= 18:
            image = f"{images_base}/crop-missing-{index}.jpg"
        else:
            image = None

        options: list[str] = []
        if index % 4 == 0:
            options = [
                f"A. $x = {index}$",
                f"B. x = -{index}",
                f"C. x = {index + 1} 或 x = -{index + 1}",
                "D. 无解",
            ]
        elif index % 4 == 1:
            options = ["A. 正确", "B. 错误", "C. 无法判断"]

        bbox = [
            round(0.06, 4),
            round(0.06 + ((index - 1) % 10) * 0.088, 4),
            round(0.88, 4),
            round(0.082, 4),
        ]
        step_two_title = f"第 2 步 · {formula['name']}"
        steps = [
            {
                "id": f"fixture-step-{index}-1",
                "title": f"第 1 步 · 识别公式（${formula['latex']}$）",
                "explanation": f"先把题目整理成标准形式：${formula['latex']}$；旧式写法为 {formula['plain']}。",
            },
            {
                "id": f"fixture-step-{index}-2",
                "title": step_two_title,
                "explanation": f"代入定义或定理化简，得到 {formula['answer_cn']}。关键中间式：{formula['plain_ascii']}。",
            },
            {
                "id": f"fixture-step-{index}-3",
                "title": "第 3 步 · 检查",
                "explanation": f"回代检验：{formula['plain']} 成立。" if index % 3 == 0 else "检查符号与定义域，结果合理。",
            },
        ][: 2 + (1 if index % 5 == 0 else 0)]

        selected = index % 3 == 0
        question = {
            "id": f"fixture-math-q-{index:02d}",
            "number": f"1.{index}",
            "page": page,
            "type": types[(index - 1) % len(types)],
            "original": f"{formula['original_cn']} 已有 LaTeX 写法：${formula['latex']}$；旧式写法：{formula['plain']}。",
            "options": options,
            "answer": f"{formula['answer_cn']}",
            "steps": steps,
            "knowledgePoints": [
                {
                    "id": f"fixture-kp-{index}-1",
                    "name": f"{formula['name']}基本公式",
                    "explanation": f"记住 ${formula['latex']}$ 对应的 {formula['plain']} 形式。",
                    "formula": formula["latex"],
                }
            ],
            "formulas": [
                {
                    "id": f"fixture-formula-{index}-1",
                    "name": formula["name"],
                    "latex": formula["latex"],
                    "plain": formula["plain"],
                    "usage": f"在 {formula['name']} 题中使用；旧式写法 {formula['plain_ascii']}。",
                }
            ],
            "source": "",
            "analysis": f"本题考查{formula['name']}，答案：{formula['answer_cn']}。",
            "image": image,
            "sourceImageId": source_image_id,
            "bbox": bbox,
            "confidence": "high" if index % 2 else "medium",
            "selectedByMark": selected,
            "markType": "circle" if selected else "none",
            "selectionEvidence": "题号被圈出，题干完整" if selected else "",
            "cropStatus": "verified" if index <= 12 else ("unverified" if index <= 16 else "repaired"),
            "subjectKind": "stem",
            "createdAt": FIXED_TS + index * 1000,
        }
        if index % 7 == 0:
            question["cropStatus"] = "unverified"
            question["cropWarning"] = "自动校验未完全通过，已改用更大范围的截图，请核对原题"
        if index % 6 == 0:
            question["source"] = f"答案出处：{formula['name']} 相关段落。"
            question["sourceQuote"] = formula["plain"]
        questions.append(question)

    sections = [
        {
            "id": "fixture-section-1",
            "heading": "极限与导数要点",
            "level": 1,
            "items": [
                {
                    "id": "fixture-note-1",
                    "type": "text",
                    "content": f"极限定义：$\\lim_{{x \\to a}} f(x) = A$，也可以用旧式写法 lim(x→a) f(x) = A 表示。",
                },
                {
                    "id": "fixture-note-2",
                    "type": "bullet",
                    "content": "求导前先化简；分式求导注意分母不为零。",
                },
                {
                    "id": "fixture-note-3",
                    "type": "formula",
                    "content": "\\frac{d}{dx}x^{2}=2x",
                    "latex": "\\frac{d}{dx}x^{2}=2x",
                    "plain": "d/dx(x^2) = 2x",
                },
                {
                    "id": "fixture-note-4",
                    "type": "callout",
                    "content": "重要：∫_0^1 x^2 dx = 1/3，不要漏掉积分常数。",
                },
            ],
            "sourceImageId": "fixture-math-img-1",
            "page": 1,
        },
        {
            "id": "fixture-section-2",
            "heading": "公式速查",
            "level": 2,
            "items": [
                {"id": "fixture-note-5", "type": "bullet", "content": "平方差：a^2 - b^2 = (a-b)(a+b)"},
                {
                    "id": "fixture-note-6",
                    "type": "formula",
                    "content": "\\sqrt{1+\\sqrt{1+x}}",
                    "latex": "\\sqrt{1+\\sqrt{1+x}}",
                    "plain": "√(1+√(1+x))",
                },
                {"id": "fixture-note-7", "type": "text", "content": "指数与对数互为反函数：ln(e^x) = x。"},
            ],
            "sourceImageId": "fixture-math-img-2",
            "page": 2,
        },
        {
            "id": "fixture-section-3",
            "heading": "易错点",
            "level": 1,
            "items": [
                {"id": "fixture-note-8", "type": "callout", "content": "矩阵行列式与矩阵本身不是一个东西：|A| 才是行列式。"},
                {"id": "fixture-note-9", "type": "bullet", "content": "解不等式时乘以负数要变号。"},
            ],
            "sourceImageId": "fixture-math-img-1",
            "page": 1,
        },
    ]

    highlights = [
        {
            "id": "fixture-highlight-1",
            "text": "导数定义式 f'(x) = lim(Δx→0) [f(x+Δx)-f(x)] / Δx",
            "note": "重点记忆",
            "page": 1,
            "book": "微积分练习册",
            "image": f"{images_base}/crop-1.jpg",
            "sourceImageId": "fixture-math-img-1",
            "bbox": [0.08, 0.12, 0.84, 0.1],
            "createdAt": FIXED_TS + 20000,
        },
        {
            "id": "fixture-highlight-2",
            "text": "积分中值定理：存在 ξ ∈ [a, b]，使 ∫_a^b f(x)dx = f(ξ)(b-a)",
            "note": "结合定积分复习",
            "page": 2,
            "book": "微积分练习册",
            "image": None,
            "sourceImageId": "fixture-math-img-2",
            "bbox": [0.08, 0.3, 0.84, 0.1],
            "createdAt": FIXED_TS + 21000,
        },
        {
            "id": "fixture-highlight-3",
            "text": "∑_{n=1}^{∞} 1/n^2 = π^2/6",
            "note": "级数求和结论",
            "page": 1,
            "book": "微积分练习册",
            "image": f"{images_base}/crop-3.jpg",
            "sourceImageId": "fixture-math-img-1",
            "bbox": [0.08, 0.5, 0.84, 0.1],
            "createdAt": FIXED_TS + 22000,
        },
    ]

    notebook = base_notebook("fixture-math", "v1.4 公式基线（20 类）", source_images, sections, questions, highlights, page_count=2)
    notebook["_fixture"] = {
        "purpose": "Word 公式导出 / wrapBareMath / plainMathToLatex 基线；20 类公式，字段同时包含 $...$ LaTeX 与旧式纯文本公式",
        "formulaClasses": [item["id"] for item in FORMULA_CLASSES],
        "dataRoot": "tests/fixtures/data",
        "imagePathsRelativeTo": "tests/fixtures/data",
        "imageRefs": {
            "questionsWithImage": 12,
            "questionsWithoutImage": 4,
            "questionsWithMissingImage": 2,
            "questionsWithoutImageButPageFallback": 2,
            "highlightsWithImage": 2,
        },
    }
    return notebook


def build_trace_fixture() -> dict:
    log("生成 Notebook fixture：trace-fixture（6 题 / 13 类场景）")
    images_base = "03-数据/notebooks/fixture-trace/images"
    originals_base = "03-数据/notebooks/fixture-trace/originals"

    source_images = [
        make_source_image(
            "fixture-trace-img-1",
            f"{images_base}/page-1.jpg",
            300,
            400,
            11,
            orientation_record(0, (300, 400), (300, 400)),
            f"{originals_base}/page-1.jpg",
        ),
        make_source_image(
            "fixture-trace-img-2",
            f"{images_base}/page-2.jpg",
            400,
            300,
            12,
            orientation_record(90, (300, 400), (400, 300)),
            f"{originals_base}/page-2.jpg",
        ),
    ]

    def trace_entry(
        status: str,
        path: str | None,
        bbox: list[float] | None,
        attempts: list[dict],
        *,
        note: str = "",
        recovered: bool = False,
        page_fallback: bool = False,
        validation_passed: bool | None = None,
    ) -> dict:
        screenshot = {
            "status": status,
            "path": path,
            "bbox": bbox,
            "validated": bool(validation_passed),
            "recovered": recovered,
            "pageFallback": page_fallback,
            "attempts": attempts,
            "note": note,
            "checkedAt": FIXED_TS + 40000,
        }
        if validation_passed is not None:
            screenshot["validation"] = {
                "passed": validation_passed,
                "score": 1.0 if validation_passed else 0.35,
                "checks": {
                    "fileExists": True if path else False,
                    "notBlank": True if validation_passed else False,
                    "containsNumber": bool(validation_passed),
                    "containsStem": bool(validation_passed),
                    "optionsMatch": bool(validation_passed),
                    "formulaNotClipped": True,
                    "chartComplete": True,
                    "noConflict": bool(validation_passed),
                    "orientationOk": True,
                    "traceable": True,
                },
                "note": note,
                "checkedAt": FIXED_TS + 40000,
            }
        return {
            "questionId": "TBD",
            "sourceImageId": "TBD",
            "sourcePageId": "TBD",
            "sourcePage": 11,
            "originalWidth": 300,
            "originalHeight": 400,
            "standardWidth": 300,
            "standardHeight": 400,
            "orientation": 0,
            "coordSpace": "standard",
            "bbox": bbox,
            "recognitionConfidence": "high",
            "screenshot": screenshot,
        }

    questions: list[dict] = []
    question_specs = [
        {
            "id": "fixture-trace-q-01",
            "number": "1.1",
            "type": "解答题",
            "original": "求函数 f(x)=x^2+2x+1 的最小值。",
            "options": [],
            "bbox": [0.06, 0.08, 0.88, 0.12],
            "page": 11,
            "sourceImageId": "fixture-trace-img-1",
            "image": f"{images_base}/crop-1.jpg",
            "cropStatus": "verified",
            "cropWarning": "",
            "traceStatus": "MATCHED",
            "tracePath": f"{images_base}/crop-1.jpg",
            "traceBbox": [0.06, 0.08, 0.88, 0.12],
            "attempts": [
                {"stage": 1, "method": "original-bbox", "bbox": [0.06, 0.08, 0.88, 0.12], "ok": True, "reason": "题号 1.1 读回命中", "at": FIXED_TS + 40000}
            ],
            "validationPassed": True,
            "note": "正常 bbox：直接通过校验",
        },
        {
            "id": "fixture-trace-q-02",
            "number": "1.2",
            "type": "填空题",
            "original": "计算 lim(x→∞) (1+1/x)^x。",
            "options": [],
            "bbox": None,
            "page": 11,
            "sourceImageId": "fixture-trace-img-1",
            "image": None,
            "cropStatus": "unverified",
            "cropWarning": "模型没有返回 bbox，已使用整页兜底截图",
            "traceStatus": "PAGE_FALLBACK",
            "tracePath": f"{images_base}/page-1.jpg",
            "traceBbox": None,
            "attempts": [
                {"stage": 1, "method": "original-bbox", "ok": False, "reason": "bbox 缺失", "at": FIXED_TS + 40000},
                {"stage": 2, "method": "ocr-blocks", "ok": False, "reason": "fake adapter 未返回文字块", "at": FIXED_TS + 40001},
                {"stage": 6, "method": "page-fallback", "bbox": [0.0, 0.0, 1.0, 1.0], "ok": True, "reason": "整页兜底", "at": FIXED_TS + 40002},
            ],
            "validationPassed": False,
            "pageFallback": True,
            "note": "缺 bbox：走整页兜底，状态 PAGE_FALLBACK",
        },
        {
            "id": "fixture-trace-q-03",
            "number": "1.3",
            "type": "解答题",
            "original": "解方程 2x^2-8/x=0。",
            "options": [],
            "bbox": [0.86, 0.92, 0.3, 0.16],
            "page": 11,
            "sourceImageId": "fixture-trace-img-1",
            "image": None,
            "cropStatus": "repaired",
            "cropWarning": "",
            "traceStatus": "RECOVERED",
            "tracePath": f"{images_base}/crop-2.jpg",
            "traceBbox": [0.72, 0.86, 0.26, 0.1],
            "attempts": [
                {"stage": 1, "method": "original-bbox", "bbox": [0.86, 0.92, 0.3, 0.16], "ok": False, "reason": "bbox 越界（x+w>1, y+h>1）", "at": FIXED_TS + 40000},
                {"stage": 2, "method": "ocr-blocks", "bbox": [0.72, 0.86, 0.26, 0.1], "ok": True, "reason": "OCR 文字块重组成功", "at": FIXED_TS + 40001},
            ],
            "validationPassed": True,
            "recovered": True,
            "note": "bbox 越界：阶段 2 OCR 区域重组合恢复",
        },
        {
            "id": "fixture-trace-q-04",
            "number": "1.4",
            "type": "选择题",
            "original": "下列哪个是 e^y·y′ 的正确写法？",
            "options": ["A. e^y y'", "B. e^y / y'", "C. e^y + y'", "D. ln(e^y)"],
            "bbox": [0.06, 0.55, 0.88, 0.12],
            "page": 11,
            "sourceImageId": "fixture-trace-img-1",
            "image": f"{images_base}/crop-missing.jpg",
            "cropStatus": "failed",
            "cropWarning": "截图文件不存在，需要重新恢复",
            "traceStatus": "PENDING_REVIEW",
            "tracePath": f"{images_base}/crop-missing.jpg",
            "traceBbox": [0.06, 0.55, 0.88, 0.12],
            "attempts": [
                {"stage": 1, "method": "original-bbox", "bbox": [0.06, 0.55, 0.88, 0.12], "ok": False, "reason": "裁剪文件不存在", "at": FIXED_TS + 40000}
            ],
            "validationPassed": False,
            "note": "crop 文件不存在：应进入恢复阶段，不得直接写 null",
        },
        {
            "id": "fixture-trace-q-05",
            "number": "1.5",
            "type": "解答题",
            "original": "已知 f(x₀+2h)-f(x₀) 与 h 的关系，求 [f(x₀+2h)-f(x₀)]/h 的极限。",
            "options": [],
            "bbox": [0.06, 0.38, 0.88, 0.12],
            "page": 11,
            "sourceImageId": "fixture-trace-img-1",
            "image": f"{images_base}/crop-3.jpg",
            "cropStatus": "corrected",
            "cropWarning": "",
            "traceStatus": "MATCHED",
            "tracePath": f"{images_base}/crop-3.jpg",
            "traceBbox": [0.06, 0.38, 0.88, 0.12],
            "attempts": [
                {"stage": 1, "method": "original-bbox", "bbox": [0.06, 0.38, 0.88, 0.12], "ok": False, "reason": "读回只命中题号、题干被截断", "at": FIXED_TS + 40000},
                {"stage": 3, "method": "text-anchor", "bbox": [0.06, 0.375, 0.88, 0.13], "ok": True, "reason": "文本锚点重定位成功", "at": FIXED_TS + 40001},
            ],
            "validationPassed": True,
            "note": "题号/题干分离 + 多文本块：阶段 3 文本锚点恢复",
        },
        {
            "id": "fixture-trace-q-06",
            "number": "2.1",
            "type": "解答题",
            "original": "横向页题目：计算 |1 2; 3 4| 的行列式。",
            "options": [],
            "bbox": [0.1, 0.2, 0.8, 0.1],
            "page": 12,
            "sourceImageId": "fixture-trace-img-2",
            "image": f"{images_base}/crop-4.jpg",
            "cropStatus": "unverified",
            "cropWarning": "方向快照不一致（trace.orientation=90），需要按 coords 转换后重裁",
            "traceStatus": "PENDING_REVIEW",
            "tracePath": f"{images_base}/crop-4.jpg",
            "traceBbox": [0.1, 0.2, 0.8, 0.1],
            "attempts": [
                {"stage": 1, "method": "original-bbox", "bbox": [0.1, 0.2, 0.8, 0.1], "ok": False, "reason": "orientation 快照不一致", "at": FIXED_TS + 40000}
            ],
            "validationPassed": False,
            "note": "方向错误：trace.orientation=90 与当前 image.orientation.appliedRotation=0 不一致",
            "orientation": 90,
            "sourcePage": 12,
            "originalWidth": 300,
            "originalHeight": 400,
            "standardWidth": 400,
            "standardHeight": 300,
        },
    ]

    for spec in question_specs:
        trace = trace_entry(
            spec["traceStatus"],
            spec["tracePath"],
            spec["traceBbox"],
            spec["attempts"],
            note=spec["note"],
            recovered=spec.get("recovered", False),
            page_fallback=spec.get("pageFallback", False),
            validation_passed=spec["validationPassed"],
        )
        trace["questionId"] = spec["id"]
        trace["sourceImageId"] = spec["sourceImageId"]
        trace["sourcePageId"] = f"{spec['sourceImageId']}:{spec['page']}"
        trace["sourcePage"] = spec.get("sourcePage", spec["page"])
        trace["originalWidth"] = spec.get("originalWidth", 300)
        trace["originalHeight"] = spec.get("originalHeight", 400)
        trace["standardWidth"] = spec.get("standardWidth", 300)
        trace["standardHeight"] = spec.get("standardHeight", 400)
        trace["orientation"] = spec.get("orientation", 0)
        trace["bbox"] = spec["bbox"]

        question = {
            "id": spec["id"],
            "number": spec["number"],
            "page": spec["page"],
            "type": spec["type"],
            "original": spec["original"],
            "options": spec["options"],
            "answer": "fixture 答案",
            "steps": [
                {"id": f"{spec['id']}-step-1", "title": "第 1 步", "explanation": "fixture 解题步骤（非真实内容）"},
            ],
            "knowledgePoints": [],
            "formulas": [],
            "source": "",
            "analysis": "",
            "image": spec["image"],
            "sourceImageId": spec["sourceImageId"],
            "bbox": spec["bbox"],
            "confidence": "high",
            "cropStatus": spec["cropStatus"],
            "cropWarning": spec["cropWarning"],
            "screenshotStatus": spec["traceStatus"],
            "trace": trace,
            "cropAttempts": spec["attempts"],
            "subjectKind": "stem",
            "createdAt": FIXED_TS + len(questions) * 1000,
        }
        if spec["validationPassed"]:
            question["cropValidation"] = trace["screenshot"]["validation"]
        questions.append(question)

    page_blocks = [
        {
            "pageId": "fixture-trace-img-1:11",
            "sourceImageId": "fixture-trace-img-1",
            "page": 11,
            "size": {"width": 300, "height": 400},
            "blocks": [
                {"id": "b-1-number", "type": "number", "bbox": [0.06, 0.08, 0.1, 0.03], "text": "1.1"},
                {"id": "b-1-stem", "type": "stem", "bbox": [0.16, 0.08, 0.78, 0.12], "text": "求函数 f(x)=x^2+2x+1 的最小值。"},
                {"id": "b-2-number", "type": "number", "bbox": [0.06, 0.2, 0.1, 0.03], "text": "1.2"},
                {"id": "b-2-stem", "type": "stem", "bbox": [0.16, 0.2, 0.78, 0.12], "text": "计算 lim(x→∞) (1+1/x)^x。"},
                {"id": "b-3-number", "type": "number", "bbox": [0.06, 0.32, 0.1, 0.03], "text": "1.3"},
                {"id": "b-3-stem", "type": "stem", "bbox": [0.16, 0.32, 0.78, 0.12], "text": "解方程 2x^2-8/x=0。"},
                {"id": "b-4-number", "type": "number", "bbox": [0.06, 0.48, 0.1, 0.03], "text": "1.4"},
                {"id": "b-4-stem", "type": "stem", "bbox": [0.16, 0.48, 0.78, 0.07], "text": "下列哪个是 e^y·y′ 的正确写法？"},
                {"id": "b-4-options", "type": "options", "bbox": [0.1, 0.56, 0.8, 0.11], "text": "A. e^y y'  B. e^y / y'  C. e^y + y'  D. ln(e^y)", "optionCount": 4},
                {"id": "b-5-number", "type": "number", "bbox": [0.06, 0.38, 0.1, 0.03], "text": "1.5"},
                {"id": "b-5-stem", "type": "stem", "bbox": [0.16, 0.38, 0.78, 0.12], "text": "已知 f(x₀+2h)-f(x₀) 与 h 的关系，求 [f(x₀+2h)-f(x₀)]/h 的极限。"},
                {"id": "b-table", "type": "table", "bbox": [0.08, 0.68, 0.84, 0.14], "text": "表：f(x) 对照表"},
                {"id": "b-footer", "type": "footer", "bbox": [0.44, 0.95, 0.12, 0.03], "text": "11"},
            ],
        },
        {
            "pageId": "fixture-trace-img-2:12",
            "sourceImageId": "fixture-trace-img-2",
            "page": 12,
            "size": {"width": 400, "height": 300},
            "blocks": [
                {"id": "b-6-number", "type": "number", "bbox": [0.1, 0.2, 0.08, 0.05], "text": "2.1"},
                {"id": "b-6-stem", "type": "stem", "bbox": [0.2, 0.2, 0.7, 0.1], "text": "横向页题目：计算 |1 2; 3 4| 的行列式。"},
                {"id": "b-6-chart", "type": "figure", "bbox": [0.2, 0.4, 0.4, 0.2], "text": "图形/表格占位"},
            ],
        },
    ]

    notebook = base_notebook(
        "fixture-trace",
        "v1.4 截图溯源 fixture（6 题 / 13 类场景）",
        source_images,
        [],
        questions,
        [],
        page_count=2,
    )
    notebook["_fixture"] = {
        "purpose": "Track B 六阶段截图恢复与 trace-validate 的输入；questions 覆盖正常/缺 bbox/越界/crop 缺失/方向不一致等起始状态，pageDefinitions 提供 fake VisionAdapter 需要的印刷块元数据",
        "dataRoot": "tests/fixtures/data",
        "pageDefinitions": page_blocks,
        "scenarios": [
            {"id": "normal", "questionIds": ["fixture-trace-q-01"], "description": "正常 bbox，校验通过（MATCHED）"},
            {"id": "missing_bbox", "questionIds": ["fixture-trace-q-02"], "description": "缺 bbox → 整页兜底（PAGE_FALLBACK）"},
            {"id": "bbox_out_of_range", "questionIds": ["fixture-trace-q-03"], "description": "bbox 越界 → OCR 文字块重组恢复（RECOVERED）"},
            {"id": "crop_file_missing", "questionIds": ["fixture-trace-q-04"], "description": "crop 文件不存在 → 恢复阶段（PENDING_REVIEW）"},
            {"id": "number_stem_separated", "questionIds": ["fixture-trace-q-05"], "description": "题号/题干分离、多文本块 → 文本锚点恢复"},
            {"id": "orientation_mismatch", "questionIds": ["fixture-trace-q-06"], "description": "trace.orientation=90 与当前 appliedRotation=0 不一致 → coords 转换"},
            {"id": "options_case", "questionIds": ["fixture-trace-q-04"], "description": "4 个选项，可用 pageDefinitions 的 options 块"},
            {"id": "complex_formula", "questionIds": ["fixture-trace-q-03", "fixture-trace-q-05"], "description": "含分式/指数/极限的复杂公式题干"},
            {"id": "figure_table", "questionIds": ["fixture-trace-q-01"], "description": "pageDefinitions 里有 table/figure 块"},
            {"id": "two_column", "questionIds": ["fixture-trace-q-05"], "description": "多栏/多文本块（fake adapter 可按 blocks 合成双栏）"},
            {"id": "cross_page", "questionIds": ["fixture-trace-q-06"], "description": "跨页：第 11/12 页，sourcePageId 不同"},
            {"id": "similar_questions", "questionIds": ["fixture-trace-q-01", "fixture-trace-q-05"], "description": "相似题文本，用于验证错误匹配率=0"},
            {"id": "first_miss", "questionIds": ["fixture-trace-q-02", "fixture-trace-q-04"], "description": "首次完全漏检/裁剪失败，必须走恢复而不是写 null"},
        ],
    }
    return notebook


def build_scope_fixture() -> dict:
    log("生成 Notebook fixture：scope-fixture（1.13 父题 + (1)(2)(3)(4) + 视觉标记集合）")
    images_base = "03-数据/notebooks/fixture-scope/images"
    source_images = [
        make_source_image(
            "fixture-scope-img-1",
            f"{images_base}/page-1.jpg",
            300,
            400,
            21,
            orientation_record(0, (300, 400), (300, 400)),
        )
    ]

    parent_bbox = [0.06, 0.1, 0.88, 0.52]
    child_bboxes = {
        "1": [0.08, 0.2, 0.84, 0.09],
        "2": [0.08, 0.3, 0.84, 0.09],
        "3": [0.08, 0.4, 0.84, 0.09],
        "4": [0.08, 0.5, 0.84, 0.09],
    }
    child_texts = {
        "1": "（1）求 f(x) 的最小值。",
        "2": "（2）求对称轴方程 x = 1。",
        "3": "（3）求 f(0) 与 f(2) 的值。",
        "4": "（4）画出 f(x) 的图像并说明单调性。",
    }
    adjacent_bbox = [0.06, 0.66, 0.88, 0.24]

    questions = [
        {
            "id": "fixture-scope-q-113",
            "number": "1.13",
            "page": 21,
            "type": "解答题",
            "original": "1.13 已知函数 f(x)=x^2-2x+3，完成下列各小题：\n（1）求 f(x) 的最小值。\n（2）求对称轴方程。\n（3）求 f(0) 与 f(2) 的值。\n（4）画出 f(x) 的图像并说明单调性。",
            "options": [],
            "answer": "",
            "steps": [],
            "knowledgePoints": [],
            "formulas": [],
            "source": "",
            "analysis": "",
            "image": None,
            "sourceImageId": "fixture-scope-img-1",
            "bbox": parent_bbox,
            "confidence": "high",
            "parentQuestionId": None,
            "questionLevel": 1,
            "subpart": None,
            "parentNumber": "1.13",
            "selection": "SELECTED",
            "selectionReason": "parent-mark",
            "markBBox": [0.07, 0.11, 0.86, 0.5],
            "independentMark": True,
            "scopePending": False,
            "subjectKind": "stem",
            "createdAt": FIXED_TS + 1000,
        },
        *[
            {
                "id": f"fixture-scope-q-113-{subpart}",
                "number": f"1.13 ({subpart})",
                "page": 21,
                "type": "解答题",
                "original": child_texts[subpart],
                "options": [],
                "answer": "",
                "steps": [],
                "knowledgePoints": [],
                "formulas": [],
                "source": "",
                "analysis": "",
                "image": None,
                "sourceImageId": "fixture-scope-img-1",
                "bbox": child_bboxes[subpart],
                "confidence": "high",
                "parentQuestionId": "fixture-scope-q-113",
                "questionLevel": 2,
                "subpart": subpart,
                "parentNumber": "1.13",
                "selection": "INHERITED_SELECTED" if subpart in ("1", "2", "3", "4") else "NOT_SELECTED",
                "selectionReason": "parent-mark",
                "markBBox": parent_bbox,
                "independentMark": False,
                "scopePending": False,
                "subjectKind": "stem",
                "createdAt": FIXED_TS + 1000 + int(subpart),
            }
            for subpart in ("1", "2", "3", "4")
        ],
        {
            "id": "fixture-scope-q-114",
            "number": "1.14",
            "page": 21,
            "type": "解答题",
            "original": "1.14 解不等式 x^2 - 4x + 3 > 0，并在数轴上表示解集。",
            "options": [],
            "answer": "",
            "steps": [],
            "knowledgePoints": [],
            "formulas": [],
            "source": "",
            "analysis": "",
            "image": None,
            "sourceImageId": "fixture-scope-img-1",
            "bbox": adjacent_bbox,
            "confidence": "high",
            "parentQuestionId": None,
            "questionLevel": 1,
            "subpart": None,
            "parentNumber": "1.14",
            "selection": "NOT_SELECTED",
            "selectionReason": "not-covered",
            "markBBox": None,
            "independentMark": False,
            "scopePending": False,
            "subjectKind": "stem",
            "createdAt": FIXED_TS + 2000,
        },
    ]

    def expand(bbox: list[float], pad_x: float = 0.015, pad_y: float = 0.01) -> list[float]:
        x, y, w, h = bbox
        return [round(x - pad_x, 4), round(y - pad_y, 4), round(w + pad_x * 2, 4), round(h + pad_y * 2, 4)]

    def mark(mark_id: str, bbox: list[float], coverage: str, target_number: str, target_subpart: str | None, mark_type: str = "circle") -> dict:
        return {
            "id": mark_id,
            "mark_type": mark_type,
            "bbox": bbox,
            "target_number": target_number,
            "target_subpart": target_subpart,
            "coverage": coverage,
        }

    parent_expanded = [0.05, 0.09, 0.9, 0.54]
    mark_sets = [
        {
            "id": "only-first",
            "description": "只圈了 (1)",
            "questionFilter": "marked_only",
            "marks": [mark("m-1", expand(child_bboxes["1"]), "full", "1.13", "1")],
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "SELECTED", "1.13(2)": "NOT_SELECTED", "1.13(3)": "NOT_SELECTED", "1.13(4)": "NOT_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "only-second",
            "description": "只圈了 (2)",
            "questionFilter": "marked_only",
            "marks": [mark("m-2", expand(child_bboxes["2"]), "full", "1.13", "2")],
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "NOT_SELECTED", "1.13(2)": "SELECTED", "1.13(3)": "NOT_SELECTED", "1.13(4)": "NOT_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "first-two",
            "description": "圈了 (1) 和 (2)",
            "questionFilter": "marked_only",
            "marks": [
                mark("m-3a", expand(child_bboxes["1"]), "full", "1.13", "1"),
                mark("m-3b", expand(child_bboxes["2"]), "full", "1.13", "2"),
            ],
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "SELECTED", "1.13(2)": "SELECTED", "1.13(3)": "NOT_SELECTED", "1.13(4)": "NOT_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "all-four",
            "description": "四个小题分别被圈",
            "questionFilter": "marked_only",
            "marks": [
                mark("m-4a", expand(child_bboxes["1"]), "full", "1.13", "1"),
                mark("m-4b", expand(child_bboxes["2"]), "full", "1.13", "2"),
                mark("m-4c", expand(child_bboxes["3"]), "full", "1.13", "3"),
                mark("m-4d", expand(child_bboxes["4"]), "full", "1.13", "4"),
            ],
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "SELECTED", "1.13(2)": "SELECTED", "1.13(3)": "SELECTED", "1.13(4)": "SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "parent-label-only",
            "description": "只圈了父题题号“1.13”（label 级标记，不传播给子题）",
            "questionFilter": "marked_only",
            "marks": [mark("m-5", [0.06, 0.1, 0.16, 0.045], "label", "1.13", None)],
            "expected": {"1.13": "SELECTED", "1.13(1)": "NOT_SELECTED", "1.13(2)": "NOT_SELECTED", "1.13(3)": "NOT_SELECTED", "1.13(4)": "NOT_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "parent-whole",
            "description": "圈住整个父题（≥95% 包围），子题全部继承选中",
            "questionFilter": "marked_only",
            "marks": [mark("m-6", parent_expanded, "full", "1.13", None)],
            "expected": {"1.13": "SELECTED", "1.13(1)": "INHERITED_SELECTED", "1.13(2)": "INHERITED_SELECTED", "1.13(3)": "INHERITED_SELECTED", "1.13(4)": "INHERITED_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "parent-exclude-fourth",
            "description": "标记覆盖父题上部（含 (1)-(3)），未覆盖 (4)：不得自动扩成全部",
            "questionFilter": "marked_only",
            # 下沿 0.495：完整覆盖 (3)（0.40~0.49），且不碰到 (4)（0.50 起）。
            "marks": [mark("m-7", [0.07, 0.11, 0.86, 0.385], "partial", "1.13", None)],
            # 父级只被部分覆盖：被覆盖的子题可执行但为 SELECTED（只有整组覆盖才是 INHERITED_SELECTED）。
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "SELECTED", "1.13(2)": "SELECTED", "1.13(3)": "SELECTED", "1.13(4)": "NOT_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "partial-second-half",
            "description": "(2) 只被标记覆盖左半部分（partial）→ 不得自动选中",
            "questionFilter": "marked_only",
            "marks": [mark("m-8", [0.08, 0.295, 0.42, 0.1], "partial", "1.13", "2")],
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "NOT_SELECTED", "1.13(2)": "UNCERTAIN", "1.13(3)": "NOT_SELECTED", "1.13(4)": "NOT_SELECTED", "1.14": "NOT_SELECTED"},
        },
        {
            "id": "boundary-adjacent",
            "description": "标记边界同时压住 (4) 下沿（0.55~0.59）与 1.14 上沿（0.66~0.72）→ 两题都模糊",
            "questionFilter": "marked_only",
            # 0.55~0.72：与 (4)（0.50~0.59）部分相交，与 1.14（0.66~0.90）部分相交。
            "marks": [mark("m-9", [0.08, 0.55, 0.84, 0.17], "partial", "1.13", "4")],
            "expected": {"1.13": "UNCERTAIN", "1.13(1)": "NOT_SELECTED", "1.13(2)": "NOT_SELECTED", "1.13(3)": "NOT_SELECTED", "1.13(4)": "UNCERTAIN", "1.14": "UNCERTAIN"},
        },
        {
            "id": "no-marks-all",
            "description": "没有任何标记 + question_filter=all → 整页题目 SELECTED",
            "questionFilter": "all",
            "marks": [],
            "expected": {"1.13": "SELECTED", "1.13(1)": "INHERITED_SELECTED", "1.13(2)": "INHERITED_SELECTED", "1.13(3)": "INHERITED_SELECTED", "1.13(4)": "INHERITED_SELECTED", "1.14": "SELECTED"},
        },
    ]

    notebook = base_notebook(
        "fixture-scope",
        "v1.4 标记范围 fixture（1.13 父题 + 4 小题）",
        source_images,
        [],
        questions,
        [],
        page_count=1,
    )
    notebook["notebookId"] = "fixture-scope"
    notebook["markSets"] = mark_sets
    # Track C 期望的简化入口：questions 是父题 + 4 小题 + 相邻题的列表；
    # marks 是“圈了 (1)”这一组示例标记，完整 10 组在 markSets 里。
    notebook["marks"] = mark_sets[0]["marks"]
    notebook["_fixture"] = {
        "purpose": "Track C annotation-scope / hierarchy 的输入：父题 1.13 + (1)(2)(3)(4) 子题 bbox/题号/文本，10 组视觉标记 bbox 集合",
        "dataRoot": "tests/fixtures/data",
        "coordinateSpace": "standard（300×400 标准页，bbox 0~1）",
        "note": "expected 是参考期望（按 PLAN §4.2 规则推导），阈值实现细节以 PLAN 为准；新 case 直接追加到 markSets。",
        "groups": {
            "parent": {"questionId": "fixture-scope-q-113", "number": "1.13", "bbox": parent_bbox},
            "subparts": [{"label": subpart, "questionId": f"fixture-scope-q-113-{subpart}", "bbox": child_bboxes[subpart]} for subpart in ("1", "2", "3", "4")],
            "adjacent": {"questionId": "fixture-scope-q-114", "number": "1.14", "bbox": adjacent_bbox},
        },
    }
    return notebook


# ----------------------------------------------------------------------------
# 其它 JSON fixture
# ----------------------------------------------------------------------------


def build_math_expressions() -> dict:
    log("生成 math/expressions.json（wrapBareMath / plainMathToLatex 基线输入）")
    expressions = []

    def add(expr_id: str, category: str, text: str) -> None:
        expressions.append({"id": expr_id, "category": category, "input": text})

    for formula in FORMULA_CLASSES:
        add(f"bare-{formula['id']}", "bare-plain", formula["plain"])
        add(f"delimited-{formula['id']}", "delimited-latex", f"${formula['latex']}$")
    add("cn-sentence-quadratic", "cn-mixed", "已知 x^2 + 2x + 1 = 0，求 x 的值。")
    add("cn-sentence-limit", "cn-mixed", "求极限 lim(x→∞) (1+1/x)^x 的值。")
    add("cn-sentence-integral", "cn-mixed", "计算定积分 ∫_0^1 x^2 dx 并写出结果。")
    add("cn-sentence-sqrt", "cn-mixed", "化简 √(1+√(1+x)) 并讨论定义域。")
    add("cn-sentence-derivative", "cn-mixed", "求 d/dx(x^2) 并解释几何意义。")
    add("cn-mixed-delta", "cn-mixed", "当 Δx→0 时，[f(x+Δx)-f(x)]/Δx 的极限是 f'(x)。")
    add("already-wrapped", "idempotent", "已知 $x^{2}+2x+1=0$，求 $x$。")
    add("english-sentence", "non-math", "The quick brown fox jumps over the lazy dog.")
    add("english-math-words", "non-math", "Find the derivative of the function f(x).")
    add("date", "non-math", "2026-12-07")
    add("version", "non-math", "v1.4.0")
    add("phone", "non-math", "13800138000")
    add("url", "non-math", "https://example.com/path?q=1")
    add("chinese-only", "non-math", "这是一段普通的中文笔记文字。")
    add("mixed-cn-en", "cn-mixed", "设 f(x)=x^2，find f'(x) and determine monotonicity。")
    add("table-formula", "bare-plain", "|1 2; 3 4|")
    add("matrix-latex", "bare-plain", "\\begin{vmatrix}1&2\\\\3&4\\end{vmatrix}")
    add("unicode-symbols", "bare-plain", "α + β = π/2，且 x ≤ 1、y ≥ 0。")
    add("equality-chain", "bare-plain", "a^2 - b^2 = (a-b)(a+b) = a^2 - ab + ab - b^2")
    add("percent", "bare-plain", "增长率为 12.5%")
    add("formula-with-unit", "bare-plain", "x = 3 cm")
    add("parenthesized-option", "bare-plain", "(1) 12 + 3 × 4")
    add("lim-homework", "bare-plain", "lim(x→∞) (1+1/x)^(x+5)")
    add("integral-indefinite", "bare-plain", "∫f(x)dx")
    add("sum", "bare-plain", "∑_{n=1}^{∞} 1/n^2")
    add("sqrt", "bare-plain", "sqrt(x)")
    add("frac", "bare-plain", "\\frac{a}{b}")
    add("quadratic-equation", "bare-plain", "x^2 + 2x + 1 = 0")
    add("log", "bare-plain", "ln(x) + e^x = 2")
    add("trig", "bare-plain", "sinx/tanx")
    add("piecewise", "bare-plain", "f(x)={x^2 (x≥0); -x (x<0)}")
    add("greek-eq", "bare-plain", "α + β = π/2")

    return {
        "schema": 1,
        "generatedAt": now_iso(),
        "generator": "scripts/make-fixtures.py",
        "note": "基线输入集：用于 tests/baseline.test.ts 对 wrapBareMath / plainMathToLatex 做快照；表达式中已包含 $...$ 的与旧式纯文本两种形态。",
        "expressions": expressions,
    }


def build_models() -> dict:
    log("生成 models/analysis-raw.json（normalizeAnalysis 基线输入）")
    raw = {
        "page_number": "7",
        "question_filter": "marked_only",
        "marked_labels": ["1.13", "(2)", "1.14"],
        "summary": "本页共 5 题，其中 1.13 题组被圈选。",
        "notes": [
            {
                "heading": "极限与连续",
                "level": 1,
                "items": [
                    "函数极限的定义：lim(x→a) f(x) = A。",
                    {"type": "bullet", "content": "先判断是否有定义，再求极限。"},
                    {"type": "formula", "latex": "\\lim_{x \\to 0}\\frac{\\sin x}{x}=1", "plain": "lim(x→0) sinx/x = 1"},
                    {"type": "callout", "content": "连续不一定可导，可导一定连续。"},
                ],
            },
            {
                "heading": "求导法则",
                "level": 2,
                "items": [
                    {"type": "text", "content": "链式法则：dy/dx = dy/du · du/dx。"},
                    {"type": "formula", "content": "\\frac{d}{dx}(x^{n})=nx^{n-1}"},
                ],
            },
        ],
        "questions": [
            {
                "number": 1,
                "index": "1",
                "type": "解答题",
                "original": "求 x^2 + 2x + 1 = 0 的根，并说明判别式。",
                "options": [],
                "answer": "x = -1（二重根）",
                "steps": [
                    "配方得 (x+1)^2 = 0。",
                    {"title": "第二步", "explanation": "所以 x = -1，判别式 Δ = 0。"},
                ],
                "knowledge_points": [
                    {"name": "一元二次方程", "explanation": "判别式 Δ = b^2 - 4ac。", "formula": "x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}"}
                ],
                "formulas": [
                    {"name": "求根公式", "latex": "x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}", "plain": "x = (-b ± sqrt(b^2-4ac)) / (2a)"}
                ],
                "confidence": "high",
                "bbox": [12, 15, 76, 10],
                "mark_type": "circle",
                "selected": True,
                "selection_evidence": "题号 1 被红笔圈出",
                "source_bbox": [0.1, 0.2, 0.3, 0.1],
            },
            {
                "number": "1.13(2)",
                "page": "8",
                "type": "计算题",
                "original": "求极限 lim(x→∞) (1+1/x)^x。",
                "options": ["A. 1", "B. e", "C. 0", "D. 不存在"],
                "answer": "B",
                "steps": ["这是重要极限，lim(x→∞) (1+1/x)^x = e。"],
                "knowledge_points": [],
                "formulas": [],
                "confidence": "medium",
                "bbox": [8, 22, 84, 9],
                "mark_type": "highlighter",
                "selected": False,
            },
            {
                "number": 3,
                "type": "解答题",
                "original": "计算定积分 ∫_0^1 x^2 dx。",
                "answer": "1/3",
                "bbox": ["a", "b", "c", "d"],
                "steps": [],
                "knowledge_points": [],
                "formulas": [],
                "confidence": "unknown",
                "mark_type": "none",
            },
            {
                "number": 4,
                "type": "解答题",
                "original": "解不等式 x^2 - 4x + 3 > 0。",
                "answer": "x < 1 或 x > 3",
                "bbox": [0.9, 0.95, 0.5, 0.5],
                "steps": [{"step": 1, "detail": "因式分解 (x-1)(x-3) > 0。"}],
                "knowledge_points": [],
                "formulas": [],
                "confidence": "low",
                "mark_type": "none",
            },
            {
                "number": 5,
                "type": "解答题",
                "original": "无 bbox 题目：判断 f(x)=x^2 在 x=0 处是否可导。",
                "answer": "可导，f'(0)=0",
                "steps": [],
                "knowledge_points": [],
                "formulas": [],
                "confidence": "high",
                "mark_type": "underline",
                "selected": True,
                "page_number": 9,
            },
        ],
        "highlights": [
            {
                "text": "重要极限：lim(x→∞) (1+1/x)^x = e",
                "note": "必背",
                "page": "7",
                "bbox": [0.1, 0.3, 0.8, 0.08],
            },
            {
                "text": "导数定义式",
                "note": "",
                "page": 7,
                "bbox": [8, 40, 84, 8],
            },
            {"text": "   ", "note": "空文本应被过滤"},
        ],
    }
    return {
        "schema": 1,
        "generatedAt": now_iso(),
        "generator": "scripts/make-fixtures.py",
        "note": "模型原始输出的代表性样本：百分数 bbox、非法 bbox、越界 bbox、selectedByMark、answerMissing、notes/highlights 脏数据。",
        "raw": raw,
    }


# ----------------------------------------------------------------------------
# 主流程
# ----------------------------------------------------------------------------


def clean_generated() -> None:
    for name in GENERATED_DIRS:
        target = FIXTURES / name
        if target.exists():
            shutil.rmtree(target)
    manifest = FIXTURES / "manifest.json"
    if manifest.exists():
        manifest.unlink()


def count_stats() -> tuple[int, dict[str, int]]:
    per_dir: dict[str, int] = {}
    total = 0
    for entry in sorted(FIXTURES.iterdir()):
        if entry.is_dir():
            size = sum(file.stat().st_size for file in entry.rglob("*") if file.is_file())
            per_dir[entry.name] = size
            total += size
        elif entry.is_file():
            per_dir[entry.name] = entry.stat().st_size
            total += entry.stat().st_size
    return total, per_dir


def main() -> int:
    parser = argparse.ArgumentParser(description="生成 ATLAS tests/fixtures 可复现测试数据")
    parser.add_argument("--skip-real", action="store_true", help="跳过真实示例图（E:/ATLAS/08-示例）相关 fixture")
    args = parser.parse_args()

    FIXTURES.mkdir(parents=True, exist_ok=True)
    clean_generated()
    log(f"fixture 根目录：{FIXTURES}")
    log(f"字体：{', '.join(_font_used) or '(尚未加载)'}")

    orientation = build_orientation_set()
    data_index = build_data_images()
    gray = build_gray_set(orientation, skip_real=args.skip_real)
    exif = build_exif_set()

    math_fixture = build_math_fixture()
    trace_fixture = build_trace_fixture()
    scope_fixture = build_scope_fixture()
    expressions = build_math_expressions()
    models = build_models()

    notebooks = {
        "math-fixture": math_fixture,
        "trace-fixture": trace_fixture,
        "scope-fixture": scope_fixture,
    }
    for name, content in notebooks.items():
        target = FIXTURES / "notebooks" / f"{name}.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(content, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    (FIXTURES / "math").mkdir(parents=True, exist_ok=True)
    (FIXTURES / "math" / "expressions.json").write_text(
        json.dumps(expressions, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (FIXTURES / "models").mkdir(parents=True, exist_ok=True)
    (FIXTURES / "models" / "analysis-raw.json").write_text(
        json.dumps(models, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    orientation_manifest = FIXTURES / "orientation" / "manifest.json"
    orientation_manifest.write_text(json.dumps(orientation, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (FIXTURES / "gray" / "manifest.json").write_text(json.dumps(gray, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (FIXTURES / "exif" / "manifest.json").write_text(json.dumps(exif, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    total, per_dir = count_stats()
    root_manifest = {
        "schema": 1,
        "generatedAt": now_iso(),
        "generator": "scripts/make-fixtures.py",
        "root": "tests/fixtures",
        "sizes": {
            "totalBytes": total,
            "totalMiB": round(total / (1024 * 1024), 3),
            "perDirectory": {key: value for key, value in per_dir.items()},
            "limitMiB": 15,
        },
        "fixtures": [
            {
                "id": "orientation",
                "manifest": "orientation/manifest.json",
                "description": "合成页面方向测试集：0/90/180/270 + 低清 + 低光 + ±3° 倾斜；entries[] 记录真实旋转角与期望校正角。",
                "owner": "Track A（orient）/ Track E",
            },
            {
                "id": "gray",
                "manifest": "gray/manifest.json",
                "description": "8-bit 行优先 .gray 灰度数据：合成页 450 长边旋转集、低光、倾斜；真实示例页长边 900 的 0/90/180/270。用 helpers.loadGrayFixture(entry) 读取。",
                "owner": "Track A（orient）",
            },
            {
                "id": "exif",
                "manifest": "exif/manifest.json",
                "description": "EXIF Orientation=1..8 的 JPEG 各一张 + 无 tag/非法 tag/截断异常样本。",
                "owner": "Track A（orient）",
            },
            {
                "id": "real",
                "manifest": "orientation/manifest.json#realPages",
                "description": "真实示例页（math-01/math-02/english-01）缩放长边 900 的彩色基准图。",
                "owner": "Track A（orient）",
            },
            {
                "id": "notebooks/math-fixture",
                "manifest": "notebooks/math-fixture.json",
                "description": "20 类公式的 Notebook 数据（含 $...$ 与旧式纯文本公式）、2 张 300×400 页面图与裁剪图。",
                "owner": "Track D（math）/ Track E 基线",
            },
            {
                "id": "notebooks/trace-fixture",
                "manifest": "notebooks/trace-fixture.json",
                "description": "6 道题 + 13 类截图场景 + pageDefinitions 印刷块元数据（fake VisionAdapter 用）。",
                "owner": "Track B（trace）",
            },
            {
                "id": "notebooks/scope-fixture",
                "manifest": "notebooks/scope-fixture.json",
                "description": "1.13 父题 + (1)(2)(3)(4) 子题 + 10 组 markSets 视觉标记 bbox。",
                "owner": "Track C（scope）",
            },
            {
                "id": "math/expressions",
                "manifest": "math/expressions.json",
                "description": "wrapBareMath / plainMathToLatex 基线输入表达式集。",
                "owner": "Track E 基线",
            },
            {
                "id": "models/analysis-raw",
                "manifest": "models/analysis-raw.json",
                "description": "normalizeAnalysis 基线输入（模型原始 JSON 脏数据样本）。",
                "owner": "Track E 基线",
            },
            {
                "id": "data",
                "manifest": "data/03-数据/notebooks",
                "description": "最小 dataRoot：各 notebook 的页面/裁剪图（300×400 等真实尺寸）。",
                "owner": "全部 track",
            },
        ],
        "dataRoot": "data",
        "usage": {
            "run": "node scripts/test-all.mjs",
            "regenerate": "<python> scripts/make-fixtures.py",
            "helpers": "tests/helpers.ts（fixturePath/readFixtureJson/loadNotebookFixture/loadGrayFixture/orientationManifest/grayManifest/exifManifest）",
        },
    }
    (FIXTURES / "manifest.json").write_text(
        json.dumps(root_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    log("生成完成：")
    for name, size in sorted(per_dir.items()):
        log(f"  {name:<16} {size / 1024:>9.1f} KiB")
    log(f"  合计 {total / (1024 * 1024):.2f} MiB（限制 15 MiB）")
    log(f"  方向集 {len(orientation['entries'])} 条；灰度集 {len(gray['entries'])} 条；EXIF {len(exif['entries'])}+{len(exif['extras'])} 条")
    log(f"  字体：{', '.join(_font_used)}")

    if total > 15 * 1024 * 1024:
        log("警告：fixture 总大小超过 15 MiB，请压缩/减少变体！")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
