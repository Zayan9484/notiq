"""Render each PDF page to PNG and report embedded image objects plus how much ink is inside them.

Usage: python scripts/pdf_inspect.py <file.pdf> <out_prefix>
Prints JSON: {"pages": n, "images": [{"page", "bbox", "ink_ratio"}], "renders": [png paths], "text": str}
"""
import json
import sys

import pypdfium2 as pdfium
import pypdfium2.raw as raw

SCALE = 2  # 144 dpi renders


def main(pdf_path, out_prefix):
    pdf = pdfium.PdfDocument(pdf_path)
    images, renders, text = [], [], []
    for i in range(len(pdf)):
        page = pdf[i]
        text.append(page.get_textpage().get_text_bounded())
        width, height = page.get_size()
        bitmap = page.render(scale=SCALE).to_pil().convert("L")
        path = f"{out_prefix}-p{i + 1}.png"
        bitmap.save(path)
        renders.append(path)
        for obj in page.get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE], max_depth=5):
            left, bottom, right, top = obj.get_pos()
            box = (int(left * SCALE), int((height - top) * SCALE), int(right * SCALE), int((height - bottom) * SCALE))
            crop = bitmap.crop(box)
            pixels = crop.getdata()
            ink = sum(1 for p in pixels if p < 200) / max(1, len(pixels))
            images.append({
                "page": i + 1,
                "bbox_pt": [round(v, 1) for v in (left, bottom, right, top)],
                "size_px": list(obj.get_size()),
                "ink_ratio": round(ink, 4),
            })
    print(json.dumps({"pages": len(pdf), "images": images, "renders": renders, "text": "\n".join(text)}))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
