"""semchan/NLUT, checkpoint 336999. See ../../NOTICE-grade for attribution and adaptations."""

from collections import OrderedDict

import numpy as np
import torch
from PIL import Image
from torch import nn
from torch.nn import functional as F

from worker import fail, progress, verified


def _vgg_stage(channels, repeats):
    layers = []
    for _ in range(repeats):
        layers.extend((nn.ReflectionPad2d(1), nn.Conv2d(channels, channels, 3), nn.ReLU()))
    layers.extend((nn.MaxPool2d(2, ceil_mode=True), nn.ReflectionPad2d(1), nn.Conv2d(channels, channels * 2, 3), nn.ReLU()))
    return nn.Sequential(*layers)


def _moments(x, correction=0):
    var, mean = torch.var_mean(x, dim=(-2, -1), correction=correction, keepdim=True)
    return mean, (var + 1e-5).sqrt()


def _conv(channels, out):
    return nn.Sequential(OrderedDict(
        conv2d=nn.Conv2d(channels, out, 3, padding=1, padding_mode='reflect'),
        bn=nn.BatchNorm2d(out),
        activation=nn.Tanh(),
    ))


class _Splat(nn.Module):
    def __init__(self, channels):
        super().__init__()
        self.conv1 = _conv(channels, channels)
        self.conv2 = _conv(channels, 256)

    def forward(self, pair):
        fused = self.conv2(self.conv1(pair) + pair)
        mean, std = _moments(fused, correction=1)
        # AdaIN is affine per channel; pool before scaling to save a full resolution feature map.
        content = F.adaptive_avg_pool2d(fused[:1], 3)
        return (content - mean[:1]) / std[:1] * std[1:] + mean[1:]


class _NLUT(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = nn.Sequential(OrderedDict(
            enc_1=nn.Sequential(nn.Conv2d(3, 3, 1), nn.ReflectionPad2d(1), nn.Conv2d(3, 64, 3), nn.ReLU()),
            enc_2=_vgg_stage(64, 1), enc_3=_vgg_stage(128, 1), enc_4=_vgg_stage(256, 3),
        ))
        self.SB2, self.SB3, self.SB4, self.SB5 = (_Splat(c) for c in (64, 128, 256, 512))
        self.classifier = nn.Sequential(
            nn.Conv2d(1024, 512, 3, 2), nn.BatchNorm2d(512), nn.Tanh(),
            nn.Conv2d(512, 1024, 1), nn.BatchNorm2d(1024), nn.Tanh(),
            nn.Conv2d(1024, 512, 1), nn.BatchNorm2d(512), nn.Tanh(),
            nn.Conv2d(512, 2048, 1), nn.BatchNorm2d(2048),
        )
        self.CLUTs = nn.ParameterDict({
            's_Layers': torch.empty(33, 32), 'w_Layers': torch.empty(32, 33 * 33),
            'LUTs': torch.empty(32 * 2048 * 3, 32),
        })

    def features(self, x):
        for block in self.encoder:
            x = block(x)
            yield x

    @torch.no_grad()
    def condition(self, pair):
        mean = pair.new_tensor([0.485, 0.456, 0.406])[:, None, None]
        std = pair.new_tensor([0.229, 0.224, 0.225])[:, None, None]
        features = self.features((pair - mean) / std)
        blocks = (self.SB2, self.SB3, self.SB4, self.SB5)
        return torch.cat([block(x) for block, x in zip(blocks, features)], dim=1)

    def forward(self, condition):
        weights = self.classifier(condition).flatten(1)
        # Mix in the 32 x 32 compressed space. Expanding all 2048 bases first costs ~842 MiB.
        core = weights @ self.CLUTs['LUTs'].view(32, 2048, 3 * 32)
        spatial = self.CLUTs['s_Layers'] @ core.view(32, 3 * 32)
        tables = spatial.view(33, 3, 32) @ self.CLUTs['w_Layers']
        r, g, b = tables.view(33, 3, 33, 33).unbind(1)
        return torch.stack((r.permute(1, 2, 0), g.permute(1, 0, 2), b))


def _load(p):
    with verified(p['files']['nlut'], p['hashes']['nlut']) as stream:
        state = torch.load(stream, map_location='cpu', weights_only=True)['state_dict']
    # The release also contains an unused RGB branch and blur kernel from training.
    with torch.device('meta'):
        model = _NLUT()
    model.load_state_dict({k: v for k, v in state.items() if not k.startswith(('SB1.', 'blurer.'))}, assign=True)
    # One pair cannot estimate classifier BN statistics. Keep the checkpoint's running moments.
    model.encoder.requires_grad_(False)
    return model.eval().to(p['device'])


def _regularization(residual):
    # NLUT smoothness and monotonicity on the combined table rather than all 2048 bases.
    cost = 0
    for axis in (1, 2, 3):
        delta = residual.diff(dim=axis)
        cost = cost + delta.square().mean() + (-delta).relu().square().mean()
    return cost


def fit(p, source, reference):
    torch.set_num_threads(min(4, torch.get_num_threads()))
    model = _load(p)
    progress(0.05)
    pixels = np.stack([np.asarray(im.resize((256, 256), Image.Resampling.BILINEAR).convert('RGB'))
                       for im in (source, reference)])
    pair = torch.from_numpy(pixels).permute(0, 3, 1, 2).to(p['device'], torch.float32).div_(255)
    condition = model.condition(pair)
    # The frozen encoder's loss path expects unnormalized RGB; only the predictor uses ImageNet normalization.
    samples = F.avg_pool2d(pair, 2)
    targets = list(model.features(samples))
    content = targets[-1][:1]
    style = [_moments(x[1:]) for x in targets]
    del targets
    grid = (samples[:1].permute(0, 2, 3, 1) * 2 - 1).unsqueeze(1)
    params = [*model.classifier.parameters(), *model.CLUTs.parameters()]
    optimizer = torch.optim.Adam(params, lr=1e-4)
    best_loss, best = float('inf'), None
    steps = 40
    for step in range(steps + 1):
        optimizer.zero_grad(set_to_none=True)
        residual = model(condition)
        # 5-D grid_sample interpolates trilinearly, with R, G, B addressing X, Y, Z.
        image = samples[:1] + F.grid_sample(residual[None], grid, align_corners=True).squeeze(2)
        generated = list(model.features(image))
        loss = F.mse_loss(generated[-1], content) + 250 * _regularization(residual)
        for layer, target in zip(generated, style):
            loss = loss + sum(F.mse_loss(a, b) for a, b in zip(_moments(layer), target))
        score = loss.item()
        if not np.isfinite(score):
            fail(9)
        if score < best_loss:
            best_loss, best = score, residual.detach()
        if step == steps:
            break
        loss.backward()
        nn.utils.clip_grad_norm_(params, 0.2)
        optimizer.step()
        progress(0.1 + 0.65 * (step + 1) / steps)
    return best.cpu().numpy()
