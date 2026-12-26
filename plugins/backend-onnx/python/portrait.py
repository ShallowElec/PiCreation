"""LivePortrait on a user-selected face. Each Portrait holds one photo and one driving clip's reference pose."""

from math import ceil, floor

import numpy
from PIL import Image

# LivePortrait's 66 head-pose bins, in degrees.
ANGLES = numpy.arange(66, dtype=numpy.float32) * 3 - 97.5


def _rotation(angles):
    """Pitch, yaw and roll, applied to row vectors in that order."""
    radians = numpy.deg2rad(angles)
    cx, cy, cz = numpy.cos(radians)
    sx, sy, sz = numpy.sin(radians)
    return numpy.array(
        [
            [cy * cz, cy * sz, -sy],
            [sx * sy * cz - cx * sz, sx * sy * sz + cx * cz, sx * cy],
            [cx * sy * cz + sx * sz, cx * sy * sz - sx * cz, cx * cy],
        ],
        numpy.float32,
    )


class _Pose:
    def __init__(self, run, image):
        pitch, yaw, roll, offset, expression, scale, keypoints = run("motion_extractor", {"img": image})
        scores = numpy.concatenate((pitch, yaw, roll))
        weights = numpy.exp(scores - scores.max(axis=1, keepdims=True))
        self.angles = (weights @ ANGLES) / weights.sum(axis=1)
        self.rotation = _rotation(self.angles)
        self.keypoints = keypoints.reshape(1, 21, 3)
        self.expression = expression.reshape(1, 21, 3)
        self.offset = offset
        self.offset[0, 2] = 0  # The learned translation is in the image plane only.
        self.scale = scale[0, 0]

    def adjust(self, spec):
        angles = spec["pitch"], spec["yaw"], spec["roll"]
        if any(angles):
            self.rotation = _rotation(self.angles + numpy.asarray(angles, numpy.float32))
        # LivePortrait's expression directions and ranges (KlingAIResearch/LivePortrait, gradio_pipeline.py and app.py).
        if horizontal := spec.get("gazeX", 0):
            near, far = 0.021 * horizontal, 0.03 * horizontal
            self.expression[0, [11, 15], 0] += (near, far) if horizontal > 0 else (far, near)
        if vertical := spec.get("gazeY", 0):
            # The editor's Y points down; the model's slider points up. The lids follow the pupils partway.
            down = vertical * (63 if vertical > 0 else 30)
            self.expression[0, [11, 15], 1] += down * 0.0005
            self.expression[0, [13, 16], 1] += down * 0.00015
        if smile := spec["smile"]:
            smile *= 1.3 if smile > 0 else 0.3
            self.expression[0, [20, 14, 17, 13, 16, 3, 7], 1] += smile * numpy.array(
                [-0.01, -0.02, 0.0065, -0.00275, -0.00275, -0.0035, -0.0035], numpy.float32
            )
            self.expression[0, 17, 2] += smile * 0.003

    def points(self):
        return self.scale * (self.keypoints @ self.rotation + self.expression) + self.offset

    def driven(self, first, current):
        """Transfer only changes since frame zero, never the driver's face shape or starting angle."""
        rotation = (current.rotation @ first.rotation.T) @ self.rotation
        scale = self.scale * (current.scale / first.scale)
        expression = self.expression + (current.expression - first.expression)
        return scale * (self.keypoints @ rotation + expression) + self.offset + (current.offset - first.offset)


def _bounds(image, face):
    left, top, right, bottom = face
    return floor(left * image.width), floor(top * image.height), ceil(right * image.width), ceil(bottom * image.height)


def _square(bounds, scale=2):
    """The box marks the face, not the whole model input. Leave room above it for the forehead and hair."""
    left, top, right, bottom = bounds
    side = max(right - left, bottom - top) * scale
    x = (left + right - side) / 2
    y = (top + bottom) / 2 - 0.6 * side
    return x, y, x + side, y + side


def _crop(image, square, size=256):
    # Sample directly into model space, even where a large square extends beyond the photo.
    small = image.transform((size, size), Image.Transform.EXTENT, square, Image.Resampling.BILINEAR)
    pixels = numpy.asarray(small).transpose(2, 0, 1).astype(numpy.float32, order="C")
    pixels /= 255
    return pixels[None]


def _retarget(run, source, bounds, points, eyes, mouth):
    """Use LivePortrait's 203 landmarks for the initial opening ratios, not an InsightFace detector."""
    (coordinates,) = run("landmark", {"input": _crop(source, _square(bounds, 1.5), 224)}, ["856"])
    landmarks = coordinates.reshape(203, 2)

    def ratio(top, bottom, left, right):
        return numpy.linalg.norm(landmarks[top] - landmarks[bottom]) / (
            numpy.linalg.norm(landmarks[left] - landmarks[right]) + 1e-6
        )

    def change(part, amount, *ratios):
        # Negative towards closed, positive towards the model's maximum opening, relative to this photo.
        start = sum(ratios) / len(ratios)
        target = start + amount * (0.8 - start if amount > 0 else start)
        features = numpy.concatenate((points.reshape(-1), numpy.array([*ratios, target], numpy.float32)))
        (delta,) = run(part, {"input": features[None]})
        return delta.reshape(points.shape)

    offsets = numpy.zeros_like(points)
    if eyes:
        offsets += change("stitching_eye", eyes, ratio(6, 18, 0, 12), ratio(30, 42, 24, 36))
    if mouth:
        offsets += change("stitching_lip", mouth, ratio(90, 102, 48, 66))
    return offsets


class Portrait:
    """Render a still with portrait(None), or pass successive RGB driving frames to the same instance."""

    def __init__(self, run, source, spec):
        self.run = run
        self.source = source
        self.spec = spec
        self.first = self.fixed = None
        bounds = _bounds(source, spec["face"])
        left, top, right, bottom = bounds
        square = _square(bounds)
        image = _crop(source, square)
        (self.appearance,) = run("appearance_feature_extractor", {"img": image})
        self.pose = _Pose(run, image)
        self.original = self.pose.points()
        self.pose.adjust(spec)
        self.edited = self.pose.points()
        self.retarget = 0
        if spec["eyes"] or spec["mouth"]:
            self.retarget = _retarget(run, source, bounds, self.original, spec["eyes"], spec["mouth"])

        # Undo the context crop inside the 512px generated image. Feather only inside the selected rectangle.
        x, y, end, _ = square
        self.region = tuple((pixel - origin) * 512 / (end - x) for pixel, origin in zip(bounds, (x, y, x, y)))
        self.corner = left, top
        axis = numpy.linspace(-1, 1, 256, dtype=numpy.float32) ** 2
        alpha = numpy.clip((1 - axis - axis[:, None]) * 4, 0, 1)
        self.mask = Image.fromarray((alpha * 255).astype(numpy.uint8)).resize(
            (right - left, bottom - top), Image.Resampling.BILINEAR
        )

    def __call__(self, driver):
        self.run.go_on()
        if self.fixed is not None:
            return self.fixed
        target = self.edited + self.retarget
        motion = self.spec["motion"]
        if driver is not None and motion:
            image = _crop(driver, _square(_bounds(driver, self.spec["driverFace"])))
            current = _Pose(self.run, image)
            if self.first is None:
                self.first = current
            else:
                target += motion * (self.pose.driven(self.first, current) - self.edited)

        features = numpy.concatenate((self.original, target), axis=1).reshape(1, 126)
        (stitch,) = self.run("stitching", {"input": features})
        target += stitch[:, :63].reshape(target.shape)
        target[..., :2] += stitch[:, 63:]
        (generated,) = self.run(
            "warping_spade", {"feature_3d": self.appearance, "kp_source": self.original, "kp_driving": target}
        )
        self.run.go_on()
        generated *= 255
        numpy.clip(generated, 0, 255, out=generated)
        generated.round(out=generated)
        face = Image.fromarray(generated[0].transpose(1, 2, 0).astype(numpy.uint8, order="C"))
        result = self.source.copy()
        result.paste(face.resize(self.mask.size, Image.Resampling.BICUBIC, self.region), self.corner, self.mask)
        if driver is not None and not motion:
            self.fixed = result
        return result
