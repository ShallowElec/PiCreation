# BiRefNet, "Bilateral Reference for High-Resolution Dichotomous Image Segmentation" (Zheng et al., CAAI AIR 2024), for
# inference only: the Swin Transformer v1 backbone and the decoder of the released general and lite weights, kept from
# https://huggingface.co/ZhengPeng7/BiRefNet/blob/e2bf8e4460fc8fa32bba5ea4d94b3233d367b0e4/birefnet.py. Vendored so the
# weights load without trust_remote_code; trimmed to the configuration those weights were trained with (multi-scale
# input concatenated, three context levels, ASPPDeformable attention, BasicDecBlk blocks), with the training branches,
# the other backbones and the timm and einops imports left out. Module names stay as upstream's, so its state dicts
# load as they are.
#
# MIT License
#
# Copyright (c) 2024 ZhengPeng
# Swin Transformer: Copyright (c) 2021 Microsoft
#
# Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
# documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
# rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
# persons to whom the Software is furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
# Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
# WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
# COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
# OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

import re

import torch
import torch.nn as nn
import torch.nn.functional as F
from torchvision.ops import deform_conv2d

# The side the weights were trained at; pictures go in at this size and the matte comes back at theirs.
SIZE = 1024


def up(x, size):
    return F.interpolate(x, size=size, mode="bilinear", align_corners=True)


# Swin Transformer v1 (Liu et al., 2021), as BiRefNet's backbone.


class Mlp(nn.Module):
    def __init__(self, dim, hidden):
        super().__init__()
        self.fc1 = nn.Linear(dim, hidden)
        self.act = nn.GELU()
        self.fc2 = nn.Linear(hidden, dim)

    def forward(self, x):
        return self.fc2(self.act(self.fc1(x)))


def window_partition(x, size):
    b, h, w, c = x.shape
    x = x.view(b, h // size, size, w // size, size, c)
    return x.permute(0, 1, 3, 2, 4, 5).contiguous().view(-1, size, size, c)


def window_reverse(windows, size, h, w):
    b = int(windows.shape[0] / (h * w / size / size))
    x = windows.view(b, h // size, w // size, size, size, -1)
    return x.permute(0, 1, 3, 2, 4, 5).contiguous().view(b, h, w, -1)


class WindowAttention(nn.Module):
    def __init__(self, dim, window, heads):
        super().__init__()
        self.window = window
        self.heads = heads
        self.scale = (dim // heads) ** -0.5
        self.relative_position_bias_table = nn.Parameter(torch.zeros((2 * window - 1) ** 2, heads))
        coords = torch.flatten(torch.stack(torch.meshgrid([torch.arange(window), torch.arange(window)], indexing="ij")), 1)
        relative = (coords[:, :, None] - coords[:, None, :]).permute(1, 2, 0).contiguous()
        relative[:, :, 0] += window - 1
        relative[:, :, 1] += window - 1
        relative[:, :, 0] *= 2 * window - 1
        self.register_buffer("relative_position_index", relative.sum(-1))
        self.qkv = nn.Linear(dim, dim * 3)
        self.proj = nn.Linear(dim, dim)

    def forward(self, x, mask):
        b, n, c = x.shape
        q, k, v = self.qkv(x).reshape(b, n, 3, self.heads, c // self.heads).permute(2, 0, 3, 1, 4)
        attn = (q * self.scale) @ k.transpose(-2, -1)
        bias = self.relative_position_bias_table[self.relative_position_index.view(-1)].view(n, n, -1)
        attn = attn + bias.permute(2, 0, 1).contiguous().unsqueeze(0)
        if mask is not None:
            windows = mask.shape[0]
            attn = attn.view(b // windows, windows, self.heads, n, n) + mask.unsqueeze(1).unsqueeze(0)
            attn = attn.view(-1, self.heads, n, n)
        return self.proj((attn.softmax(-1) @ v).transpose(1, 2).reshape(b, n, c))


class SwinTransformerBlock(nn.Module):
    def __init__(self, dim, heads, window, shift):
        super().__init__()
        self.window = window
        self.shift = shift
        self.norm1 = nn.LayerNorm(dim)
        self.attn = WindowAttention(dim, window, heads)
        self.norm2 = nn.LayerNorm(dim)
        self.mlp = Mlp(dim, dim * 4)

    def forward(self, x, h, w, mask):
        b, _, c = x.shape
        shortcut = x
        x = self.norm1(x).view(b, h, w, c)
        pad_r = (self.window - w % self.window) % self.window
        pad_b = (self.window - h % self.window) % self.window
        x = F.pad(x, (0, 0, 0, pad_r, 0, pad_b))
        _, hp, wp, _ = x.shape
        if self.shift:
            x = torch.roll(x, shifts=(-self.shift, -self.shift), dims=(1, 2))
        windows = window_partition(x, self.window).view(-1, self.window * self.window, c)
        windows = self.attn(windows, mask if self.shift else None).view(-1, self.window, self.window, c)
        x = window_reverse(windows, self.window, hp, wp)
        if self.shift:
            x = torch.roll(x, shifts=(self.shift, self.shift), dims=(1, 2))
        x = x[:, :h, :w, :].contiguous().view(b, h * w, c)
        x = shortcut + x
        return x + self.mlp(self.norm2(x))


class PatchMerging(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.reduction = nn.Linear(4 * dim, 2 * dim, bias=False)
        self.norm = nn.LayerNorm(4 * dim)

    def forward(self, x, h, w):
        b, _, c = x.shape
        x = F.pad(x.view(b, h, w, c), (0, 0, 0, w % 2, 0, h % 2))
        x = torch.cat([x[:, 0::2, 0::2], x[:, 1::2, 0::2], x[:, 0::2, 1::2], x[:, 1::2, 1::2]], -1).view(b, -1, 4 * c)
        return self.reduction(self.norm(x))


class BasicLayer(nn.Module):
    def __init__(self, dim, depth, heads, window, downsample):
        super().__init__()
        self.window = window
        self.shift = window // 2
        self.blocks = nn.ModuleList(SwinTransformerBlock(dim, heads, window, 0 if i % 2 == 0 else self.shift) for i in range(depth))
        self.downsample = PatchMerging(dim) if downsample else None

    def forward(self, x, h, w):
        # The mask that keeps shifted windows from attending across the picture's wrapped-around edges.
        hp = -(-h // self.window) * self.window
        wp = -(-w // self.window) * self.window
        region = torch.zeros((1, hp, wp, 1), device=x.device)
        count = 0
        for rows in (slice(0, -self.window), slice(-self.window, -self.shift), slice(-self.shift, None)):
            for cols in (slice(0, -self.window), slice(-self.window, -self.shift), slice(-self.shift, None)):
                region[:, rows, cols, :] = count
                count += 1
        windows = window_partition(region, self.window).view(-1, self.window * self.window)
        mask = windows.unsqueeze(1) - windows.unsqueeze(2)
        mask = mask.masked_fill(mask != 0, -100.0).masked_fill(mask == 0, 0.0).to(x.dtype)
        for block in self.blocks:
            x = block(x, h, w, mask)
        if self.downsample is None:
            return x, h, w, x, h, w
        return x, h, w, self.downsample(x, h, w), (h + 1) // 2, (w + 1) // 2


class PatchEmbed(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.proj = nn.Conv2d(3, dim, kernel_size=4, stride=4)
        self.norm = nn.LayerNorm(dim)

    def forward(self, x):
        _, _, h, w = x.shape
        x = F.pad(x, (0, (4 - w % 4) % 4, 0, (4 - h % 4) % 4))
        x = self.proj(x)
        b, c, h, w = x.shape
        return self.norm(x.flatten(2).transpose(1, 2)).transpose(1, 2).view(b, c, h, w)


class SwinTransformer(nn.Module):
    def __init__(self, dim, depths, heads, window):
        super().__init__()
        self.patch_embed = PatchEmbed(dim)
        self.features = [dim * 2**i for i in range(len(depths))]
        self.layers = nn.ModuleList(
            BasicLayer(dim * 2**i, depth, heads[i], window, i < len(depths) - 1) for i, depth in enumerate(depths)
        )
        for i, features in enumerate(self.features):
            self.add_module(f"norm{i}", nn.LayerNorm(features))

    def forward(self, x):
        x = self.patch_embed(x)
        h, w = x.shape[2:]
        x = x.flatten(2).transpose(1, 2)
        outs = []
        for i, layer in enumerate(self.layers):
            out, oh, ow, x, h, w = layer(x, h, w)
            out = getattr(self, f"norm{i}")(out)
            outs.append(out.view(-1, oh, ow, self.features[i]).permute(0, 3, 1, 2).contiguous())
        return outs


# BiRefNet's decoder.


class DeformableConv2d(nn.Module):
    def __init__(self, cin, cout, kernel, padding):
        super().__init__()
        self.padding = padding
        self.offset_conv = nn.Conv2d(cin, 2 * kernel * kernel, kernel, padding=padding)
        self.modulator_conv = nn.Conv2d(cin, kernel * kernel, kernel, padding=padding)
        self.regular_conv = nn.Conv2d(cin, cout, kernel, padding=padding, bias=False)

    def forward(self, x):
        offset = self.offset_conv(x)
        modulator = 2.0 * torch.sigmoid(self.modulator_conv(x))
        return deform_conv2d(x, offset, self.regular_conv.weight, self.regular_conv.bias, padding=self.padding, mask=modulator)


class _ASPPModuleDeformable(nn.Module):
    def __init__(self, cin, cout, kernel, padding):
        super().__init__()
        self.atrous_conv = DeformableConv2d(cin, cout, kernel, padding)
        self.bn = nn.BatchNorm2d(cout)
        self.relu = nn.ReLU(inplace=True)

    def forward(self, x):
        return self.relu(self.bn(self.atrous_conv(x)))


class ASPPDeformable(nn.Module):
    def __init__(self, channels, inner=256, kernels=(1, 3, 7)):
        super().__init__()
        self.aspp1 = _ASPPModuleDeformable(channels, inner, 1, 0)
        self.aspp_deforms = nn.ModuleList(_ASPPModuleDeformable(channels, inner, k, k // 2) for k in kernels)
        self.global_avg_pool = nn.Sequential(
            nn.AdaptiveAvgPool2d((1, 1)), nn.Conv2d(channels, inner, 1, bias=False), nn.BatchNorm2d(inner), nn.ReLU(inplace=True)
        )
        self.conv1 = nn.Conv2d(inner * (2 + len(kernels)), channels, 1, bias=False)
        self.bn1 = nn.BatchNorm2d(channels)
        self.relu = nn.ReLU(inplace=True)

    def forward(self, x):
        first = self.aspp1(x)
        pooled = up(self.global_avg_pool(x), first.shape[2:])
        x = torch.cat((first, *[aspp(x) for aspp in self.aspp_deforms], pooled), dim=1)
        return self.relu(self.bn1(self.conv1(x)))


class BasicDecBlk(nn.Module):
    def __init__(self, cin, cout, inner=64):
        super().__init__()
        self.conv_in = nn.Conv2d(cin, inner, 3, 1, padding=1)
        self.bn_in = nn.BatchNorm2d(inner)
        self.relu_in = nn.ReLU(inplace=True)
        self.dec_att = ASPPDeformable(inner)
        self.conv_out = nn.Conv2d(inner, cout, 3, 1, padding=1)
        self.bn_out = nn.BatchNorm2d(cout)

    def forward(self, x):
        return self.bn_out(self.conv_out(self.dec_att(self.relu_in(self.bn_in(self.conv_in(x))))))


class BasicLatBlk(nn.Module):
    def __init__(self, cin, cout):
        super().__init__()
        self.conv = nn.Conv2d(cin, cout, 1, 1, 0)

    def forward(self, x):
        return self.conv(x)


class SimpleConvs(nn.Module):
    def __init__(self, cin, cout, inner=64):
        super().__init__()
        self.conv1 = nn.Conv2d(cin, inner, 3, 1, 1)
        self.conv_out = nn.Conv2d(inner, cout, 3, 1, 1)

    def forward(self, x):
        return self.conv_out(self.conv1(x))


def patches(image, ref):
    """The picture cut into a grid of tiles the size of `ref`, the tiles stacked as channels."""
    b, c, h, w = image.shape
    rows, cols = h // ref.shape[-2], w // ref.shape[-1]
    x = image.view(b, c, rows, h // rows, cols, w // cols).permute(0, 1, 2, 4, 3, 5)
    return x.reshape(b, c * rows * cols, h // rows, w // cols)


def gradient_gate(convs, attn, x):
    return x * attn(convs(x)).sigmoid()


class Decoder(nn.Module):
    def __init__(self, ch):
        super().__init__()
        self.ipt_blk5 = SimpleConvs(2**10 * 3, ch[0] // 8)
        self.ipt_blk4 = SimpleConvs(2**8 * 3, ch[0] // 8)
        self.ipt_blk3 = SimpleConvs(2**6 * 3, ch[1] // 8)
        self.ipt_blk2 = SimpleConvs(2**4 * 3, ch[2] // 8)
        self.ipt_blk1 = SimpleConvs(2**0 * 3, ch[3] // 8)
        self.decoder_block4 = BasicDecBlk(ch[0] + ch[0] // 8, ch[1])
        self.decoder_block3 = BasicDecBlk(ch[1] + ch[0] // 8, ch[2])
        self.decoder_block2 = BasicDecBlk(ch[2] + ch[1] // 8, ch[3])
        self.decoder_block1 = BasicDecBlk(ch[3] + ch[2] // 8, ch[3] // 2)
        self.conv_out1 = nn.Sequential(nn.Conv2d(ch[3] // 2 + ch[3] // 8, 1, 1, 1, 0))
        self.lateral_block4 = BasicLatBlk(ch[1], ch[1])
        self.lateral_block3 = BasicLatBlk(ch[2], ch[2])
        self.lateral_block2 = BasicLatBlk(ch[3], ch[3])
        for level, c in ((4, ch[1]), (3, ch[2]), (2, ch[3])):
            self.add_module(f"gdt_convs_{level}", nn.Sequential(nn.Conv2d(c, 16, 3, 1, 1), nn.BatchNorm2d(16), nn.ReLU(inplace=True)))
            self.add_module(f"gdt_convs_attn_{level}", nn.Sequential(nn.Conv2d(16, 1, 1, 1, 0)))

    def forward(self, x, x1, x2, x3, x4):
        def with_input(p, block):
            return torch.cat((p, block(up(patches(x, p), p.shape[2:]))), 1)

        p4 = gradient_gate(self.gdt_convs_4, self.gdt_convs_attn_4, self.decoder_block4(with_input(x4, self.ipt_blk5)))
        p3 = up(p4, x3.shape[2:]) + self.lateral_block4(x3)
        p3 = gradient_gate(self.gdt_convs_3, self.gdt_convs_attn_3, self.decoder_block3(with_input(p3, self.ipt_blk4)))
        p2 = up(p3, x2.shape[2:]) + self.lateral_block3(x2)
        p2 = gradient_gate(self.gdt_convs_2, self.gdt_convs_attn_2, self.decoder_block2(with_input(p2, self.ipt_blk3)))
        p1 = up(p2, x1.shape[2:]) + self.lateral_block2(x1)
        p1 = up(self.decoder_block1(with_input(p1, self.ipt_blk2)), x.shape[2:])
        return self.conv_out1(with_input(p1, self.ipt_blk1))


class BiRefNet(nn.Module):
    def __init__(self, dim, depths, heads, window):
        super().__init__()
        self.bb = SwinTransformer(dim, depths, heads, window)
        # The backbone's features at the picture's size and at half of it, side by side.
        ch = [f * 2 for f in self.bb.features[::-1]]
        self.squeeze_module = nn.Sequential(BasicDecBlk(ch[0] + ch[1] + ch[2] + ch[3], ch[0]))
        self.decoder = Decoder(ch)

    def forward(self, x):
        """The matte's logits for `x`, a batch of pictures normalised as ImageNet's, at the pictures' size."""
        full = self.bb(x)
        half = self.bb(F.interpolate(x, size=(x.shape[2] // 2, x.shape[3] // 2), mode="bilinear", align_corners=True))
        x1, x2, x3, x4 = (torch.cat([f, up(h, f.shape[2:])], dim=1) for f, h in zip(full, half))
        x4 = torch.cat((up(x1, x4.shape[2:]), up(x2, x4.shape[2:]), up(x3, x4.shape[2:]), x4), dim=1)
        return self.decoder(x, x1, x2, x3, self.squeeze_module(x4))


def from_state_dict(state):
    """
    The model the weights in `state` are for, with them loaded: the backbone's width, depth, heads and window are read
    from the weights' shapes, so the general (Swin-L) and the lite (Swin-T) weights load alike.
    """
    dim = state["bb.patch_embed.proj.weight"].shape[0]
    depths, heads = [], []
    for layer in range(4):
        blocks = {int(m.group(1)) for k in state if (m := re.match(rf"bb\.layers\.{layer}\.blocks\.(\d+)\.", k))}
        depths.append(len(blocks))
        heads.append(state[f"bb.layers.{layer}.blocks.0.attn.relative_position_bias_table"].shape[1])
    window = (round(state["bb.layers.0.blocks.0.attn.relative_position_bias_table"].shape[0] ** 0.5) + 1) // 2
    model = BiRefNet(dim, depths, heads, window)
    # The weights also hold the heads that only supervise training (conv_ms_spvn, gdt_convs_pred); nothing may be missing.
    missing, _ = model.load_state_dict(state, strict=False)
    if missing:
        raise ValueError(f"not BiRefNet weights: {len(missing)} tensors missing, such as {missing[0]}")
    return model.eval()
