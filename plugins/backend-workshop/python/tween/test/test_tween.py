"""uv run --extra cpu python -B -m unittest discover -s test. Optional tests use supplied local assets."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image, ImageDraw
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from clips import frames, probe
from inference import drawings, inspect, run, synthesize
from matching import Graph, SuperPoint, junctions
from tps import coarse_frames, displacement

ROOT = Path(__file__).resolve().parents[2]
FFMPEG = os.environ.get('PICREATION_FFMPEG')
TPS = os.environ.get('PICREATION_TWEEN_TPS')
GLUE = os.environ.get('PICREATION_TWEEN_GLUESTICK')
POINT = os.environ.get('PICREATION_TWEEN_SUPERPOINT')


class Geometry(unittest.TestCase):
    def test_features_at_a_tile_boundary_match_the_same_region_on_a_single_page(self):
        # A geometric invariant for any filter weights; no checkpoint is needed.
        with torch.random.fork_rng(devices=[]), torch.inference_mode():
            torch.manual_seed(24)
            network = SuperPoint().eval()
            page = torch.rand(1, 1, 64, 864)
            heat, desc = network(page)
            region, local = network(page[..., 672:])
            torch.testing.assert_close(heat[..., 736:800], region[..., 64:128])
            torch.testing.assert_close(desc[..., 92:100], local[..., 8:16])

    def test_reordering_keypoints_does_not_change_the_corresponding_junction_features(self):
        with torch.random.fork_rng(devices=[]), torch.inference_mode():
            torch.manual_seed(8)
            graph = Graph().eval()
            features, lines = torch.randn(1, 256, 5), torch.randn(1, 256, 6)
            ends = torch.tensor([0, 1, 1, 2, 2, 0])
            order = torch.tensor([3, 2, 1, 4, 0])
            left, right = graph(features, features[:, :, order], (lines, ends), (lines, order.argsort()[ends]))
            torch.testing.assert_close(left[:, :, order], right)

    def test_tps_passes_through_a_moving_center_without_moving_the_corners(self):
        axis = torch.linspace(0, 1, 5)
        grid = torch.stack(torch.meshgrid(axis, axis, indexing='xy'), -1)
        targets = grid[[0, 0, 4, 4, 2], [0, 4, 0, 4, 2]]
        sources = targets.clone()
        sources[-1] = torch.tensor([0.25, 0.75])
        positions = grid + displacement(sources, targets, grid)
        torch.testing.assert_close(positions[[0, 0, 4, 4, 2], [0, 4, 0, 4, 2]], sources)
        self.assertLess(positions[2, 1, 0], 0.25)

    def test_both_strokes_land_in_the_same_place_at_each_requested_instant(self):
        first = torch.zeros(1, 1, 64, 96)
        first[:, :, 21:35, 18:21] = 1
        last = first.roll((8, 32), (2, 3))
        a = torch.tensor([[0.1, 0.1], [0.5, 0.1], [0.33, 0.8]])
        b = a + torch.tensor([32 / 96, 8 / 64])
        centers = []
        for _, pair, _ in coarse_frames(first, last, (a, b), 3):
            left, right = [(stroke[0, 0] > 0.5).nonzero().float().mean(0) for stroke in pair]
            torch.testing.assert_close(left, right, atol=0.6, rtol=0)
            centers.append(left)
        torch.testing.assert_close(torch.stack(centers), torch.tensor([[29.5, 27], [31.5, 35], [33.5, 43]]),
                                   atol=0.6, rtol=0)

    def test_line_endpoints_form_one_junction_even_when_only_adjacent_pairs_touch(self):
        endpoints = np.array([[1, 0], [20, 20], [4, 0], [35, 40], [7, 0], [70, 40]], np.float32)
        points, scores, ids = junctions(endpoints, np.array([0.1, 0.5, 0.9]))
        np.testing.assert_array_equal(points[ids[::2]], [[4, 0]] * 3)
        np.testing.assert_allclose(scores[ids], [0.5, 0.1, 0.5, 0.5, 0.5, 0.9])


class Tween(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.out = self.root / 'out'
        self.out.mkdir()
        inputs = []
        for offset in (0, 32):
            image = Image.new('RGBA', (173, 119), (0, 0, 0, 0))
            pen = ImageDraw.Draw(image)
            pen.ellipse((24 + offset, 12, 100 + offset, 90), outline='black', width=3)
            for x in (45, 77):
                pen.ellipse((x + offset, 35, x + offset + 6, 44), fill='black')
            pen.arc((44 + offset, 43, 84 + offset, 73), 5, 170, 'black', 3)
            pen.line([(34 + offset, 103), (62 + offset, 90), (93 + offset, 103)], 'black', 3)
            path = self.root / f'{offset}.png'
            image.save(path)
            inputs.append(str(path))
        self.job = {
            'kind': 'tween', 'spec': {'kind': 'tween', 'count': 3, 'fps': 7}, 'check': False,
            'width': 173, 'height': 119, 'fps': 7, 'duration': 5 / 7, 'seed': 42, 'device': 'cpu',
            'media': inputs, 'dir': str(self.out), 'ffmpeg': FFMPEG,
            'files': {'weights': TPS, 'gluestick': GLUE, 'superpoint': POINT},
            'hashes': {
                'weights': 'd64b41a34febe312448b4e7d134ab7bff472c5ef872b350daa8ce146a4b15e74',
                'gluestick': '5a7013a1987978c23d71f338f3673d80f9090c4791a955c2f9e1ed4f4dbb3207',
                'superpoint': '52b6708629640ca883673b5d5c097c4ddad37d8048b33f09c8ca0d69db12c40e',
            },
        }

    def test_duration_includes_both_endpoints_at_the_requested_rate(self):
        inspect(self.job)
        for change in [{'duration': 3 / 7}, {'fps': 8}]:
            with self.subTest(change=change), self.assertRaises(SystemExit) as error:
                inspect({**self.job, **change})
            self.assertEqual(error.exception.code, 3)

    def test_preflight_checks_the_actual_dimensions_of_the_final_drawing(self):
        Image.new('L', (174, 119)).save(self.job['media'][1])
        with self.assertRaises(SystemExit) as error:
            inspect(self.job)
        self.assertEqual(error.exception.code, 3)

    def test_frame_count_and_rate_require_integers_in_the_editor_range(self):
        for count, fps in [(0, 12), (13, 1), (True, 7), (1, 31), (1, 0), (1, 7.5)]:
            with self.subTest(count=count, fps=fps), self.assertRaises(SystemExit) as error:
                inspect({**self.job, 'spec': {'kind': 'tween', 'count': count, 'fps': fps}})
            self.assertEqual(error.exception.code, 4)

    def test_unverified_matcher_is_refused_before_encoding(self):
        self.job['files']['superpoint'] = self.job['media'][0]
        with self.assertRaises(SystemExit) as error:
            run(self.job)
        self.assertEqual(error.exception.code, 5)
        self.assertFalse(any(self.out.iterdir()))

    def _check_sequence(self, outputs):
        preview, *images = outputs
        self.assertEqual([o['kind'] for o in outputs], ['video', 'image', 'image', 'image'])
        self.assertEqual((preview['duration'], preview['fps']), (5 / 7, 7))
        path = str(self.out / preview['file'])
        self.assertEqual(probe(self.job, path), (173, 119, 7, 5))
        decoded = [rgb[:, :, 0].astype(float) for rgb in frames(self.job, path)]
        centers = [np.where(frame < 128)[1].mean() for frame in decoded]
        np.testing.assert_allclose(centers, 62 + 8 * np.arange(5), atol=4)
        self.assertTrue(np.all(np.diff(centers) > 0))
        for i, image in enumerate(images, 1):
            with Image.open(self.out / image['file']) as page:
                self.assertEqual((page.size, page.format), ((173, 119), 'PNG'))
                self.assertLess(np.abs(np.asarray(page) - decoded[i]).mean(), 3)

    @unittest.skipUnless(TPS and FFMPEG, 'set PICREATION_TWEEN_TPS and PICREATION_FFMPEG for the local TPS checkpoint')
    def test_official_synthesis_tracks_a_known_motion_on_an_odd_transparent_page(self):
        inspect(self.job)
        with torch.inference_mode():
            pages, _, tensors = drawings(self.job)
            points = torch.tensor([[45., 35.], [77., 35.], [62., 90.], [84., 55.]])
            size = torch.tensor([176., 128.])
            pairs = points / size, (points + torch.tensor([32., 0.])) / size
            self._check_sequence(synthesize(self.job, pages, tensors, pairs)['outputs'])

    @unittest.skipUnless(TPS and GLUE and POINT and FFMPEG,
                         'also set PICREATION_TWEEN_GLUESTICK and PICREATION_TWEEN_SUPERPOINT for authorized local use')
    def test_official_offline_worker_matches_and_encodes_in_order(self):
        job = self.root / 'job.json'
        job.write_text(json.dumps(self.job), encoding='utf-8')
        subprocess.run([sys.executable, '-IBu', str(ROOT / 'worker.py'), str(job)], cwd=self.root, check=True)
        self._check_sequence(json.loads((self.root / 'report.json').read_text('utf-8'))['outputs'])
