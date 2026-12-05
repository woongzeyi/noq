"""Builds the sample .3mf files served at /samples/ for the demo deployment.

They mimic the layout of a Bambu Studio "sliced plate" export (slice_info.config +
plate preview PNG + G-code) so the upload, preview and scheduling flow can be tried
without a real file. The G-code inside is comments only: never send these to a printer.

Run: python3 scripts/make_samples.py   (needs Pillow)
"""

import io
import math
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

OUT = Path(__file__).resolve().parent.parent / "public" / "samples"
SIZE = 512


def shade(hex_colour: str, f: float) -> tuple[int, int, int]:
    r, g, b = (int(hex_colour[i : i + 2], 16) for i in (1, 3, 5))
    if f >= 1:
        return tuple(min(255, int(c + (255 - c) * (f - 1))) for c in (r, g, b))  # type: ignore[return-value]
    return tuple(int(c * f) for c in (r, g, b))  # type: ignore[return-value]


def iso(x: float, y: float, z: float, scale: float = 1.6) -> tuple[float, float]:
    """Isometric projection centred on the image."""
    px = (x - y) * math.cos(math.radians(30)) * scale + SIZE / 2
    py = (x + y) * math.sin(math.radians(30)) * scale - z * scale + SIZE * 0.55
    return px, py


def draw_plate(d: ImageDraw.ImageDraw, half: float) -> None:
    corners = [iso(-half, -half, 0), iso(half, -half, 0), iso(half, half, 0), iso(-half, half, 0)]
    d.polygon(corners, fill=(58, 60, 64))
    # Textured PEI plate grid lines.
    for i in range(-int(half), int(half) + 1, 16):
        d.line([iso(i, -half, 0), iso(i, half, 0)], fill=(70, 72, 77), width=1)
        d.line([iso(-half, i, 0), iso(half, i, 0)], fill=(70, 72, 77), width=1)
    edge = [iso(-half, half, 0), iso(half, half, 0), iso(half, half, -4), iso(-half, half, -4)]
    d.polygon(edge, fill=(40, 41, 44))
    edge2 = [iso(half, -half, 0), iso(half, half, 0), iso(half, half, -4), iso(half, -half, -4)]
    d.polygon(edge2, fill=(32, 33, 36))


def box(d: ImageDraw.ImageDraw, x: float, y: float, z: float, w: float, l: float, h: float, colour: str) -> None:
    top = [iso(x, y, z + h), iso(x + w, y, z + h), iso(x + w, y + l, z + h), iso(x, y + l, z + h)]
    left = [iso(x, y + l, z), iso(x + w, y + l, z), iso(x + w, y + l, z + h), iso(x, y + l, z + h)]
    right = [iso(x + w, y, z), iso(x + w, y + l, z), iso(x + w, y + l, z + h), iso(x + w, y, z + h)]
    d.polygon(left, fill=shade(colour, 0.72))
    d.polygon(right, fill=shade(colour, 0.55))
    d.polygon(top, fill=shade(colour, 1.0 if colour != "#FFFFFF" else 0.97))


def render(objects: list[tuple], colour: str, half: float = 128) -> bytes:
    img = Image.new("RGB", (SIZE, SIZE), (225, 228, 232))
    d = ImageDraw.Draw(img)
    draw_plate(d, half)
    # Soft shadow under the objects.
    shadow = Image.new("L", (SIZE, SIZE), 0)
    sd = ImageDraw.Draw(shadow)
    for (x, y, _z, w, l, _h) in objects:
        sd.polygon([iso(x, y, 0), iso(x + w, y, 0), iso(x + w, y + l, 0), iso(x, y + l, 0)], fill=110)
    shadow = shadow.filter(ImageFilter.GaussianBlur(6))
    img.paste((30, 30, 32), mask=shadow)
    d = ImageDraw.Draw(img)
    # Painter's order: back to front.
    for o in sorted(objects, key=lambda o: (o[0] + o[1], o[2])):
        box(d, *o, colour)
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True)
    return buf.getvalue()


SAMPLES = [
    {
        "file": "phone-stand.gcode.3mf",
        "name": "Phone stand",
        "model_id": "N2S",  # A1
        "seconds": 4320,
        "grams": 18.4,
        "type": "PLA",
        "colour": "#FFFFFF",
        "supports": "false",
        # (x, y, z, w, l, h): a base, a sloped back made of steps, and a front lip.
        "objects": [(-40, -30, 0, 80, 70, 6), (-40, 20, 6, 80, 12, 30), (-40, 8, 6, 80, 12, 18), (-40, -30, 6, 80, 8, 10)],
    },
    {
        "file": "cable-clips.gcode.3mf",
        "name": "Cable clip",
        "model_id": "N1",  # A1 mini
        "seconds": 2100,
        "grams": 6.2,
        "type": "PLA",
        "colour": "#000000",
        "supports": "false",
        "objects": [(-60 + (i % 3) * 42, -40 + (i // 3) * 50, 0, 26, 26, 12) for i in range(6)],
        "half": 90,
    },
    {
        "file": "desk-organiser.gcode.3mf",
        "name": "Desk organiser",
        "model_id": "N2S",
        "seconds": 27600,
        "grams": 162.5,
        "type": "PLA",
        "colour": "#FFFFFF",
        "supports": "true",
        "objects": [(-80, -60, 0, 160, 120, 8), (-80, -60, 8, 70, 50, 70), (-5, -60, 8, 85, 50, 45), (-80, -5, 8, 160, 65, 30)],
    },
]


def slice_info(s: dict) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-BBL-Client-Type" value="slicer"/>
    <header_item key="X-BBL-Client-Version" value="02.00.00.00"/>
  </header>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value="{s['model_id']}"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="timelapse_type" value="0"/>
    <metadata key="prediction" value="{s['seconds']}"/>
    <metadata key="weight" value="{s['grams']:.2f}"/>
    <metadata key="outside" value="false"/>
    <metadata key="support_used" value="{s['supports']}"/>
    <metadata key="label_object_enabled" value="true"/>
    <object identify_id="1" name="{s['name']}" skipped="false"/>
    <filament id="1" tray_info_idx="GFA00" type="{s['type']}" color="{s['colour']}" used_m="{s['grams'] / 2.98:.2f}" used_g="{s['grams']:.2f}"/>
  </plate>
</config>
"""


CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
 <Default Extension="png" ContentType="image/png"/>
 <Default Extension="gcode" ContentType="text/x.gcode"/>
</Types>
"""

RELS = """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
"""

MODEL = """<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
 <resources/>
 <build/>
</model>
"""


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for s in SAMPLES:
        png = render(s["objects"], s["colour"], s.get("half", 128))
        with zipfile.ZipFile(OUT / s["file"], "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml", CONTENT_TYPES)
            z.writestr("_rels/.rels", RELS)
            z.writestr("3D/3dmodel.model", MODEL)
            z.writestr("Metadata/slice_info.config", slice_info(s))
            z.writestr("Metadata/plate_1.png", png)
            z.writestr(
                "Metadata/plate_1.gcode",
                "; SAMPLE FILE FOR THE DEMO DEPLOYMENT. NOT REAL G-CODE. DO NOT PRINT.\n",
            )
        print("wrote", OUT / s["file"])


if __name__ == "__main__":
    main()
