"""POST /face/compare and its scoring (app/face.py), with a stand-in for OpenCV: no model or cv2 needed."""

import base64
import io
import os

os.environ["AI_MODELS"] = "off"

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.face import DETECTOR, RECOGNIZER, best_match, cosine
from app.main import app


def jpeg(size=(60, 100)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, (200, 190, 180)).save(buf, "JPEG")
    return buf.getvalue()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


class FakeFaces:
    def __init__(self):
        self.seen = []

    def describe(self):
        return [{"name": DETECTOR["name"], "task": "face"}, {"name": RECOGNIZER["name"], "task": "face"}]

    def compare(self, source, target):
        self.seen.append((len(source), len(target)))
        return best_match([1.0, 0.0], [[0.6, 0.8], [1.0, 0.1]], 7)


@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c


@pytest.fixture
def loaded(client):
    app.state.faces = FakeFaces()
    yield client
    app.state.faces = None


def test_cosine():
    assert cosine([1, 0], [1, 0]) == pytest.approx(1)
    assert cosine([1, 0], [0, 1]) == pytest.approx(0)
    assert cosine([1, 0], [-1, 0]) == pytest.approx(-1)
    assert cosine([0, 0], [1, 0]) == 0


def test_the_closest_target_face_counts_on_a_0_to_100_scale():
    out = best_match([1.0, 0.0], [[0.0, 1.0], [0.6, 0.8], [1.0, 0.0]], 3)
    assert out == {"similarity": 100.0, "cosine": 1.0, "sourceFace": True, "targetFaces": 3, "ms": 3}
    # Opposite faces don't go below 0.
    assert best_match([1.0, 0.0], [[-1.0, 0.0]])["similarity"] == 0


def test_no_face_in_either_picture_is_a_0_never_an_error():
    assert best_match(None, []) == {"similarity": 0.0, "cosine": 0.0, "sourceFace": False, "targetFaces": 0, "ms": 0}
    assert best_match([1.0, 0.0], [])["sourceFace"] is True
    assert best_match([1.0, 0.0], [])["similarity"] == 0


def test_models_are_pinned_by_hash_with_permissive_licences():
    for m in (DETECTOR, RECOGNIZER):
        assert len(m["sha256"]) == 64 and m["url"].startswith("https://media.githubusercontent.com/media/opencv/opencv_zoo/")
    assert DETECTOR["licence"] == "MIT" and RECOGNIZER["licence"] == "Apache-2.0"


def test_compare_answers_scores_only(loaded):
    r = loaded.post("/face/compare", json={"source": b64(jpeg()), "target": "data:image/jpeg;base64," + b64(jpeg((80, 120)))})
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"similarity", "cosine", "sourceFace", "targetFaces", "ms"}
    assert body["similarity"] == pytest.approx(99.5, abs=0.1) and body["targetFaces"] == 2
    assert app.state.faces.seen and all(a > 0 and b > 0 for a, b in app.state.faces.seen)


def test_health_lists_the_face_models(loaded):
    names = [m["name"] for m in loaded.get("/health").json()["models"]]
    assert DETECTOR["name"] in names and RECOGNIZER["name"] in names


def test_compare_refuses_what_it_cannot_use(loaded):
    assert loaded.post("/face/compare", json={"source": "not base64!", "target": b64(jpeg())}).status_code == 400
    assert loaded.post("/face/compare", json={"source": b64(jpeg())}).status_code == 422
    assert loaded.post("/face/compare", json={"source": "", "target": b64(jpeg())}).status_code == 422


def test_compare_is_503_without_the_models(client):
    assert client.post("/face/compare", json={"source": b64(jpeg()), "target": b64(jpeg())}).status_code == 503
