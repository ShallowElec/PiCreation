"""Run with Python 3.12, NumPy, Pillow and FFmpeg 6+; no weights or network required."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from clips import encode, encode_many, frames, probe
from worker import _result, picture, verified

FFMPEG = shutil.which('ffmpeg')


def triangle(path):
    vertices = struct.pack('<9f', -1, 0, 0, 1, 0, 0, 0, 2, 0)
    doc = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'mesh': 0}],
           'meshes': [{'primitives': [{'attributes': {'POSITION': 0}}]}],
           'buffers': [{'byteLength': 36}], 'bufferViews': [{'buffer': 0, 'byteLength': 36}],
           'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': 3, 'type': 'VEC3',
                          'min': [-1, 0, 0], 'max': [1, 2, 0]}]}
    metadata = json.dumps(doc).encode()
    metadata += b' ' * (-len(metadata) % 4)
    path.write_bytes(struct.pack('<4sIII4s', b'glTF', 2, 28 + len(metadata) + len(vertices), len(metadata), b'JSON')
                     + metadata + struct.pack('<I4s', len(vertices), b'BIN\0') + vertices)


class Workshop(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.out = self.base / 'out'
        self.out.mkdir()
        self.report = self.base / 'report.json'
        self.job = self.base / 'job.json'
        self.p = {'ffmpeg': '', 'dir': str(self.out), 'spec': {'kind': 'grade'}, 'kind': 'grade',
                  'check': False, 'seed': 0, 'device': 'cpu', 'media': [], 'width': 12, 'height': 10,
                  'files': {}, 'hashes': {}}
        plugin = self.base / 'python'
        (plugin / 'grade').mkdir(parents=True)
        for name in ('worker.py', 'clips.py'):
            shutil.copy(ROOT / name, plugin / name)
        shutil.copy(Path(__file__).with_name('adapter.py'), plugin / 'grade' / 'inference.py')
        self.command = [sys.executable, '-I', '-B', '-u', str(plugin / 'worker.py'), str(self.job)]

    def invoke(self, code=0):
        self.job.write_text(json.dumps(self.p), 'utf-8')
        process = subprocess.run(self.command, cwd=self.base, env={**os.environ, 'PYTHONPATH': str(self.base)},
                                 capture_output=True, timeout=10)
        self.assertEqual(process.returncode, code, process.stderr)
        self.assertEqual(process.stderr, b'')
        self.assertEqual(self.report.exists(), code == 0 and not self.p['check'])
        return process.stdout

    def still(self):
        path = self.base / 'source.png'
        Image.new('RGB', (12, 10), (1, 2, 3)).save(path)
        self.p['media'] = [str(path)]
        return path

    def video(self, *, variable=False):
        source = str(self.base / 'input.mp4')
        # Nine frames with B-frame reordering, a delayed tone, and a much shorter audio track.
        pts = ['-vf', 'setpts=PTS+2*gte(N\\,4)', '-fps_mode', 'passthrough'] if variable else []
        subprocess.run([FFMPEG, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=48x32:r=30000/1001:d=0.3',
                        '-itsoffset', '0.05', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=0.10',
                        *pts, '-c:v', 'mpeg4', '-bf', '2', '-c:a', 'aac', source], check=True, timeout=10)
        self.p.update(media=[source], ffmpeg=FFMPEG, width=48, height=32, fps=30000 / 1001, duration=0.3003)
        return source

    def audio(self, path):
        return subprocess.run([FFMPEG, '-v', 'error', '-i', path, '-map', '0:a:0', '-ar', '48000', '-ac', '1',
                               '-f', 's16le', 'pipe:1'], capture_output=True, timeout=10)

    def test_only_trusted_adapter_runs_and_check_writes_no_result_or_private_logs(self):
        self.still()
        (self.base / 'inference.py').write_text('raise SystemExit(90)', 'utf-8')
        self.p['check'] = True
        self.assertEqual(self.invoke(), b'progress 0.125000\n')
        self.assertEqual(list(self.out.iterdir()), [])
        self.p['check'] = False
        self.assertEqual(self.invoke(), b'progress 0.750000\n')
        self.assertEqual(json.loads(self.report.read_bytes())['outputs'],
                         [{'file': 'result.png', 'kind': 'image', 'width': 12, 'height': 10}])
        with Image.open(self.out / 'result.png') as result:
            self.assertEqual(result.getpixel((0, 0)), (1, 2, 3))

    def test_failures_and_invalid_outputs_never_publish_a_report_or_traceback(self):
        self.still()
        for action, code in [('deny', 27), ('oom', 6), ('runtime', 8), ('dns', 8), ('escape', 9),
                             ('wrong-size', 9), ('not-finite', 9)]:
            with self.subTest(action=action):
                self.p['spec']['action'] = action
                self.assertNotIn(b'source.png', self.invoke(code))

    def test_check_refuses_oversized_media_and_never_passes_unverified_files_to_adapters(self):
        source = self.still()
        self.p.update(check=True, width=8192, height=4096)
        self.invoke(3)
        self.p.update(width=12, height=10, files={'weights': str(source)})
        self.invoke(5)

    def test_motion_still_decodes_without_an_output_clock_and_requires_one_local_mesh_per_preview(self):
        adapter = self.base / 'python' / 'scene3d'
        adapter.mkdir()
        shutil.copy(Path(__file__).with_name('adapter.py'), adapter / 'inference.py')
        clip = self.video()
        del self.p['fps'], self.p['duration']
        mesh = self.base / 'subject.glb'
        triangle(mesh)
        # The current video preview can also be the donor, but is never the output clock.
        spec = {'kind': 'scene3d', 'objects': [{'rig': {'motion': 1}}], 'width': 128, 'height': 128,
                'output': 'image', 'fps': 3, 'seconds': 1, 'frame': 1}
        self.p.update(kind='scene3d', spec=spec, check=True, media=[clip, clip], meshes=[str(mesh)],
                      width=128, height=128)
        self.assertEqual(self.invoke(), b'progress 0.125000\n')
        valid = self.p
        for change, code in [({'ffmpeg': ''}, 7), ({'fps': 3, 'duration': 1}, 3), ({'meshes': []}, 4),
                             ({'meshes': [clip]}, 2), ({'meshes': ['subject.glb']}, 2),
                             ({'meshes': ['//remote/subject.glb']}, 2)]:
            with self.subTest(change=change):
                self.p = {**valid, **change}
                self.invoke(code)
        self.p = valid
        with mesh.open('r+b') as file:
            file.seek(-40, os.SEEK_END)
            file.write(b'JSON')
        self.invoke(2)

    def test_non_scene_worker_never_gets_mesh_inputs_or_publishes_an_unknown_mesh(self):
        self.still()
        mesh = self.base / 'source.glb'
        triangle(mesh)
        self.p['meshes'] = [str(mesh)]
        self.invoke(4)
        del self.p['meshes']
        shutil.copy(mesh, self.out / 'scene.glb')
        shutil.copy(self.p['media'][0], self.out / 'preview.png')
        with self.assertRaises(SystemExit) as caught:
            _result(self.p, {'outputs': [picture('preview.png', 12, 10)], 'mesh': 'scene.glb'})
        self.assertEqual(caught.exception.code, 9)

    def test_model_result_requires_a_single_matching_preview_and_a_contained_complete_glb(self):
        self.p.update(kind='model3d', width=768, height=768)
        Image.new('RGB', (768, 768), 'navy').save(self.out / 'preview.png')
        preview = picture('preview.png', 768, 768)
        mesh = self.out / 'scene.glb'
        triangle(mesh)
        result = {'outputs': [preview], 'mesh': mesh.name}
        self.assertEqual(json.loads(_result(self.p, result)), result)
        for bad in [{'outputs': [preview]}, {**result, 'mesh': '../scene.glb'}, {**result, 'studioData': {}},
                    {**result, 'outputs': [preview, preview]}, {**result, 'outputs': [{**preview, 'width': 128}]}]:
            with self.subTest(bad=bad), self.assertRaises(SystemExit) as caught:
                _result(self.p, bad)
            self.assertEqual(caught.exception.code, 9)
        mesh.write_bytes(mesh.read_bytes()[:-4])
        with self.assertRaises(SystemExit) as caught:
            _result(self.p, result)
        self.assertEqual(caught.exception.code, 9)

    def test_verified_stream_starts_at_byte_zero_and_rejects_substituted_assets(self):
        path = self.still()
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        with verified(path, digest) as stream:
            self.assertEqual(stream.read(), data)
        path.write_bytes(b'changed')
        with self.assertRaises(SystemExit) as caught:
            with verified(path, digest):
                self.fail('Substituted asset was exposed to the model loader')
        self.assertEqual(caught.exception.code, 5)

    def test_fractional_clock_and_delayed_audio_survive_real_worker_round_trip(self):
        self.video()
        self.invoke()
        item, = json.loads(self.report.read_bytes())['outputs']
        self.assertEqual(item['kind'], 'video')
        self.assertAlmostEqual(item['duration'], 0.3003)
        self.assertAlmostEqual(item['fps'], 30000 / 1001)
        output = self.out / item['file']
        self.assertEqual(probe(self.p, output), (48, 32, 30000 / 1001, 9))
        audio = self.audio(output)
        self.assertEqual(audio.returncode, 0, audio.stderr)
        pcm = np.frombuffer(audio.stdout, dtype='<i2')
        self.assertAlmostEqual(len(pcm), 14414, delta=1)
        self.assertLess(np.max(np.abs(pcm[:1000])), 100)
        self.assertGreater(np.max(np.abs(pcm[3200:6000])), 1000)
        self.assertLess(np.max(np.abs(pcm[-1500:])), 100)

    def test_transparent_primary_retains_each_alpha_plane_and_only_primary_gets_audio(self):
        source = self.video()
        mask = np.arange(48 * 32, dtype=np.uint8).reshape(32, 48)

        def groups():
            for i, frame in enumerate(frames(self.p, source)):
                plane = np.roll(mask, i, axis=1)
                yield np.dstack((frame, plane)), np.repeat(plane[:, :, None], 3, axis=2), frame[:, ::-1]

        result = encode_many(self.p, ['cut.webm', 'mask.webm', 'foreground.webm'], groups(), 30000 / 1001, source)
        for index, item in enumerate(result):
            path = self.out / item['file']
            self.assertEqual(probe(self.p, path), (48, 32, 30000 / 1001, 9))
            self.assertEqual(self.audio(path).returncode == 0, index == 0)
        decoded = list(frames(self.p, self.out / 'cut.webm', alpha=True))
        for i, image in enumerate(decoded):
            self.assertEqual(image.shape, (32, 48, 4))
            np.testing.assert_array_equal(image[:, :, 3], np.roll(mask, i, axis=1))

    def test_silent_input_stays_silent_and_shape_preserving(self):
        self.p['ffmpeg'] = FFMPEG
        pixels = np.full((17, 25, 3), 120, np.uint8)
        encode(self.p, 'silent.webm', [pixels] * 3, 12)
        source = self.out / 'silent.webm'
        encode(self.p, 'copy.webm', frames(self.p, source, alpha=True), 12, audio=source)
        copy = self.out / 'copy.webm'
        self.assertEqual(probe(self.p, copy), (25, 17, 12, 3))
        self.assertNotEqual(self.audio(copy).returncode, 0)
        self.assertEqual([f.shape for f in frames(self.p, copy, alpha=True)], [(17, 25, 3)] * 3)

    def test_variable_timing_is_not_silently_resampled(self):
        path = self.video(variable=True)
        with self.assertRaises(SystemExit) as caught:
            probe({'ffmpeg': FFMPEG}, path)
        self.assertEqual(caught.exception.code, 3)

    def test_first_source_must_match_the_size_and_clock_used_for_editing(self):
        path = self.video()
        self.assertEqual(probe({**self.p, 'fps': 29.975}, path)[2], 30000 / 1001)
        for stale in ({'width': 24}, {'fps': 30}, {'duration': 0.32}):
            with self.subTest(stale=stale), self.assertRaises(SystemExit) as caught:
                probe({**self.p, **stale}, path)
            self.assertEqual(caught.exception.code, 3)

    def test_missing_or_extra_model_frames_cannot_change_the_source_duration(self):
        source = self.video()
        frame = np.zeros((32, 48, 3), np.uint8)
        for count in (8, 10):
            with self.subTest(count=count), self.assertRaises(SystemExit) as caught:
                encode(self.p, f'changed{count}.webm', [frame] * count, self.p['fps'], source)
            self.assertEqual(caught.exception.code, 9)

    def test_closed_child_pipe_does_not_overwrite_a_previous_output_or_hang(self):
        self.p['ffmpeg'] = FFMPEG
        existing = self.out / 'keep.webm'
        existing.write_bytes(b'keep')
        with self.assertRaises(SystemExit) as caught:
            encode(self.p, existing.name, [np.zeros((512, 512, 3), np.uint8)] * 3, 24)
        self.assertEqual(caught.exception.code, 7)
        self.assertEqual(existing.read_bytes(), b'keep')

    @unittest.skipUnless(os.name == 'posix', 'Windows cancellation uses the host process tree')
    def test_cancellation_reaps_both_live_codec_children_and_publishes_no_report(self):
        self.video()
        self.p['spec']['action'] = 'cancel'
        self.job.write_text(json.dumps(self.p), 'utf-8')
        with subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            try:
                self.assertEqual(process.stdout.readline(), b'progress 0.500000\n')
                process.terminate()
                self.assertEqual(process.wait(timeout=5), 143)
            finally:
                if process.poll() is None:
                    process.kill()
        self.assertTrue((self.out / 'reaped').exists())
        self.assertFalse(self.report.exists())


if __name__ == '__main__':
    unittest.main()
