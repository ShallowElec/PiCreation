"""Offline Magi v2 chapter transcription. See NOTICE-manga for the upstream release."""

import json
import math
import os
import shutil
import sys
import tempfile
import unicodedata
from pathlib import Path

from worker import fail, picture, progress, verified


MODULES = ('configuration_magiv2.py', 'processing_magiv2.py', 'utils.py', 'modelling_magiv2.py')
PROCESSOR = ('preprocessor_config.json', 'tokenizer_config.json', 'special_tokens_map.json', 'vocab.json', 'merges.txt')


def _units(text):
    # The studio schema measures strings in UTF-16 code units.
    return len(text.encode('utf-16-le')) // 2


def _image(path, *, read):
    from PIL import Image, ImageOps

    try:
        with Image.open(path, formats=('PNG', 'JPEG', 'WEBP')) as source:
            if getattr(source, 'is_animated', False):
                fail(2)
            if min(source.size) < 10 or max(source.size) > 8192 or source.width * source.height > 4096**2:
                fail(20)
            if not read:
                return source.size[::-1] if source.getexif().get(274) in (5, 6, 7, 8) else source.size
            ImageOps.exif_transpose(source, in_place=True)
            if source.has_transparency_data:
                rgba = source.convert('RGBA')
                image = Image.new('RGB', source.size, 'white')
                image.paste(rgba, mask=rgba)
                return image
            image = source.convert('RGB')
            image.info.clear()
            return image
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        fail(2)


def inspect(p):
    names, media = p['spec'].get('names'), p['media']
    if (not isinstance(names, list) or len(names) > 6 or type(p['spec'].get('ocr')) is not bool
            or len(media) > 15 or not 1 <= len(media) - len(names) <= 12):
        fail(4)
    for name in names:
        if (not isinstance(name, str) or not name.strip()
                or any(unicodedata.category(c) in ('Cc', 'Cs') for c in name) or _units(name) > 80):
            fail(4)
    for index, path in enumerate(media):
        size = _image(path, read=False)
        if index == 0 and size != (p['width'], p['height']):
            fail(3)


def _boxes(raw, size):
    boxes = []
    for box in raw:
        if not (isinstance(box, list) and len(box) == 4
                and all(type(x) in (int, float) and math.isfinite(x) for x in box)):
            fail(9)
        clipped = [max(0, min(1, x / side)) for x, side in zip(box, size * 2)]
        if clipped[0] >= clipped[2] or clipped[1] >= clipped[3]:
            fail(9)
        boxes.append(clipped)
    return boxes


def _panel(box, panels):
    # Preserve uncertainty instead of assigning an out-of-frame balloon to
    # the nearest panel. Only an unambiguous majority overlap is reported.
    x, y, r, b = box
    best, index = (r - x) * (b - y) / 2, None
    for i, (left, top, right, bottom) in enumerate(panels):
        area = max(0, min(r, right) - max(x, left)) * max(0, min(b, bottom) - max(y, top))
        if area > best:
            best, index = area, i
        elif area == best:
            index = None
    return index


def decode(raw, size, names, ocr, remaining=65536):
    """Retain Magi's panel and dialogue order, including page-local links for the overlay."""
    def items(key, count=None):
        values = raw.get(key)
        if not isinstance(values, list) or (count is not None and len(values) != count):
            fail(9)
        return values

    panels, chars, texts = items('panels'), items('characters'), items('texts')
    essential = items('is_essential_text', len(texts))
    if not all(type(flag) is bool for flag in essential):
        fail(9)
    if max(len(panels), len(chars), sum(essential)) > 128:
        fail(21)
    panels, chars, texts = (_boxes(boxes, size) for boxes in (panels, chars, texts))
    labels = items('character_names', len(chars))
    words = items('ocr', len(texts)) if ocr else None
    speakers = {}
    for link in items('text_character_associations'):
        if not (isinstance(link, list) and len(link) == 2 and all(type(i) is int for i in link)):
            fail(9)
        text, char = link
        if not (0 <= text < len(texts) and 0 <= char < len(chars)) or text in speakers:
            fail(9)
        speakers[text] = char

    def order(i):
        box = chars[i]
        panel = _panel(box, panels)
        # Within a panel Magi reads from its upper-right corner.
        _, top, right, _ = panels[panel] if panel is not None else (0, 0, 1, 1)
        distance = math.hypot(max(0, right - box[2]) * size[0], max(0, box[1] - top) * size[1])
        return (len(panels) if panel is None else panel, distance)

    indices, characters = {}, []
    for i in sorted(range(len(chars)), key=order):
        indices[i] = len(characters)
        character = {'box': chars[i]}
        if labels[i] in names:
            character['name'] = labels[i]
        characters.append(character)

    dialogue, links = [], []
    for i, box in enumerate(texts):
        if not essential[i]:
            continue
        text = words[i] if ocr else ''
        if not isinstance(text, str) or '\0' in text:
            fail(9)
        length = _units(text)
        remaining -= length
        if length > 1000 or remaining < 0:
            fail(21)
        line = {'box': box, 'text': text}
        panel = _panel(box, panels)
        if panel is not None:
            line['panel'] = panel
        char = indices.get(speakers.get(i))
        if char is not None and 'name' in characters[char]:
            line['speaker'] = characters[char]['name']
        dialogue.append(line)
        links.append(char)
    return {'panels': panels, 'characters': characters, 'dialogue': dialogue}, links, remaining


def overlay(image, page, links):
    from PIL import ImageDraw, ImageFont

    draw = ImageDraw.Draw(image)
    width = max(1, min(image.size) // 420)
    font = ImageFont.load_default(size=max(10, min(image.size) // 52))

    def mark(box, label, colour):
        x, y, r, b = [min(side - 1, round(t * side)) for t, side in zip(box, image.size * 2)]
        draw.rectangle((x, y, r, b), outline=colour, width=width)
        draw.text((x + width, y + width), label, font=font, fill=colour, stroke_width=width, stroke_fill='#10151A')

    for i, box in enumerate(page['panels'], 1):
        mark(box, f'P{i}', '#3FD29E')
    for i, char in enumerate(page['characters'], 1):
        mark(char['box'], f'C{i}' + ('' if 'name' in char else '?'), '#589EFF')
    for i, (line, char) in enumerate(zip(page['dialogue'], links), 1):
        link = f':C{char + 1}' if char is not None else ''
        mark(line['box'], f'T{i}{link}' + ('' if 'speaker' in line else '?'), '#FF9548')


def assign(costs, clusters, names):
    """Solve Magi's name objective without invoking an external integer solver.

    The bank is shared across pages, but must-link and cannot-link constraints
    are page-local. Sum costs within each cluster; real names have capacity one
    per page, while any number of clusters can take the 0.75 unknown option.
    """
    import numpy as np
    from scipy.optimize import linear_sum_assignment

    count = len(set(clusters))
    scores = np.zeros((count, count + len(names)))
    np.add.at(scores[:, count:], clusters, costs)
    scores[:, :count] = .75 * np.bincount(clusters)[:, None]
    _, choices = linear_sum_assignment(scores)
    return [names[choices[i] - count] if choices[i] >= count else None for i in clusters]


def _model(p, directory):
    # Never add the asset directory or its unverified siblings/bytecode to
    # sys.path. Only the four reviewed modules can enter this private package.
    release = directory / 'magiv2_release'
    release.mkdir()
    (release / '__init__.py').touch()
    ocr = p['spec']['ocr']
    for key in MODULES + (PROCESSOR if ocr else ()):
        with verified(p['files'][key], p['hashes'][key]) as stream, (release / key).open('xb') as out:
            shutil.copyfileobj(stream, out)
    with verified(p['files']['config.json'], p['hashes']['config.json']) as stream:
        settings = json.load(stream)
    os.environ.update(MPLBACKEND='Agg', MPLCONFIGDIR=str(directory / 'plot'))
    sys.path.insert(0, str(directory))
    try:
        from magiv2_release.configuration_magiv2 import Magiv2Config
        from magiv2_release.modelling_magiv2 import Magiv2Model
    finally:
        sys.path.pop(0)
    import torch
    from transformers.modeling_utils import no_init_weights

    class PageModel(Magiv2Model):
        def predict_crop_embeddings(self, *args, **kwargs):
            # Reuse the same ViT features for associations and bank matching.
            crops = super().predict_crop_embeddings(*args, batch_size=8, **kwargs)
            self.page_crops = crops[0]
            return crops

    config = Magiv2Config(**settings)
    # The checkpoint already includes ResNet. Disable timm's separate fetch.
    config.detection_model_config.use_pretrained_backbone = False
    config.disable_ocr = not ocr
    config.ocr_pretrained_processor_path = str(release)
    with no_init_weights():
        model = PageModel(config)
    with verified(p['files']['weights'], p['hashes']['weights']) as stream:
        state = torch.load(stream, map_location='cpu', weights_only=True)
    if not ocr:
        state = {key: value for key, value in state.items() if not key.startswith('ocr_model.')}
    model.load_state_dict(state, strict=True, assign=True)
    return model.to(p['device']).eval()


def _pixels(image):
    import numpy as np
    return np.asarray(image.convert('L').convert('RGB'))


def _features(crops):
    from torch.nn.functional import normalize
    return normalize(crops, dim=1).cpu().numpy()


def _bank(model, paths):
    import torch
    features = []
    for path in paths:
        with _image(path, read=True) as image:
            features.extend(model.predict_crop_embeddings([_pixels(image)], [[[0, 0, *image.size]]]))
    return _features(torch.cat(features)) if features else None


def _predict(model, pixels, names, bank, ocr):
    result, = model.predict_detections_and_associations([pixels])
    flags = result['is_essential_text']
    if max(sum(flags), len(result['characters']), len(result['panels'])) > 128:
        fail(21)
    if bank is not None and result['characters']:
        from scipy.spatial.distance import cdist
        distances = cdist(_features(model.page_crops), bank)
        result['character_names'] = assign(distances, result['character_cluster_labels'], names)
    else:
        result['character_names'] = [None] * len(result['characters'])
    if ocr:
        # Magi preprocesses an entire crop list on-device before batching.
        # Only read the dialogue and bound the number of live crops as well.
        result['ocr'] = [''] * len(flags)
        selected = [i for i, flag in enumerate(flags) if flag]
        for start in range(0, len(selected), 4):
            indices = selected[start:start + 4]
            lines, = model.predict_ocr([pixels], [[result['texts'][i] for i in indices]])
            for i, text in zip(indices, lines, strict=True):
                result['ocr'][i] = text
    return result


def run(p):
    with tempfile.TemporaryDirectory(dir=p['dir']) as directory:
        model = _model(p, Path(directory))
        progress(.15)
        import torch
        torch.manual_seed(p['seed'])
        names = [name.strip() for name in p['spec']['names']]
        count = len(p['media']) - len(names)
        ocr = p['spec']['ocr']
        pages, outputs, remaining = [], [], 65536
        with torch.inference_mode():
            bank = _bank(model, p['media'][count:])
            for index, path in enumerate(p['media'][:count], 1):
                with _image(path, read=True) as image:
                    raw = _predict(model, _pixels(image), names, bank, ocr)
                    page, links, remaining = decode(raw, image.size, names, ocr, remaining)
                    overlay(image, page, links)
                    filename = f'page-{index}.png'
                    image.save(Path(p['dir']) / filename)
                    outputs.append(picture(filename, *image.size))
                    pages.append(page)
                progress(.15 + .85 * index / count)
        if not any(any(page.values()) for page in pages):
            fail(9)
        return {'outputs': outputs, 'studioData': {'pages': pages}}
