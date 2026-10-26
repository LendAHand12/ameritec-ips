"""Hash pins for the InsightFace ONNX models, shared by the downloader, the loaders, the
gateway's template fingerprint and deploy/amfatec/package.sh.

Keep this stdlib-only: download_models.py imports it before runtime dependencies are
installed. Anti-spoof pins live in models/anti_spoof/manifest.json.
"""

import ast
import hashlib
import json
from pathlib import Path

RELEASE = "https://github.com/deepinsight/insightface/releases/download/v0.7"
# The InsightFace code is MIT, but its released model packs are for non-commercial
# research only; commercial use needs a licence from InsightFace.
INSIGHTFACE_LICENSE = "InsightFace model packs: non-commercial research only"

MODELS = [
    {
        "file": "det_500m.onnx",
        "url": f"{RELEASE}/buffalo_sc.zip",
        "zip_size": 14_969_382,
        "min_size": 2_000_000,
        "sha256": "5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a",
        "desc": "SCRFD 500M face detection (buffalo_sc)",
        "license": INSIGHTFACE_LICENSE,
        "training_data": "WIDER FACE",
        "commercial_use": False,
    },
    {
        "file": "w600k_r50.onnx",
        "url": f"{RELEASE}/buffalo_l.zip",
        "zip_size": 288_621_354,
        "min_size": 150_000_000,
        "sha256": "4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43",
        "desc": "ArcFace w600k_r50 embedding (buffalo_l; S3)",
        "license": INSIGHTFACE_LICENSE,
        "training_data": "WebFace600K (subset of WebFace260M)",
        "commercial_use": False,
    },
]

SHA256 = {m["file"]: m["sha256"] for m in MODELS}


def read_verified(path, name=None) -> bytes:
    """Read `path` and check it against the pin for `name` (default: the file name).

    Callers hand these bytes straight to ORT, so the verified bytes are the ones that
    run. Raises ValueError on a mismatch."""
    path = Path(path)
    name = name or path.name
    want = SHA256.get(name)
    if want is None:
        raise ValueError(f"no pin for model {name}")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != want:
        raise ValueError(f"{name} checksum mismatch: {path} is not the pinned model")
    return data


LICENSE_KEYS = ("license", "training_data", "commercial_use")


def licenses(models_dir) -> list[dict]:
    """Licence rows for every model production can load from `models_dir`.

    Facenox is listed only when its file is present. Missing fields read "unknown"."""
    root = Path(models_dir)
    rows = [{"file": m["file"], **_license(m)} for m in MODELS]
    manifest = json.loads((root / "anti_spoof" / "manifest.json").read_text("utf-8"))
    rows += [{"file": f"anti_spoof/{m['onnx']}", **_license(m)} for m in manifest["models"]]
    if (root / "facenox" / "best_model.onnx").is_file():
        rows.append({"file": "facenox/best_model.onnx", **facenox_license()})
    return rows


def _license(entry: dict) -> dict:
    # An older manifest without these fields reads as unknown, which the package gate
    # treats as not cleared for commercial use.
    return {k: entry.get(k, "unknown") for k in LICENSE_KEYS}


def commercial_blockers(rows) -> list[dict]:
    """Rows not positively cleared for commercial use (False or unknown)."""
    return [row for row in rows if row["commercial_use"] is not True]


def facenox_license() -> dict:
    """Read facenox.MODEL_LICENSE without importing facenox, which needs cv2 and ORT."""
    tree = ast.parse((Path(__file__).parent / "facenox.py").read_text("utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            getattr(t, "id", None) == "MODEL_LICENSE" for t in node.targets
        ):
            return ast.literal_eval(node.value)
    raise ValueError("facenox.py has no MODEL_LICENSE")


def license_table(rows) -> str:
    headers = ("model", "commercial", "license", "training data")
    cells = [
        (r["file"], {True: "yes", False: "NO"}.get(r["commercial_use"], "unknown"),
         str(r["license"]), str(r["training_data"]))
        for r in rows
    ]
    widths = [max(len(c[i]) for c in [headers, *cells]) for i in range(len(headers))]
    return "\n".join(
        "  ".join(c.ljust(w) for c, w in zip(line, widths)).rstrip() for line in [headers, *cells]
    )
