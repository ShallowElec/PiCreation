"""Eight frames with two drawn faces, an original noise track, and a separate 160 ms noise burst."""

import random
import struct
import subprocess
import sys
import wave
from pathlib import Path


def ff(ffmpeg, *args):
    return subprocess.check_output([ffmpeg, '-v', 'error', '-nostdin', *args])


def create(ffmpeg, directory):
    rng = random.Random(42)
    samples = [rng.randrange(-9000, 9001) for _ in range(7680)]
    with wave.open(str(directory / 'dub.wav'), 'wb') as dst:
        dst.setparams((1, 2, 48000, 0, 'NONE', ''))
        dst.writeframes(struct.pack('<7680h', *samples))
    drawing = 'color=c=tan:s=128x80:r=25:d=0.32'
    for x in (0, 64):
        for offset in (16, 44):
            drawing += f',drawbox=x={x + offset}:y=24:w=4:h=4:c=black:t=fill'
        drawing += f',drawbox=x={x + 20}:y=54:w=24:h=8:c=black:t=fill'
    ff(ffmpeg, '-f', 'lavfi', '-i', drawing, '-f', 'lavfi', '-i', 'anoisesrc=seed=1:duration=0.30',
       '-c:v', 'libvpx-vp9', '-lossless', '1', '-c:a', 'libopus', str(directory / 'source.webm'))


def check(ffmpeg, output):
    raw = ff(ffmpeg, '-i', str(output), '-map', '0:v:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-')
    assert len(raw) == 128 * 80 * 3 * 8

    def mouth(frame, x):
        return sum(raw[((frame * 80 + 58) * 128 + x) * 3:((frame * 80 + 58) * 128 + x + 4) * 3])

    assert all(mouth(i, 94) < 180 for i in range(8)), 'unselected speaker changed'
    assert all(mouth(i, 30) < 180 for i in (0, 1, 6, 7)), 'padded silence changed the face'
    assert max(mouth(i, 30) for i in (2, 3, 4, 5)) > 200, 'the selected mouth was not edited'
    audio = ff(ffmpeg, '-i', str(output), '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-')
    values = struct.unpack(f'<{len(audio) // 2}h', audio)
    assert len(values) == 15360, len(values)
    assert max(map(abs, values[4800:9600])) > 1000
    assert max(map(abs, values[500:2500])) < 100
    assert max(map(abs, values[13500:])) < 100


if __name__ == '__main__':
    if len(sys.argv) == 3:
        create(sys.argv[1], Path(sys.argv[2]))
    else:
        check(sys.argv[1], sys.argv[3])
