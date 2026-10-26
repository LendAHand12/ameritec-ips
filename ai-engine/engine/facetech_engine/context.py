"""Shared state for one scan, built by pipeline.secure_analysis.

Stages read frames through `image(i)` and crops through `aligned(i)`, so each JPEG is
decoded once and each face aligned once. Grey crops and continuity embeddings are
cached here for the same reason.
"""

from facetech_engine import detect


class ScanContext:
    def __init__(
        self,
        scan: dict,
        operation: str,
        record: dict | None = None,
        precheck: dict | None = None,
    ):
        self.frames: list[dict] = scan["frames"]
        self.operation = operation
        # The caller's claimed challenge record, and later its verdict.
        self.record = record
        self.verdict = None
        self.age_ms: int | None = None if record is None else record.get("age_ms")
        # Client-supplied, so not trusted.
        self.precheck = precheck
        # Set once the challenge has passed.
        self.policy: str | None = None
        # All faces per frame (largest first), and the single tracked face or None.
        self.detections: list[list[dict]] | None = None
        self.tracked: list[dict | None] | None = None
        self._images: dict[int, object] = {}
        self._aligned: dict[int, object] = {}
        self.gray_crops: list | None = None
        self.embeddings: dict[int, object] = {}

    @property
    def ts_ms(self) -> list[int]:
        return [f["ts_ms"] for f in self.frames]

    @property
    def settle_ms(self) -> int | None:
        settle = ((self.verdict and self.verdict.params) or {}).get("settle_ms")
        return settle if isinstance(settle, int) and not isinstance(settle, bool) else None

    def image(self, i: int):
        if i not in self._images:
            self._images[i] = detect.decode_jpeg(self.frames[i]["jpeg_bytes"])
        return self._images[i]

    def aligned(self, i: int):
        """112x112 BGR recognition crop of frame i's tracked face, or None."""
        if i not in self._aligned:
            face = None if self.tracked is None else self.tracked[i]
            self._aligned[i] = (
                None if face is None else detect.align_face_image(self.image(i), face)
            )
        return self._aligned[i]
