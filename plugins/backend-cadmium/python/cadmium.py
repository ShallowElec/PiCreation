"""One local colorization sequence. The host cancels it by stopping this process."""
import hashlib
import json
import os
from pathlib import Path
import sys

from PIL import Image, ImageOps


def picture(path, header=False):
    try:
        with Image.open(path, formats=('PNG', 'JPEG', 'WEBP')) as image:
            if max(image.size) > 8192 or image.width * image.height > 4096 ** 2:
                raise SystemExit(3)
            if getattr(image, 'is_animated', False):
                raise SystemExit(2)
            if header:
                return image.size[::-1] if image.getexif().get(274) in (5, 6, 7, 8) else image.size
            ImageOps.exif_transpose(image, in_place=True)
            return image.convert('RGBA')
    except Image.DecompressionBombError:
        raise SystemExit(3)
    except (OSError, ValueError, SyntaxError):
        raise SystemExit(2)


def check(media):
    color, line, *_ = [picture(path, header=True) for path in media]
    if color != line:
        raise SystemExit(4)


def verified(model, code):
    path = Path(model['path'])
    try:
        if path.stat().st_size == model['size']:
            with path.open('rb') as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() == model['sha256']:
                    return str(path)
    except OSError:
        raise SystemExit(code)
    raise SystemExit(code)


def session(path):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    options.add_session_config_entry('session.intra_op.allow_spinning', '0')
    return ort.InferenceSession(path, sess_options=options, providers=['CPUExecutionProvider'])


def run(directory):
    request = json.loads((directory / 'request.json').read_text(encoding='utf-8'))
    media, spec = request['media'], request['spec']
    check(media)
    ant_path = verified(request['ant'], 5)
    gap_path = verified(request['gap'], 6) if spec['closeGaps'] else None

    import ant
    import segment

    gap = session(gap_path) if gap_path else None
    print('segment', 0)
    line = picture(media[1])
    labels, count, ink, bounds = segment.segment(line, gap)
    colors = segment.reference_colors(picture(media[0]), labels, count, ink)
    reference = ant.tokenize(line, labels, count, bounds)
    del labels, ink, line
    model = session(ant_path)
    for i, path in enumerate(media[2:]):
        print('segment', i + 1)
        line = picture(path)
        labels, count, ink, bounds = segment.segment(line, gap)
        print('match', i + 1)
        target = ant.tokenize(line, labels, count, bounds)
        matched = ant.match(model, reference, target, colors)
        output = segment.render(line, labels, ink, matched, spec['corrections'], i)
        try:
            output.save(directory / f'{i + 1}.png')
        except OSError:
            raise SystemExit(11)
        print('done', i + 1, *output.size)
        if spec['propagate']:
            # Reuse the processed line, not the flattened PNG. The corrected
            # per-region colors become the palette for the very next match.
            reference, colors = target, matched
        del line, labels, ink, output, target


if __name__ == '__main__':
    if sys.argv[1] == '--check':
        check(sys.argv[2:])
    else:
        run(Path(sys.argv[1]))
