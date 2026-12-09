import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def client():
    main.known_rooms.clear()
    main.local_updates.clear()
    main.local_sockets.clear()
    with TestClient(main.app) as test_client:
        yield test_client


@pytest.mark.parametrize(
    ("language", "image"),
    [
        ("python", "python:3.12-alpine"),
        ("javascript", "node:22-alpine"),
        ("cpp", "gcc:14"),
        ("java", "eclipse-temurin:21-jdk-alpine"),
        ("go", "golang:1.23-alpine"),
    ],
)
def test_runner_uses_allowlisted_images_and_isolation(language, image):
    command = main.docker_command(language, "codesync-test")
    assert image in command
    assert "--network" in command and "none" in command
    assert "--read-only" in command
    assert "--memory=128m" in command
    assert "--cpus=0.5" in command
    assert "--pids-limit=32" in command
    assert "--cap-drop=ALL" in command
    assert "--security-opt=no-new-privileges" in command
    assert "--user=65534:65534" in command


def test_runner_rejects_unknown_language():
    with pytest.raises(ValueError, match="Unsupported language"):
        main.docker_command("ruby", "codesync-test")


def test_room_token_is_scoped_to_its_room():
    token = main.make_token("room-a", "Akash")
    assert main.token_claims(token, "room-a")["sub"] == "Akash"
    assert main.token_claims(token, "room-b") is None


def test_room_token_rejects_invalid_signature():
    assert main.token_claims("not-a-jwt", "room-a") is None


def test_create_and_join_room(client):
    created = client.post("/api/rooms", json={"name": "Akash"})
    assert created.status_code == 200
    room = created.json()
    assert main.token_claims(room["token"], room["room_id"])["sub"] == "Akash"

    joined = client.post(f"/api/rooms/{room['room_id']}/join", json={"name": "Guest"})
    assert joined.status_code == 200
    assert joined.json()["room_id"] == room["room_id"]
    assert main.token_claims(joined.json()["token"], room["room_id"])["sub"] == "Guest"


def test_join_rejects_unknown_room(client):
    response = client.post("/api/rooms/missing/join", json={"name": "Guest"})
    assert response.status_code == 404


def test_run_rejects_missing_token(client):
    response = client.post("/api/run", json={"language": "python", "code": "print(1)"})
    assert response.status_code == 401


@pytest.mark.parametrize("language", ["ruby", "bash", "html"])
def test_run_rejects_languages_outside_allowlist(client, language):
    room = client.post("/api/rooms", json={"name": "Akash"}).json()
    response = client.post(
        "/api/run",
        headers={"Authorization": f"Bearer {room['token']}"},
        json={"language": language, "code": "print(1)"},
    )
    assert response.status_code == 400


def test_health_reports_local_relay(client):
    assert client.get("/health").json() == {"status": "ok", "relay": "local"}
