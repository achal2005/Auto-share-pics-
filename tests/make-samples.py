"""Builds test_photos/ from reference_photos/alice and /bob.

    pip install pillow pillow-heif numpy   (ffmpeg must be on PATH)
    python tests/make-samples.py
"""
import subprocess
from pathlib import Path

import numpy as np
import pillow_heif
from PIL import Image, ImageEnhance, ImageOps

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test_photos"
OUT.mkdir(exist_ok=True)
pillow_heif.register_heif_opener()


def ref(name):
    return Image.open(ROOT / "reference_photos" / name.split("_")[0] / f"{name}.png").convert("RGB")


def exif(when, orientation=1):
    e = Image.Exif()
    e[0x0110] = "iPhone 15 Pro"
    e[0x0112] = orientation
    e.get_ifd(0x8769).update({0x9003: when, 0x9011: "+05:30"})  # DateTimeOriginal + offset
    return e


# Edited so none is byte-identical to an enrolled reference photo.
alice = ImageOps.mirror(ImageEnhance.Brightness(ref("alice_2")).enhance(1.15))
bob = ImageOps.mirror(ImageEnhance.Contrast(ref("bob_3")).enhance(0.85))

alice.save(OUT / "alice_solo.jpg", quality=88, exif=exif("2026:12:28 18:00:00"))
# Stored sideways with an orientation tag, which is how phones save portrait shots.
bob.rotate(90, expand=True).save(OUT / "bob_sideways.jpg", quality=88, exif=exif("2026:12:28 18:20:00", 6))
alice.save(OUT / "alice_iphone.heic", quality=80, exif=exif("2026:12:28 18:30:00").tobytes())

# Both friends side by side, noisy enough to pass CompreFace's default 5 MB limit.
h = 1900
pair = [im.resize((int(im.width * h / im.height), h)) for im in (alice, bob)]
group = Image.new("RGB", (sum(p.width for p in pair) + 40, h), "white")
group.paste(pair[0], (0, 0))
group.paste(pair[1], (pair[0].width + 40, 0))
noise = np.random.default_rng(1).normal(0, 14, (h, group.width, 3))
group = Image.fromarray(np.clip(np.asarray(group) + noise, 0, 255).astype("uint8"))
# Taken before alice_solo: must join the same session although it is processed later.
group.save(OUT / "group_alice_bob.jpg", quality=97, exif=exif("2026:12:28 17:30:00"))

ImageEnhance.Color(ref("bob_2")).enhance(0.6).save(OUT / "bob_tricky_name.png")
y = np.linspace(0, 1, 900)[:, None, None]
Image.fromarray((np.array([[[90, 150, 230]]]) * (1 - y) + np.array([[[60, 130, 60]]]) * y).repeat(1200, 1).astype("uint8")).save(OUT / "landscape_no_faces.jpg")
(OUT / "corrupt.jpg").write_bytes(b"this is not a jpeg")
subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", OUT / "alice_solo.jpg", "-t", "3", "-r", "15",
                "-vf", "scale=720:-2,format=yuv420p", "-g", "15", OUT / "alice_video.mp4"], check=True)

for f in sorted(OUT.iterdir()):
    print(f"{f.stat().st_size / 1e6:6.2f} MB  {f.name}")
