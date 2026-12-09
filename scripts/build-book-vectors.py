#!/usr/bin/env python
"""从用户提供的 Logo 原图提取书本矢量轮廓。

只追踪原图边缘，不重绘、不改变书本形状；输出相对"图形"画布（642×280）
的 SVG 路径，供开屏以 SVG mask 逐层揭示。
"""

from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "src" / "assets" / "brand" / "atlas-logo-source.png"
OUT_JSON = ROOT / "src" / "assets" / "brand" / "book-vectors.json"
OUT_SVG = ROOT / "src" / "assets" / "brand" / "book-vector.svg"


def component_paths(mask: np.ndarray) -> list[dict]:
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    result = []
    for label in range(1, count):
        area = int(stats[label, cv2.CC_STAT_AREA])
        if area < 150:
            continue
        item = np.zeros_like(mask)
        item[labels == label] = 255
        contours, _ = cv2.findContours(item, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
        if not contours:
            continue
        contour = max(contours, key=cv2.contourArea)
        approx = cv2.approxPolyDP(contour, 0.55, True).reshape(-1, 2)
        if len(approx) < 3:
            continue
        x, y, w, h = cv2.boundingRect(contour)
        result.append(
            {
                "area": int(cv2.contourArea(contour)),
                "box": [int(x), int(y), int(x + w), int(y + h)],
                "points": [(int(px), int(py)) for px, py in approx],
            }
        )
    result.sort(key=lambda item: item["area"], reverse=True)
    return result


def path_of(points: list[tuple[int, int]]) -> str:
    chunks = [f"M {points[0][0]} {points[0][1]}"]
    chunks.extend(f"L {x} {y}" for x, y in points[1:])
    chunks.append("Z")
    return " ".join(chunks)


def main() -> None:
    offset_x = 137
    rgb = np.asarray(Image.open(SOURCE).convert("RGB"))
    dark = (rgb.min(axis=2) < 180).astype(np.uint8) * 255
    mark = dark[233:513, 515:1157]
    parts = component_paths(mark)
    # 书本只取下半部三个连通形：外层大书页 + 左右内层书页。
    book = [part for part in parts if part["box"][1] >= 130]
    if len(book) < 3:
        raise SystemExit(f"书本组件不足：{len(book)}")
    outer = book[0]
    inner = sorted(book[1:3], key=lambda part: part["box"][0])
    payload = {
        "viewBox": [642, 280],
        "outer": path_of([(x + offset_x, y) for x, y in outer["points"]]),
        "innerLeft": path_of([(x + offset_x, y) for x, y in inner[0]["points"]]),
        "innerRight": path_of([(x + offset_x, y) for x, y in inner[1]["points"]]),
        "outerBox": [outer["box"][0] + offset_x, outer["box"][1], outer["box"][2] + offset_x, outer["box"][3]],
        "innerLeftBox": [inner[0]["box"][0] + offset_x, inner[0]["box"][1], inner[0]["box"][2] + offset_x, inner[0]["box"][3]],
        "innerRightBox": [inner[1]["box"][0] + offset_x, inner[1]["box"][1], inner[1]["box"][2] + offset_x, inner[1]["box"][3]],
    }
    OUT_JSON.write_text(json.dumps(payload, ensure_ascii=False, indent=2), "utf8")
    OUT_SVG.write_text(
        f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 779 280">
  <g fill="#0B2A5A">
    <path d="{payload["outer"]}"/>
    <path d="{payload["innerLeft"]}"/>
    <path d="{payload["innerRight"]}"/>
  </g>
</svg>
''',
        "utf8",
    )
    print(
        json.dumps(
            {
                "outer": {"points": len(outer["points"]), "box": outer["box"]},
                "innerLeft": {"points": len(inner[0]["points"]), "box": inner[0]["box"]},
                "innerRight": {"points": len(inner[1]["points"]), "box": inner[1]["box"]},
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
