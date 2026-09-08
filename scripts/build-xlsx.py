"""Turn the harness CSV + PNGs into a single-sheet workbook with row-wise previews.

    python3 scripts/build-xlsx.py <results.csv> <output.xlsx>

Embeds both screenshot columns when the CSV carries them: "Screenshot (App)"
from the original sweep and "Screenshot (v2)" from the re-run, side by side, so
a row's before and after transcripts can be read against each other.

Excel caps a row at 409pt (~546px) and these captures run to 5700px tall, so a
whole transcript cannot be embedded legibly in its own row. Each row instead
carries a preview scaled to a readable width and cropped to the row height —
the prompt and the start of the answer — while the full-resolution PNG stays
one click away via the path column.
"""
import csv
import os
import sys

from openpyxl import Workbook
from openpyxl.drawing.image import Image as XLImage
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from PIL import Image

PREVIEW_WIDTH = 700   # px — wide enough that the body text stays readable
MAX_ROW_PX = 545      # Excel's 409pt row cap, in pixels, with a little headroom

# Pillow moved the resampling constants; the alias is not guaranteed to survive.
RESAMPLE = getattr(Image, "Resampling", Image).LANCZOS
PX_TO_POINTS = 0.75
PX_PER_CHAR = 7.0     # rough column-width unit

HEADER_FILL = PatternFill("solid", fgColor="1F3B57")
STATUS_COLORS = {"OK": "1F6B3A", "ERROR": "8A3A4A", "TIMEOUT": "8A5A1F", "HARNESS ERROR": "8A3A4A"}


def resolve(path, base):
    """The CSV stores paths relative to the repo root; find the file either way."""
    if not path:
        return None
    repo_root = os.path.dirname(base)
    for candidate in (
        path,
        os.path.join(repo_root, path),
        os.path.join(base, "screenshots", os.path.basename(path)),
    ):
        if os.path.exists(candidate):
            return candidate
    return None


def make_preview(path, out_dir):
    """Scale to PREVIEW_WIDTH, then crop to the tallest row Excel allows."""
    os.makedirs(out_dir, exist_ok=True)
    dest = os.path.join(out_dir, os.path.basename(path))

    with Image.open(path) as im:
        scaled_height = round(im.height * (PREVIEW_WIDTH / im.width))
        im = im.convert("RGB").resize((PREVIEW_WIDTH, scaled_height), RESAMPLE)
        if scaled_height > MAX_ROW_PX:
            im = im.crop((0, 0, PREVIEW_WIDTH, MAX_ROW_PX))
        im.save(dest, "PNG", optimize=True)
        return dest, im.height, scaled_height > MAX_ROW_PX


def main():
    src, dest = sys.argv[1], sys.argv[2]
    base = os.path.dirname(os.path.abspath(src))
    preview_dir = os.path.join(base, "previews")

    with open(src, encoding="utf-8-sig") as fh:
        rows = list(csv.reader(fh))
    header, body = rows[0], rows[1:]

    shot_col = header.index("Screenshot (App)")
    status_col = header.index("Run Status (App)")
    # Present only after `node scripts/report.js` has merged the re-run.
    v2_col = header.index("Screenshot (v2)") if "Screenshot (v2)" in header else None

    out_header = header + ["Screenshot File"]

    wb = Workbook()
    ws = wb.active
    ws.title = "Checklist"
    ws.append(out_header)
    for cell in ws[1]:
        cell.font = Font(bold=True, color="FFFFFF", size=10)
        cell.fill = HEADER_FILL
        cell.alignment = Alignment(vertical="center", wrap_text=True)
    ws.freeze_panes = "A2"
    ws.row_dimensions[1].height = 40

    shot_letter = get_column_letter(shot_col + 1)
    v2_letter = get_column_letter(v2_col + 1) if v2_col is not None else None
    embedded = 0

    for index, row in enumerate(body):
        padded = row + [""] * (len(header) - len(row))
        excel_row = index + 2

        full = resolve(padded[shot_col], base)
        full_v2 = resolve(padded[v2_col], base) if v2_col is not None else None
        # The images occupy their cells, so keep that cell text empty.
        values = list(padded)
        values[shot_col] = "" if full else "(no screenshot)"
        if v2_col is not None:
            values[v2_col] = "" if full_v2 else "(not re-run)"
        ws.append(values + [padded[shot_col]])

        for cell in ws[excel_row]:
            cell.alignment = Alignment(vertical="top", wrap_text=True)

        if padded[status_col]:
            ws.cell(row=excel_row, column=status_col + 1).font = Font(
                bold=True, color=STATUS_COLORS.get(padded[status_col], "16233A")
            )

        if not full and not full_v2:
            ws.row_dimensions[excel_row].height = 60
            continue

        # The row is as tall as the taller of the two previews.
        height_px, was_cropped = 0, False
        for source, letter in ((full, shot_letter), (full_v2, v2_letter)):
            if not source or not letter:
                continue
            preview, h, cropped = make_preview(source, preview_dir)
            img = XLImage(preview)
            img.width, img.height = PREVIEW_WIDTH, h
            ws.add_image(img, f"{letter}{excel_row}")
            height_px = max(height_px, h)
            was_cropped = was_cropped or cropped
            embedded += 1

        ws.row_dimensions[excel_row].height = round(height_px * PX_TO_POINTS, 1)
        if was_cropped:
            note = ws.cell(row=excel_row, column=len(out_header))
            note.value = f"{padded[shot_col]}  (preview truncated — open the file for the full transcript)"
            note.alignment = Alignment(vertical="top", wrap_text=True)

    widths = {"A": 7, "B": 18, "C": 6, "D": 26, "E": 16, "F": 9, "G": 34, "H": 40}
    for letter, width in widths.items():
        ws.column_dimensions[letter].width = width
    for col in range(9, len(out_header) + 1):
        ws.column_dimensions[get_column_letter(col)].width = 34
    ws.column_dimensions[shot_letter].width = round(PREVIEW_WIDTH / PX_PER_CHAR, 1)
    if v2_letter:
        ws.column_dimensions[v2_letter].width = round(PREVIEW_WIDTH / PX_PER_CHAR, 1)
    ws.column_dimensions[get_column_letter(len(out_header))].width = 46

    wb.save(dest)
    print(f"wrote {dest}")
    both = "before + after" if v2_col is not None else "before only"
    print(f"{embedded} preview(s) embedded row-wise ({both}); full-size PNGs left untouched")


if __name__ == "__main__":
    main()
