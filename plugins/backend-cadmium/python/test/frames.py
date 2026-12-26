"""Original geometry fixtures for the CPU pipeline. No network or third-party images."""
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageDraw


def draw(size, transparent):
    image = Image.new('RGBA', size, (0, 0, 0, 0) if transparent else 'white')
    ImageDraw.Draw(image).rectangle((30, 22, 138, 106), outline='black', width=4)
    return image


def create(root):
    line = draw((164, 130), True)
    color = line.copy()
    ImageDraw.Draw(color).rectangle((34, 26, 134, 102), fill='#E03751')
    color.save(root / 'color.png')
    line.save(root / 'ref.png')
    draw((172, 128), False).save(root / 'first.png')
    draw((184, 144), True).save(root / 'second.png')


def regions(root):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import ant
    import cadmium
    import segment

    for name in ('ref', 'first', 'second'):
        line = cadmium.picture(root / f'{name}.png')
        labels, count, ink, bounds = segment.segment(line, None)
        assert count == 2 and labels[50, 60] != labels[0, 0]
        if name == 'ref':
            colors = segment.reference_colors(cadmium.picture(root / 'color.png'), labels, count, ink)
            assert tuple(colors[labels[0, 0]]) == (0, 0, 0, 0)
            assert tuple(colors[labels[50, 60]]) == (224, 55, 81, 255)
        normalized = ant.tokenize(line, labels, count, bounds)
        low = normalized['seg_lowres'][0, 0]
        assert low[256, 256] == labels[50, 60] and set(np.unique(low)) == {-100, 0, 1}
        assert (normalized['svg_slot_counts'] > 4).all()
        assert normalized['sdf'].min() == 0 and normalized['sdf'].max() == 1
        updates = [
            {'index': 0, 'x': 0.4, 'y': 0.4, 'color': '#010101'},
            {'index': 1, 'x': 1, 'y': 1, 'color': '#FF0000'},
            {'index': 0, 'x': 0.5, 'y': 0.5, 'color': '#D3C001'},
        ]
        result = segment.render(line, labels, ink, colors.copy(), updates, 0)
        assert result.getpixel((120, 90)) == (211, 192, 1, 255)
        assert result.getpixel((31, 90)) == (0, 0, 0, 255)
        assert result.getpixel((0, 0)) == (0, 0, 0, 0)
        assert result.size == line.size


def verify(outputs):
    for path, size in zip(outputs, [(172, 128), (184, 144)], strict=True):
        with Image.open(path) as image:
            assert image.format == 'PNG' and image.size == size
            assert image.getpixel((31, 90)) == (0, 0, 0, 255)
            assert image.getpixel((120, 90)) == (18, 191, 52, 255)
            assert image.getpixel((5, 5)) == (18, 191, 52, 255)


if __name__ == '__main__':
    root = Path(sys.argv[1])
    if len(sys.argv) == 2:
        create(root)
        regions(root)
    else:
        verify(sys.argv[2:])
