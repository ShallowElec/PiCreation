"""Make a small poster or check the PNGs returned by the real backend in their public order."""
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageDraw


def make(path):
    image = Image.new('RGBA', (391, 317))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((6, 5, 384, 311), 14, fill=(28, 61, 78, 128))
    draw.rounded_rectangle((10, 9, 380, 307), 12, fill='#f6eee0')
    draw.rectangle((26, 27, 364, 200), fill='#9bcbd2')
    draw.ellipse((220, 40, 345, 165), fill='#ff734b')
    draw.polygon([(26, 200), (120, 79), (221, 200)], fill='#41734c')
    draw.polygon([(119, 200), (239, 132), (364, 200)], fill='#1e444c')
    draw.text((30, 46), 'OPEN', fill='white', font_size=58)
    draw.text((27, 208), 'ART CAMP', fill='#152d41', font_size=58)
    draw.text((28, 275), 'A SUMMER IN THE MOUNTAINS', fill='#152d41', font_size=17)
    image.save(path)


def verify(path, files):
    source = np.asarray(Image.open(path)).astype(np.int16)
    composite, bg, *foregrounds = [Image.open(file) for file in files]
    for part in [composite, bg, *foregrounds]:
        assert part.format == 'PNG' and part.mode == 'RGBA' and part.size == (391, 317)
        assert not np.asarray(part)[source[:, :, 3] == 0, 3].any()
    assert foregrounds and np.any(np.asarray(bg)[:, :, :3] != source[:, :, :3])
    for part in foregrounds:
        low, high = part.getchannel('A').getextrema()
        assert low == 0 and high > 0
        bg = Image.alpha_composite(bg, part)
    assert np.array_equal(bg, composite)
    difference = np.abs(np.asarray(composite) - source)
    assert difference[:, :, 3].max() <= 1
    assert difference[:, :, :3].mean() < 25


if __name__ == '__main__':
    source, *files = sys.argv[1:]
    if files:
        verify(Path(source), files)
    else:
        make(Path(source))
