"""Face match on the server, for the avatar's score stage and the try-on's final check (docs/ai-engine.md).

POST /face/compare takes two pictures (base64 in JSON) and answers how alike the source's face is to the
closest face in the target: a similarity from SFace's cosine, times 100, the number of faces it found in
the target, and whether the source had one. Never a picture, a face crop or a face vector: nothing is kept
after the answer, and nothing is logged.

Two models from the OpenCV Zoo, pinned by commit and SHA-256 and fetched at image build time
(app/download.py), like the other models:
  YuNet   finds faces and their five landmarks (MIT)
  SFace   turns an aligned face into a vector to compare (Apache-2.0)
Both run through OpenCV (cv2.FaceDetectorYN, cv2.FaceRecognizerSF), which MediaPipe already brings. They load
once at start-up; AI_MODELS=off starts without them (tests, CI), and /face/compare then answers 503.
`best_match` and `cosine` are plain Python, so they are tested without OpenCV.
"""

from __future__ import annotations

import hashlib
import math
import os
import time
from pathlib import Path

ZOO = "https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models"
DETECTOR = {
    "name": "YuNet face detector (2023mar)",
    "file": "face_detection_yunet_2023mar.onnx",
    "url": f"{ZOO}/face_detection_yunet/face_detection_yunet_2023mar.onnx",
    "sha256": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    "licence": "MIT",
}
RECOGNIZER = {
    "name": "SFace face recognition (2021dec)",
    "file": "face_recognition_sface_2021dec.onnx",
    "url": f"{ZOO}/face_recognition_sface/face_recognition_sface_2021dec.onnx",
    "sha256": "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    "licence": "Apache-2.0",
}
# A face counts when YuNet is at least this sure of it.
MIN_FACE_SCORE = 0.8
# YuNet looks for faces of about 10 to 300 pixels: a picture is searched at these long sides, largest first,
# until a face is found, so both a close selfie and a small face in a full-length picture are found.
SEARCH_SIDES = (640, 320, 1280)


def model_dir() -> Path:
    return Path(os.environ.get("MODELS_DIR", Path(__file__).resolve().parent.parent / ".models")) / "opencv"


def fetch() -> list[Path]:
    """Downloads both pinned files once, checking their hashes (app/download.py calls this)."""
    import urllib.request

    out = []
    for m in (DETECTOR, RECOGNIZER):
        target = model_dir() / m["file"]
        if not (target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == m["sha256"]):
            target.parent.mkdir(parents=True, exist_ok=True)
            with urllib.request.urlopen(m["url"], timeout=300) as r:  # noqa: S310 - a fixed https address
                data = r.read()
            digest = hashlib.sha256(data).hexdigest()
            if digest != m["sha256"]:
                raise RuntimeError(f"{m['file']}'s hash is {digest}, not the pinned {m['sha256']}")
            target.write_bytes(data)
        out.append(target)
    return out


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def best_match(source: list[float] | None, targets: list[list[float]], ms: int = 0) -> dict:
    """The answer: the closest target face to the source face, as SFace's cosine times 100 (0 when none)."""
    if source is None or not targets:
        return {"similarity": 0.0, "cosine": 0.0, "sourceFace": source is not None, "targetFaces": len(targets), "ms": ms}
    best = max(cosine(source, t) for t in targets)
    return {"similarity": round(max(best, 0.0) * 100, 1), "cosine": round(best, 4), "sourceFace": True, "targetFaces": len(targets), "ms": ms}


class Faces:
    """YuNet and SFace, loaded once. `compare` is synchronous and CPU-bound: call it off the event loop."""

    def __init__(self) -> None:
        import cv2

        self.cv2 = cv2
        self.detector = cv2.FaceDetectorYN.create(str(model_dir() / DETECTOR["file"]), "", (320, 320), MIN_FACE_SCORE, 0.3, 20)
        self.recognizer = cv2.FaceRecognizerSF.create(str(model_dir() / RECOGNIZER["file"]), "")

    def describe(self) -> list[dict]:
        return [{"name": m["name"], "task": "face", "sha256": m["sha256"][:12], "licence": m["licence"]} for m in (DETECTOR, RECOGNIZER)]

    def _faces(self, image):
        """Every face's row (box, five landmarks, score) in the picture's own pixels, largest first."""
        cv2 = self.cv2
        h, w = image.shape[:2]
        for side in SEARCH_SIDES:
            scale = min(1.0, side / max(w, h)) if side <= max(w, h) else side / max(w, h)
            sw, sh = max(1, round(w * scale)), max(1, round(h * scale))
            small = cv2.resize(image, (sw, sh)) if (sw, sh) != (w, h) else image
            self.detector.setInputSize((sw, sh))
            _, found = self.detector.detect(small)
            if found is not None and len(found):
                rows = found.copy()
                rows[:, :14] /= scale
                return sorted(rows, key=lambda r: -(r[2] * r[3]))
        return []

    def _vector(self, image, row) -> list[float]:
        crop = self.recognizer.alignCrop(image, row)
        return [float(x) for x in self.recognizer.feature(crop).flatten()]

    def compare(self, source: bytes, target: bytes) -> dict:
        import numpy as np

        from app.models import open_image

        started = time.perf_counter()
        pictures = []
        for data in (source, target):
            img = np.asarray(open_image(data).convert("RGB"))[:, :, ::-1].copy()  # OpenCV wants BGR
            pictures.append(img)
        src_faces = self._faces(pictures[0])
        # The source's largest face is his; every face in the target is a candidate.
        source_vec = self._vector(pictures[0], src_faces[0]) if src_faces else None
        target_vecs = [self._vector(pictures[1], r) for r in self._faces(pictures[1])] if source_vec is not None else []
        return best_match(source_vec, target_vecs, int((time.perf_counter() - started) * 1000))
