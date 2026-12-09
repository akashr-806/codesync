from __future__ import annotations

import asyncio
import base64
import json
import os
import secrets
import shutil
import subprocess
import uuid
from collections import defaultdict
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from redis.asyncio import Redis


JWT_SECRET = os.getenv("JWT_SECRET", "local-dev-only-change-this-secret")
REDIS_URL = os.getenv("REDIS_URL")
TOKEN_TTL = int(os.getenv("ROOM_TOKEN_TTL_SECONDS", "28800"))
MAX_UPDATE_BYTES = int(os.getenv("MAX_ROOM_UPDATE_BYTES", "262144"))
MAX_ROOM_UPDATES = 64
MAX_CODE_BYTES = 32_000
MAX_OUTPUT_BYTES = 16_000
RUN_TIMEOUT_SECONDS = 5
LANGUAGES = {"python", "javascript", "cpp", "java", "go"}

redis_client: Redis | None = None
known_rooms: set[str] = set()
local_sockets: dict[str, set[WebSocket]] = defaultdict(set)
local_updates: dict[str, list[str]] = defaultdict(list)


@asynccontextmanager
async def lifespan(_: FastAPI):
    global redis_client
    if REDIS_URL:
        redis_client = Redis.from_url(REDIS_URL, decode_responses=True)
        try:
            await redis_client.ping()
        except Exception:
            await redis_client.aclose()
            redis_client = None
    yield
    if redis_client:
        await redis_client.aclose()


app = FastAPI(title="CodeSync API", version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=os.getenv("CORS_ORIGINS", "http://localhost:4173,http://localhost:5173").split(","),
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
)


class JoinRoom(BaseModel):
    name: str = Field(default="Guest", min_length=1, max_length=40)


class RunCode(BaseModel):
    language: str = Field(min_length=1, max_length=20)
    code: str = Field(min_length=1, max_length=MAX_CODE_BYTES)


def make_token(room_id: str, name: str) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode(
        {"sub": name, "room": room_id, "iat": now, "exp": now + timedelta(seconds=TOKEN_TTL)},
        JWT_SECRET,
        algorithm="HS256",
    )


def token_claims(token: str, room_id: str) -> dict[str, Any] | None:
    try:
        claims = jwt.decode(token, JWT_SECRET, algorithms=["HS256"])
    except jwt.PyJWTError:
        return None
    return claims if claims.get("room") == room_id else None


async def room_exists(room_id: str) -> bool:
    if redis_client:
        return bool(await redis_client.exists(f"room:{room_id}"))
    return room_id in known_rooms


async def room_updates(room_id: str) -> list[str]:
    if redis_client:
        return await redis_client.lrange(f"room:{room_id}:updates", 0, -1)
    return list(local_updates[room_id])


async def store_update(room_id: str, update: str) -> None:
    if redis_client:
        key = f"room:{room_id}:updates"
        await redis_client.rpush(key, update)
        await redis_client.ltrim(key, -MAX_ROOM_UPDATES, -1)
        await redis_client.expire(key, TOKEN_TTL)
    else:
        history = local_updates[room_id]
        history.append(update)
        del history[:-MAX_ROOM_UPDATES]


async def relay(room_id: str, payload: dict[str, Any], sender: WebSocket) -> None:
    if redis_client:
        await redis_client.publish(f"room:{room_id}:events", json.dumps(payload))
        return
    for peer in tuple(local_sockets[room_id]):
        if peer is sender:
            continue
        with suppress(Exception):
            await peer.send_json(payload)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "relay": "redis" if redis_client else "local"}


@app.post("/api/rooms")
async def create_room(body: JoinRoom) -> dict[str, str]:
    room_id = uuid.uuid4().hex
    if redis_client:
        await redis_client.set(f"room:{room_id}", "active", ex=TOKEN_TTL)
    else:
        known_rooms.add(room_id)
    return {"room_id": room_id, "token": make_token(room_id, body.name.strip() or "Guest")}


@app.post("/api/rooms/{room_id}/join")
async def join_room(room_id: str, body: JoinRoom) -> dict[str, str]:
    if not await room_exists(room_id):
        raise HTTPException(status_code=404, detail="Room not found or expired")
    return {"room_id": room_id, "token": make_token(room_id, body.name.strip() or "Guest")}


@app.websocket("/ws/{room_id}")
async def room_socket(websocket: WebSocket, room_id: str) -> None:
    claims = token_claims(websocket.query_params.get("token", ""), room_id)
    if not claims or not await room_exists(room_id):
        await websocket.close(code=4401, reason="Invalid or expired room token")
        return

    await websocket.accept()
    local_sockets[room_id].add(websocket)
    client_id = secrets.token_hex(8)
    pubsub = redis_client.pubsub() if redis_client else None
    listener: asyncio.Task[None] | None = None

    async def read_redis() -> None:
        assert pubsub is not None
        async for message in pubsub.listen():
            if message.get("type") != "message":
                continue
            try:
                event = json.loads(message["data"])
                if event.get("sender") != client_id:
                    await websocket.send_json(event)
            except (json.JSONDecodeError, RuntimeError, WebSocketDisconnect):
                break

    try:
        if pubsub:
            await pubsub.subscribe(f"room:{room_id}:events")
            listener = asyncio.create_task(read_redis())
        await websocket.send_json({"type": "connected", "client_id": client_id, "name": claims["sub"]})
        for update in await room_updates(room_id):
            await websocket.send_json({"type": "document_update", "update": update, "sender": "history"})
        await relay(room_id, {"type": "presence_join", "client_id": client_id, "name": claims["sub"], "sender": client_id}, websocket)

        while True:
            payload = await websocket.receive_json()
            kind = payload.get("type")
            if kind not in {"document_update", "awareness_update", "sync_request"}:
                continue
            update = payload.get("update", "")
            if kind == "document_update":
                try:
                    raw = base64.b64decode(update, validate=True)
                except (ValueError, TypeError):
                    continue
                if not raw or len(raw) > MAX_UPDATE_BYTES:
                    await websocket.close(code=1009, reason="Update too large")
                    break
                await store_update(room_id, update)
            elif kind == "awareness_update":
                if not isinstance(update, str) or len(update) > 160_000:
                    continue
            await relay(room_id, {**payload, "sender": client_id}, websocket)
    except WebSocketDisconnect:
        pass
    except Exception:
        with suppress(Exception):
            await websocket.close(code=1011, reason="Room relay error")
    finally:
        local_sockets[room_id].discard(websocket)
        await relay(room_id, {"type": "presence_leave", "client_id": client_id, "sender": client_id}, websocket)
        if listener:
            listener.cancel()
            with suppress(asyncio.CancelledError):
                await listener
        if pubsub:
            await pubsub.unsubscribe(f"room:{room_id}:events")
            await pubsub.aclose()


def docker_command(language: str, container_name: str) -> list[str]:
    base = [
        "docker", "run", "--rm", "-i", "--network", "none",
        "--memory=128m", "--cpus=0.5", "--pids-limit=32", "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,size=32m", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--user=65534:65534", "--name", container_name,
    ]
    if language == "python":
        return [*base, "python:3.12-alpine", "python", "-"]
    if language == "javascript":
        return [*base, "node:22-alpine", "node", "-"]
    if language == "cpp":
        return [
        *base, "gcc:14", "sh", "-c",
        "g++ -x c++ - -o /tmp/codesync-program && /tmp/codesync-program",
        ]
    if language == "java":
        return [
            *base, "eclipse-temurin:21-jdk-alpine", "sh", "-c",
            "cat > /tmp/Main.java && javac -d /tmp /tmp/Main.java && java -cp /tmp Main",
        ]
    if language == "go":
        return [
            *base, "golang:1.23-alpine", "sh", "-c",
            "cat > /tmp/main.go && GOCACHE=/tmp/gocache go run /tmp/main.go",
        ]
    raise ValueError(f"Unsupported language: {language}")


@app.post("/api/run")
async def run_code(body: RunCode, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    token = authorization.removeprefix("Bearer ").strip() if authorization else ""
    try:
        claims = jwt.decode(token, JWT_SECRET, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Invalid or expired room token")
    room_id = claims.get("room", "")
    if not room_id or not await room_exists(room_id):
        raise HTTPException(status_code=401, detail="Room not found or expired")
    if body.language not in LANGUAGES:
        raise HTTPException(status_code=400, detail="Choose Python, JavaScript, or C++")
    if len(body.code.encode("utf-8")) > MAX_CODE_BYTES:
        raise HTTPException(status_code=413, detail="Code is too large")
    if not shutil.which("docker"):
        raise HTTPException(status_code=503, detail="Docker is required for isolated execution")
    container_name = f"codesync-{uuid.uuid4().hex}"

    async def stop_container() -> None:
        try:
            stop = await asyncio.create_subprocess_exec(
                "docker", "kill", container_name,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(stop.wait(), timeout=3)
        except (OSError, asyncio.TimeoutError):
            pass

    try:
        process = await asyncio.create_subprocess_exec(
            *docker_command(body.language, container_name),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        assert process.stdin and process.stdout
        process.stdin.write(body.code.encode("utf-8"))
        await process.stdin.drain()
        process.stdin.close()
        with suppress(Exception):
            await process.stdin.wait_closed()
        output = bytearray()
        truncated = False

        async def collect_output() -> None:
            nonlocal truncated
            while chunk := await process.stdout.read(4096):
                available = MAX_OUTPUT_BYTES - len(output)
                if len(chunk) > available:
                    output.extend(chunk[:max(0, available)])
                    truncated = True
                    await stop_container()
                    return
                output.extend(chunk)

        await asyncio.wait_for(collect_output(), timeout=RUN_TIMEOUT_SECONDS)
        await process.wait()
    except asyncio.TimeoutError:
        await stop_container()
        if "process" in locals() and process.returncode is None:
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(process.wait(), timeout=3)
        return {"output": "Execution stopped: time limit reached.", "exit_code": 124}
    except OSError as error:
        raise HTTPException(status_code=503, detail=f"Could not start Docker: {error}")
    return {
        "output": output.decode("utf-8", errors="replace"),
        "truncated": truncated,
        "exit_code": process.returncode,
    }
