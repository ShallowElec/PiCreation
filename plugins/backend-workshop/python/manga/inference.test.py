"""Run in the manga environment: uv run --frozen --extra cpu python -IB inference.test.py."""

import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE)]
from inference import assign, decode, inspect, overlay, run


def prediction():
    # Magi sorts panels and text, but associations still index the unfiltered
    # text detections and characters arrive in DETR query order.
    return {
        'panels': [[100, -1, 201, 100], [0, 0, 100, 100]],
        'characters': [[20, 30, 80, 90], [140, 30, 180, 90]],
        'character_names': [None, '甲'],
        'texts': [[130, 3, 140, 10], [170, 12, 195, 30], [-1, 10, 30, 20]],
        'is_essential_text': [False, True, True],
        'text_character_associations': [[0, 0], [1, 1], [2, 0]],
        'ocr': ['THUD', 'First', 'Next'],
    }


class Transcript(unittest.TestCase):
    def test_associations_follow_manga_reading_order_not_detection_order(self):
        page, links, left = decode(prediction(), (200, 100), ['甲'], True)
        self.assertEqual(page['panels'], [[.5, 0, 1, 1], [0, 0, .5, 1]])
        self.assertEqual(page['characters'], [
            {'box': [.7, .3, .9, .9], 'name': '甲'}, {'box': [.1, .3, .4, .9]},
        ])
        self.assertEqual(page['dialogue'], [
            {'box': [.85, .12, .975, .3], 'text': 'First', 'speaker': '甲', 'panel': 0},
            {'box': [0, .1, .15, .2], 'text': 'Next', 'panel': 1},
        ])
        self.assertEqual(links, [0, 1])
        self.assertEqual(left, 65536 - 9)

    def test_disabled_ocr_keeps_boxes_without_guessing_speakers_or_panels(self):
        raw = prediction()
        raw.update(panels=[], character_names=['Other', 'Other'], text_character_associations=[[1, 0]])
        del raw['ocr']
        page, links, _ = decode(raw, (200, 100), [], False)
        self.assertEqual(page['dialogue'], [
            {'box': [.85, .12, .975, .3], 'text': ''}, {'box': [0, .1, .15, .2], 'text': ''},
        ])
        self.assertNotIn('name', page['characters'][0])
        self.assertEqual(links, [1, None])

    def test_a_slightly_lower_character_on_the_right_is_read_first_in_one_panel(self):
        raw = prediction() | {'panels': [[0, 0, 200, 100]], 'characters': [[10, 10, 50, 50], [150, 14, 180, 50]]}
        page, links, _ = decode(raw, (200, 100), ['甲'], True)
        self.assertEqual(page['characters'][0]['name'], '甲')
        self.assertEqual(links, [0, 1])

    def test_rejects_malformed_results_without_shifting_associations(self):
        for changes in [
            {'panels': [[0, 0, float('nan'), 1]]}, {'panels': [[0, 0, False, 2]]},
            {'panels': [[0, 0, 0, 12]]}, {'characters': [[1, 2], [0, 1, 2, 3]]},
            {'texts': None}, {'is_essential_text': [0, 1, 1]}, {'character_names': []},
            {'ocr': ['lost', 'text']}, {'ocr': ['', 'bad\0text', '']},
            {'text_character_associations': [[1, -1]]}, {'text_character_associations': [[1, 1], [1, 0]]},
            {'text_character_associations': [[3, 0]]}, {'text_character_associations': [[True, 0]]},
        ]:
            with self.subTest(changes=changes), self.assertRaises(SystemExit) as caught:
                decode(prediction() | changes, (200, 100), ['甲'], True)
            self.assertEqual(caught.exception.code, 9)

    def test_limits_count_utf16_units_across_pages_and_do_not_truncate(self):
        first = prediction() | {'ocr': ['', '𠮷' * 500, '']}
        _, _, left = decode(first, (200, 100), ['甲'], True, 1008)
        self.assertEqual(left, 8)
        for raw, budget in [
            (prediction(), left), (first | {'ocr': ['', '𠮷' * 501, '']}, 65536),
            (first | {'panels': [[1, 1, 10, 10]] * 129}, 65536),
            (first | {'characters': [[1, 1, 10, 10]] * 129}, 65536),
            (first | {'texts': [[1, 1, 10, 10]] * 129, 'is_essential_text': [True] * 129}, 65536),
        ]:
            with self.subTest(budget=budget), self.assertRaises(SystemExit) as caught:
                decode(raw, (200, 100), ['甲'], True, budget)
            self.assertEqual(caught.exception.code, 21)


class Artwork(unittest.TestCase):
    def test_bank_matches_clusters_exclusively_and_leaves_distant_faces_unnamed(self):
        import numpy as np

        # The first two detections are the same character. The third is
        # distinct but also close to the first reference, which is taken.
        costs = np.array([[.1, .9], [.2, .8], [.3, .4], [.9, .9], [.9, .8]])
        self.assertEqual(assign(costs, [0, 0, 1, 2, 3], ['Other', '乙']), ['Other', 'Other', '乙', None, None])

    def test_overlay_keeps_page_size_and_colour_away_from_detections(self):
        from PIL import Image

        page, links, _ = decode(prediction(), (200, 100), ['甲'], True)
        image = Image.new('RGB', (200, 100), 'pink')
        overlay(image, page, links)
        self.assertEqual(image.size, (200, 100))
        self.assertEqual(image.getpixel((60, 60)), (255, 192, 203))
        self.assertEqual(len({image.getpixel(at) for at in [(100, 60), (140, 60), (170, 24), (60, 60)]}), 4)


class Request(unittest.TestCase):
    def setUp(self):
        from PIL import Image

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.image = self.root / 'page.png'
        Image.new('RGB', (160, 200)).save(self.image)
        self.job = {'spec': {'kind': 'manga', 'names': [], 'ocr': True}, 'media': [str(self.image)],
                    'dir': str(self.root), 'width': 160, 'height': 200, 'device': 'cpu', 'seed': 1}

    def test_pages_and_terminal_reference_images_have_separate_limits(self):
        for count, names in [(13, []), (1, ['甲']), (14, ['a'] * 7), (16, ['a'] * 4), (2, ['  ']),
                             (2, ['a\nb']), (2, ['𠮷' * 41])]:
            with self.subTest(count=count, names=names), self.assertRaises(SystemExit) as caught:
                inspect(self.job | {'media': [str(self.image)] * count, 'spec': {'names': names, 'ocr': False}})
            self.assertEqual(caught.exception.code, 4)

    def test_checks_the_last_reference_image_before_loading_the_model(self):
        from PIL import Image

        small = self.root / 'small.png'
        Image.new('RGB', (9, 40)).save(small)
        self.job['media'].append(str(small))
        self.job['spec']['names'] = ['甲']
        with self.assertRaises(SystemExit) as caught:
            inspect(self.job)
        self.assertEqual(caught.exception.code, 20)

    def test_changed_upstream_module_is_rejected_before_import(self):
        module = self.root / 'module.py'
        module.write_text('raise RuntimeError()\n')
        self.job.update(files={'configuration_magiv2.py': str(module)}, hashes={'configuration_magiv2.py': '0' * 64})
        with self.assertRaises(SystemExit) as caught:
            run(self.job)
        self.assertEqual(caught.exception.code, 5)


if __name__ == '__main__':
    unittest.main()
