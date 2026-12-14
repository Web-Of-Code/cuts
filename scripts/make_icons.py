"""Builds the app icon and in-app logo from logo-source.png, a transparent
cutout of the scissors-and-film logo. The artwork is trimmed to its content and
centred on a square transparent canvas."""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
PADDING_RATIO = 0.04  # transparent margin around the artwork, relative to its size
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def square_logo(source):
    art = source.crop(source.getchannel("A").getbbox())
    side = round(max(art.size) * (1 + 2 * PADDING_RATIO))
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(art, ((side - art.width) // 2, (side - art.height) // 2), art)
    return canvas


def main():
    logo = square_logo(Image.open(ROOT / "logo-source.png").convert("RGBA"))
    ASSETS.mkdir(exist_ok=True)
    logo.resize((512, 512), Image.LANCZOS).save(ASSETS / "logo.png")
    logo.resize((256, 256), Image.LANCZOS).save(ASSETS / "icon.ico", sizes=ICO_SIZES)
    print("logo", logo.size)


if __name__ == "__main__":
    main()
