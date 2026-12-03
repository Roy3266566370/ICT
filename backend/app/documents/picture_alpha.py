"""Use the visible pixels of native pictures to derive editable slide bounds."""
from itertools import combinations
import math

from PIL import Image, ImageFilter


def _padded(bounds, limit):
    left, top, right, bottom = bounds
    min_left, min_top, max_right, max_bottom = limit
    return (max(min_left, left - 2), max(min_top, top - 2),
            min(max_right, right + 2), min(max_bottom, bottom + 2))


def _components(mask):
    """Yield padded bounds and undilated coverage on the downsampled mask."""
    width, height = mask.size
    raw = mask.tobytes()
    dilated = bytearray(mask.filter(ImageFilter.MaxFilter(5)).tobytes())
    for seed in range(len(dilated)):
        if not dilated[seed]:
            continue
        pending = [seed]
        dilated[seed] = 0
        top, left = divmod(seed, width)
        right, bottom = left, top
        coverage = 0
        while pending:
            offset = pending.pop()
            y, x = divmod(offset, width)
            left, right = min(left, x), max(right, x)
            top, bottom = min(top, y), max(bottom, y)
            coverage += raw[offset]
            for row in range(max(0, y - 1), min(height, y + 2)):
                start = row * width
                for column in range(max(0, x - 1), min(width, x + 2)):
                    index = start + column
                    if dilated[index]:
                        dilated[index] = 0
                        pending.append(index)
        yield (left, top, right + 1, bottom + 1), coverage / (255 * width * height)


def _split_bounds(mask, frame_area, frame_width, frame_height, min_gap):
    small = mask.copy()
    small.thumbnail((320, 320), Image.Resampling.BOX)
    width, height = mask.size
    scale_x, scale_y = width / small.width, height / small.height
    blocks = []
    for (left, top, right, bottom), coverage in _components(small):
        if coverage * frame_area < .008:
            continue
        if len(blocks) == 6:
            return []
        x, y = math.floor(left * scale_x), math.floor(top * scale_y)
        window = (x, y, math.ceil(right * scale_x), math.ceil(bottom * scale_y))
        local = mask.crop(window).getbbox()
        if local:
            bounds = (x + local[0], y + local[1], x + local[2], y + local[3])
            blocks.append(_padded(bounds, (0, 0, width, height)))

    if len(blocks) < 2:
        return []
    for a, b in combinations(blocks, 2):
        gap_x = max(0, a[0] - b[2], b[0] - a[2]) * frame_width / width
        gap_y = max(0, a[1] - b[3], b[1] - a[3]) * frame_height / height
        if math.hypot(gap_x, gap_y) < min_gap:
            return []
    return sorted(blocks, key=lambda box: (box[1], box[0]))


def editable_picture_nodes(node, path, slide_width, slide_height):
    """Return disjoint crops or one tightened crop without rewriting the PNG."""
    try:
        with Image.open(path) as image:
            if image.mode in ('RGBA', 'LA'):
                alpha = image.getchannel('A')
            elif image.mode == 'PA' or 'transparency' in image.info:
                alpha = image.convert('RGBA').getchannel('A')
            else:
                return [node]
    except (OSError, ValueError):
        return [node]

    width, height = alpha.size
    crop = node.get('crop', {})
    left, top = crop.get('left', 0) * width, crop.get('top', 0) * height
    right, bottom = (1 - crop.get('right', 0)) * width, (1 - crop.get('bottom', 0)) * height
    origin_x, origin_y = math.floor(left), math.floor(top)
    alpha = alpha.crop((origin_x, origin_y, math.ceil(right), math.ceil(bottom)))
    if alpha.getextrema()[0] >= 8:
        return [node]
    mask = alpha.point(lambda a: 255 if a >= 8 else 0)
    bounds = mask.getbbox()
    if not bounds:
        return [{**node, 'locked': False}]

    frame_width, frame_height = node['width'], node['height']
    frame_area = frame_width * frame_height / (slide_width * slide_height)
    content = _padded(bounds, (0, 0, mask.width, mask.height))

    def fractions(box):
        x1, y1, x2, y2 = box
        return max(left, origin_x + x1), max(top, origin_y + y1), min(right, origin_x + x2), min(bottom, origin_y + y2)

    def cropped(box):
        x1, y1, x2, y2 = fractions(box)
        crop = {'left': x1 / width, 'top': y1 / height, 'right': 1 - x2 / width, 'bottom': 1 - y2 / height}
        sx, sy = frame_width / (right - left), frame_height / (bottom - top)
        return {**node, 'x': node['x'] + (x1 - left) * sx, 'y': node['y'] + (y1 - top) * sy,
                'width': (x2 - x1) * sx, 'height': (y2 - y1) * sy,
                'crop': crop, 'base_crop': dict(crop), 'native_picture_trimmed': True}

    if frame_area > .75:
        blocks = _split_bounds(mask, frame_area, frame_width, frame_height, .025 * slide_width)
        if blocks:
            result = []
            for index, box in enumerate(blocks, 1):
                piece = cropped(box)
                piece.update(locked=False, split_from_shape_id=node['source_shape_id'])
                if index > 1:
                    piece.update(id=f'{node["id"]}_part{index}', name=f'{node["name"]} · {index}',
                                 source_shape_id=None, source_element_id=None, asset_id=None)
                result.append(piece)
            return result

    x1, y1, x2, y2 = fractions(content)
    bounds_ratio = (x2 - x1) * (y2 - y1) / ((right - left) * (bottom - top))
    tightened = bounds_ratio < (.9 if frame_area > .9 else .85)
    visible = mask.crop(content) if tightened else mask
    coverage = visible.histogram()[255] / (visible.width * visible.height)
    result = cropped(content) if tightened else dict(node)
    result['locked'] = frame_area * bounds_ratio > .9 and coverage > .85
    return [result]
