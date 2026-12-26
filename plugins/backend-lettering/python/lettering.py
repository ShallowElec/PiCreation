"""One checked local request per process. No prompts, paths or pixels on the event pipe."""

import hashlib
import json
from pathlib import Path
import sys
import unicodedata


class Failure(Exception):
    pass


def progress(value):
    print(json.dumps({'progress': value}), flush=True)


def normalize(text):
    return unicodedata.normalize('NFC', text.strip())


def matches(line, text):
    return line['score'] >= 0.6 and normalize(line['text']) == normalize(text)


def differences(lines, expected):
    if not expected:
        return []
    wanted = [s for s in expected.split('\n') if s.strip()]
    return [
        i for i in range(max(len(lines), len(wanted)))
        if i >= len(lines) or i >= len(wanted) or not matches(lines[i], wanted[i])
    ]


def overlap(a, b):
    width = min(a[2], b[2]) - max(a[0], b[0])
    height = min(a[3], b[3]) - max(a[1], b[1])
    if min(width, height) <= 0:
        return 0
    total = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1])
    return width * height / (total - width * height)


def mismatches(lines, edits):
    # Each detection can verify at most one target. Neither a substring of a
    # neighbouring line nor a correct word elsewhere on the page is evidence.
    assigned = [[] for _ in edits]
    for line in lines:
        scores = [overlap(line['box'], edit['box']) for edit in edits]
        best = max(scores)
        if best >= 0.3:
            assigned[scores.index(best)].append(line)
    return [
        i for i, group in enumerate(assigned)
        if len(group) != 1 or not matches(group[0], edits[i]['text'])
    ]


def retype(image, spec, seed, editor, scanner):
    attempts = 1 + min(2, spec['repairs']) if spec['verify'] else 1
    pending = list(range(len(spec['edits'])))
    for attempt in range(attempts):
        def step(fraction):
            progress(0.2 + 0.75 * (attempt + 0.9 * fraction) / attempts)

        image = editor.edit(image, pending, seed + attempt, step)
        if not spec['verify']:
            return image, {}
        lines, truncated = scanner.scan(image)
        pending = mismatches(lines, spec['edits'])
        if not pending:
            break
    return image, {
        'lines': lines, 'truncated': truncated, 'passes': attempt + 1, 'mismatches': pending,
    }


def read_image(request):
    from PIL import Image, ImageOps

    try:
        with Image.open(request['input'], formats=('PNG', 'JPEG', 'WEBP')) as source:
            if min(source.size) < 64 or max(source.size) > 4096:
                raise Failure('SIZE')
            if getattr(source, 'is_animated', False):
                raise Failure('INPUT')
            ImageOps.exif_transpose(source, in_place=True)
            if source.size != (request['width'], request['height']):
                raise Failure('SIZE')
            alpha = 'A' in source.getbands() or 'transparency' in source.info
            image = source.convert('RGBA' if alpha else 'RGB')
            image.info.clear()
            return image
    except Image.DecompressionBombError:
        raise Failure('SIZE') from None


def checked_models(request):
    spec = request['spec']
    paths = request['models']
    keys = []
    if spec['kind'] == 'retype':
        keys.extend(('pixtext', 'fallback'))
        if 'font' in paths:
            keys.append('font')
    if spec['kind'] == 'ocr' or spec['verify']:
        keys.extend(('det', 'rec', 'dict'))
    for key in keys:
        problem = 'MODEL' if key == 'pixtext' else 'FONT' if key in ('font', 'fallback') else 'OCR'
        try:
            with open(paths[key], 'rb') as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() != request['hashes'][key]:
                    raise Failure(problem)
        except (OSError, KeyError):
            raise Failure(problem) from None
    return paths


def _probe():
    from PIL import features
    if not features.check_feature('raqm'):
        raise Failure('FONT')
    from pixtext import probe
    return probe()


def main(argument):
    stage = 'INPUT'
    try:
        if argument == '--probe':
            stage = 'DEVICE'
            _probe()
            progress(1)
            return
        request = json.loads(Path(argument).read_text(encoding='utf8'))
        spec = request['spec']
        if spec['kind'] not in ('ocr', 'retype'):
            raise Failure('INPUT')
        image = read_image(request)
        progress(0.03)
        backend = None
        if spec['kind'] == 'retype':
            stage = 'DEVICE'
            backend = _probe()
        stage = 'MODEL'
        models = checked_models(request)
        progress(0.1)
        scanner = None
        if spec['kind'] == 'ocr' or spec['verify']:
            stage = 'OCR'
            from ocr_scan import Scanner
            scanner = Scanner(models)
        if spec['kind'] == 'ocr':
            progress(0.25)
            lines, truncated = scanner.scan(image)
            report = {
                'lines': lines, 'truncated': truncated,
                'mismatches': differences(lines, spec.get('expected')),
            }
        else:
            stage = 'MODEL'
            from pixtext import Editor, load_model
            model = load_model(models['pixtext'])
            stage = 'FONT'
            editor = Editor(models, image.size, spec['edits'], model, backend)
            stage = 'EDIT'
            image, report = retype(image, spec, request.get('seed', 42), editor, scanner)
        stage = 'OUTPUT'
        progress(0.95)
        image.save(request['output'], format='PNG')
        report.update(width=image.width, height=image.height)
        Path(request['report']).write_text(json.dumps(report, allow_nan=False), encoding='utf8')
        progress(1)
    except Failure as error:
        stage = error.args[0]
    except MemoryError:
        stage = 'MEMORY'
    except Exception as error:
        # The process boundary deliberately redacts native exceptions (which
        # can contain source paths, target strings and library diagnostics).
        if isinstance(error, getattr(sys.modules.get('torch'), 'OutOfMemoryError', ())):
            stage = 'MEMORY'
    else:
        return
    print(json.dumps({'error': stage}), flush=True)
    raise SystemExit(1)


if __name__ == '__main__':
    main(sys.argv[1])
