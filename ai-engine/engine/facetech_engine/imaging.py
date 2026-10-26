"""Face crops from a decoded BGR frame.

There are two placement rules. The PAD models were trained on Minivision's CropImage
arithmetic (Apache-2.0, licence bundled with the model), and the enrolment photo's
sharpness ranking was tuned on a plain centred box. Facenox has its own crop in
facenox.crop.
"""

import cv2
import numpy as np


def crop(image, bbox, scale: float, size: int, *, minivision: bool = False):
    """Grow an xyxy box by `scale` about its centre, keep it in frame, resize to size.

    With minivision=True this matches upstream arithmetic (inclusive integer xywh,
    shifted edge by edge, bilinear) for the PAD input. Otherwise the float box is
    clamped as a whole and area-averaged.
    """
    x1, y1, x2, y2 = map(float, bbox)
    if not np.isfinite([x1, y1, x2, y2]).all() or x2 <= x1 or y2 <= y1:
        raise ValueError("invalid face box")
    h, w = image.shape[:2]
    if minivision:
        x, y, bw, bh = int(x1), int(y1), int(x2 - x1 + 1), int(y2 - y1 + 1)
    else:
        x, y, bw, bh = x1, y1, x2 - x1, y2 - y1
    if bw < 16 or bh < 16 or x < 0 or y < 0 or x2 >= w or y2 >= h:
        raise ValueError("face box outside frame or too small")
    scale = min((h - 1) / bh, (w - 1) / bw, scale)
    nw, nh = bw * scale, bh * scale
    if not minivision:
        left = min(max((x1 + x2) / 2 - nw / 2, 0), w - 1 - nw)
        top = min(max((y1 + y2) / 2 - nh / 2, 0), h - 1 - nh)
        patch = image[int(top) : int(top + nh), int(left) : int(left + nw)]
        return cv2.resize(patch, (size, size), interpolation=cv2.INTER_AREA)
    cx, cy = bw / 2 + x, bh / 2 + y
    left, top, right, bottom = cx - nw / 2, cy - nh / 2, cx + nw / 2, cy + nh / 2
    if left < 0:
        right -= left
        left = 0
    if top < 0:
        bottom -= top
        top = 0
    if right > w - 1:
        left -= right - w + 1
        right = w - 1
    if bottom > h - 1:
        top -= bottom - h + 1
        bottom = h - 1
    patch = image[int(top) : int(bottom) + 1, int(left) : int(right) + 1]
    return cv2.resize(patch, (size, size), interpolation=cv2.INTER_LINEAR)
