"""Yaw and face measurements from the five SCRFD keypoints.

There are two yaw measures because each has thresholds tuned against it:
`yaw_log_ratio` for the single turn, nose geometry and enrolment photo, and
`yaw_ratios` for the HEAD_SEQUENCE gate.
"""

import numpy as np


def yaw_log_ratio(detection: dict) -> float | None:
    points = detection.get("landmarks_5")
    if points is None or len(points) < 3:
        return None
    eye_left_x, eye_right_x, nose_x = (
        float(points[0][0]),
        float(points[1][0]),
        float(points[2][0]),
    )
    to_left = nose_x - eye_left_x
    to_right = eye_right_x - nose_x
    if to_left <= 0.0 or to_right <= 0.0:
        return None
    return float(np.log(to_left / to_right))


def nose_crossed(detection: dict) -> int:
    points = detection.get("landmarks_5")
    if points is None or len(points) < 3:
        return 0
    eye_left_x, eye_right_x, nose_x = (
        float(points[0][0]),
        float(points[1][0]),
        float(points[2][0]),
    )
    if eye_right_x <= eye_left_x:
        return 0
    if nose_x >= eye_right_x:
        return 1
    if nose_x <= eye_left_x:
        return -1
    return 0


def face_lengths(detection: dict) -> tuple[float, float, float, float] | None:
    """(interocular, eye-to-mouth, mouth width, nose-to-eye-midpoint) in pixels.

    None if the keypoints are missing or either of the first two lengths is zero."""
    points = detection.get("landmarks_5")
    if points is None or len(points) < 5:
        return None
    p = np.asarray(points, dtype=np.float64)
    interocular = float(np.linalg.norm(p[0] - p[1]))
    eye_mid, mouth_mid = (p[0] + p[1]) / 2.0, (p[3] + p[4]) / 2.0
    eye_to_mouth = float(np.linalg.norm(mouth_mid - eye_mid))
    mouth_width = float(np.linalg.norm(p[3] - p[4]))
    nose_offset = float(np.linalg.norm(p[2] - eye_mid))
    if interocular <= 0.0 or eye_to_mouth <= 0.0:
        return None
    return interocular, eye_to_mouth, mouth_width, nose_offset


def yaw_ratios(detection) -> tuple[float, float] | None:
    p = np.asarray(detection["landmarks_5"], dtype=np.float64)
    if p.shape != (5, 2) or not np.isfinite(p).all():
        return None
    # Projecting onto the eye axis keeps in-plane roll and translation out of yaw.
    axis = p[1] - p[0]
    distance = np.linalg.norm(axis)
    if distance < 8:
        return None
    axis /= distance
    eye_nose = float(np.dot(p[2] - (p[0] + p[1]) / 2, axis) / distance)
    mouth_width = float(np.dot(p[4] - p[3], axis))
    if mouth_width < 4:
        return None
    mouth_nose = float(np.dot(p[2] - (p[3] + p[4]) / 2, axis) / mouth_width)
    return eye_nose * 4, mouth_nose * 4
