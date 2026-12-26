"""Exercise the real network at reduced channel count without a GPU or any downloaded weights."""

from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
import torch
from diffusers import AutoencoderKLWan

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model import OneToAll, rotations, tokens
from motion import align, draw
from retarget import animate, windows


def skeleton():
    pose = np.zeros((128, 3), dtype=np.float32)
    pose[:18, :2] = [(16, 6), (16, 9), (13, 9), (12, 12), (11, 15), (19, 9), (20, 12), (21, 15),
                     (14, 16), (14, 20), (14, 25), (18, 16), (18, 20), (18, 25),
                     (15, 5), (17, 5), (14, 6), (18, 6)]
    pose[:18, 2] = 1
    return pose


class Pipeline(unittest.TestCase):
    def test_every_duration_preserves_indices_with_exactly_five_frames_of_history(self):
        for count in range(16, 961):
            received = []
            for start, end in windows(count):
                self.assertEqual((end - start) % 4, 1)
                self.assertLessEqual(end - start, 81)
                received.extend(range(start + (5 if received else 0), min(count, end)))
            self.assertEqual(received, list(range(count)))

    def test_alignment_keeps_the_character_scale_and_donor_travel_across_a_gap(self):
        ref = skeleton()
        ref[:, 1] += 4
        poses = np.stack([ref] * 16)
        poses[:, :, :2] *= 2
        poses[:, :, 0] += np.arange(16)[:, None]
        poses[7] = 0
        result = align(ref, poses, 64, 64)
        np.testing.assert_allclose(result[7, 1], [19.5, 13, 1])
        np.testing.assert_allclose(result[-1, 13] - result[0, 13], [7.5, 0, 0])
        np.testing.assert_allclose(result[-1, 13] - result[-1, 1], ref[13] - ref[1])
        poses[2:12] = 0
        with self.assertRaises(SystemExit) as error:
            align(ref, poses, 64, 64)
        self.assertEqual(error.exception.code, 4)

    @torch.inference_mode()
    def test_both_conditioning_branches_change_the_same_seed_and_the_overlap_is_not_exported_twice(self):
        torch.manual_seed(1)
        model = OneToAll(dim=128, ff=96).eval()
        vae = AutoencoderKLWan(base_dim=8, num_res_blocks=1).eval()
        prompt = torch.randn(2, 5, 4096)
        image = np.full((32, 32, 3), 120, dtype=np.uint8)
        pose = skeleton()
        poses = np.stack([pose] * 82)
        poses[20:, 4, 0] += 7
        with tempfile.TemporaryFile() as raw:
            animate(model, vae, prompt, image, pose, poses, 1, 42, raw)
            raw.seek(0)
            video = np.fromfile(raw, dtype=np.uint8).reshape(-1, 32, 32, 3)
            self.assertEqual(video.shape[0], 82)
            self.assertFalse(np.array_equal(video[0], video[-1]))
        latent = torch.randn(1, 16, 3, 4, 4)
        angles = rotations(4, 2, 2, "cpu")
        encoded = model.condition_embedder.text_embedder(prompt)
        target = model.image(torch.randn(1, 32, 1, 4, 4))
        black = model.image(torch.zeros(1, 32, 1, 4, 4))

        def prediction(frame, character):
            rgb = torch.from_numpy(draw(frame, 32, 32)).permute(2, 0, 1).float() / 127.5 - 1
            hint = tokens(model.input_hint_block(rgb[None, :, None].expand(1, 3, 13, 32, 32)))
            return model(latent, torch.tensor(300.0), encoded, character, black, hint, angles, True)

        normal = prediction(poses[0], target)
        self.assertFalse(torch.allclose(normal, prediction(poses[-1], target)))
        self.assertFalse(torch.allclose(normal, prediction(poses[0], black)))


if __name__ == "__main__":
    torch.set_num_threads(1)
    unittest.main()
