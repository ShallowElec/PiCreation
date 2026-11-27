"""
How much memory a video run needs, how its pipeline is placed for it, and how much system memory the process has. It
takes plain numbers, so it runs and is tested without PyTorch or a GPU; server.py reads them off the loaded pipeline.
"""

import os

GiB = 2**30
# What every video run needs on the GPU besides the weights: the activations of its sampling, and the VAE's decode,
# which tiles each frame's picture.
FLOOR = 6 * GiB
# What HunyuanVideo-1.5's VAE decoder takes at its peak beside its weights, in bytes of its widest activation: one tile's
# frames at full size with the 128 channels of its last block. Capped with set_per_process_memory_fraction, its decoder
# (random weights, bfloat16, one 256 × 256 tile, RTX 4090 Laptop) fitted at the least in 2.4, 4.8 and 8.2 GiB for 17, 33
# and 57 frames, about 9 such bytes; 10 leaves room for other GPUs' convolution algorithms. Unlimited, PyTorch's cache
# grew to about 13.6, so 121 frames, with the VAE's weights, come close to the 28,810 MiB nvidia-smi showed while they decoded
# on an A6000 with room to spare.
DECODE_PER_BYTE = 10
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


def least(sizes, needed):
    """The GPU memory the most frugal placement, groups of layers, still takes: the VAE stays whole on the GPU."""
    return sizes.get("vae", 0) + needed


def plan(sizes, needed, free, total, vram):
    """
    How to place a pipeline whose models weigh `sizes` (bytes by component name) for a run that needs `needed` beside
    them: the fastest of PLACEMENTS whose peak fits the `free` GPU memory and that the user's `vram` allows (`low` keeps
    at most one model on the GPU, `lowest` groups of layers). None when even groups of layers do not fit in the GPU's
    `total` memory, which nothing could free.
    """
    if least(sizes, needed) > total:
        return None
    if vram == "auto" and sum(sizes.values()) + needed < free:
        return "gpu"
    if vram != "lowest" and max(sizes.values()) + needed < free:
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
