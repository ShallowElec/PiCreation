"""What tasks.py does to a picture, on pictures made here and beside a stand-in for ONNX Runtime."""

import importlib.util
import os
import sys
import tempfile
import types
import unittest

FOLDER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# The engine's environment has both; this Python may not. GitHub's gets them, so there they are never missing in silence.
LACKING = [name for name in ("numpy", "PIL") if not importlib.util.find_spec(name)]
if not LACKING or os.environ.get("CI"):
    import numpy
    from PIL import Image

    sys.modules["onnxruntime"] = onnxruntime = types.ModuleType("onnxruntime")
    onnxruntime.SessionOptions = onnxruntime.RunOptions = types.SimpleNamespace
    sys.path.append(FOLDER)
    import tasks


class Model:
    """A run whose model answers `answer` of its inputs, and which is called off once it has answered `last` times."""

    def __init__(self, answer, last=None):
        self.answer, self.last = answer, last
        self.asked = []

    def __call__(self, part, inputs, outputs=None):
        self.asked.append(inputs)
        return [self.answer(inputs)]

    def go_on(self):
        if self.last is not None and len(self.asked) >= self.last:
            raise tasks.Cancelled()


class Sam(Model):
    """SAM, which answers a click with its scores of the masks and the masks, `answer`."""

    files = {"encoder": "sam.onnx"}

    def __call__(self, part, inputs, outputs=None):
        return [numpy.zeros(1)] if part == "encoder" else [each[None, None] for each in self.answer]


@unittest.skipIf(LACKING and not os.environ.get("CI"), f"needs {LACKING}")
class Pictures(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def saved(self, name, pixels):
        path = os.path.join(self.folder, name)
        Image.fromarray(numpy.asarray(pixels, numpy.uint8)).save(path)
        return path

    def made(self, task, run, *media, **params):
        output = os.path.join(self.folder, "made.png")
        size = task(run, {"media": list(media), "output": output, **params})
        pixels = numpy.asarray(Image.open(output)).astype(int)
        self.assertEqual(size, pixels.shape[1::-1])
        return pixels

    def test_sees_a_picture_on_white_where_it_is_see_through(self):
        clear = numpy.zeros((2, 2, 4), numpy.uint8)
        clear[0] = (200, 0, 0, 255)
        seen = numpy.asarray(tasks.read(self.saved("clear.png", clear)))
        self.assertEqual(seen[:, 0].tolist(), [[200, 0, 0], [255, 255, 255]])

    def selected(self, points, *offers):
        """What `points`, (x, y, include), pick out of a picture of 256 x 256, as many as SAM's cells, when it offers `offers`."""
        guesses, masks = (numpy.array(each, numpy.float32) for each in zip(*offers))
        clicks = [{"x": x, "y": y, "include": include} for x, y, include in points]
        picture = self.saved("in.png", numpy.zeros((256, 256, 3)))
        return self.made(tasks.segment, Sam((guesses, masks)), picture, points=clicks) > 0

    def square(self, side, score=5):
        """A mask of the square of `side` round (128, 128), its cells scored `score`, those outside the opposite."""
        far = numpy.abs(numpy.arange(256) - 127.5)
        return numpy.where(numpy.maximum(far, far[:, None]) < side / 2, score, -score)

    def test_takes_the_thing_clicked_and_not_a_part_of_it(self):
        click, more = (128, 128, True), (140, 128, True)
        for what, points, whole, all_of_it, side in [
            ("scored nearly as well as the part", [click], (0.65, self.square(100, 0.5)), 0.1, 100),
            ("scored low, with a firm outline", [click], (0.1, self.square(100)), 0.1, 100),
            ("scored low, with one that is not", [click], (0.5, self.square(100, 0.5)), 0.1, 20),
            ("beside the whole picture, scored best", [click], (0.65, self.square(100, 0.5)), 0.95, 100),
            ("of two clicks, what SAM scores best", [click, more], (0.8, self.square(100)), 0.1, 20),
        ]:
            with self.subTest(what):
                made = self.selected(points, (0.9, self.square(20)), whole, (all_of_it, self.square(250)))
                self.assertEqual(made.sum(), side * side)

    def test_takes_specks_away_and_fills_small_holes_but_for_one_that_was_clicked(self):
        mask = self.square(100)
        speck, hole, piece = (slice(10, 12), slice(20, 22)), (slice(100, 102), slice(90, 92)), (slice(200, 210), slice(10, 20))
        mask[speck], mask[hole], mask[piece] = 5, -5, 5
        for what, clicks, there in [
            ("both not clicked", [], (False, True)),
            ("the speck wanted", [(21, 11, True)], (True, True)),
            ("the hole wanted", [(91, 101, False)], (False, False)),
            ("the speck clicked away", [(21, 11, False)], (False, True)),
        ]:
            with self.subTest(what):
                made = self.selected([(128, 128, True), *clicks], (0.9, mask))
                self.assertEqual((made[speck].all(), made[hole].all()), there)
                self.assertTrue(made[piece].all())

    def cut_out(self, **run):
        """A red subject on a blue ground, 300 x 200, half of each mixed over 60 px between them, cut out just so."""
        share = numpy.clip((180 - numpy.arange(300)) / 60, 0, 1)
        picture = numpy.tile(share[:, None] * (240, 20, 20) + (1 - share)[:, None] * (20, 20, 240), (200, 1, 1))

        def scores(_):
            wide = numpy.interp(numpy.linspace(0, 299, 1024), numpy.arange(300), share)
            return numpy.tile(numpy.log((wide + 1e-9) / (1 - wide + 1e-9)), (1, 1, 1024, 1)).astype(numpy.float32)

        return picture, self.made(tasks.remove_background, Model(scores, **run), self.saved("in.png", picture))

    def test_cuts_out_with_the_subjects_own_colours_and_keeps_nothing_of_the_ground(self):
        picture, made = self.cut_out()
        self.assertEqual(made[100, 60].tolist(), [*picture[100, 60].round(), 255])
        self.assertEqual(made[100, 250].tolist(), [0, 0, 0, 0])
        # Half of the pixel here is the ground's blue, and little of that may be left.
        red, _, blue, alpha = made[100, 150]
        self.assertAlmostEqual(alpha, 128, delta=4)
        self.assertGreater(red - blue, 150)

    def test_ends_a_cut_out_that_was_called_off_while_the_model_ran(self):
        with self.assertRaises(tasks.Cancelled):
            self.cut_out(last=1)

    def test_erases_what_is_marked_and_leaves_the_rest_as_it_was(self):
        rows, columns = numpy.mgrid[:700, :1400]
        picture = numpy.dstack([rows % 256, columns % 256, (rows + columns) % 256])
        marked = numpy.zeros((700, 1400))
        # Two holes, one so large that it is looked at smaller than it is, and one at the picture's corner.
        marked[20:320, 60:300] = 255
        marked[690:, 1380:] = 1
        run = Model(lambda inputs: numpy.full((1, 3, 512, 512), 77, numpy.float32))
        made = self.made(tasks.erase, run, self.saved("in.png", picture), self.saved("mask.png", marked))
        expected = numpy.where(marked[..., None] > 0, 77, picture)
        self.assertTrue((made == expected).all())
        self.assertEqual(len(run.asked), 2)

    def test_tells_too_little_memory_from_a_model_that_does_not_load(self):
        for said, expected in [("bad allocation", "memory"), ("INVALID_PROTOBUF", "model")]:
            def refuse(*_, said=said, **__):
                raise RuntimeError(said)

            onnxruntime.InferenceSession = refuse
            with self.assertRaises(Exception) as failed:
                tasks.Run({"model": "/models/lama.onnx"})("model", {})
            self.assertEqual("memory" if tasks.short_of_memory(failed.exception) else "model", expected)
            self.assertEqual(isinstance(failed.exception, tasks.BadModel), expected == "model")


if __name__ == "__main__":
    unittest.main()
