"""
How much memory a video run needs, how its pipeline is placed for it, and how much system memory the process has. It
takes plain numbers, so it runs and is tested without PyTorch or a GPU; server.py reads them off the loaded pipeline.
"""

import os

GiB = 2**30
# What every video run needs on the GPU besides the weights: the activations of its sampling, and the VAE's decode,
# which tiles each frame's picture.
FLOOR = 6 * GiB
# What HunyuanVideo-1.5's VAE decoder takes at its peak beside its weights, in bytes of its widest activation: one
# tile's frames at full size with the 128 channels of its last block. Decoding 121 frames in 256 × 256 tiles on an
# A6000 with room to spare, the process held 28,810 MiB (nvidia-smi): less the 272 MiB CUDA context and the VAE's
# 2.35 GiB, about 13.5 such bytes, rounded up here. The decoder squeezes into about 9 (capped with
# set_per_process_memory_fraction on an RTX 4090 Laptop, one tile, 17 to 57 frames), but then the allocator runs at its
# cap, freeing its cache and retrying: on a simulated 24 GB card it peaked within 50 MiB of the cap. Estimating the
# cached peak keeps a decode it lets through clear of the cap.
DECODE_PER_BYTE = 14
# The part of the GPU's memory that no run counts on is this plus a hundredth of the card (reserve): the CUDA context,
# which a card's total includes, 272 MiB on the A6000 with PyTorch 2.14 and CUDA 13.0, here with room for GPUs with more
# SMs and for other drivers; and the hundredth for the allocator's fragments.
CONTEXT = 384 * 2**20
# The smallest square tile HunyuanVideo-1.5's VAE decodes in, in pixels: half its own 256. A smaller tile is mostly the
# band its neighbours blend over, and takes four times the decoder's passes and more.
TILE_FLOOR = 128
# The placements from fastest to most frugal: the whole pipeline on the GPU, one model at a time, groups of layers.
PLACEMENTS = ("gpu", "model", "group")
# A cgroup limit this large is none: cgroup v1 writes "no limit" as the largest page-aligned 64-bit number.
UNLIMITED = 2**60


def video_tokens(width, height, frames, spatial, temporal, patch):
    """
    The tokens a transformer sees for a video: its latent frames (the first, then one per `temporal` frames) and latent
    pixels (one per `spatial` × `spatial`), divided into the transformer's `patch` of (frames, height, width).
    """
    t, h, w = patch
    return ((frames - 1) // temporal + 1) // t * (height // spatial // h) * (width // spatial // w)


def decode(frames, tile, channels, dtype_bytes):
    """
    What a VAE decoder that decodes all `frames` of a tile at once, as HunyuanVideo-1.5's does, takes beside its
    weights: its `tile` is (height, width) pixels, and its last block, at that size, has `channels` channels.
    """
    return DECODE_PER_BYTE * frames * tile[0] * tile[1] * channels * dtype_bytes


def need(tokens=None, dtype_bytes=2, decoded=0):
    """
    What a run needs on the GPU beside the weights: the more of what its sampling and its decode (`decoded`) take, as
    the one ends before the other starts. Sampling takes the floor, plus, for a transformer that builds a dense
    attention mask over its `tokens` (video and text), what the masks take at the peak. diffusers' HunyuanVideo-1.5
    makes two boolean tokens × tokens masks in each attention (the row repeated, and its `&` with its transpose);
    PyTorch's scaled_dot_product_attention turns the mask into an additive one in the queries' dtype, and its
    memory-efficient kernel copies that again with its last dimension padded to a multiple of 16, unless it is one
    already.
    """
    return max(FLOOR + (tokens * tokens * (2 + 2 * dtype_bytes) if tokens else 0), decoded)


def reserve(total):
    """What of a GPU with `total` memory the fit checks leave aside: the CUDA context and the allocator's slack."""
    return CONTEXT + total // 100


def tile(budget, frames, size, largest, step, channels, dtype_bytes):
    """
    The square tile, in pixels, that a VAE decoding all `frames` of each tile at once decodes a video of `size`
    (height, width) in: the largest from `largest` down by `step` whose decode, as `decode` estimates it, takes at most
    `budget`, and TILE_FLOOR when none does, which `plan` then refuses. A tile only splits a side longer than it.
    """
    height, width = size
    t = largest
    while t - step >= TILE_FLOOR and decode(frames, (min(height, t), min(width, t)), channels, dtype_bytes) > budget:
        t -= step
    return t


def least(sizes, needed):
    """The GPU memory the most frugal placement, groups of layers, still takes: the VAE stays whole on the GPU."""
    return sizes.get("vae", 0) + needed


def gb(n):
    """`n` bytes in whole GB of 2^30 bytes, to the nearest, halves up, as host/request.ts says them to the user."""
    return int(n / GiB + 0.5)


def refusal(needed, total, width, height, frames):
    """What the server says of a run of `width` × `height` and `frames` frames that `needed` more than the GPU's `total`."""
    return f"needs about {gb(needed)} GB of GPU memory at {width}×{height}, {frames} frames; the GPU has {gb(total)} GB"


def plan(sizes, needed, free, total, vram):
    """
    How to place a pipeline whose models weigh `sizes` (bytes by component name) for a run that needs `needed` beside
    them: the fastest of PLACEMENTS whose peak fits the `free` GPU memory and that the user's `vram` allows (`low` keeps
    at most one model on the GPU, `lowest` groups of layers). None when even groups of layers do not fit in the GPU's
    `total` memory, which nothing could free. Each check leaves the GPU's reserve aside.
    """
    room = reserve(total)
    if least(sizes, needed) > total - room:
        return None
    if vram == "auto" and sum(sizes.values()) + needed < free - room:
        return "gpu"
    if vram != "lowest" and max(sizes.values()) + needed < free - room:
        return "model"
    return "group"


def system_memory(reported, root="/"):
    """
    The system memory the process can still take: the least of `reported` (psutil's available memory) and what the
    process's memory cgroups leave it. psutil reads /proc/meminfo, which in a container shows the host's memory, while
    the container's limit is in its cgroup.
    """
    try:
        with open(os.path.join(root, "proc/self/cgroup"), encoding="utf-8") as file:
            lines = file.read().splitlines()
    except FileNotFoundError:
        # Not Linux: there are no cgroups.
        return reported
    left = [reported]
    # A line `0::path` is the cgroup v2 one; v1 lines name their controllers. Where v1 has the memory controller, as on
    # hybrid systems, the v2 cgroup has no memory files, so it adds nothing.
    for line in lines:
        _, controllers, path = line.split(":", 2)
        if controllers == "":
            left += cgroup_left(os.path.join(root, "sys/fs/cgroup"), path, V2)
        elif "memory" in controllers.split(","):
            left += cgroup_left(os.path.join(root, "sys/fs/cgroup/memory"), path, V1)
    return min(left)


# The files of a memory cgroup: its limit, the memory charged to it, and the line of memory.stat that counts the page
# cache the kernel would reclaim before it kills.
V1 = ("memory.limit_in_bytes", "memory.usage_in_bytes", "total_inactive_file")
V2 = ("memory.max", "memory.current", "inactive_file")


def cgroup_left(mount, path, files):
    """
    What each limit on the cgroup at `path` under `mount` and on those above it leaves: the limit less the memory
    charged, not counting inactive page cache, as Kubernetes counts a container's working set. Inside a container the
    mount's root is the container's own cgroup, whatever path the process has outside it, so the folders that do not
    exist are skipped.
    """
    parts = [part for part in path.split("/") if part]
    left = []
    for depth in range(len(parts), -1, -1):
        folder = os.path.join(mount, *parts[:depth])
        try:
            with open(os.path.join(folder, files[0]), encoding="utf-8") as file:
                limit = file.read().strip()
            with open(os.path.join(folder, files[1]), encoding="utf-8") as file:
                charged = int(file.read())
            with open(os.path.join(folder, "memory.stat"), encoding="utf-8") as file:
                stat = dict(line.split() for line in file if line.strip())
        except FileNotFoundError:
            # Not this process's cgroup in this mount, or the root cgroup of cgroup v2, which has no limit.
            continue
        if limit != "max" and int(limit) < UNLIMITED:
            left.append(int(limit) - charged + int(stat.get(files[2], 0)))
    return left
