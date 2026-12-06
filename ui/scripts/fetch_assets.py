#!/usr/bin/env python3
"""Download the real data Mission Control is drawn from, once, into ui/public/.

  Earth, day     NASA Blue Marble: Next Generation (GIBS, EPSG:4326, 500 m layer, level 4)
  Earth, night   NASA VIIRS Black Marble 2016 (GIBS)
  Sky            NASA SVS Deep Star Maps 2020 (equatorial, so stars sit where they really are)
  Satellites     CelesTrak "active" catalogue (fallback when the browser cannot fetch it live)

All NASA imagery is public domain. CelesTrak data is free to use.

    pip install pillow numpy OpenEXR
    python ui/scripts/fetch_assets.py            # everything
    python ui/scripts/fetch_assets.py earth      # one part
"""
from __future__ import annotations

import concurrent.futures as cf
import io
import sys
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None
ROOT = Path(__file__).resolve().parent.parent / "public"
GIBS = "https://gibs.earthdata.nasa.gov/wmts/epsg4326/best"
UA = {"User-Agent": "EclipseOS-mission-control/0.2 (asset fetch)"}


def get(url: str, tries: int = 4) -> bytes:
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                return r.read()
        except Exception:
            if i == tries - 1:
                raise
    raise RuntimeError(url)


def gibs_mosaic(layer: str, date: str | None, ext: str, level: int = 4) -> Image.Image:
    cols, rows = 10 * 2 ** (level - 3), 5 * 2 ** (level - 3)  # 500 m matrix set: level 3 is 10 x 5 tiles of 36 degrees
    out = Image.new("RGB", (cols * 512, rows * 512))
    path = f"{GIBS}/{layer}/default/{date + '/' if date else ''}500m/{level}"

    def tile(rc):
        r, c = rc
        return r, c, Image.open(io.BytesIO(get(f"{path}/{r}/{c}.{ext}"))).convert("RGB")

    with cf.ThreadPoolExecutor(12) as ex:
        for n, (r, c, im) in enumerate(ex.map(tile, [(r, c) for r in range(rows) for c in range(cols)]), 1):
            out.paste(im, (c * 512, r * 512))
            if n % 50 == 0 or n == rows * cols:
                print(f"  {layer}: {n}/{rows * cols} tiles", flush=True)
    return out


def earth() -> None:
    day = gibs_mosaic("BlueMarble_NextGeneration", None, "jpeg").resize((8192, 4096), Image.LANCZOS)
    day.save(ROOT / "textures/earth_day_8k.jpg", quality=88, optimize=True, progressive=True)
    night = gibs_mosaic("VIIRS_Black_Marble", "2016-01-01", "png").resize((8192, 4096), Image.LANCZOS)
    night.save(ROOT / "textures/earth_night_8k.jpg", quality=86, optimize=True, progressive=True)
    # land/water mask from the day image's ocean colour, used for ocean glint and for "is this land?"
    a = np.asarray(day.resize((4096, 2048), Image.BILINEAR)).astype(np.float32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    water = ((b > r * 1.15) & (b > g * 0.95) & (r < 90)).astype(np.uint8) * 255
    Image.fromarray(water).save(ROOT / "textures/earth_water_4k.png", optimize=True)
    print("  wrote earth_day_8k.jpg, earth_night_8k.jpg, earth_water_4k.png")


def sky() -> None:
    import OpenEXR

    tmp = ROOT.parent / "scripts" / ".starmap_8k.exr"
    if not tmp.exists():
        print("  downloading NASA SVS star map (130 MB)")
        tmp.write_bytes(get("https://svs.gsfc.nasa.gov/vis/a000000/a004800/a004851/starmap_2020_8k.exr"))
    with OpenEXR.File(str(tmp)) as f:
        ch = f.channels()
        rgb = ch["RGB"].pixels if "RGB" in ch else np.dstack([ch[k].pixels for k in "RGB"])
    rgb = np.nan_to_num(rgb.astype(np.float32))
    # gentle asinh stretch: faint Milky Way visible, bright stars not blown out
    lum = rgb.mean(axis=2, keepdims=True)
    scale = np.percentile(lum, 99.7)
    out = np.arcsinh(rgb / (scale * 0.12)) / np.arcsinh(1 / 0.12)
    img = Image.fromarray((np.clip(out, 0, 1) ** 1.05 * 255).astype(np.uint8))
    img.save(ROOT / "textures/stars_8k.jpg", quality=78, optimize=True)
    print("  wrote stars_8k.jpg", img.size)


def tle() -> None:
    data = get("https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle")
    (ROOT / "data").mkdir(exist_ok=True)
    (ROOT / "data/active.tle").write_bytes(data)
    n = len(data.decode(errors="replace").strip().splitlines()) // 3
    print(f"  wrote data/active.tle ({n} satellites)")


if __name__ == "__main__":
    parts = sys.argv[1:] or ["earth", "sky", "tle"]
    (ROOT / "textures").mkdir(parents=True, exist_ok=True)
    for p in parts:
        print(p)
        {"earth": earth, "sky": sky, "tle": tle}[p]()
