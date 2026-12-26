"""Local FASHN VTON 1.5 conditioning and rectified-flow sampling. See NOTICE-tryon."""

import os
import shutil
import sys
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image, ImageOps

from worker import fail, picture, progress, verified


SIZE = (576, 864)
FORMATS = ('JPEG', 'PNG', 'WEBP')


def inspect(p):
    spec = p['spec']
    if (len(p['media']) != 2 or spec.get('category') not in ('tops', 'bottoms', 'one-pieces')
            or spec.get('photo') not in ('flat-lay', 'model') or type(spec.get('free')) is not bool
            or type(spec.get('steps')) is not int or not 20 <= spec['steps'] <= 50):
        fail(4)
    if (p['width'], p['height']) != SIZE:
        fail(3)
    try:
        for path in p['media']:
            with Image.open(path, formats=FORMATS) as image:
                if getattr(image, 'is_animated', False):
                    fail(2)
                if (max(image.size) > 8192 or image.width * image.height > 4096 ** 2
                        or min(image.size) * min(SIZE) < max(image.size)):
                    fail(3)
                if p['check']:
                    image.load()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        fail(2)


def prepare_image(path, *, person):
    """Keep the whole subject on the output canvas, including feet and outstretched arms."""
    try:
        with Image.open(path, formats=FORMATS) as image:
            ImageOps.exif_transpose(image, in_place=True)
            if image.has_transparency_data:
                rgba = image.convert('RGBA')
                rgb = Image.new('RGB', image.size, 'white')
                rgb.paste(rgba, mask=rgba.getchannel('A'))
            else:
                rgb = image.convert('RGB')
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        fail(2)
    if person:
        rgb = ImageOps.pad(rgb, SIZE, Image.Resampling.LANCZOS, color='white')
    else:
        rgb.thumbnail((max(SIZE), max(SIZE)), Image.Resampling.LANCZOS)
    return np.array(rgb)


def garment_condition(rgb, segmentation, labels):
    """Flat-lays have no semantic map. Worn references must contain the requested garment."""
    if segmentation is not None:
        keep = np.isin(segmentation, labels)
        if not keep.any():
            fail(20)
        rgb[~keep] = 127
    return rgb


def channels(image):
    """Single-sample NCHW; grayscale pose maps still need a channel dimension."""
    return image[None, None] if image.ndim == 2 else image.transpose(2, 0, 1)[None]


@contextmanager
def _source(p):
    # Use only the pinned package inside the verified archive; never extract or run its scripts.
    with TemporaryDirectory(dir=p['dir']) as temp:
        os.environ['MPLCONFIGDIR'] = temp
        archive = Path(temp) / 'vton.zip'
        with verified(p['files']['source'], p['hashes']['source']) as src, archive.open('xb') as out:
            shutil.copyfileobj(src, out)
        package = str(archive / 'fashn-vton-1.5-194a30deb69ebf9acc445a13a8695a0d85aa16ea' / 'src')
        sys.path.insert(0, package)
        try:
            yield
        finally:
            sys.path.remove(package)


def _parser(p):
    from fashn_human_parser import FashnHumanParser
    from safetensors.torch import load_file
    from transformers import SegformerConfig, SegformerForSemanticSegmentation

    class LocalParser(FashnHumanParser):
        # Keep FASHN's training-time resize and normalization, not its Hub loader.
        def __init__(self):
            self.device = p['device']
            config = SegformerConfig.from_json_file(p['files']['config'])
            self.model = SegformerForSemanticSegmentation(config)
            self.model.load_state_dict(load_file(p['files']['parser']), assign=True)
            self.model.eval().to(self.device)

    return LocalParser()


def _poses(files, person, garment, worn):
    import onnxruntime as ort
    from fashn_vton.dwpose import DWposeDetector, draw_pose
    from fashn_vton.dwpose.wholebody import Wholebody

    # The host may resolve imported and managed sidecars in different folders.
    class LocalBody(Wholebody):
        def __init__(self):
            self.session_det = ort.InferenceSession(files['detector'], providers=['CPUExecutionProvider'])
            self.session_pose = ort.InferenceSession(files['pose'], providers=['CPUExecutionProvider'])

    class LocalDetector(DWposeDetector):
        def __init__(self):
            self.pose_estimation = LocalBody()

    detector = LocalDetector()

    def pose_map(rgb):
        points = detector(rgb[..., ::-1])  # DWPose expects BGR.
        if not (points['bodies']['subset'] >= 0).any():
            fail(21)
        return draw_pose(points, *rgb.shape[:2], grayscale=True)

    return pose_map(person), pose_map(garment) if worn else np.zeros(garment.shape[:2], dtype=np.uint8)


def _conditions(p):
    import cv2
    from fashn_human_parser import BODY_COVERAGE_TO_LABELS, CATEGORY_TO_BODY_COVERAGE, LABELS_TO_IDS
    from fashn_vton.preprocessing import ResizePad, create_clothing_agnostic_image

    spec = p['spec']
    worn = spec['photo'] == 'model'
    person = prepare_image(p['media'][0], person=True)
    garment = prepare_image(p['media'][1], person=False)
    person_pose, garment_pose = _poses(p['files'], person, garment, worn)
    progress(0.12)

    coverage = CATEGORY_TO_BODY_COVERAGE[spec['category']]
    labels = [LABELS_TO_IDS[name] for name in BODY_COVERAGE_TO_LABELS[coverage]]
    segmentation = None
    if worn or not spec['free']:
        parser = _parser(p)
        if worn:
            segmentation = parser.predict(garment)
        if not spec['free']:
            # The upstream mask builder appends limb labels in place; keep them out of the garment.
            person = create_clothing_agnostic_image(person, parser.predict(person), labels.copy(), coverage)
    garment = garment_condition(garment, segmentation, labels)
    fit = ResizePad(SIZE, backend='opencv')
    return {
        'ca_images': person,
        'person_poses': person_pose,
        'garment_images': fit(garment),
        'garment_poses': fit(garment_pose, interpolation=cv2.INTER_NEAREST_EXACT),
    }


def _sample(p, conditions):
    import torch
    from fashn_vton import TryOnModel, TryOnPipeline
    from fashn_vton.utils import get_rf_schedule, normalize_uint8_to_neg1_1, tensor_to_pil
    from safetensors.torch import load_file

    device = p['device']
    spec = p['spec']
    with torch.device('meta'):
        model = TryOnModel()
    model.load_state_dict(load_file(p['files']['model']), assign=True)
    model.eval().to(device=device, dtype=torch.bfloat16)
    tensors = {
        key: normalize_uint8_to_neg1_1(torch.from_numpy(channels(value))).to(device=device, dtype=torch.bfloat16)
        for key, value in conditions.items()
    }
    tensors['garment_categories'] = torch.tensor([TryOnPipeline.CATEGORY_TO_LABEL[spec['category']]], device=device)
    rng = torch.Generator(device=device).manual_seed(p['seed'])
    noisy = torch.randn(tensors['ca_images'].shape, device=device, dtype=torch.bfloat16, generator=rng)
    steps = spec['steps']
    schedule = get_rf_schedule(steps)
    for i, (start, end) in enumerate(zip(schedule, schedule[1:]), 1):
        time = noisy.new_full((1,), start)
        prediction = model.forward_for_cfg(noisy, time, **tensors)
        guided = prediction['v_c']
        if i < steps:  # FASHN skips guidance on the last step to avoid color saturation.
            base = prediction['v_u']
            guided = base + 1.5 * (guided - base)
        noisy = noisy + (end - start) * guided
        progress(0.2 + 0.78 * i / steps)
    if not torch.isfinite(noisy).all():
        fail(9)
    return tensor_to_pil(noisy[0].float().clamp_(-1, 1), unnormalize=True)


def run(p):
    with _source(p):
        import torch
        if p['device'] != 'cuda' or not torch.cuda.is_bf16_supported(including_emulation=False):
            fail(8)
        with torch.inference_mode():
            # Release pose and segmentation models before allocating the diffusion model.
            conditions = _conditions(p)
            progress(0.2)
            image = _sample(p, conditions)
    image.save(Path(p['dir']) / 'tryon.png')
    return {'outputs': [picture('tryon.png', *SIZE)]}
