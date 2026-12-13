"""POST /pose and its summary (app/pose.py), with a stand-in for MediaPipe: no model or mediapipe needed."""

import io
import os
from types import SimpleNamespace

os.environ["AI_MODELS"] = "off"

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app
from app.models import open_image
from app.pose import KEYPOINTS, POSE, summarise


def jpeg(size=(60, 100)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, (200, 190, 180)).save(buf, "JPEG")
    return buf.getvalue()


def person(top=0.1, bottom=0.95, visibility=0.9):
    """33 landmarks spread from top to bottom."""
    return [SimpleNamespace(x=0.4 + (i % 3) * 0.1, y=top + (bottom - top) * i / 32, visibility=visibility) for i in range(33)]


class FakePose:
    def describe(self):
        return {"name": POSE["name"], "task": "pose"}

    def detect(self, data):
        img = open_image(data)
        return summarise([person()], img.width, img.height, 3)


@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c


@pytest.fixture
def loaded(client):
    app.state.pose = FakePose()
    yield client
    app.state.pose = None


def test_summary_has_people_boxes_and_named_keypoints_never_the_picture():
    out = summarise([person(), person(0.2, 0.6)], 768, 1365, 5)
    assert out["persons"] == 2 and out["width"] == 768 and out["height"] == 1365
    first = out["poses"][0]
    assert set(first["keypoints"]) == set(KEYPOINTS)
    assert first["box"]["top"] == pytest.approx(0.1) and first["box"]["bottom"] == pytest.approx(0.95)
    assert first["keypoints"]["left_ankle"]["visibility"] == pytest.approx(0.9)
    assert summarise([], 10, 10)["persons"] == 0


def test_without_the_model_pose_says_so(client):
    assert client.post("/pose", content=jpeg(), headers={"Content-Type": "image/jpeg"}).status_code == 503


def test_pose_answers_people_for_a_picture(loaded):
    res = loaded.post("/pose", content=jpeg(), headers={"Content-Type": "image/jpeg"})
    assert res.status_code == 200
    body = res.json()
    assert body["persons"] == 1 and body["width"] == 60 and body["height"] == 100
    assert "image" not in body and "mask" not in body


def test_pose_refuses_what_isnt_a_picture(loaded):
    assert loaded.post("/pose", content=b"{}", headers={"Content-Type": "application/json"}).status_code == 415
    assert loaded.post("/pose", content=b"", headers={"Content-Type": "image/jpeg"}).status_code == 400
    assert loaded.post("/pose", content=b"not an image", headers={"Content-Type": "image/jpeg"}).status_code == 422


def test_health_lists_the_pose_model_once_loaded(loaded):
    assert any(m.get("task") == "pose" for m in loaded.get("/health").json()["models"])
