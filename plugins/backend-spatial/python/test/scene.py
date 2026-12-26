"""Two overlapping stills of an original tabletop scene, or validate the real CPU render."""

import json
from pathlib import Path
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw


def picture(index):
    wall, desk, pot = 6 * index, 9 * index, 16 * index
    image = Image.new('RGB', (256, 160), '#eee3d4')
    draw = ImageDraw.Draw(image)
    for y in range(0, 120, 18):
        draw.line((0, y, 256, y), fill='#b8c3bc')
        for x in range(15 - wall + y % 36, 258, 36):
            draw.line((x, y, x, y + 18), fill='#bdc8c1')
    draw.rectangle((35 - wall, 15, 107 - wall, 70), fill='#9dc7d6', outline='#75412a', width=5)
    draw.ellipse((50 - wall, 24, 67 - wall, 41), fill='#ffd798')
    draw.polygon([(40 - wall, 65), (80 - wall, 32), (101 - wall, 65)], fill='#5d8163')
    draw.rectangle((0, 97, 256, 160), fill='#b07e49')
    for x in range(-40, 321, 26):
        draw.line((x - desk, 97, 1.8 * x - 102 - pot, 160), fill='#8c653c', width=2)
    draw.rectangle((0, 142, 256, 160), fill='#795232')
    draw.ellipse((98 - pot, 118, 186 - pot, 134), fill='#755134')
    draw.line((142 - pot, 110, 142 - pot, 33), fill='#205a30', width=5)
    for x, y in [(106, 42), (142, 20), (142, 58), (106, 68)]:
        draw.ellipse((x - pot, y, x + 37 - pot, y + 18), fill='#468552', outline='#2b6535', width=2)
    draw.polygon([(116 - pot, 84), (168 - pot, 84), (160 - pot, 126), (124 - pot, 126)], fill='#d64e30')
    draw.rectangle((112 - pot, 82, 172 - pot, 92), fill='#f07754')
    return image if not index else image.resize((384, 240))


def verify(ffmpeg, video, depths):
    for path, size in zip(depths, [(256, 160), (384, 240)], strict=True):
        with Image.open(path) as image:
            data = np.asarray(image)
            assert image.format == 'PNG' and image.size == size and data.dtype == np.uint16
            assert data.min() > 0 and np.ptp(data) > 1024
    probe = Path(ffmpeg).with_name('ffprobe' + Path(ffmpeg).suffix)
    details = subprocess.check_output([probe, '-v', 'error', '-count_frames', '-show_streams', '-of', 'json', video])
    stream, = json.loads(details)['streams']
    assert stream['codec_name'] == 'vp9' and stream['width'] == 256 and stream['height'] == 160
    assert stream['r_frame_rate'] == '24/1' and stream['nb_read_frames'] == '24'
    raw = subprocess.check_output([ffmpeg, '-v', 'error', '-i', video, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])
    frames = np.frombuffer(raw, np.uint8).reshape(24, 160, 256, 3).astype(np.int16)
    assert np.abs(frames[0] - np.asarray(picture(0))).mean() < 10
    assert np.abs(frames[-1] - frames[0]).mean() > 4


if __name__ == '__main__':
    if len(sys.argv) == 3:
        for i, path in enumerate(sys.argv[1:]):
            picture(i).save(path)
    else:
        verify(sys.argv[1], sys.argv[2], sys.argv[3:])
