"""One EdgeTAM subject. The four exported graphs leave the temporal bank and the click schedule to the caller."""

import json
import os
import sys
import unicodedata
from collections import defaultdict
from itertools import count
from pathlib import Path

import numpy as np
from PIL import Image, ImageColor, ImageDraw, ImageFilter, ImageFont

from tasks import BILINEAR, StudioProblem, seen

# jax-image-tools/edgetam-video-onnx: 512 spatial tokens and four pointer tokens per frame, all 64-wide.
SIDE, SLOTS, POINTERS = 1024, 7, 16
FEATURES = ["feats0", "feats1", "feats2"]


def sequence(features):
    """NCHW feature map to the sequence-first layout expected by memory attention."""
    return features.reshape(1, 256, -1).transpose(2, 0, 1)


def apply_effect(picture, mask, effect, amount, color="#FFD45A"):
    if effect == "mask":
        return mask
    if effect == "cutout":
        picture.putalpha(mask)
        return picture
    if not amount:
        return picture
    if effect in ("blur", "blurSubject"):
        changed = picture.filter(ImageFilter.GaussianBlur(amount * min(picture.size) / 24))
    else:
        tint = (0, 0, 0) if effect == "spotlight" else ImageColor.getrgb(color)
        changed = picture.point([round(i * (1 - amount) + channel * amount) for channel in tint for i in range(256)])
    if effect in ("blurSubject", "tintSubject"):
        return Image.composite(changed, picture, mask)
    return Image.composite(picture, changed, mask)


def font_files():
    """Installed fonts only. No path or font name is accepted from the project."""
    if os.name == "nt":
        folders = [Path(os.environ["WINDIR"]) / "Fonts"]
        if "LOCALAPPDATA" in os.environ:
            folders.append(Path(os.environ["LOCALAPPDATA"]) / "Microsoft/Windows/Fonts")
    elif sys.platform == "darwin":
        folders = [Path("/System/Library/Fonts"), Path("/Library/Fonts"), Path.home() / "Library/Fonts"]
    else:
        folders = [Path("/usr/share/fonts"), Path("/usr/local/share/fonts"), Path.home() / ".local/share/fonts", Path.home() / ".fonts"]
    preferred = ("msyh", "pingfang", "notosanscjk", "notosanssc", "sourcehansans", "wqy", "notosans-", "arial", "dejavusans")
    files = (path for folder in folders for path in folder.rglob("*") if path.suffix.lower() in (".ttf", ".otf", ".ttc", ".otc"))
    return sorted(files, key=lambda p: (not p.name.lower().startswith(preferred), "regular" not in p.name.lower(), p.name))


def covers(font, letters):
    # FreeType draws .notdef for a missing character. Compare actual ink, not the width of a possible replacement box.
    missing = bytes(font.getmask("\U0010ffff"))
    for letter in letters:
        glyph = font.getmask(letter)
        if not glyph.getbbox() or bytes(glyph) == missing:
            return False
    return True


def caption_font(run, text):
    problem = "没有可完整显示跟随文字的本机字体，请安装对应字体或更换文字"
    letters = sorted(set(text) - {" "}, reverse=True)
    if not letters or any(unicodedata.category(c) in ("Cf", "Cs", "Cn") for c in letters):
        raise StudioProblem(problem)
    if text.isascii():
        default = ImageFont.load_default(size=32)
        if covers(default, letters):
            return default
    for path in font_files():
        for index in count():
            run.go_on()
            try:
                font = ImageFont.truetype(path, 32, index=index)
                if covers(font, letters):
                    return font
            except (OSError, ValueError):
                # Unreadable font, unsupported bitmap size or end of a collection.
                break
            if path.suffix.lower() not in (".ttc", ".otc"):
                break
    raise StudioProblem(problem)


def caption_image(run, text, color, amount, size):
    """Rasterize once, including the outline. Fit the entire line instead of clipping a long caption at the edges."""
    text = unicodedata.normalize("NFC", text.strip())
    font = caption_font(run, text)
    width, height = size
    requested = min(size) * (0.025 + 0.125 * amount)
    fitted = min(requested, 32 * width / max(1, font.getlength(text)))
    if fitted < 4:
        raise StudioProblem("跟随文字过小，请缩短文字、增大字号或使用更大的视频")
    font = font.font_variant(size=round(fitted))
    stroke = max(1, round(fitted / 16))
    x, y, right, bottom = font.getbbox(text, stroke_width=stroke)
    label = Image.new("RGBA", (right - x, bottom - y))
    outline = "white" if sum(ImageColor.getrgb(color)) < 320 else "black"
    ImageDraw.Draw(label).text((-x, -y), text, font=font, fill=color, stroke_width=stroke, stroke_fill=outline)
    label.thumbnail((width, height), Image.Resampling.LANCZOS)
    return label


def place_label(picture, label, x, y):
    left = max(0, min(picture.width - label.width, round(x * picture.width - label.width / 2)))
    top = max(0, min(picture.height - label.height, round(y * picture.height - label.height / 2)))
    picture.paste(label, (left, top), label)


def path_of(centers, count):
    """Interpolate through occlusions, holding the last observed position if the subject never returns."""
    if count < 2:
        raise StudioProblem("视频追踪至少需要两帧画面")
    last = count - 1
    if centers[-1][0] < last:
        centers.append((last, *centers[-1][1:]))
    if len(centers) > 256:
        centers = [centers[round(i * (len(centers) - 1) / 255)] for i in range(256)]
    return [{"x": x, "y": y, "t": frame / last} for frame, x, y in centers]


class Tracker:
    def __init__(self, run, spec):
        self.run = run
        self.effect = spec["effect"]
        self.amount = spec["amount"]
        self.color = spec.get("color", "#FFD45A")
        self.caption = spec.get("caption")
        self.label = None
        points = spec["points"]
        if not points or points[0]["frame"] != 0 or points[0]["positive"] is not True:
            raise StudioProblem("请先在第一帧点选追踪目标")
        self.points = defaultdict(list)
        for point in points:
            self.points[point["frame"]].append(point)
        self.centers = []
        self.frame = 0
        with open(run.files["embeddings"], encoding="utf-8") as file:
            weights = json.load(file)
        self.empty = np.asarray(weights["no_memory_embedding"], np.float32).reshape(1, 256, 1, 1)
        self.temporal = np.asarray(weights["memory_temporal_positional_encoding"], np.float32)
        self.memory = np.empty((SLOTS, 512, 64), np.float32)
        self.pointers = np.empty((POINTERS, 4, 64), np.float32)
        self.pointer_positions = np.zeros((POINTERS * 4, 1, 64), np.float32)
        self.age = np.zeros(SLOTS, dtype=np.intp)
        self.age[0] = SLOTS - 1

    def conditioned(self, features):
        if not self.frame:
            return features + self.empty
        # Never pad an early bank. The seed keeps the oldest temporal embedding, and the previous frame gets row 0.
        count = min(self.frame, SLOTS)
        pointers = self.pointers[: self.frame].reshape(-1, 1, 64)
        inputs = {
            "current_vision_features": sequence(features),
            "current_vision_position_embeddings": self.positions,
            "spatial_memory": self.memory[:count].reshape(-1, 1, 64),
            "spatial_memory_position_embeddings": self.bank_positions[self.age[:count]].reshape(-1, 1, 64),
            "pointer_memory": pointers,
            "pointer_memory_position_embeddings": self.pointer_positions[: len(pointers)],
        }
        (tokens,) = self.run("memory_attention", inputs)
        return tokens.reshape(-1, 256).T.reshape(features.shape)

    def remember(self, features, logits, pointer, prompted):
        inputs = {"vision_features": features, "pred_masks_high_res": logits, "is_mask_from_pts": np.array([prompted])}
        # Slot zero is the seed. The other slots wrap independently at six recent memories and fifteen pointers.
        if self.frame:
            (tokens,) = self.run("memory_encoder", inputs, ["memory_tokens"])
            slot = 1 + (self.frame - 1) % (SLOTS - 1)
            ptr = 1 + (self.frame - 1) % (POINTERS - 1)
            self.age[1:] += 1
            self.age[slot] = 0
        else:
            slot = ptr = 0
            tokens, positions = self.run("memory_encoder", inputs, ["memory_tokens", "memory_pos_enc"])
            self.bank_positions = positions + self.temporal[:, None, :]
        self.memory[slot] = tokens[0]
        self.pointers[ptr] = pointer.reshape(4, 64)

    def __call__(self, picture):
        if self.effect == "caption" and self.label is None:
            self.label = caption_image(self.run, self.caption, self.color, self.amount, picture.size)
        clicks = self.points.get(self.frame, ())
        inputs = {"pixel_values": seen(picture, (SIDE, SIDE))}
        # The encoder's position features are constant; skip the large, unused high-resolution maps altogether.
        if not self.frame:
            low, mid, high, positions = self.run("vision_encoder", inputs, [*FEATURES, "pos2"])
            self.positions = np.ascontiguousarray(sequence(positions))
        else:
            low, mid, high = self.run("vision_encoder", inputs, FEATURES)
        points = [(p["x"] * SIDE, p["y"] * SIDE) for p in clicks]
        labels = [p["positive"] for p in clicks]
        # -1 is the model's no-prompt token. Corrections run on the conditioned features, not a new still-image mask.
        decoder = {
            "feats0": low,
            "feats1": mid,
            "feats2": self.conditioned(high),
            "input_points": np.asarray([[points or [(0, 0)]]], np.float32),
            "input_labels": np.asarray([[labels or [-1]]], np.int32),
        }
        logits, pointer = self.run("mask_decoder", decoder, ["high_res_masks", "object_pointer"])
        self.remember(high, logits, pointer, bool(clicks))
        self.run.go_on()
        inside = np.asarray(Image.fromarray(logits[0, 0]).resize(picture.size, BILINEAR)) > 0
        columns = inside.sum(axis=0)
        area = int(columns.sum())
        if area:
            x = (float(columns @ np.arange(picture.width)) / area + 0.5) / picture.width
            y = (float(inside.sum(axis=1) @ np.arange(picture.height)) / area + 0.5) / picture.height
            self.centers.append((self.frame, x, y))
            if self.label is not None:
                place_label(picture, self.label, x, y)
        elif not self.frame:
            raise StudioProblem("第一帧没有找到追踪目标，请在主体内补充正点")
        self.frame += 1
        mask = Image.fromarray(inside.astype(np.uint8) * 255)
        made = picture if self.label is not None else apply_effect(picture, mask, self.effect, self.amount, self.color)
        return made, mask

    def trajectory(self):
        if max(self.points) >= self.frame:
            raise StudioProblem("修正点超出视频范围，请重新选择帧")
        return path_of(self.centers, self.frame)
