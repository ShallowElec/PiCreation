import json
from pathlib import Path
import sys

from PIL import Image, ImageOps
import torch
from torch.nn import functional as F
from torchvision.transforms.functional import pil_to_tensor, resize

from efficient import load_model, predict, tokenize


def picture(path):
    try:
        with Image.open(path, formats=('JPEG', 'PNG', 'WEBP')) as source:
            if max(source.size) > 4096 or min(source.size) < 64:
                raise SystemExit(3)
            if getattr(source, 'is_animated', False):
                raise SystemExit(2)
            ImageOps.exif_transpose(source, in_place=True)
            return source.convert('RGBA')
    except Image.DecompressionBombError:
        raise SystemExit(3)
    except (OSError, ValueError, SyntaxError):
        raise SystemExit(2)


def preprocess(image):
    # Hidden RGB in a transparent design must not create detections.
    rgb = Image.new('RGB', image.size, 'white')
    rgb.paste(image, mask=image.getchannel('A'))
    pixels = resize(pil_to_tensor(rgb), [1008, 1008], antialias=True)
    return pixels.unsqueeze(0).float().div_(127.5).sub_(1)


def extract(image, directory, scores, masks, threshold, limit):
    width, height = image.size
    visible = pil_to_tensor(image.getchannel('A'))[0] > 0
    preview = Image.new('RGBA', image.size)
    instances = []
    # Rank before interpolating. A batch of 200 source-size masks can exceed RAM.
    candidates = (scores > threshold) & (masks.amax(dim=(-2, -1)) > 0)
    order = scores.argsort(descending=True, stable=True)
    for index in order[candidates[order]].tolist():
        logits = F.interpolate(masks[index][None, None], (height, width), mode='bilinear', align_corners=False)
        selected = (logits[0, 0] > 0) & visible
        del logits
        mask = Image.fromarray(selected.numpy()).convert('L')
        bounds = mask.getbbox()
        if not bounds:
            continue
        left, top, right, bottom = bounds
        box = [left / width, top / height, right / width, bottom / height]
        instances.append({'score': scores[index].item(), 'box': box})
        layer = Image.new('RGBA', image.size)
        layer.paste(image, mask=mask)
        layer.save(directory / f'layer-{len(instances)}.png')
        mask.save(directory / f'mask-{len(instances)}.png')
        # Overlapping masks select the source once, including its original alpha.
        preview.paste(image, mask=mask)
        if len(instances) == limit:
            break
    if not instances:
        raise SystemExit(6)
    preview.save(directory / 'preview.png')
    # Files are numbered from the best match down. The editor paints back to front.
    instances.reverse()
    return {'width': width, 'height': height, 'instances': instances}


@torch.inference_mode()
def main(directory):
    request = directory / 'request.json'
    args = json.loads(request.read_text(encoding='utf-8'))
    request.unlink()
    torch.set_num_threads(min(4, torch.get_num_threads()))
    tokens = tokenize(args['query'])
    image = picture(args['input'])
    print('load')
    model = load_model(args['model'], args['bytes'], args['sha256'])
    print('encode')
    scores, masks = predict(model, preprocess(image), tokens)
    del model
    print('extract')
    result = extract(image, directory, scores, masks, args['threshold'], args['limit'])
    print('done', json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    main(Path(sys.argv[1]))
