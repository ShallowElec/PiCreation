"""variants.py over folders laid out as Hugging Face's diffusers repositories are."""

import importlib.util
import json
import os
import tempfile
import unittest

# The server loads it by its path, as it runs isolated; so does this test.
spec = importlib.util.spec_from_file_location("variants", os.path.join(os.path.dirname(os.path.dirname(__file__)), "variants.py"))
variants = importlib.util.module_from_spec(spec)
spec.loader.exec_module(variants)

SDXL = ["unet", "vae", "text_encoder", "text_encoder_2", "scheduler"]


class Variant(unittest.TestCase):
    def test_loads_fp16_weights_when_the_folders_diffusers_looks_in_hold_them(self):
        # Each case gives the components model_index.json names (None: the folder has no model_index.json) and the files.
        cases = [
            ("only fp16 weights", SDXL, ["unet/config.json", "unet/diffusion_pytorch_model.fp16.safetensors"], "fp16"),
            ("fp16 beside full precision", SDXL, ["unet/diffusion_pytorch_model.safetensors", "unet/diffusion_pytorch_model.fp16.safetensors"], "fp16"),
            ("fp16 in one component only", SDXL, ["unet/diffusion_pytorch_model.safetensors", "text_encoder/model.fp16.safetensors"], "fp16"),
            ("fp16 parts", ["transformer"], ["transformer/diffusion_pytorch_model.fp16-00001-of-00002.safetensors"], "fp16"),
            ("older fp16 parts", SDXL, ["text_encoder_2/model-00001-of-00002.fp16.safetensors"], "fp16"),
            ("a component folder itself", None, ["diffusion_pytorch_model.fp16.safetensors", "config.json"], "fp16"),
            ("full precision only", SDXL, ["unet/diffusion_pytorch_model.safetensors", "text_encoder/model.safetensors"], None),
            ("another variant", SDXL, ["unet/diffusion_pytorch_model.non_ema.safetensors"], None),
            ("a single-file checkpoint named fp16 at the top", SDXL, ["sd_xl_turbo_1.0_fp16.safetensors", "unet/diffusion_pytorch_model.safetensors"], None),
            ("an fp16 file at the top of a pipeline folder", SDXL, ["model.fp16.safetensors", "unet/diffusion_pytorch_model.safetensors"], None),
            ("fp16 only in a folder model_index.json does not name", SDXL, ["extra/model.fp16.safetensors", "unet/diffusion_pytorch_model.safetensors"], None),
            ("fp16 only in a subfolder of a component folder", None, ["diffusion_pytorch_model.safetensors", "old/diffusion_pytorch_model.fp16.safetensors"], None),
        ]
        for name, components, files, expected in cases:
            with self.subTest(name), tempfile.TemporaryDirectory() as root:
                if components is not None:
                    with open(os.path.join(root, "model_index.json"), "w") as f:
                        json.dump({"_class_name": "StableDiffusionXLPipeline", **{c: ["diffusers", "Any"] for c in components}}, f)
                for path in files:
                    os.makedirs(os.path.dirname(os.path.join(root, path)), exist_ok=True)
                    open(os.path.join(root, path), "w").close()
                self.assertEqual(variants.variant(root), expected)


if __name__ == "__main__":
    unittest.main()
