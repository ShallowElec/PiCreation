"""
placement.py against what a real GPU run measured: one A6000 (48 GB) in a container limited to 48 GB of a 448 GB host,
with HunyuanVideo-1.5, Wan 2.2 TI2V 5B, CogVideoX-5B and LTX-Video 0.9.5.
"""

import importlib.util
import os
import tempfile
import unittest

# The server loads it by its path, as it runs isolated; so does this test.
spec = importlib.util.spec_from_file_location("placement", os.path.join(os.path.dirname(os.path.dirname(__file__)), "placement.py"))
placement = importlib.util.module_from_spec(spec)
spec.loader.exec_module(placement)

GiB = 2**30
HOST = 448 * GiB


def system_memory(files):
    """`placement.system_memory` with psutil reporting the host's memory, under a root holding `files` (path: text)."""
    with tempfile.TemporaryDirectory() as root:
        for path, text in files.items():
            os.makedirs(os.path.dirname(os.path.join(root, path)), exist_ok=True)
            with open(os.path.join(root, path), "w", encoding="utf-8") as file:
                file.write(text)
        return placement.system_memory(HOST, root)


def v2(folder, limit, charged, inactive=0):
    return {
        f"{folder}/memory.max": limit,
        f"{folder}/memory.current": str(charged),
        f"{folder}/memory.stat": f"anon {charged - inactive}\ninactive_file {inactive}\n",
    }


def v1(folder, limit, charged, inactive=0):
    return {
        f"{folder}/memory.limit_in_bytes": limit,
        f"{folder}/memory.usage_in_bytes": str(charged),
        f"{folder}/memory.stat": f"cache {inactive}\ntotal_inactive_file {inactive}\n",
    }


class SystemMemory(unittest.TestCase):
    def test_is_the_least_of_psutils_and_what_the_cgroups_limits_leave(self):
        cases = [
            (
                "cgroup v2 in a container, whose own cgroup is the mount's root",
                {"proc/self/cgroup": "0::/\n", **v2("sys/fs/cgroup", str(48 * GiB), 10 * GiB)},
                38 * GiB,
            ),
            (
                "cgroup v2 not counting the inactive page cache",
                {"proc/self/cgroup": "0::/\n", **v2("sys/fs/cgroup", str(48 * GiB), 30 * GiB, inactive=12 * GiB)},
                30 * GiB,
            ),
            (
                "cgroup v2 with a lower limit on a cgroup above the process's",
                {
                    "proc/self/cgroup": "0::/user.slice/app.scope\n",
                    **v2("sys/fs/cgroup/user.slice/app.scope", "max", 2 * GiB),
                    **v2("sys/fs/cgroup/user.slice", str(20 * GiB), 15 * GiB),
                },
                5 * GiB,
            ),
            (
                "cgroup v2 without a limit",
                {"proc/self/cgroup": "0::/user.slice\n", **v2("sys/fs/cgroup/user.slice", "max", 2 * GiB)},
                HOST,
            ),
            (
                "cgroup v1 in a container, whose path outside it does not exist inside",
                {
                    "proc/self/cgroup": "12:pids:/docker/abc\n4:memory:/docker/abc\n0::/\n",
                    **v1("sys/fs/cgroup/memory", str(48 * GiB), 10 * GiB, inactive=2 * GiB),
                },
                40 * GiB,
            ),
            (
                "cgroup v1 without a limit, which it writes as the largest page-aligned number",
                {"proc/self/cgroup": "4:memory:/\n", **v1("sys/fs/cgroup/memory", "9223372036854771712", 10 * GiB)},
                HOST,
            ),
            (
                "a limit above what psutil reports",
                {"proc/self/cgroup": "0::/\n", **v2("sys/fs/cgroup", str(1024 * GiB), 10 * GiB)},
                HOST,
            ),
            ("no cgroups, as on Windows", {}, HOST),
        ]
        for name, files, expected in cases:
            with self.subTest(name):
                self.assertEqual(system_memory(files), expected)


# The A6000's free and total memory as PyTorch read them before loading, a 24 GB card's (an RTX 4090's total) and a
# 16 GB card's.
A6000 = {"free": int(47.0 * GiB), "total": 50899386368}
CARD_24 = {"free": int(23.5 * GiB), "total": 25757220864}
CARD_16 = {"free": int(15.5 * GiB), "total": 16 * GiB}


def hunyuan_tokens(width, height, frames):
    """
    HunyuanVideo-1.5's tokens: its VAE packs 16 × 16 pixels and 4 frames, patch 1, beside 1000 Qwen2.5-VL, 256 ByT5 and
    729 SigLIP tokens.
    """
    return placement.video_tokens(width, height, frames, 16, 4, (1, 1, 1)) + 1000 + 256 + 729


def hunyuan(width, height, frames):
    """
    What a HunyuanVideo-1.5 run needs beside the weights, in bfloat16: its transformer's dense attention masks, and its
    VAE decoding 256 × 256 tiles over all frames, its last block 128 channels wide.
    """
    decoded = placement.decode(frames, (min(height, 256), min(width, 256)), 128, 2)
    return placement.need(hunyuan_tokens(width, height, frames), 2, decoded)


HUNYUAN_TOKENS = hunyuan_tokens(848, 480, 121)
# Each model's weights by component, in GiB, adding up to what the server logged it loaded, and the run's need beside
# them; the others build no dense mask and decode a few frames at a time, or within the floor.
MODELS = {
    "LTX-Video 0.9.5": ({"transformer": 3.6, "text_encoder": 8.9, "vae": 2.3}, placement.need()),
    "CogVideoX-5B": ({"transformer": 10.4, "text_encoder": 8.9, "vae": 0.3}, placement.need()),
    "Wan 2.2 TI2V 5B": ({"transformer": 9.3, "text_encoder": 10.6, "vae": 2.6}, placement.need()),
    "HunyuanVideo-1.5": (
        {"transformer": 15.5, "text_encoder": 14.2, "text_encoder_2": 0.4, "vae": 1.3},
        hunyuan(848, 480, 121),
    ),
}


def plan(model, gpu, vram="auto", needed=None):
    sizes, run = MODELS[model]
    sizes = {name: int(size * GiB) for name, size in sizes.items()}
    return placement.plan(sizes, run if needed is None else needed, gpu["free"], gpu["total"], vram)


class Plan(unittest.TestCase):
    def test_picks_the_fastest_placement_whose_estimated_peak_fits(self):
        cases = [
            # Measured peaks on the GPU: 22.4, 26.4 and 31.4 GB; HunyuanVideo-1.5 ran out at 44.3 GiB on the GPU and
            # peaked at 34.9 GB one model at a time.
            ("LTX-Video 0.9.5", A6000, "auto", "gpu"),
            ("CogVideoX-5B", A6000, "auto", "gpu"),
            ("Wan 2.2 TI2V 5B", A6000, "auto", "gpu"),
            ("HunyuanVideo-1.5", A6000, "auto", "model"),
            ("HunyuanVideo-1.5", A6000, "lowest", "group"),
            # 22.0 GiB in groups of layers: sampling peaked at 21,066 MiB on the A6000 (nvidia-smi, PyTorch's cache
            # included), and its decode needs about 17 GiB beside the VAE's 1.3.
            ("HunyuanVideo-1.5", CARD_24, "auto", "group"),
            ("Wan 2.2 TI2V 5B", CARD_16, "auto", "group"),
        ]
        for model, gpu, vram, expected in cases:
            with self.subTest(model=model, gpu=gpu["total"], vram=vram):
                self.assertEqual(plan(model, gpu, vram), expected)

    def test_refuses_a_run_that_does_not_fit_the_gpu_even_in_groups_of_layers(self):
        cases = [
            # Measured in groups of layers: 21.1 GB while sampling.
            ("by its sampling", 848, 480),
            # Its masks take 5.0 GiB, while its decode of all 121 frames of each tile takes about 17.
            ("by its decode", 480, 480),
        ]
        for name, width, height in cases:
            with self.subTest(name):
                self.assertIsNone(plan("HunyuanVideo-1.5", CARD_16, "lowest", hunyuan(width, height, 121)))

    def test_counts_the_tokens_of_the_mask_the_a6000_could_not_allocate(self):
        # PyTorch failed to allocate 5,259,657,216 bytes, its 2 MiB blocks' worth of a tokens × tokens bfloat16 mask.
        self.assertEqual(-(-HUNYUAN_TOKENS * HUNYUAN_TOKENS * 2 // 2**21) * 2**21, 5259657216)

    def test_covers_the_memory_hunyuanvideo_15s_decoder_fitted_in_for_one_tile(self):
        # The least memory beside its weights each length decoded in, in GiB (placement.DECODE_PER_BYTE).
        for frames, fitted in [(17, 2.4), (33, 4.8), (57, 8.2)]:
            with self.subTest(frames=frames):
                self.assertGreaterEqual(placement.decode(frames, (256, 256), 128, 2), fitted * GiB)


if __name__ == "__main__":
    unittest.main()
