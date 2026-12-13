"""MediaPipe Pose on the server, for the avatar's score stage (docs/ai-engine.md, "Score bodies").

POST /pose takes a picture's bytes and answers how many people it found and, for each, a box and the
landmarks the gateway judges with: the face (nose, eyes, ears), shoulders, hips and feet. Coordinates are
shares of the picture (0 to 1); visibility is MediaPipe's own 0 to 1. Never the picture, nor a mask.

The model is pinned by URL and SHA-256 and fetched at image build time (app/download.py), like the
other models. It loads once at start-up; AI_MODELS=off starts without it (tests, CI), and /pose then
answers 503. `summarise` is plain Python, so it is tested without MediaPipe.
"""

from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path

POSE = {
    "name": "MediaPipe Pose Landmarker (full)",
    "url": "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task",
    "sha256": "5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1",
    "licence": "Apache-2.0",
}
# Up to this many people: enough to tell "one" from "more than one".
MAX_POSES = 3

# The 33 landmarks' indices (MediaPipe's pose model) that the gateway needs.
KEYPOINTS = {
    "nose": 0,
    "left_eye": 2,
    "right_eye": 5,
    "left_ear": 7,
    "right_ear": 8,
    "left_shoulder": 11,
    "right_shoulder": 12,
    "left_hip": 23,
    "right_hip": 24,
    "left_ankle": 27,
    "right_ankle": 28,
    "left_heel": 29,
    "right_heel": 30,
    "left_foot_index": 31,
    "right_foot_index": 32,
}


def model_path() -> Path:
    base = Path(os.environ.get("MODELS_DIR", Path(__file__).resolve().parent.parent / ".models"))
    return base / "mediapipe" / "pose_landmarker_full.task"


def fetch() -> Path:
    """Downloads the pinned model once, checking its hash (app/download.py calls this)."""
    import urllib.request

    target = model_path()
    if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == POSE["sha256"]:
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(POSE["url"], timeout=120) as r:  # noqa: S310 - a fixed https address
        data = r.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != POSE["sha256"]:
        raise RuntimeError(f"the pose model's hash is {digest}, not the pinned {POSE['sha256']}")
    target.write_bytes(data)
    return target


def summarise(poses: list[list[object]], width: int, height: int, ms: int = 0) -> dict:
    """MediaPipe's landmarks (each with .x, .y, .visibility) as the answer: people, boxes, keypoints."""
    out = []
    for landmarks in poses:
        xs = [float(p.x) for p in landmarks]
        ys = [float(p.y) for p in landmarks]
        keypoints = {
            name: {"x": round(float(landmarks[i].x), 4), "y": round(float(landmarks[i].y), 4), "visibility": round(float(getattr(landmarks[i], "visibility", 0.0) or 0.0), 3)}
            for name, i in KEYPOINTS.items()
            if i < len(landmarks)
        }
        out.append({"box": {"left": round(min(xs), 4), "top": round(min(ys), 4), "right": round(max(xs), 4), "bottom": round(max(ys), 4)}, "keypoints": keypoints})
    return {"width": width, "height": height, "persons": len(out), "poses": out, "ms": ms}


class Pose:
    """The pose landmarker, loaded once. `detect` is synchronous and CPU-bound: call it off the event loop."""

    def __init__(self) -> None:
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision

        self.mp = mp
        options = vision.PoseLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(model_path())),
            running_mode=vision.RunningMode.IMAGE,
            num_poses=MAX_POSES,
        )
        self.landmarker = vision.PoseLandmarker.create_from_options(options)

    def describe(self) -> dict:
        return {"name": POSE["name"], "task": "pose", "sha256": POSE["sha256"][:12], "licence": POSE["licence"]}

    def detect(self, data: bytes) -> dict:
        import numpy as np

        from app.models import open_image

        started = time.perf_counter()
        img = open_image(data).convert("RGB")
        frame = self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=np.asarray(img))
        result = self.landmarker.detect(frame)
        return summarise(result.pose_landmarks or [], img.width, img.height, int((time.perf_counter() - started) * 1000))
