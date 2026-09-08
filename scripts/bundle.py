"""Package the before/after report into a single sendable zip.

    SWEEP_VERSION=v4 python3 scripts/bundle.py [quality] [width]

Bundles the report for SWEEP_VERSION (default v2), so it stays in step with
scripts/report.js rather than silently packaging an older sweep.

The raw transcripts are ~190MB — captured at 2x device scale and up to 24,000px
tall — which is unsendable. Screenshots are rendered at 2x purely for on-screen
sharpness, so downscaling to their native CSS width loses no real detail, and
JPEG suits a screenshot of a page far better than PNG at this size.

The HTML's image references are rewritten to the repackaged files, so the zip is
self-contained: unzip and open report.html.
"""
import os
import re
import shutil
import sys
import zipfile

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION = os.environ.get("SWEEP_VERSION", "v2")
STAGE = os.path.join(ROOT, "report-bundle")
ZIP = os.path.join(ROOT, f"jobtread-checklist-report-{VERSION}.zip")

QUALITY = int(sys.argv[1]) if len(sys.argv) > 1 else 72
WIDTH = int(sys.argv[2]) if len(sys.argv) > 2 else 726

# Excel caps a row at ~546px; nothing here is bound by that, but a single image
# taller than this is unreadable inline anyway and is meant to be opened.
RESAMPLE = getattr(Image, "Resampling", Image).LANCZOS


def convert(src, dest):
    """Downscale to WIDTH and save as JPEG. Returns bytes written."""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with Image.open(src) as im:
        im = im.convert("RGB")
        height = round(im.height * (WIDTH / im.width))
        im = im.resize((WIDTH, height), RESAMPLE)
        im.save(dest, "JPEG", quality=QUALITY, optimize=True, progressive=True)
    return os.path.getsize(dest)


def main():
    html_path = os.path.join(ROOT, f"report-{VERSION}.html")
    if not os.path.exists(html_path):
        sys.exit(f"report-{VERSION}.html not found — run `node scripts/report.js` first.")
    print(f"bundling {os.path.basename(html_path)}")

    if os.path.exists(STAGE):
        shutil.rmtree(STAGE)
    os.makedirs(STAGE)

    with open(html_path, encoding="utf-8") as fh:
        html = fh.read()

    sources = sorted(set(re.findall(r'(?:img src|href)="([^"]+\.png)"', html)))
    print(f"{len(sources)} image(s) to repackage at {WIDTH}px / q{QUALITY}")

    total_in = total_out = 0
    for i, rel in enumerate(sources, 1):
        src = os.path.join(ROOT, rel)
        if not os.path.exists(src):
            continue
        rel_jpg = os.path.splitext(rel)[0] + ".jpg"
        total_in += os.path.getsize(src)
        total_out += convert(src, os.path.join(STAGE, rel_jpg))
        html = html.replace(f'"{rel}"', f'"{rel_jpg}"')
        if i % 20 == 0 or i == len(sources):
            print(f"  {i}/{len(sources)}")

    with open(os.path.join(STAGE, "report.html"), "w", encoding="utf-8") as fh:
        fh.write(html)

    for extra in (f"checklist-{VERSION}.csv", f"metrics/sweep-{VERSION}.json"):
        src = os.path.join(ROOT, extra)
        if os.path.exists(src):
            dest = os.path.join(STAGE, os.path.basename(extra))
            shutil.copy2(src, dest)

    if os.path.exists(ZIP):
        os.remove(ZIP)
    with zipfile.ZipFile(ZIP, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for folder, _, files in os.walk(STAGE):
            for name in files:
                full = os.path.join(folder, name)
                z.write(full, os.path.relpath(full, STAGE))

    shutil.rmtree(STAGE)
    mb = lambda b: b / 1024 / 1024
    print(f"\nimages {mb(total_in):.0f}MB -> {mb(total_out):.0f}MB")
    print(f"wrote {os.path.relpath(ZIP, ROOT)}  ({mb(os.path.getsize(ZIP)):.1f}MB)")
    print("unzip and open report.html")


if __name__ == "__main__":
    main()
