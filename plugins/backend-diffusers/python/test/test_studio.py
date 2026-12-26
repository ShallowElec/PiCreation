"""Optional probes in the locked environment. No network, downloads or private source images.

PICREATION_STUDIO_CPU=1: run the image and safetensors checks on CPU.
PICREATION_QWEN_LAYERED: path to Qwen-Image-Layered's local pipeline for a real GPU run.
PICREATION_IC_LIGHT: the app's models/diffusers directory, containing IC-Light/ and Stable Diffusion 1.5/.
"""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.getenv("PICREATION_STUDIO_CPU"), "set PICREATION_STUDIO_CPU in the Diffusers environment")
class StudioCPU(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("studio", ROOT / "studio.py")
        cls.studio = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.studio)

    def test_layers_keep_alpha_scale_and_stack_from_back_to_front(self):
        from PIL import Image

        layers = [Image.new("RGBA", (3, 2), pixel) for pixel in ((255, 0, 0, 128), (0, 0, 255, 128))]
        with tempfile.TemporaryDirectory() as directory:
            files = [Path(directory) / f"{i}.png" for i in range(2)]
            stack = self.studio.save_layers(layers, {"files": files}, (13, 9), lambda: None)
            self.assertEqual(stack.getpixel((4, 5)), (85, 0, 170, 192))
            for path, original in zip(files, layers):
                with Image.open(path) as layer:
                    self.assertEqual(layer.size, (13, 9))
                    self.assertEqual(layer.getpixel((4, 5)), original.getpixel((1, 1)))
            with self.assertRaises(self.studio.StudioError):
                self.studio.save_layers(layers[:1], {"files": files}, (13, 9), lambda: None)

    def test_layer_limits_use_the_real_png_not_the_smaller_recipe_size(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "source.png"
            params = {"input": path, "width": 512, "height": 512, "layers": 8, "resolution": 640}
            for size in [(8193, 40), (4097, 4096)]:
                Image.new("1", size).save(path)
                with self.assertRaisesRegex(self.studio.StudioError, "缩小"):
                    self.studio.inputs(params)
            Image.new("1", (8192, 32)).save(path)
            self.assertEqual(self.studio.inputs(params)[0].size, (8192, 32))

    def test_encoded_layer_must_fit_the_editor_even_when_the_dimensions_do(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "layer.png"
            with path.open("wb") as file:
                file.truncate(64 * 1024**2)
                self.studio.check_layer_size(path)
                file.truncate(64 * 1024**2 + 1)
                with self.assertRaisesRegex(self.studio.StudioError, "64 MiB"):
                    self.studio.check_layer_size(path)

    def test_relight_rejects_an_opaque_or_empty_foreground_before_loading_weights(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "source.png"
            for alpha in (0, 255):
                Image.new("RGBA", (7, 5), (40, 80, 120, alpha)).save(path)
                with self.assertRaisesRegex(self.studio.StudioError, "抠图"):
                    self.studio.inputs({"input": path})

    def test_direction_hue_and_strength_change_the_light_before_sampling(self):
        field = self.studio.light_field
        params = {"x": 1, "y": 0, "color": "#FF4000", "strength": 1}
        strong = field((3, 3), params)
        self.assertGreater(strong[0, 2, 0], strong[0, 0, 0])
        self.assertGreater(strong[0, 2, 0], strong[2, 2, 0])
        self.assertGreater(strong[0, 2, 0], strong[0, 2, 1])
        weak = field((3, 3), {**params, "strength": 0.25})
        self.assertGreater(weak[2, 0, 0], strong[2, 0, 0])
        self.assertLess(weak[0, 2, 0], strong[0, 2, 0])

    def test_native_iclight_offset_preserves_base_channels_and_rejects_the_other_mode(self):
        import torch
        from safetensors.torch import save_file

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "offset.safetensors"
            for channels in (8, 12):
                net = torch.nn.Module()
                net.conv_in = torch.nn.Conv2d(4, 2, 1)
                original = net.conv_in.weight.detach().clone()
                change = torch.arange(2 * channels).reshape(2, channels, 1, 1).float()
                save_file({"conv_in.weight": change, "conv_in.bias": torch.zeros(2)}, path)
                self.studio.merge_offset(net, path, channels == 12)
                torch.testing.assert_close(net.conv_in.weight[:, :4], original + change[:, :4])
                torch.testing.assert_close(net.conv_in.weight[:, 4:], change[:, 4:])
                net.conv_in = torch.nn.Conv2d(4, 2, 1)
                with self.assertRaises(self.studio.StudioError):
                    self.studio.merge_offset(net, path, channels != 12)


class StudioGPU(unittest.TestCase):
    def setUp(self):
        from PIL import Image, ImageDraw

        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = Image.new("RGBA", (385, 329))
        ImageDraw.Draw(self.source).ellipse((44, 39, 328, 311), fill="royalblue")
        self.source.save(self.root / "source.png")
        self.server = subprocess.Popen(
            [sys.executable, "-I", "-B", "-u", "-X", "utf8", str(ROOT / "server.py")], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, text=True, encoding="utf-8", env={**os.environ, "HF_HUB_OFFLINE": "1"},
        )
        self.addCleanup(self.stop)

    def stop(self):
        self.server.stdin.close()
        self.server.wait(timeout=15)
        self.server.stdout.close()

    def sample(self, method, **params):
        from PIL import Image

        path = self.root / "out.png"
        params.update(input=str(self.root / "source.png"), output=str(path), seed=111, steps=2, prompt="a blue ball", vram="lowest")
        self.server.stdin.write(json.dumps({"id": 1, "method": method, "params": params}) + "\n")
        self.server.stdin.flush()
        progress = []
        for line in self.server.stdout:
            answer = json.loads(line)
            if "event" not in answer:
                self.assertNotIn("error", answer)
                self.assertEqual(progress, [1, 2])
                self.assertEqual((answer["result"]["width"], answer["result"]["height"]), self.source.size)
                with Image.open(path) as picture:
                    self.assertEqual(picture.size, self.source.size)
                    return picture.copy()
            if "step" in answer:
                progress.append(answer["step"])
        self.fail("the server exited before reporting a result")

    @unittest.skipUnless(os.getenv("PICREATION_QWEN_LAYERED"), "set PICREATION_QWEN_LAYERED for real local Qwen inference")
    def test_real_qwen_layers(self):
        from PIL import Image

        files = [str(self.root / f"layer-{i}.png") for i in range(2)]
        model = {"architecture": "qwen-image-layered", "path": os.environ["PICREATION_QWEN_LAYERED"]}
        composite = self.sample("layered", model=model, resolution=640, layers=2, files=files)
        with Image.open(files[0]) as back, Image.open(files[1]) as front:
            self.assertEqual(back.mode, "RGBA")
            self.assertEqual(front.mode, "RGBA")
            self.assertEqual(back.size, self.source.size)
            self.assertEqual(Image.alpha_composite(back, front).tobytes(), composite.tobytes())

    @unittest.skipUnless(os.getenv("PICREATION_IC_LIGHT"), "set PICREATION_IC_LIGHT for local FC and FBC inference")
    def test_real_ic_light_fc_then_fbc_on_one_server(self):
        from PIL import Image

        root = Path(os.environ["PICREATION_IC_LIGHT"])
        model = {"architecture": "ic-light", "path": str(root / "Stable Diffusion 1.5")}
        params = {"x": 0.9, "y": 0.2, "color": "#FF8020", "strength": 0.7}
        model["offset"] = str(root / "IC-Light/iclight_sd15_fc.safetensors")
        foreground = self.sample("relight", model=model, **params)
        self.assertEqual(foreground.getchannel("A").tobytes(), self.source.getchannel("A").tobytes())
        background = str(self.root / "background.png")
        Image.new("RGB", (305, 389), "goldenrod").save(background)
        model["offset"] = str(root / "IC-Light/iclight_sd15_fbc.safetensors")
        combined = self.sample("relight", model=model, background=background, **params)
        self.assertEqual(combined.mode, "RGB")
        self.assertNotEqual(combined.tobytes(), foreground.convert("RGB").tobytes())
