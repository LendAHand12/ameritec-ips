"""Checks for frames that did not come from a single browser camera capture.

frame_consistency
    The SDK encodes every frame with the browser's canvas JPEG encoder at one quality
    (packages/face-sdk/src/camera/capture.ts), which gives all 12 frames the same
    structure. They must share one SOF, quantization tables and segment layout, use
    baseline coding, and contain only segments a canvas encoder writes.

    Chrome and Firefox write plain JFIF, with an ICC profile for non-sRGB canvases.
    Safari may add an Exif block with orientation and colour space, so Exif is allowed
    as long as it has no camera or editor tags. XMP, MPF, MJPEG markers, Adobe
    segments and comments (ffmpeg writes "Lavc...") are refused.

    A per-frame sensor-noise estimate is logged too, but has no calibration yet.

virtual_camera
    Matches the page's MediaStreamTrack label against known virtual cameras. The client
    could lie, but an unmodified SDK in front of OBS or ManyCam reports it honestly.
"""

import re
import statistics
import struct

import cv2
import numpy as np

from facetech_engine.checks.base import CheckResult

# --- JPEG structure -----------------------------------------------------------------

SOI, EOI, SOS = 0xD8, 0xD9, 0xDA
DQT, DHT, DRI, COM = 0xDB, 0xC4, 0xDD, 0xFE
APP0, APP1, APP2 = 0xE0, 0xE1, 0xE2
# Baseline and extended sequential Huffman coding, which every canvas encoder writes.
BASELINE_SOF = frozenset({0xC0, 0xC1})
PROGRESSIVE_SOF = frozenset({0xC2, 0xC6, 0xCA, 0xCE})
ALL_SOF = frozenset(range(0xC0, 0xD0)) - {DHT, 0xC8, 0xCC}
STANDALONE = frozenset({0x01, *range(0xD0, 0xD8)})

APP13 = 0xED
ALLOWED_SEGMENTS = frozenset({DQT, DHT, DRI, *BASELINE_SOF})
PHOTOSHOP = b"Photoshop 3.0\x00"
ALLOWED_APP = {
    APP0: (b"JFIF\x00",),
    APP1: (b"Exif\x00",),
    APP2: (b"ICC_PROFILE\x00",),
    APP13: (PHOTOSHOP,),
}

PHOTOSHOP_RESOURCES = {
    0x03ED: "ResolutionInfo",
    0x0404: "IPTC",
    0x0425: "IPTCDigest",
}
IPTC_RESOURCE = 0x0404
IPTC_DATASETS = {(1, 0), (1, 90), (2, 0)}
MAX_PHOTOSHOP_RESOURCES = 32
PHOTOSHOP_HEAD_BYTES = 160

# TIFF/Exif tags a canvas encoder never writes and a camera, phone or editor does.
EXIF_IDENTIFYING_TAGS = {
    0x010E: "ImageDescription",
    0x010F: "Make",
    0x0110: "Model",
    0x0131: "Software",
    0x0132: "DateTime",
    0x013B: "Artist",
    0x013C: "HostComputer",
    0x8298: "Copyright",
    0x829A: "ExposureTime",
    0x829D: "FNumber",
    0x8822: "ExposureProgram",
    0x8825: "GPSInfo",
    0x8827: "ISOSpeedRatings",
    0x9003: "DateTimeOriginal",
    0x9004: "DateTimeDigitized",
    0x920A: "FocalLength",
    0x927C: "MakerNote",
    0x9286: "UserComment",
    0xA420: "ImageUniqueID",
    0xA430: "CameraOwnerName",
    0xA431: "BodySerialNumber",
    0xA433: "LensMake",
    0xA434: "LensModel",
}
EXIF_IFD_POINTER = 0x8769
MAX_EXIF_ENTRIES = 512

RULES = (
    "unparseable",
    "dimensions",
    "progressive",
    "sof",
    "segment",
    "exif",
    "segment_layout",
    "quantization",
    "duplicate",
)


class JpegError(ValueError):
    pass


def _app_name(marker: int, payload: bytes) -> str:
    ident = payload[:12].split(b"\x00", 1)[0]
    text = ident.decode("ascii", "replace") if ident.isascii() else ident.hex()
    return f"APP{marker - APP0}:{text[:24]}"


def segment_name(marker: int, payload: bytes = b"") -> str:
    if APP0 <= marker <= 0xEF:
        return _app_name(marker, payload)
    names = {DQT: "DQT", DHT: "DHT", DRI: "DRI", COM: "COM", SOS: "SOS"}
    if marker in names:
        return names[marker]
    if marker in ALL_SOF:
        return f"SOF{marker - 0xC0}"
    return f"0x{marker:02X}"


def parse_jpeg(jpeg: bytes) -> dict:
    """Parse header segments up to the first SOS, with the SOF and DQT tables.

    Raises JpegError on anything a well-formed JPEG would not contain."""
    if not jpeg.startswith(b"\xff\xd8"):
        raise JpegError("no SOI")
    segments: list[tuple[int, bytes]] = []
    tables: dict[int, bytes] = {}
    sof = None
    i, n = 2, len(jpeg)
    while True:
        if i >= n or jpeg[i] != 0xFF:
            raise JpegError("expected a marker")
        while i < n and jpeg[i] == 0xFF:  # fill bytes
            i += 1
        if i >= n:
            raise JpegError("truncated marker")
        marker = jpeg[i]
        i += 1
        if marker in STANDALONE:
            segments.append((marker, b""))
            continue
        if marker in (SOI, EOI, 0x00):
            raise JpegError(f"unexpected marker 0x{marker:02X} before the scan")
        if i + 2 > n:
            raise JpegError("truncated length")
        length = (jpeg[i] << 8) | jpeg[i + 1]
        if length < 2 or i + length > n:
            raise JpegError("bad segment length")
        payload = bytes(jpeg[i + 2 : i + length])
        i += length
        segments.append((marker, payload))
        if marker == DQT:
            _parse_dqt(payload, tables)
        elif marker in ALL_SOF:
            if sof is not None:
                raise JpegError("second SOF")
            if len(payload) < 6:
                raise JpegError("short SOF")
            sof = (marker, payload)
        elif marker == SOS:
            break
    if sof is None:
        raise JpegError("no SOF before the scan")
    marker, payload = sof
    height, width = struct.unpack(">HH", payload[1:5])
    return {
        "segments": segments,
        "sof_marker": marker,
        "sof": payload,
        "width": width,
        "height": height,
        "dqt": tuple(sorted(tables.items())),
    }


def _parse_dqt(payload: bytes, tables: dict[int, bytes]) -> None:
    i = 0
    while i < len(payload):
        precision, table_id = payload[i] >> 4, payload[i] & 0x0F
        size = 128 if precision else 64
        if precision > 1 or table_id > 3 or i + 1 + size > len(payload):
            raise JpegError("bad DQT")
        # A later table with the same id replaces the earlier one.
        tables[table_id] = payload[i : i + 1 + size]
        i += 1 + size


def exif_identifying_tags(payload: bytes) -> list[str]:
    """Identifying tag names found in IFD0 and the Exif IFD of an APP1 payload.

    Raises JpegError when the TIFF structure is unreadable."""
    tiff = payload[6:]
    if len(tiff) < 8 or tiff[:2] not in (b"II", b"MM"):
        raise JpegError("bad TIFF header")
    order = "<" if tiff[:2] == b"II" else ">"
    if struct.unpack(order + "H", tiff[2:4])[0] != 42:
        raise JpegError("bad TIFF magic")
    found: list[str] = []
    pending = [struct.unpack(order + "I", tiff[4:8])[0]]
    seen: set[int] = set()
    while pending:
        offset = pending.pop()
        if offset in seen:
            continue
        if offset + 2 > len(tiff):
            raise JpegError("IFD out of range")
        seen.add(offset)
        (count,) = struct.unpack(order + "H", tiff[offset : offset + 2])
        if count > MAX_EXIF_ENTRIES or offset + 2 + 12 * count > len(tiff):
            raise JpegError("bad IFD")
        for k in range(count):
            entry = offset + 2 + 12 * k
            tag = struct.unpack(order + "H", tiff[entry : entry + 2])[0]
            if tag in EXIF_IDENTIFYING_TAGS:
                found.append(EXIF_IDENTIFYING_TAGS[tag])
            elif tag == EXIF_IFD_POINTER and len(seen) < 4:
                pending.append(struct.unpack(order + "I", tiff[entry + 8 : entry + 12])[0])
        # IFD1 is not followed because its tags describe the thumbnail.
    return found


def _iptc_datasets(data: bytes) -> list[tuple[int, int]]:
    found, i = [], 0
    while i < len(data):
        if not any(data[i:]):
            break
        if data[i] != 0x1C or i + 5 > len(data):
            raise JpegError("bad IPTC dataset")
        record, dataset, size = data[i + 1], data[i + 2], struct.unpack(">H", data[i + 3 : i + 5])[0]
        if size & 0x8000 or i + 5 + size > len(data):
            raise JpegError("bad IPTC length")
        found.append((record, dataset))
        i += 5 + size
    return found


def photoshop_contents(payload: bytes) -> list[tuple[int, list[tuple[int, int]] | None]]:
    data, i, found = payload[len(PHOTOSHOP) :], 0, []
    while i < len(data):
        if not any(data[i:]):
            break
        if len(found) >= MAX_PHOTOSHOP_RESOURCES or data[i : i + 4] != b"8BIM" or i + 7 > len(data):
            raise JpegError("bad Photoshop resource")
        resource = struct.unpack(">H", data[i + 4 : i + 6])[0]
        name_len = data[i + 6]
        i += 6 + name_len + 1 + ((name_len + 1) & 1)
        if i + 4 > len(data):
            raise JpegError("truncated Photoshop resource")
        (size,) = struct.unpack(">I", data[i : i + 4])
        i += 4
        if i + size > len(data):
            raise JpegError("truncated Photoshop resource")
        block = data[i : i + size]
        i += size + (size & 1)
        found.append((resource, _iptc_datasets(block) if resource == IPTC_RESOURCE else None))
    return found


def photoshop_disallowed(payload: bytes) -> list[str]:
    found = []
    for resource, datasets in photoshop_contents(payload):
        if resource not in PHOTOSHOP_RESOURCES:
            found.append(f"8BIM:0x{resource:04X}")
        elif datasets:
            found.extend(f"IPTC:{r}:{d}" for r, d in datasets if (r, d) not in IPTC_DATASETS)
    return found


def photoshop_summary(payload: bytes) -> dict:
    summary: dict = {"bytes": len(payload)}
    try:
        contents = photoshop_contents(payload)
    except (JpegError, struct.error) as exc:
        summary["unreadable"] = str(exc)
        summary["head"] = payload[:PHOTOSHOP_HEAD_BYTES].hex()
        return summary
    summary["resources"] = [f"0x{r:04X}" for r, _ in contents]
    summary["iptc"] = sorted({f"{r}:{d}" for _, ds in contents for r, d in ds or ()})
    return summary


def _segment_violations(parsed: dict) -> list[tuple[str, str]]:
    out = []
    marker = parsed["sof_marker"]
    if marker in PROGRESSIVE_SOF:
        out.append(("progressive", segment_name(marker)))
    elif marker not in BASELINE_SOF:
        out.append(("sof", segment_name(marker)))
    for marker, payload in parsed["segments"]:
        if marker == SOS or marker in ALL_SOF:
            continue
        if APP0 <= marker <= 0xEF:
            prefixes = ALLOWED_APP.get(marker, ())
            if not any(payload.startswith(p) for p in prefixes):
                out.append(("segment", segment_name(marker, payload)))
            elif marker == APP1:
                try:
                    tags = exif_identifying_tags(payload)
                except (JpegError, struct.error):
                    out.append(("exif", "unreadable"))
                else:
                    out.extend(("exif", t) for t in tags)
            elif marker == APP13:
                try:
                    extra = photoshop_disallowed(payload)
                except (JpegError, struct.error):
                    out.append(("segment", "APP13:unreadable"))
                else:
                    out.extend(("segment", f"APP13:{e}") for e in extra)
        elif marker not in ALLOWED_SEGMENTS:
            out.append(("segment", segment_name(marker, payload)))
    return out


def jpeg_structure(frames: list[dict], max_duplicate_frames: int) -> dict:
    """Apply the structural rules to the scan's JPEGs. Violations are under "violations"."""
    violations: dict[str, list] = {}

    def add(rule: str, index: int, what) -> None:
        violations.setdefault(rule, []).append([index, what])

    parsed: list[dict | None] = []
    for i, frame in enumerate(frames):
        try:
            parsed.append(parse_jpeg(bytes(frame["jpeg_bytes"])))
        except (JpegError, struct.error) as exc:
            parsed.append(None)
            add("unparseable", i, str(exc))
    good = [(i, p) for i, p in enumerate(parsed) if p is not None]
    for i, p in good:
        for rule, what in _segment_violations(p):
            add(rule, i, what)
    detail: dict = {}
    if good:
        i0, p0 = good[0]
        layout0 = [segment_name(m, pl) for m, pl in p0["segments"]]
        detail.update(
            {
                "dimensions": [p0["width"], p0["height"]],
                "segments": layout0,
                "dqt_tables": len(p0["dqt"]),
            }
        )
        for i, p in good[1:]:
            if (p["width"], p["height"]) != (p0["width"], p0["height"]):
                add("dimensions", i, [p["width"], p["height"]])
            elif p["sof"] != p0["sof"] or p["sof_marker"] != p0["sof_marker"]:
                add("sof", i, "differs from frame %d" % i0)
            layout = [segment_name(m, pl) for m, pl in p["segments"]]
            if layout != layout0:
                add("segment_layout", i, layout[:16])
            if p["dqt"] != p0["dqt"]:
                add("quantization", i, "differs from frame %d" % i0)
        dht = [
            b"".join(pl for m, pl in p["segments"] if m == DHT) for _, p in good
        ]
        # Logged only, since an encoder may optimise Huffman tables per image.
        detail["huffman_identical"] = len(set(dht)) == 1
        app13 = next(
            (pl for _, p in good for m, pl in p["segments"] if m == APP13 and pl.startswith(PHOTOSHOP)),
            None,
        )
        if app13 is not None:
            detail["photoshop"] = photoshop_summary(app13)
    first_copy: dict[bytes, int] = {}
    duplicates = []
    for i, frame in enumerate(frames):
        data = bytes(frame["jpeg_bytes"])
        if data in first_copy:
            duplicates.append([i, first_copy[data]])
        else:
            first_copy[data] = i
    detail["byte_identical_frames"] = len(duplicates)
    if len(duplicates) > max_duplicate_frames:
        violations["duplicate"] = duplicates
    detail["violations"] = {r: violations[r][:6] for r in RULES if r in violations}
    return detail


# --- sensor noise ---------------------------------------------------------------------

NOISE_BLOCK = 16
# Noise is read from this fraction of blocks, the flattest by gradient energy.
NOISE_FLAT_FRACTION = 0.1
NOISE_MIN_BLOCKS = 8
MAD_TO_SIGMA = 1.4826
MEAN_ABS_TO_SIGMA = 1.2533  # sqrt(pi / 2), for a normal residual


def noise_sigma(image) -> float | None:
    """Robust sigma of a high-pass residual over the flattest blocks of one frame."""
    if image is None:
        return None
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).astype(np.float32)
    h, w = gray.shape
    rows, cols = h // NOISE_BLOCK, w // NOISE_BLOCK
    if rows * cols < NOISE_MIN_BLOCKS:
        return None
    # Image minus its 3x3 mean, which removes most texture.
    residual = gray - cv2.blur(gray, (3, 3), borderType=cv2.BORDER_REFLECT)
    smooth = cv2.GaussianBlur(gray, (0, 0), 2.0)
    gx = cv2.Sobel(smooth, cv2.CV_32F, 1, 0)
    gy = cv2.Sobel(smooth, cv2.CV_32F, 0, 1)
    energy = gx * gx + gy * gy
    crop = (slice(0, rows * NOISE_BLOCK), slice(0, cols * NOISE_BLOCK))
    shape = (rows, NOISE_BLOCK, cols, NOISE_BLOCK)
    block_energy = energy[crop].reshape(shape).mean(axis=(1, 3)).ravel()
    blocks = residual[crop].reshape(shape).transpose(0, 2, 1, 3).reshape(-1, NOISE_BLOCK**2)
    count = max(NOISE_MIN_BLOCKS, int(len(block_energy) * NOISE_FLAT_FRACTION))
    flat = blocks[np.argsort(block_energy, kind="stable")[:count]].ravel()
    # JPEG quantises the residual to a few levels, which makes the median deviation too
    # coarse. The mean absolute deviation, clipped at 3 MAD-sigmas to drop edges, works.
    deviation = np.abs(flat - np.median(flat))
    clip = 3.0 * MAD_TO_SIGMA * float(np.median(deviation))
    kept = deviation[deviation <= clip] if clip > 0 else deviation
    return MEAN_ABS_TO_SIGMA * float(kept.mean())


def noise_reading(ctx, config: dict) -> tuple[str | None, dict]:
    """Return (violation, detail) for the noise rule. Uncalibrated, it never violates."""
    sigmas = [noise_sigma(ctx.image(i)) for i in range(len(ctx.frames))]
    usable = [s for s in sigmas if s is not None]
    detail: dict = {
        "sigma": [None if s is None else round(s, 4) for s in sigmas],
        "usable_frames": len(usable),
    }
    if len(usable) < 2:
        detail["reason"] = "too few frames for a noise estimate"
        return None, detail
    mean = statistics.fmean(usable)
    spread = statistics.pstdev(usable) / mean if mean > 0 else None
    detail.update(
        {
            "sigma_median": round(statistics.median(usable), 4),
            "sigma_spread": None if spread is None else round(spread, 4),
        }
    )
    lo, hi = config["noise_sigma_min"], config["noise_spread_max"]
    if lo is None and hi is None:
        detail["reason"] = "uncalibrated"
        return None, detail
    if lo is not None and statistics.median(usable) < lo:
        return "noise_too_clean", detail
    if hi is not None and (spread is None or spread > hi):
        return "noise_inconsistent", detail
    return None, detail


class FrameConsistency:
    name = "frame_consistency"
    defaults = {
        "mode": "enforce",
        # This check doesn't return inconclusive. If it ever does, refuse, because the
        # attacker controls frame structure.
        "on_inconclusive": "refuse",
        # Allows for one camera stall.
        "max_duplicate_frames": 1,
        # None means uncalibrated. enforce_noise=1 lets the noise rule fail the check.
        "noise_sigma_min": None,
        "noise_spread_max": None,
        "enforce_noise": 0,
    }

    def run(self, ctx, config: dict) -> CheckResult:
        detail = jpeg_structure(ctx.frames, int(config["max_duplicate_frames"]))
        noise_violation, detail["noise"] = noise_reading(ctx, config)
        violated = list(detail["violations"])
        if noise_violation is not None:
            detail["noise"]["violation"] = noise_violation
            if config["enforce_noise"] == 1:
                violated.append(noise_violation)
        if violated:
            return CheckResult(self.name, "fail", 0.0, violated[0], detail)
        return CheckResult(self.name, "pass", 1.0, None, detail)


# --- virtual camera -----------------------------------------------------------------

# Case-insensitive regular expressions over MediaStreamTrack.label.
VIRTUAL_CAMERA_PATTERNS = (
    r"virtual",  # OBS Virtual Camera, "Virtual Camera", Logi Capture / Elgato virtual
    r"\bobs\b",
    r"manycam",
    r"xsplit",
    r"snap\s*camera",
    r"mmhmm",
    r"camtwist",
    r"e2esoft",
    r"\bvcam\b",
    r"splitcam",
    r"droidcam",
    r"\bivcam\b",
    r"\bcamo\b",  # Reincubate Camo; the word boundary keeps "Camera" out
    r"nvidia\s+broadcast",
    r"logi(tech)?\s+capture",
    r"epoccam",
    r"iriun",
    r"youcam",
    r"altercam",
    r"chromacam",
    r"webcamoid",
    r"streamlabs",
    r"\bvmix\b",
    r"wirecast",
    r"\bndi\b",
    r"v4l2\s*loopback",
    r"dummy\s+video",
    r"fake",  # Chrome --use-fake-device-for-media-stream: "fake_device_0"
    r"screen\s*capture",
)


class VirtualCamera:
    name = "virtual_camera"
    defaults = {
        "mode": "enforce",
        "on_inconclusive": "pass",
        "patterns": VIRTUAL_CAMERA_PATTERNS,
    }

    def run(self, ctx, config: dict) -> CheckResult:
        label = (ctx.precheck or {}).get("camera")
        if not isinstance(label, str) or not label.strip():
            return CheckResult(self.name, "inconclusive", None, "no_camera_label", {})
        label = label.strip()
        for pattern in config["patterns"]:
            if re.search(pattern, label, re.IGNORECASE):
                detail = {"camera": label, "pattern": pattern}
                return CheckResult(self.name, "fail", 0.0, "virtual_camera", detail)
        return CheckResult(self.name, "pass", 1.0, None, {"camera": label})


CHECKS = (FrameConsistency(), VirtualCamera())
