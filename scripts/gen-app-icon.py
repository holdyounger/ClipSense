#!/usr/bin/env python3
"""
gen-app-icon.py - 从 AI 生成的白底源图提取 ClipSense 应用图标

用途：ImageGen 不支持透明背景，生成的是纯白底方图。本脚本：
  1. flood-fill 抠掉外部白底（只连边连通区，保留徽章内部的白色 C）；
  2. 居中裁切到正方形；
  3. 输出 src/renderer/app-icon.png（256x256，透明底）与 build/icon.icns（多尺寸）。

依赖：Pillow（pip install Pillow）。托盘图标仍由纯 Node 的 tray-icon.js 生成，
     不受本脚本影响；两者同为「C 字母」品牌符号。

用法：python scripts/gen-app-icon.py [源图路径]
     默认源图：.icon-gen/clipsense-c-icon.png
"""
from collections import deque
from pathlib import Path
import sys

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = ROOT / ".icon-gen" / "clipsense-c-icon.png"
APP_PNG = ROOT / "src" / "renderer" / "app-icon.png"
ICNS = ROOT / "build" / "icon.icns"


def is_white(rgb, tol=248):
    return all(c >= tol for c in rgb[:3])


def cutout(im):
    """flood-fill 把与四边连通的近白像素设为透明，保留徽章内部的白色 C。"""
    im = im.convert("RGBA")
    w, h = im.size
    px = im.load()
    visited = bytearray(w * h)
    q = deque()

    def seed(x, y):
        i = y * w + x
        if not visited[i] and is_white(px[x, y]):
            visited[i] = 1
            q.append((x, y))

    for x in range(w):
        seed(x, 0)
        seed(x, h - 1)
    for y in range(h):
        seed(0, y)
        seed(w - 1, y)

    while q:
        x, y = q.popleft()
        px[x, y] = (255, 255, 255, 0)
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < w and 0 <= ny < h:
                seed(nx, ny)
    return im


def bbox_nontransparent(im):
    a = im.getchannel("A")
    return a.getbbox()


def center_crop(im):
    box = bbox_nontransparent(im)
    x0, y0, x1, y1 = box
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    half = max(x1 - x0, y1 - y0) // 2
    half += 8  # 留一点透明边距，避免圆角贴边
    return im.crop((cx - half, cy - half, cx + half, cy + half))


def main():
    src = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else DEFAULT_SRC
    if not src.exists():
        print(f"源图不存在：{src}")
        sys.exit(1)

    im = cutout(Image.open(src))
    im = center_crop(im)
    print(f"抠图+裁切完成：{im.size}")

    APP_PNG.parent.mkdir(parents=True, exist_ok=True)
    im.resize((256, 256), Image.Resampling.LANCZOS).save(APP_PNG, optimize=True)
    print(f"生成 {APP_PNG.relative_to(ROOT)} (256x256)")

    ICNS.parent.mkdir(parents=True, exist_ok=True)
    im.resize((1024, 1024), Image.Resampling.LANCZOS).save(
        ICNS, format="ICNS", sizes=[(128, 128), (256, 256), (512, 512), (1024, 1024)]
    )
    print(f"生成 {ICNS.relative_to(ROOT)} (ic07/ic08/ic09/ic10)")


if __name__ == "__main__":
    main()
