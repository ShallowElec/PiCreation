"""
Where a hole is looked at to fill it. The model sees 512 × 512 pixels, so each hole is cut out in a square of its own
with enough of the picture round it to go on from: the closer the square, the finer what fills the hole; the wider, the
more there is to go by. Holes whose squares reach into one another are filled together, for a thing about to go must
not be what another hole is filled from; those further apart one after the other.
"""

# The side of a square, by the longer side of its hole, and the least it has, in pixels.
TIMES = 2
LEAST = 512


def holes(grid):
    """The box (left, top, right, bottom, the last two beyond it) of each group of true cells that touch in `grid`, its rows."""
    left = {(x, y) for y, row in enumerate(grid) for x, cell in enumerate(row) if cell}
    found = []
    while left:
        group = [left.pop()]
        for x, y in group:
            for near in [(x + dx, y + dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1)]:
                if near in left:
                    left.remove(near)
                    group.append(near)
        xs, ys = zip(*group)
        found.append((min(xs), min(ys), max(xs) + 1, max(ys) + 1))
    return found


def square(box, width, height):
    """
    The square the hole in `box` is filled in: round its middle, or as near to that as the picture's edges let it. Of a
    picture smaller than the square it is all there is that way.
    """
    left, top, right, bottom = box
    side = max(LEAST, TIMES * max(right - left, bottom - top))

    def span(low, high, limit):
        length = min(side, limit)
        start = min(max(0, (low + high - length) // 2), limit - length)
        return start, start + length

    (x0, x1), (y0, y1) = span(left, right, width), span(top, bottom, height)
    return x0, y0, x1, y1


def meet(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def squares(boxes, width, height):
    """The squares to fill the holes in `boxes` in, those that reach into each other's as one."""
    apart = []
    for box in boxes:
        # What it is joined with makes a larger square, which may reach a further one.
        while near := [other for other in apart if meet(square(box, width, height), other) or meet(box, square(other, width, height))]:
            apart = [other for other in apart if other not in near]
            box = tuple(pick(side) for pick, side in zip((min, min, max, max), zip(box, *near)))
        apart.append(box)
    return [square(box, width, height) for box in apart]
