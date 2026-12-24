"""hole.py: where each hole of a mask is looked at to fill it."""

import os
import sys
import unittest

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import hole  # noqa: E402


class Holes(unittest.TestCase):
    def test_tells_apart_the_marks_that_do_not_touch(self):
        grid = ["##..", "..#.", "....", "#..#"]
        boxes = hole.holes([[cell == "#" for cell in row] for row in grid])
        self.assertEqual(sorted(boxes), [(0, 0, 3, 2), (0, 3, 1, 4), (3, 3, 4, 4)])


class Squares(unittest.TestCase):
    def test_shows_a_hole_with_the_picture_round_it(self):
        for what, box, picture, square in [
            ("a small one, at the pixels it has", (900, 900, 1000, 1000), (2000, 2000), (694, 694, 1206, 1206)),
            ("one near a corner, moved in", (10, 1900, 410, 1990), (2000, 2000), (0, 1200, 800, 2000)),
            ("one larger than half the picture: all of it", (300, 200, 1500, 900), (2000, 1000), (0, 0, 2000, 1000)),
            ("a very thin one, by its length", (200, 990, 1200, 994), (2000, 2000), (0, 0, 2000, 2000)),
            ("one of a picture smaller than the square", (10, 10, 60, 60), (300, 700), (0, 0, 300, 512)),
        ]:
            with self.subTest(what):
                self.assertEqual(hole.squares([box], *picture), [square])

    def test_fills_two_far_apart_one_by_one_and_two_that_see_each_other_together(self):
        left, right, near = (100, 100, 200, 200), (1700, 100, 1800, 200), (400, 100, 500, 200)
        self.assertEqual(hole.squares([left, right], 2000, 2000), [(0, 0, 512, 512), (1488, 0, 2000, 512)])
        self.assertEqual(hole.squares([left, near], 2000, 2000), [(0, 0, 800, 800)])


if __name__ == "__main__":
    unittest.main()
