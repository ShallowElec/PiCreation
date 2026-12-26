"""Reduce StarVector's untrusted text to editable geometry. Only rebuilt paths reach resvg."""

import math
import re
from xml.etree.ElementTree import Element, ParseError, SubElement, tostring

import resvg_py
from defusedxml.ElementTree import fromstring
from fontTools.misc.transform import Identity
from fontTools.pens.recordingPen import RecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.svgLib.path import parse_path
from fontTools.svgLib.path.arc import EllipticalArc
from fontTools.svgLib.path.shapes import PathBuilder
from PIL import ImageColor

SVG = "http://www.w3.org/2000/svg"
LIMIT = 96 * 1024
NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
PAINT = re.compile(r"none|#[0-9a-fA-F]{6}")
ARITY = {"M": 2, "L": 2, "Q": 4, "C": 6, "Z": 0}
COMMAND = {"moveTo": "M", "lineTo": "L", "qCurveTo": "Q", "curveTo": "C", "closePath": "Z"}
ATTRS = {
    "svg": {"viewBox", "width", "height", "preserveAspectRatio", "version", "x", "y"},
    "g": set(),
    "path": {"d"},
    "rect": {"x", "y", "width", "height", "rx", "ry"},
    "circle": {"cx", "cy", "r"},
    "ellipse": {"cx", "cy", "rx", "ry"},
    "line": {"x1", "x2", "y1", "y2"},
    "polygon": {"points"},
    "polyline": {"points"},
}
STYLE = {"fill", "fill-opacity", "fill-rule", "color", "stroke", "stroke-width", "stroke-opacity",
         "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "opacity"}


def check_geometry(ok):
    if not ok:
        raise ValueError("Invalid or unsupported vector geometry")


def validate(art, width, height):
    """Validate edits independently of the host; no CSS, references or implicit path commands."""
    check_geometry(isinstance(art, dict) and art.keys() == {"width", "height", "paths"})
    check_geometry(type(art["width"]) in (int, float) and type(art["height"]) in (int, float))
    check_geometry((art["width"], art["height"]) == (width, height))
    check_geometry(0 < width <= 8192 and 0 < height <= 8192 and width * height <= 4096**2)
    check_geometry(isinstance(art["paths"], list) and 1 <= len(art["paths"]) <= 512)
    total = 0
    for path in art["paths"]:
        check_geometry(isinstance(path, dict) and path.keys() == {"d", "weight", "opacity", "rule", "fill", "stroke"})
        for key in ("fill", "stroke"):
            check_geometry(isinstance(path[key], str) and PAINT.fullmatch(path[key]))
        check_geometry(path["rule"] in ("evenodd", "nonzero"))
        for key, limit in (("weight", 1024), ("opacity", 1)):
            check_geometry(type(path[key]) in (int, float) and 0 <= path[key] <= limit)
        d = path["d"]
        check_geometry(isinstance(d, str) and d.startswith("M ") and not d[-1].isspace())
        total += len(d)
        check_geometry(total <= LIMIT and re.fullmatch(r"[-+.0-9eEMLQCZ \t\r\n]+", d))
        tokens = iter(d.split())
        for op in tokens:
            check_geometry(op in ARITY)
            for _ in range(ARITY[op]):
                token = next(tokens, "")
                check_geometry(NUMBER.fullmatch(token) and abs(float(token)) <= 65536)


def raster(art, width, height):
    validate(art, width, height)
    svg = Element("svg", xmlns=SVG, width=str(width), height=str(height), viewBox=f"0 0 {width} {height}")
    for path in art["paths"]:
        SubElement(svg, "path", d=path["d"], fill=path["fill"], stroke=path["stroke"], opacity=str(path["opacity"]),
                   **{"stroke-width": str(path["weight"]), "fill-rule": path["rule"]})
    return resvg_py.svg_to_bytes(svg_string=tostring(svg, encoding="unicode"), skip_system_fonts=True)


def _number(text):
    check_geometry(NUMBER.fullmatch(text))
    n = float(text)
    check_geometry(abs(n) <= 65536)
    return n


def _numbers(text):
    return [_number(v) for v in re.split(r"\s*,\s*|\s+", text.strip())]


def _length(text, extent):
    return _number(text[:-1]) * extent / 100 if text.endswith("%") else _number(text.removesuffix("px"))


def _matrix(base, transform):
    if not transform:
        return base
    # SVG lists compose left-to-right; accept only complete, numeric functions.
    pos = 0
    for match in re.finditer(r"([a-zA-Z]+)\(([^()]*)\)", transform):
        check_geometry(transform[pos:match.start()].strip() in ("", ","))
        pos = match.end()
        name, args = match.groups()
        v = _numbers(args)
        if name == "translate" and len(v) in (1, 2):
            base = base.translate(*v)
        elif name == "scale" and len(v) in (1, 2):
            base = base.scale(*v)
        elif name == "rotate" and len(v) in (1, 3):
            x, y = v[1:] if len(v) == 3 else (0, 0)
            base = base.translate(x, y).rotate(math.radians(v[0])).translate(-x, -y)
        elif name == "matrix" and len(v) == 6:
            base = base.transform(v)
        elif name in ("skewX", "skewY") and len(v) == 1:
            angle = math.radians(v[0])
            base = base.skew(angle) if name == "skewX" else base.skew(y=angle)
        else:
            raise ValueError("Unsupported transform")
    check_geometry(pos and not transform[pos:].strip() and all(map(math.isfinite, base)))
    return base


def _viewport(attrs, width, height):
    # StarVector sees a white square. Undo exactly the integer pad used by the image processor.
    side = max(width, height)
    vw = _length(attrs.get("width", "100%"), side)
    vh = _length(attrs.get("height", "100%"), side)
    check_geometry(vw > 0 and vh > 0)
    x, y, w, h = _numbers(attrs["viewBox"]) if "viewBox" in attrs else (0, 0, vw, vh)
    check_geometry(w > 0 and h > 0)
    aspect = attrs.get("preserveAspectRatio", "xMidYMid meet")
    check_geometry(aspect in ("xMidYMid", "xMidYMid meet", "none"))
    sx, sy = side / w, side / h
    if aspect != "none":
        sx = sy = min(sx, sy)
    dx = (side - w * sx) / 2 - (side - width) // 2
    dy = (side - h * sy) / 2 - (side - height) // 2
    return Identity.translate(dx, dy).scale(sx, sy).translate(-x, -y), (w, h, math.hypot(w, h) / math.sqrt(2))


def _shape(tag, attrs, extent):
    if tag == "path":
        d = attrs.get("d", "").strip()
        # fontTools' tokenizer ignores unrecognized characters. Reject gaps before parsing.
        check_geometry(d.startswith(("M", "m")) and len(d) <= LIMIT)
        check_geometry(not re.search(r",\s*(?:,|[a-zA-Z]|$)|[a-zA-Z]\s*,", d))
        check_geometry(re.fullmatch(r"[MmLlHhVvCcSsQqTtAaZz,\s]*", NUMBER.sub("", d)))
        return d
    if tag in ("polygon", "polyline"):
        pts = _numbers(attrs.get("points", ""))
        check_geometry(len(pts) % 2 == 0 and len(pts) >= (6 if tag == "polygon" else 4))
        return "M " + " ".join(map(str, pts)) + (" Z" if tag == "polygon" else "")
    w, h, diagonal = extent
    values = {}
    for key in ATTRS[tag] & attrs.keys():
        size = diagonal if key == "r" else w if "x" in key or key == "width" else h
        values[key] = _length(attrs[key], size)
    for key in {"rect": ("width", "height"), "circle": ("r",), "ellipse": ("rx", "ry")}.get(tag, ()):
        check_geometry(values.get(key, 0) > 0)
    if tag == "rect":
        rx, ry = values.get("rx", values.get("ry", 0)), values.get("ry", values.get("rx", 0))
        check_geometry(min(rx, ry) >= 0)
        values["rx"] = min(rx, values["width"] / 2) if ry else 0
        values["ry"] = min(ry, values["height"] / 2) if rx else 0
    builder = PathBuilder()
    builder.add_path_from_element(Element(tag, values))
    return builder.paths[0] + (" Z" if tag in ("circle", "ellipse") else "")


class _Arc(EllipticalArc):
    def draw(self, pen):
        # SVG defines a zero-radius arc as a straight segment; fontTools emits no curve for it.
        if not self.rx or not self.ry:
            pen.lineTo((self.target_point.real, self.target_point.imag))
        else:
            super().draw(pen)


def _commands(d, transform):
    pen = RecordingPen()
    parse_path(d, TransformPen(pen, transform), arc_class=_Arc)
    result = []
    start = None
    for i, (op, points) in enumerate(pen.value):
        if op == "endPath":
            continue
        if op == "moveTo":
            start = points[0]
        elif op == "lineTo" and points[0] == start and pen.value[i + 1][0] == "closePath":
            # The pen adds this line for Z. A duplicate node would stay behind when the user moves M.
            continue
        result.append(COMMAND[op])
        for point in points:
            for n in point:
                check_geometry(abs(n) <= 65536)
                result.append(f"{n:.5f}".rstrip("0").rstrip(".") if abs(n) >= 0.000005 else "0")
    check_geometry(any(op in ("L", "C", "Q") for op in result))
    return " ".join(result)


def _color(text, current):
    text = text.lower()
    if text == "currentcolor":
        return current
    if text in ("none", "transparent"):
        return "none"
    check_geometry(not text.startswith("rgba("))  # Pillow interprets CSS alpha as 0..255 instead of 0..1.
    rgb = ImageColor.getrgb(text)
    check_geometry(len(rgb) == 3 and all(0 <= c <= 255 for c in rgb))
    return "#%02X%02X%02X" % rgb


def _style(attrs, inherited, diagonal):
    style = inherited.copy()
    updates = {k: v.strip() for k, v in attrs.items() if k in STYLE}
    for item in attrs.get("style", "").split(";"):
        if item.strip():
            name, value = item.split(":")
            check_geometry(name.strip() in STYLE)
            updates[name.strip()] = value.strip()
    if "color" in updates:
        style["color"] = _color(updates.pop("color"), style.get("color", "#000000"))
    for key, value in updates.items():
        if key in ("fill", "stroke"):
            style[key] = _color(value, style.get("color", "#000000"))
        elif key.endswith("opacity"):
            alpha = _length(value, 1)
            check_geometry(0 <= alpha <= 1)
            style[key] = inherited.get(key, 1) * alpha if key == "opacity" else alpha
        elif key == "stroke-width":
            style[key] = _length(value, diagonal)
            check_geometry(style[key] >= 0)
        elif key == "fill-rule":
            check_geometry(value in ("evenodd", "nonzero"))
            style[key] = value
        else:
            # Non-default stroke ends and joins cannot be represented by a scalar width.
            check_geometry(value == {"stroke-linecap": "butt", "stroke-linejoin": "miter", "stroke-miterlimit": "4"}[key])
    return style


def from_svg(text, width, height):
    check_geometry(len(text) <= 2 * LIMIT and "<?" not in text and "<!" not in text)
    try:
        root = fromstring(text, forbid_dtd=True)
    except ParseError as exc:
        raise ValueError("Malformed SVG") from exc
    check_geometry(root.tag in ("svg", f"{{{SVG}}}svg"))
    base, extent = _viewport(root.attrib, width, height)
    paths = []

    def visit(node, transform, inherited, depth):
        tag = node.tag.removeprefix(f"{{{SVG}}}")
        check_geometry(depth <= 24 and not (node.tail or "").strip())
        if tag in ("title", "desc"):
            check_geometry(not len(node) and not node.attrib)
            return
        check_geometry(tag in ATTRS and (depth == 0) == (tag == "svg") and not (node.text or "").strip())
        attrs = node.attrib
        check_geometry(not attrs.keys() - ATTRS[tag] - STYLE - {"style", "id", "transform"})
        transform = _matrix(transform, attrs.get("transform"))
        style = _style(attrs, inherited, extent[2])
        opacity = style.get("opacity", 1)
        if tag in ("g", "svg"):
            # Group opacity applies after compositing. Flattening overlapping siblings would change it.
            check_geometry(opacity == 1 or len(node) <= 1)
            for child in node:
                visit(child, transform, style, depth + 1)
            return
        check_geometry(not len(node) and len(paths) < 512)
        d = _commands(_shape(tag, attrs, extent), transform)
        fill, stroke = style.get("fill", "#000000"), style.get("stroke", "none")
        fill_alpha, stroke_alpha = style.get("fill-opacity", 1), style.get("stroke-opacity", 1)
        scale = math.hypot(transform.xx, transform.xy)
        if stroke != "none":
            check_geometry(math.isclose(scale, math.hypot(transform.yx, transform.yy)))
            check_geometry(abs(transform.xx * transform.yx + transform.xy * transform.yy) < 1e-7)
            check_geometry(fill == "none" or fill_alpha == stroke_alpha)
        weight = style.get("stroke-width", 1) * scale if stroke != "none" else 1
        paths.append(dict(d=d, fill=fill, stroke=stroke, weight=weight, rule=style.get("fill-rule", "nonzero"),
                          opacity=opacity * (stroke_alpha if fill == "none" else fill_alpha)))

    visit(root, base, {}, 0)
    art = {"width": width, "height": height, "paths": paths}
    validate(art, width, height)
    return art
