#!/usr/bin/env python3
"""Draws the frame's "Set up Wi-Fi" screen and writes it to src/setup_screen.h.

The firmware cannot draw text, so the screen is drawn here once, in both
orientations, as 1-bit pictures (48 KB each). Re-run after changing the words:

    python3 -m venv /tmp/pyimg && /tmp/pyimg/bin/pip install pillow qrcode
    /tmp/pyimg/bin/python firmware/tools/make_setup_screen.py [preview-folder]
"""
import os
import sys

import qrcode
from PIL import Image, ImageDraw, ImageFont

AP_NAME = "Photoframe-Setup"          # must match kSetupAp in main.cpp
ADDRESS = "192.168.4.1"
BOLD = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
PLAIN = "/System/Library/Fonts/Supplemental/Arial.ttf"

STEPS = [
    f'Join the Wi-Fi network "{AP_NAME}" on your phone, or scan the code with its camera.',
    f"A setup page opens. If not, browse to {ADDRESS}",
    "Pick your Wi-Fi and type its password.",
]
FOOTER = "Setup ends after 10 minutes. Press a button on the frame to restart it."


def qr_image(size):
    qr = qrcode.QRCode(border=2, error_correction=qrcode.constants.ERROR_CORRECT_M)
    qr.add_data(f"WIFI:T:nopass;S:{AP_NAME};;")
    qr.make()
    modules = qr.modules_count + 4
    px = size // modules                 # whole pixels per square, so it stays sharp
    img = qr.make_image(fill_color="black", back_color="white").convert("L")
    return img.resize((modules * px, modules * px), Image.NEAREST)


def draw(width, height):
    img = Image.new("L", (width, height), 255)
    d = ImageDraw.Draw(img)
    margin = 36
    title = ImageFont.truetype(BOLD, 46)
    body = ImageFont.truetype(PLAIN, 24)
    num = ImageFont.truetype(BOLD, 26)
    small = ImageFont.truetype(PLAIN, 20)

    def wrapped(text, font, room):
        lines, line = [], ""
        for word in text.split():
            trial = f"{line} {word}".strip()
            if d.textlength(trial, font=font) <= room or not line:
                line = trial
            else:
                lines.append(line)
                line = word
        return lines + [line]

    d.text((margin, margin - 10), "Set up Wi-Fi", font=title, fill=0)
    top = margin + 56
    d.line((margin, top, width - margin, top), fill=0, width=3)
    top += 22

    landscape = width > height
    qr = qr_image(210 if landscape else 250)
    if landscape:
        img.paste(qr, (width - margin - qr.width, top))
        room = width - 2 * margin - qr.width - 70
    else:
        room = width - 2 * margin - 40

    y = top
    for i, step in enumerate(STEPS, 1):
        d.text((margin, y - 2), f"{i}", font=num, fill=0)
        for line in wrapped(step, body, room):
            d.text((margin + 40, y), line, font=body, fill=0)
            y += 31
        y += 16

    if not landscape:
        img.paste(qr, ((width - qr.width) // 2, y + 6))
        y += qr.height + 6

    foot = wrapped(FOOTER, small, width - 2 * margin)
    fy = height - margin - 25 * len(foot) + 8
    assert fy >= y, f"the {width}x{height} screen is too full"
    for line in foot:
        d.text((margin, fy), line, font=small, fill=0)
        fy += 25
    return img.point(lambda v: 0 if v < 128 else 255, "1")


def c_array(name, img):
    data = bytes(b ^ 0xFF for b in img.tobytes())      # 1 = black
    rows = [", ".join(f"0x{b:02x}" for b in data[i:i + 20]) for i in range(0, len(data), 20)]
    return f"// {img.width}x{img.height}, 1 bit per pixel, leftmost pixel in the high bit, 1 = black.\n" \
           f"static const uint8_t {name}[{len(data)}] PROGMEM = {{\n  " + ",\n  ".join(rows) + "\n};\n"


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    wide, tall = draw(800, 480), draw(480, 800)
    with open(os.path.join(here, "..", "src", "setup_screen.h"), "w") as f:
        f.write("// Made by tools/make_setup_screen.py. Do not edit by hand.\n#pragma once\n#include <Arduino.h>\n\n")
        f.write(c_array("kSetupLandscape", wide) + "\n" + c_array("kSetupPortrait", tall))
    if len(sys.argv) > 1:
        wide.save(os.path.join(sys.argv[1], "setup-landscape.png"))
        tall.save(os.path.join(sys.argv[1], "setup-portrait.png"))


if __name__ == "__main__":
    main()
