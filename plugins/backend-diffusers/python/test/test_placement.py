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




# The A6000's free and total memory as PyTorch read them before loading; a 24 GB card's (an RTX 4090's total), the one
# simcard.py simulates on the A6000 (half its total), and a 16 GB and a 12 GB card's.
A6000 = {"free": int(47.0 * GiB), "total": 50899386368}
CARD_24 = {"free": int(23.5 * GiB), "total": 25757220864}
SIM_24 = {"free": 25449693184 - 272 * 2**20, "total": 25449693184}
CARD_16 = {"free": int(15.5 * GiB), "total": 16 * GiB}
CARD_12 = {"free": int(11.5 * GiB), "total": 12 * GiB}

# HunyuanVideo-1.5's weights by component, adding up to the 31.4 GB the server logged it loaded; its VAE's is what the
# A6000's refusal of a simulated 16 GB card gave beside the run's need.
HUNYUAN = {"transformer": 15.5 * GiB, "text_encoder": 13.2 * GiB, "text_encoder_2": 0.4 * GiB, "vae": 2521268230}


def hunyuan_tokens(width, height, frames):
    """
    HunyuanVideo-1.5's tokens: its VAE packs 16 × 16 pixels and 4 frames, patch 1, beside 1000 Qwen2.5-VL, 256 ByT5 and
    729 SigLIP tokens.
    """
    return placement.video_tokens(width, height, frames, 16, 4, (1, 1, 1)) + 1000 + 256 + 729


def hunyuan_tile(width, height, frames, gpu):
    """The tile HunyuanVideo-1.5's VAE decodes in on `gpu`, as server.py's decode_tile picks it: 256 down by 64."""
    budget = gpu["total"] - placement.reserve(gpu["total"]) - HUNYUAN["vae"]
    return placement.tile(budget, frames, (height, width), 256, 64, 128, 2)


def hunyuan(width, height, frames, gpu):
    """
    What a HunyuanVideo-1.5 run needs beside the weights on `gpu`, in bfloat16: its transformer's dense attention masks,
    and its VAE decoding all frames of each tile at once, its last block 128 channels wide.
    """
    tile = hunyuan_tile(width, height, frames, gpu)
    decoded = placement.decode(frames, (min(height, tile), min(width, tile)), 128, 2)
    return placement.need(hunyuan_tokens(width, height, frames), 2, decoded)


HUNYUAN_TOKENS = hunyuan_tokens(848, 480, 121)
# The other models' weights by component, in GiB, adding up to what the server logged it loaded; they build no dense
# mask and decode a few frames at a time, or within the floor.
MODELS = {
    "LTX-Video 0.9.5": {"transformer": 3.6, "text_encoder": 8.9, "vae": 2.3},
    "CogVideoX-5B": {"transformer": 10.4, "text_encoder": 8.9, "vae": 0.3},
    "Wan 2.2 TI2V 5B": {"transformer": 9.3, "text_encoder": 10.6, "vae": 2.6},
}


def plan(model, gpu, vram="auto", size=(848, 480, 121)):
    """`placement.plan` for `model` on `gpu`; HunyuanVideo-1.5's run is `size` (width, height, frames)."""
    if model == "HunyuanVideo-1.5":
        return placement.plan(HUNYUAN, hunyuan(*size, gpu), gpu["free"], gpu["total"], vram)
    sizes = {name: int(size * GiB) for name, size in MODELS[model].items()}
    return placement.plan(sizes, placement.need(), gpu["free"], gpu["total"], vram)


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
            ("HunyuanVideo-1.5", CARD_24, "auto", "group"),
            ("Wan 2.2 TI2V 5B", CARD_16, "auto", "group"),
        ]
        for model, gpu, vram, expected in cases:
            with self.subTest(model=model, gpu=gpu["total"], vram=vram):
                self.assertEqual(plan(model, gpu, vram), expected)

    def test_leaves_the_gpus_reserve_aside(self):
        sizes = {"transformer": 10 * GiB, "vae": 2 * GiB}
        needed = placement.need()
        # A card whose total holds the run, and one whose free memory holds the whole pipeline, with less than the
        # reserve to spare: 384 MiB for the CUDA context and a hundredth of the card.
        total = sizes["vae"] + needed + 256 * 2**20
        self.assertIsNone(placement.plan(sizes, needed, total, total, "auto"))
        free = sum(sizes.values()) + needed + 256 * 2**20
        self.assertEqual(placement.plan(sizes, needed, free, 48 * GiB, "auto"), "model")

    def test_shrinks_hunyuanvideo_15s_tile_until_its_decode_fits_beside_the_reserve(self):
        cases = [
            ("48 GB keeps diffusers' tile", A6000, (848, 480, 121), 256),
            ("an RTX 4090", CARD_24, (848, 480, 121), 192),
            ("the simulated 24 GB card", SIM_24, (848, 480, 121), 192),
            ("16 GB at 480 × 480", CARD_16, (480, 480, 121), 128),
        ]
        for name, gpu, size, expected in cases:
            with self.subTest(name):
                self.assertEqual(hunyuan_tile(*size, gpu), expected)
                self.assertEqual(plan("HunyuanVideo-1.5", gpu, "lowest", size), "group")

    def test_refuses_a_run_that_does_not_fit_the_gpu_even_in_groups_of_layers_and_the_smallest_tile(self):
        cases = [
            # Measured in groups of layers: 21.1 GB while sampling; its masks alone take 14.7 GiB.
            ("848 × 480 on 16 GB", CARD_16, (848, 480, 121)),
            # Its sampling takes 11.0 GiB beside the VAE's 2.3.
            ("480 × 480 on 12 GB", CARD_12, (480, 480, 121)),
        ]
        for name, gpu, size in cases:
            with self.subTest(name):
                self.assertEqual(hunyuan_tile(*size, gpu), placement.TILE_FLOOR)
                self.assertIsNone(plan("HunyuanVideo-1.5", gpu, "lowest", size))

    def test_counts_the_tokens_of_the_mask_the_a6000_could_not_allocate(self):
        # PyTorch failed to allocate 5,259,657,216 bytes, its 2 MiB blocks' worth of a tokens × tokens bfloat16 mask.
        self.assertEqual(-(-HUNYUAN_TOKENS * HUNYUAN_TOKENS * 2 // 2**21) * 2**21, 5259657216)

    def test_covers_the_memory_hunyuanvideo_15s_decoder_took_for_121_frames(self):
        # Beside its weights and the CUDA context, on the A6000 in 256 × 256 tiles (placement.DECODE_PER_BYTE).
        self.assertGreaterEqual(placement.decode(121, (256, 256), 128, 2), (28810 - 272) * 2**20 - HUNYUAN["vae"])


if __name__ == "__main__":
    unittest.main()
