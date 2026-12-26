"""Offline adapter for the official ProPainter v0.1.0 checkpoints. See NOTICE-clean."""

import sys
from argparse import Namespace
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import torch
from torch.nn.modules.utils import consume_prefix_in_state_dict_if_present

from worker import fail, verified


# Only model definitions. Never import the CLI, weight downloaders, demos or training code.
MODULES = (
    'RAFT/__init__.py', 'RAFT/corr.py', 'RAFT/extractor.py', 'RAFT/raft.py', 'RAFT/update.py',
    'RAFT/utils/utils.py', 'model/__init__.py', 'model/misc.py', 'model/propainter.py',
    'model/recurrent_flow_completion.py', 'model/modules/base_module.py', 'model/modules/deformconv.py',
    'model/modules/flow_loss_utils.py', 'model/modules/sparse_transformer.py', 'model/modules/spectral_norm.py',
)


def _definitions(p):
    prefix = 'ProPainter-326782529a63d997cab80ab21439b92ed422b3d3/'
    with TemporaryDirectory(dir=p['dir']) as root:
        with verified(p['files']['source'], p['hashes']['source']) as stream, ZipFile(stream) as archive:
            for name in MODULES:
                target = Path(root, name)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(prefix + name))
        sys.path.insert(0, root)
        try:
            from RAFT import RAFT
            from model.propainter import InpaintGenerator
            from model.recurrent_flow_completion import RecurrentFlowCompleteNet
        finally:
            sys.path.remove(root)
    return RAFT, RecurrentFlowCompleteNet, InpaintGenerator


class Painter:
    def __init__(self, p, work):
        self.device = p['device']
        self.dtype = torch.float32
        if self.device == 'cuda':
            if not torch.cuda.is_available():
                fail(8)
            if work > torch.cuda.memory.mem_get_info()[0]:
                fail(6)
            self.dtype = torch.float16
        raft, flow, painter = _definitions(p)

        def load(key, model, dtype):
            with verified(p['files'][key], p['hashes'][key]) as stream:
                state = torch.load(stream, map_location='cpu', weights_only=True)
            if key == 'raft':
                consume_prefix_in_state_dict_if_present(state, 'module.')
            model.load_state_dict(state, strict=True)
            return model.eval().to(device=self.device, dtype=dtype)

        args = Namespace(small=False, mixed_precision=False, alternate_corr=False)
        self.raft = load('raft', raft(args), torch.float32)
        self.flow = load('flow', flow(), self.dtype)
        self.painter = load('painter', painter(init_weights=False), self.dtype)

    def _propagate(self, images, mask, advance):
        n, _, h, w = images.shape
        # The correlation volume grows quadratically with area. Keep just one pair live in FP32.
        flows = torch.empty((2, 1, n - 1, 2, h, w), dtype=self.dtype, device=self.device)
        for i in range(n - 1):
            a, b = images[i:i + 1], images[i + 1:i + 2]
            flows[0, :, i] = self.raft(a, b, iters=20, test_mode=True)[1]
            flows[1, :, i] = self.raft(b, a, iters=20, test_mode=True)[1]
            advance(.55 * (i + 1) / (n - 1))
        completed, _ = self.flow.forward_bidirect_flow(flows, mask)
        motion = self.flow.combine_flow(flows, completed, mask)
        del flows, completed
        advance(.7)
        visible = images.to(self.dtype).unsqueeze(0) * (1 - mask)
        propagated, remaining = self.painter.img_propagation(visible, motion, mask, 'nearest')
        return visible.addcmul_(propagated, mask), remaining, motion

    @torch.inference_mode()
    def __call__(self, colors, masks, span, advance):
        images = torch.from_numpy(colors).permute(0, 3, 1, 2).to(device=self.device, dtype=torch.float32)
        mask = torch.from_numpy(masks)[None, :, None].to(device=self.device, dtype=self.dtype)
        filled, remaining, motion = self._propagate(images.div_(127.5).sub_(1), mask, advance)
        del images
        # Each small transformer batch sees two adjacent frames on either side and sparse global references.
        n = len(colors)
        refs = range(0, n, max(10, (n + 2) // 3))
        for first in range(span.start, span.stop, 4):
            end = min(first + 4, span.stop)
            if not masks[first:end].any():
                yield from colors[first:end]
                continue
            low, high = max(0, first - 2), min(n, end + 2)
            selected = list(range(low, high)) + [i for i in refs if not low <= i < high]
            local = tuple(direction[:, low:high - 1] for direction in motion)
            prediction = self.painter(filled[:, selected], local, mask[:, selected], remaining[:, selected], high - low)
            rgb = prediction[0, first - low:end - low]
            if not torch.isfinite(rgb).all():
                fail(9)
            output = rgb.add_(1).mul_(127.5).round_().clamp_(0, 255).to(dtype=torch.uint8, device='cpu')
            yield from output.permute(0, 2, 3, 1).numpy()
            advance(.75 + .25 * (end - span.start) / (span.stop - span.start))
