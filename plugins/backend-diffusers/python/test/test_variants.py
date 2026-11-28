"""variants.py over folders laid out as Hugging Face's diffusers repositories are."""

import importlib.util
import os
import tempfile
import unittest

# The server loads it by its path, as it runs isolated; so does this test.
spec = importlib.util.spec_from_file_location("variants", os.path.join(os.path.dirname(os.path.dirname(__file__)), "variants.py"))
variants = importlib.util.module_from_spec(spec)
spec.loader.exec_module(variants)


class Variant(unittest.TestCase):
    def test_loads_fp16_weights_when_the_folder_holds_them(self):
        cases = [
            ("only fp16 weights", ["model_index.json", "unet/config.json", "unet/diffusion_pytorch_model.fp16.safetensors"], "fp16"),
            ("fp16 beside full precision", ["unet/diffusion_pytorch_model.safetensors", "unet/diffusion_pytorch_model.fp16.safetensors"], "fp16"),
            ("fp16 in one component only", ["unet/diffusion_pytorch_model.safetensors", "text_encoder/model.fp16.safetensors"], "fp16"),
            ("fp16 parts", ["transformer/diffusion_pytorch_model.fp16-00001-of-00002.safetensors"], "fp16"),
            ("older fp16 parts", ["text_encoder_2/model-00001-of-00002.fp16.safetensors"], "fp16"),
            ("a component folder itself", ["diffusion_pytorch_model.fp16.safetensors", "config.json"], "fp16"),
            ("full precision only", ["unet/diffusion_pytorch_model.safetensors", "text_encoder/model.safetensors"], None),
            ("another variant", ["unet/diffusion_pytorch_model.non_ema.safetensors"], None),
            ("a single-file checkpoint named fp16 at the top", ["sd_xl_turbo_1.0_fp16.safetensors", "unet/diffusion_pytorch_model.safetensors"], None),
        ]
        for name, files, expected in cases:
            with self.subTest(name), tempfile.TemporaryDirectory() as root:
                for path in files:
                    os.makedirs(os.path.dirname(os.path.join(root, path)), exist_ok=True)
                    open(os.path.join(root, path), "w").close()
                self.assertEqual(variants.variant(root), expected)


if __name__ == "__main__":
    unittest.main()
