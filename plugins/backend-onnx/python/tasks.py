"""
What the server does to a picture, a function per task in the table `TASKS` at the end: a new model gets a function here
and a row in host/models.ts.

A function is given the request's `Run`, which runs the files of the task's model, and its params: `media`, the local
inputs, `output`, the file to write, and what else the app asks of the task. It answers with a PNG's size or a video's
metadata, including the subject's path for a tracking job.
"""

import hashlib
import os
from collections import OrderedDict

import hole
import numpy
import onnxruntime
from PIL import Image, ImageOps

BILINEAR = Image.Resampling.BILINEAR

# Half of the processor's, so the rest of the computer stays quick; more than eight gain these models little.
THREADS = max(2, min(8, (os.cpu_count() or 4) // 2))


class BadModel(Exception):
    """A file of the model does not load."""


class Cancelled(Exception):
    pass


class StudioProblem(Exception):
    """A remedy for the user, without paths or model diagnostics."""


def short_of_memory(error):
    """Whether `error` is of an allocation that failed, which ONNX Runtime passes on as text."""
    return isinstance(error, MemoryError) or any(text in str(error) for text in ("bad_alloc", "bad allocation", "Unable to allocate"))


class Loaded:
    """The model in memory: its files by part, as the request names them, and the sessions of those used so far."""

    files = None
    sessions = {}


def options():
    chosen = onnxruntime.SessionOptions()
    chosen.intra_op_num_threads = THREADS
    # Without an arena the memory of a run, gigabytes for a cut-out, goes back to the system when the run ends rather
    # than when the server does, minutes later.
    chosen.enable_cpu_mem_arena = False
    return chosen


class Run:
    """One request's hold on its model, whose files are `files`, by part; `cancel` ends what it runs."""

    def __init__(self, files):
        self.files = files
        self.cancelled = False
        self.options = onnxruntime.RunOptions()
        self.children = set()

    def cancel(self):
        self.cancelled = True
        self.options.terminate = True
        # A pipe can block while the server is between inference calls.
        for child in tuple(self.children):
            child.kill()

    def __call__(self, part, inputs, outputs=None):
        """What `part` of the model makes of `inputs`, by name: all its outputs in order, or those named."""
        try:
            session = self.session(part)
            self.go_on()
            return session.run(outputs, inputs, self.options)
        except Exception:
            if self.cancelled:
                raise Cancelled() from None
            raise

    def go_on(self):
        """Ends the work on the picture where the task was called off: nothing else hears that while a model does not run."""
        if self.cancelled:
            raise Cancelled()

    def session(self, part):
        if Loaded.files != self.files:
            # One model at a time: the last one's memory is let go before the next one's is taken.
            Loaded.sessions = {}
            Loaded.files = self.files
        if part not in Loaded.sessions:
            path = self.files[part]
            try:
                Loaded.sessions[part] = onnxruntime.InferenceSession(path, options(), providers=["CPUExecutionProvider"])
            except Exception as error:
                if short_of_memory(error):
                    raise
                raise BadModel(os.path.basename(path)) from error
        return Loaded.sessions[part]


def read(path):
    """The picture as the app shows it: turned as its EXIF says, and white where it lets the ground through."""
    picture = ImageOps.exif_transpose(Image.open(path))
    if picture.has_transparency_data:
        ground = Image.new("RGBA", picture.size, "white")
        ground.alpha_composite(picture.convert("RGBA"))
        picture = ground
    return picture.convert("RGB")


def write(pixels, path):
    """Quickly rather than small: the app reads the file once and deletes it."""
    picture = Image.fromarray(pixels)
    picture.save(path, "PNG", compress_level=1)
    return picture.size


def seen(picture, size, resample=BILINEAR):
    """`picture` at `size` as a model trained on ImageNet's pictures sees it: 1 × 3 × height × width, normalised."""
    pixels = numpy.asarray(picture.resize(size, resample), numpy.float32) / 255
    mean = numpy.array([0.485, 0.456, 0.406], numpy.float32)
    deviation = numpy.array([0.229, 0.224, 0.225], numpy.float32)
    return ((pixels - mean) / deviation).transpose(2, 0, 1)[None]


# SAM 2.1 sees a picture at this size, whatever its shape, and takes its points in it.
SAM_SIDE = 1024
# What it made of the last pictures it looked at, with their sizes, by model and content: looking takes seconds, and each
# click on the picture then a tenth of one. 16 MB a picture; the server ends, and forgets them, soon after the last use.
KEPT = 8
looked = OrderedDict()


def look(run, path):
    """The picture's size and SAM's reading of it, made now unless it is one of the last."""
    with open(path, "rb") as file:
        key = (run.files["encoder"], hashlib.file_digest(file, "sha256").hexdigest())
    if key not in looked:
        picture = read(path)
        looked[key] = picture.size, run("encoder", {"pixel_values": seen(picture, (SAM_SIDE, SAM_SIDE))})
        if len(looked) > KEPT:
            looked.popitem(last=False)
    looked.move_to_end(key)
    return looked[key]


def thing(guesses, masks):
    """
    The mask of the thing clicked, of the three SAM offers for one click: often a part of it, more of it and all of it. A
    person who clicks on a thing means the thing, but SAM may well score its part the best. So this is the largest scored
    nearly as well as that, or with a firm outline, which hardly moves with the score it is cut at, whatever SAM scored it.
    Of 80 clicks in 23 pictures it is what was meant in 65, the best scored in 51.
    """
    inside = (masks > 0).sum((1, 2))
    firm = (masks > 1).sum((1, 2)) >= 0.9 * (masks > -1).sum((1, 2))
    # Nearly the whole picture is no thing in it.
    fair = (firm | (guesses >= guesses.max() - 0.3)) & (inside <= 0.9 * masks[0].size)
    return masks[numpy.where(fair, inside, guesses - guesses.max() - 1).argmax()]


def tidied(mask, clicks):
    """
    `mask`, SAM's scores in its own cells, with its specks taken out and its small holes filled, but for one that a click
    asked for: `clicks` has the cell (column, row) of each, and whether it includes.
    """
    least = max(8, (mask > 0).sum() // 1000)
    # Framed in cells that are neither inside nor outside, so the next cell in each direction is always there.
    mask = numpy.pad(mask, 1, constant_values=numpy.nan)
    cells, across = mask.ravel(), mask.shape[1]
    for inside in (True, False):
        asked = {(row + 1) * across + column + 1 for column, row, include in clicks if include == inside}
        left = set(numpy.flatnonzero(cells > 0 if inside else cells <= 0).tolist())
        while left:
            group = [left.pop()]
            for cell in group:
                for near in (cell - 1, cell + 1, cell - across, cell + across):
                    if near in left:
                        left.remove(near)
                        group.append(near)
            if len(group) <= least and asked.isdisjoint(group):
                cells[group] *= -1
    return mask[1:-1, 1:-1]


def segment(run, p):
    """
    A mask, white on the object that `points` (`{x, y, include}` in the picture's pixels) pick out, by SAM 2.1. With none
    it is black: that only looks at the picture, for the clicks to come.
    """
    (width, height), reading = look(run, p["media"][0])
    if not p["points"]:
        return write(numpy.zeros((height, width), numpy.uint8), p["output"])
    # SAM was trained with one more point that is none (-1) wherever it is given no box.
    places = [[q["x"] * SAM_SIDE / width, q["y"] * SAM_SIDE / height] for q in p["points"]] + [[0, 0]]
    labels = [1 if q["include"] else 0 for q in p["points"]] + [-1]
    inputs = {
        "input_points": numpy.array([[places]], numpy.float32),
        "input_labels": numpy.array([[labels]], numpy.int64),
        "input_boxes": numpy.zeros((1, 0, 4), numpy.float32),
        **{f"image_embeddings.{i}": level for i, level in enumerate(reading)},
    }
    guesses, masks = (answer[0, 0] for answer in run("decoder", inputs, ["iou_scores", "pred_masks"]))
    # More clicks say themselves how much is meant, and SAM's own best guess follows them.
    chosen = thing(guesses, masks) if labels == [1, -1] else masks[guesses.argmax()]
    rows, columns = chosen.shape
    clicks = [
        (min(columns - 1, int(q["x"] * columns / width)), min(rows - 1, int(q["y"] * rows / height)), q["include"])
        for q in p["points"]
    ]
    inside = numpy.asarray(Image.fromarray(tidied(chosen, clicks)).resize((width, height), BILINEAR)) > 0
    return write(inside.astype(numpy.uint8) * 255, p["output"])


def blur(plane, radius):
    """The mean over a square 2 × radius + 1 wide, one way at a time, the edges repeated beyond the picture."""
    side = 2 * radius + 1
    for _ in range(2):
        sums = numpy.pad(plane, ((radius + 1, radius), (0, 0)), "edge").cumsum(0)
        plane = ((sums[side:] - sums[:-side]) / side).T
    return plane


# BiRefNet sees a picture at this size, whatever its shape.
MATTE_SIDE = 1024


def cut_out(run, picture, matte):
    """
    `picture` with `matte`, bytes, as its alpha, and nothing of it where that is 0. Where the matte is partly transparent,
    as in hair, the picture mixes the subject's colours with the background's, which would show as a fringe on a new
    background, so there it gets the subject's own. Approximate fast foreground colour estimation (Forte and Pitié,
    2021), as BiRefNet's authors use it: a wide pass, then a narrow one from its estimates. Both colours are estimated at
    the size of the matte at most, which has no more detail: over a whole photo that takes many times as long.
    """

    def parted(plane, alpha, near, back):
        return numpy.clip(near + alpha * (plane - alpha * near - (1 - alpha) * back), 0, 1)

    def scaled(plane, size):
        return numpy.asarray(Image.fromarray(plane).resize(size, BILINEAR))

    made = numpy.dstack([numpy.asarray(picture), matte])
    made[matte == 0] = 0
    mixed = (matte > 0) & (matte < 255)
    if not mixed.any():
        return made
    size = tuple(max(1, round(side * min(1, MATTE_SIDE / max(picture.size)))) for side in picture.size)
    alpha = matte[mixed] / numpy.float32(255)
    small = scaled(matte / numpy.float32(255), size)
    shares = [(radius, blur(small, radius)) for radius in (90, 6)]
    for channel, band in enumerate(picture.split()):
        run.go_on()
        plane = numpy.asarray(band)
        little = front = back = scaled(plane / numpy.float32(255), size)
        for radius, share in shares:
            near = blur(front * small, radius) / (share + 1e-5)
            back = blur(back * (1 - small), radius) / (1 - share + 1e-5)
            front = parted(little, small, near, back)
        near, back = (scaled(part, picture.size)[mixed] for part in (near, back))
        made[mixed, channel] = (parted(plane[mixed] / numpy.float32(255), alpha, near, back) * 255).round()
    return made


def remove_background(run, p):
    """The picture's subject on transparency, by BiRefNet."""
    picture = read(p["media"][0])
    (scores,) = run("model", {"input_image": seen(picture, (MATTE_SIDE, MATTE_SIDE))})
    # A sigmoid that no score overflows.
    matte = Image.fromarray((1 + numpy.tanh(scores[0, 0] / 2)) / 2).resize(picture.size, BILINEAR)
    matte = (numpy.clip(numpy.asarray(matte), 0, 1) * 255).round().astype(numpy.uint8)
    return write(cut_out(run, picture, matte), p["output"])


# LaMa sees squares of this many pixels.
LAMA_SIDE = 512


def fill(run, picture, marked):
    """`picture` (height × width × 3 bytes) with what is true in `marked` made up from what is round it, by LaMa."""
    height, width = marked.shape
    side = max(LAMA_SIDE, height, width)
    # What the picture lacks of a square is its own mirror image, and what is marked there stays marked.
    rest = ((0, side - height), (0, side - width))
    square = Image.fromarray(numpy.pad(picture, (*rest, (0, 0)), "symmetric"))
    away = Image.fromarray(numpy.pad(marked, rest, "symmetric").astype(numpy.uint8) * 255)
    # Each pixel the model sees is the plain mean of those it stands for: with one of them marked it is marked itself, so
    # nothing of what goes shows in those that are not.
    small = (LAMA_SIDE, LAMA_SIDE)
    square, away = (numpy.asarray(image.resize(small, Image.Resampling.BOX), numpy.float32) for image in (square, away))
    (made,) = run("model", {"image": square.transpose(2, 0, 1)[None] / 255, "mask": (away > 0).astype(numpy.float32)[None, None]})
    made = Image.fromarray(numpy.clip(made[0].transpose(1, 2, 0), 0, 255).round().astype(numpy.uint8))
    large = numpy.asarray(made.resize((side, side), Image.Resampling.BICUBIC))[:height, :width]
    return numpy.where(marked[..., None], large, picture)


def erase(run, p):
    """The first picture without what the second, a mask of its size, marks in any shade above black."""
    picture, mask = p["media"]
    picture = numpy.array(read(picture))
    marked = numpy.asarray(Image.open(mask).convert("L")) > 0
    height, width = marked.shape
    # A grid is enough to tell the holes apart, and quick to go over.
    cell = max(1, max(height, width) // 128)
    grid = numpy.logical_or.reduceat(numpy.logical_or.reduceat(marked, range(0, height, cell), 0), range(0, width, cell), 1)
    boxes = [tuple(cell * edge for edge in box) for box in hole.holes(grid.tolist())]
    for x0, y0, x1, y1 in hole.squares(boxes, width, height):
        part = (slice(y0, y1), slice(x0, x1))
        picture[part] = fill(run, picture[part], marked[part])
    return write(picture, p["output"])


# Depth Anything V2 takes a picture in its own shape: this many pixels on its shorter side, both sides whole numbers of its
# patches, and no more than this many on the longer one, as its memory grows with the square of their number.
DEPTH_SIDE, DEPTH_MOST, PATCH = 518, 1554, 14


def depth(run, p):
    """How near each part of the picture is, the nearest white, by Depth Anything V2."""
    picture = read(p["media"][0])
    scale = min(DEPTH_SIDE / min(picture.size), DEPTH_MOST / max(picture.size))
    size = tuple(max(1, round(side * scale / PATCH)) * PATCH for side in picture.size)
    (near,) = run("model", {"pixel_values": seen(picture, size, Image.Resampling.BICUBIC)})
    near = numpy.asarray(Image.fromarray(near[0]).resize(picture.size, Image.Resampling.BICUBIC))
    span = near.max() - near.min()
    return write(((near - near.min()) / max(span, 1e-6) * 255).round().astype(numpy.uint8), p["output"])


def track(run, p):
    from tracking import Tracker
    from video import render

    tracker = Tracker(run, p["spec"])
    result = render(run, p, tracker)
    result["trajectory"] = tracker.trajectory()
    return result


def portrait(run, p):
    from portrait import Portrait

    run.progress(0, "分析人脸")
    picture = read(p["media"][0])
    picture.thumbnail((4096, 4096), Image.Resampling.LANCZOS)
    perform = Portrait(run, picture, p["spec"])
    if len(p["media"]) == 1:
        made = perform(None)
        run.go_on()
        made.save(p["output"], "PNG", compress_level=1)
        return made.size

    from video import render

    return render(run, p, perform, picture.size)


TASKS = {"segment": segment, "remove-background": remove_background, "erase": erase, "depth": depth, "track": track, "portrait": portrait}
