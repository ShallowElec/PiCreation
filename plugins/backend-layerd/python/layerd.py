# Copyright 2025 Tomoyuki Suzuki. Licensed under Apache-2.0; see ../LICENSE.
# Offline adaptation of CyberAgentAILab/LayerD@21aef937a0371614adb4d961f52d02409cb8ecc7,
# src/layerd/models/layerd.py and matting/birefnet_matting.py. Use the reviewed local
# Swin-L definition and the app's LaMa ONNX weights instead of Hub code or a pickle.
import hashlib
from pathlib import Path
import sys

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps
from safetensors.torch import load_file
import torch

import birefnet
import refine


def checked(path, expected, name):
    try:
        with open(path, 'rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() == expected:
                return path
    except OSError as error:
        print(error.strerror, file=sys.stderr)
    print(f'{name}: missing or incorrect SHA-256', file=sys.stderr)
    raise SystemExit(4)


def read_image(path, side, limit):
    try:
        with Image.open(path, formats=('PNG', 'JPEG', 'WEBP')) as image:
            if max(image.size) > side or image.width * image.height > limit:
                raise SystemExit(3)
            ImageOps.exif_transpose(image, in_place=True)
            return image.convert('RGBA')
    except Image.DecompressionBombError:
        raise SystemExit(3)
    except (OSError, ValueError, SyntaxError) as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(2)


def matte(model, image):
    # LayerD's optional smaller processing size avoids running a megapixel pass on a thumbnail.
    side = 512 if max(image.size) <= 512 else birefnet.SIZE
    resized = image.resize((side, side), Image.Resampling.BILINEAR)
    tensor = torch.from_numpy(np.array(resized, dtype=np.float32)).permute(2, 0, 1).div_(255)
    tensor.sub_(torch.tensor([0.485, 0.456, 0.406])[:, None, None])
    tensor.div_(torch.tensor([0.229, 0.224, 0.225])[:, None, None])
    alpha = model(tensor[None])[0, 0].sigmoid().numpy()
    return cv2.resize(alpha, image.size, interpolation=cv2.INTER_LINEAR)


def inpaint(session, image, mask):
    # Like PiCreation's ONNX erase tool, present a reflected square and keep the
    # original pixels outside the hole. Resize before padding to bound panoramic inputs.
    h, w = mask.shape
    scale = min(1, 512 / max(h, w))
    size = max(1, round(w * scale)), max(1, round(h * scale))

    def square(data):
        if scale < 1:
            data = cv2.resize(data, size, interpolation=cv2.INTER_AREA)
        return cv2.copyMakeBorder(data, 0, 512 - size[1], 0, 512 - size[0], cv2.BORDER_REFLECT)

    pixels = square(image).transpose(2, 0, 1)[None].astype(np.float32) / 255
    hole = (square(mask.astype(np.float32)) > 0).astype(np.float32)[None, None]
    result, = session.run(None, {'image': pixels, 'mask': hole})
    patch = result[0, :, :size[1], :size[0]].transpose(1, 2, 0).clip(0, 255).round().astype(np.uint8)
    if scale < 1:
        patch = cv2.resize(patch, (w, h), interpolation=cv2.INTER_CUBIC)
    return np.where(mask[:, :, None], patch, image)


def split_alpha(coverage, alpha):
    # On a recursively decomposed RGBA layer the two opacities must combine back
    # to its coverage A. F = A * matte and B = (A - F) / (1 - F). An opaque design
    # keeps a full background, including underneath completely opaque foregrounds.
    front = np.rint(coverage * alpha).astype(np.uint8)
    back = np.full_like(coverage, 255)
    partial = coverage != 255
    inv = 255 - front[partial].astype(np.uint16)
    back[partial] = ((coverage[partial] - front[partial]).astype(np.uint16) * 255 + inv // 2) // inv
    return front, back


def layer(rgb, opacity):
    rgb[opacity == 0] = 0
    return Image.fromarray(np.dstack((rgb, opacity)))


def decompose(source, directory, maximum, model, lama):
    canvas = source
    paths = []
    kernel = np.ones(tuple(max(1, round(side * 0.015)) for side in reversed(source.size)), np.uint8)
    for step in range(1, maximum):
        print('matte', step)
        coverage = np.asarray(canvas.getchannel('A'))
        visible = coverage != 0
        picture = canvas.convert('RGB')
        # Ignore hidden RGB left under a transparent canvas: it must not become the next subject.
        if not visible.all():
            picture.paste('white', mask=Image.fromarray(~visible))
        alpha = matte(model, picture)
        hard = (alpha > 0.005) & visible
        if not hard.any() or hard.sum() > 0.99 * visible.sum():
            break
        alpha[~hard] = 0
        print('fill', step)
        image = np.asarray(picture)
        removed = refine.removal_mask(image, hard, kernel)
        bg = inpaint(lama, image, removed)
        refine.refine_background(bg, removed)
        if np.array_equal(bg, image):
            break
        fg = refine.foreground(image, bg, alpha, hard, kernel)
        front, back = split_alpha(coverage, alpha)
        if not front.any():
            break
        path = directory / f'{step}.png'
        layer(fg, front).save(path)
        paths.append(path)
        canvas = layer(bg, back)

    # Do not keep every full-size layer in RAM. The editor receives these very
    # PNGs, so the flattened preview matches its back-to-front stack.
    canvas.save(directory / 'background.png')
    for path in reversed(paths):
        with Image.open(path) as foreground:
            canvas.alpha_composite(foreground)
    canvas.save(directory / 'composite.png')
    print('done', len(paths) + 1, *canvas.size)


@torch.inference_mode()
def main():
    source, output, maximum, side, limit, weights, matte_hash, lama, lama_hash = sys.argv[1:]
    image = read_image(source, int(side), int(limit))
    threads = min(4, torch.get_num_threads())
    torch.set_num_threads(threads)
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    model = birefnet.from_state_dict(load_file(checked(weights, matte_hash, 'LayerD BiRefNet'), device='cpu'))
    session = ort.InferenceSession(checked(lama, lama_hash, 'LaMa'), options, providers=['CPUExecutionProvider'])
    decompose(image, Path(output), int(maximum), model, session)


if __name__ == '__main__':
    main()
