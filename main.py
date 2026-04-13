from __future__ import annotations

import asyncio
import json
import re
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from game import GameError, GameRoom
from manager import ConnectionManager


BASE_DIR = Path(__file__).resolve().parent
QUESTIONS_FILE = BASE_DIR / "questions.json"
STATIC_DIR = BASE_DIR / "static"
ROOM_CODE_RE = re.compile(r"^[A-Z0-9]{4}$")
USERNAME_RE = re.compile(r"^[A-Za-z0-9]{1,20}$")
VALID_ROLES = {"host", "player", "spectator"}


def load_questions() -> dict[str, Any]:
    with QUESTIONS_FILE.open("r", encoding="utf-8") as file:
        return json.load(file)


manager = ConnectionManager(load_questions())


class RateLimiter:
    def __init__(self, limit: int, window_seconds: float) -> None:
        self.limit = limit
        self.window_seconds = window_seconds
        self._events: deque[float] = deque()

    def allow(self) -> bool:
        now = time.monotonic()

        while self._events and (now - self._events[0]) > self.window_seconds:
            self._events.popleft()

        if len(self._events) >= self.limit:
            return False

        self._events.append(now)
        return True


def server_message(message_type: str, data: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": message_type,
        "data": data,
        "timestamp": int(time.time()),
    }


def normalize_room_code(value: Any) -> str:
    room_code = str(value or "").strip().upper()
    if not ROOM_CODE_RE.fullmatch(room_code):
        raise GameError("INVALID_ROOM_CODE", "Xona kodi aynan 4 ta harf yoki raqamdan iborat bo'lishi kerak.")
    return room_code


def normalize_username(value: Any) -> str:
    username = str(value or "").strip()
    if not USERNAME_RE.fullmatch(username):
        raise GameError(
            "INVALID_USERNAME",
            "Foydalanuvchi nomi 1-20 ta lotin harfi yoki raqamdan iborat bo'lishi kerak.",
        )
    return username


def normalize_role(value: Any) -> str:
    role = str(value or "").strip().lower()
    if role not in VALID_ROLES:
        raise GameError("INVALID_ROLE", "Role host, player yoki spectator bo'lishi kerak.")
    return role


def require_data(payload: dict[str, Any]) -> dict[str, Any]:
    data = payload.get("data") or {}
    if not isinstance(data, dict):
        raise GameError("INVALID_DATA", "`data` maydoni obyekt bo'lishi kerak.")
    return data


async def send_error(websocket: WebSocket, code: str, message: str) -> None:
    await websocket.send_json(server_message("error", {"code": code, "message": message}))


async def broadcast_room_messages(room_code: str, messages: list[dict[str, Any]]) -> None:
    for message in messages:
        await manager.broadcast_to_room(room_code, message)


async def handle_question_timeout(room_code: str) -> None:
    room = manager.get_room(room_code)
    if room is None:
        return

    messages = await room.expire_current_question()
    await broadcast_room_messages(room_code, messages)


def question_timer_broadcaster(room_code: str):
    async def _broadcaster(message: dict[str, Any]) -> None:
        await manager.broadcast_to_room(room_code, message)

    return _broadcaster


def question_timeout_handler(room_code: str):
    async def _handler() -> None:
        await handle_question_timeout(room_code)

    return _handler


@asynccontextmanager
async def lifespan(_: FastAPI):
    cleanup_task = asyncio.create_task(cleanup_rooms_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        try:
            await cleanup_task
        except asyncio.CancelledError:
            pass


app = FastAPI(
    title="O'z O'ying Backend",
    version="1.0.0",
    lifespan=lifespan,
)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


async def cleanup_rooms_loop() -> None:
    try:
        while True:
            await asyncio.sleep(15)
            await manager.cleanup_empty_rooms()
    except asyncio.CancelledError:
        return


@app.get("/", include_in_schema=False)
async def lobby_page() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/host", include_in_schema=False)
async def host_page() -> FileResponse:
    return FileResponse(STATIC_DIR / "host.html")


@app.get("/play", include_in_schema=False)
async def play_page() -> FileResponse:
    return FileResponse(STATIC_DIR / "player.html")


@app.post("/api/rooms", status_code=201)
async def create_room() -> dict[str, str]:
    room_code = await manager.create_room()
    return {"room_code": room_code}


@app.get("/api/rooms")
async def list_rooms() -> list[dict[str, Any]]:
    return [room.room_summary() for room in manager.rooms.values()]


@app.websocket("/ws/{room_code}/{username}")
async def websocket_endpoint(websocket: WebSocket, room_code: str, username: str) -> None:
    # WebSocket avval accept qilinadi, shunda protokol xatolarini ham JSON ko'rinishida qaytara olamiz.
    await websocket.accept()

    limiter = RateLimiter(limit=5, window_seconds=1.0)
    joined_room: GameRoom | None = None
    joined_role: str | None = None
    joined_username: str | None = None

    try:
        normalized_path_room = normalize_room_code(room_code)
    except GameError as exc:
        await send_error(websocket, exc.code, exc.message)
        await websocket.close(code=4400, reason="Invalid room code")
        return

    raw_path_username = username.strip()

    try:
        while True:
            raw_message = await websocket.receive_text()

            if not limiter.allow():
                await send_error(
                    websocket,
                    "RATE_LIMITED",
                    "Bir soniyada 5 tadan ortiq xabar yuborib bo'lmaydi.",
                )
                continue

            try:
                payload = json.loads(raw_message)
            except json.JSONDecodeError:
                await send_error(websocket, "INVALID_JSON", "Xabar JSON formatida bo'lishi kerak.")
                continue

            if not isinstance(payload, dict):
                await send_error(websocket, "INVALID_MESSAGE", "Xabar JSON obyekt bo'lishi kerak.")
                continue

            message_type = str(payload.get("type", "")).strip()
            if not message_type:
                await send_error(websocket, "MISSING_TYPE", "`type` maydoni majburiy.")
                continue

            try:
                incoming_room = normalize_room_code(payload.get("room", normalized_path_room))
            except GameError as exc:
                await send_error(websocket, exc.code, exc.message)
                continue

            if message_type != "join" and joined_room is None:
                await send_error(websocket, "NOT_JOINED", "Avval `join` xabarini yuboring.")
                continue

            if incoming_room != normalized_path_room:
                await send_error(websocket, "ROOM_MISMATCH", "Path va xabardagi xona kodi bir xil bo'lishi kerak.")
                continue

            try:
                if message_type == "join":
                    if joined_room is not None:
                        raise GameError("ALREADY_JOINED", "Ulanish allaqachon xonaga biriktirilgan.")

                    data = require_data(payload)
                    requested_username = normalize_username(data.get("username", raw_path_username))
                    requested_role = normalize_role(data.get("role"))

                    if requested_username != raw_path_username:
                        raise GameError(
                            "USERNAME_MISMATCH",
                            "Path va `join.data.username` qiymati bir xil bo'lishi kerak.",
                        )

                    result = await manager.join_room(
                        room_code=incoming_room,
                        ws=websocket,
                        username=requested_username,
                        role=requested_role,
                    )

                    joined_room = result.room
                    joined_role = requested_role
                    joined_username = requested_username

                    await websocket.send_json(
                        server_message("welcome", joined_room.welcome_payload())
                    )

                    if requested_role == "player":
                        player = joined_room.players[requested_username]
                        await manager.broadcast_to_room(
                            incoming_room,
                            {
                                "type": "player_joined",
                                "data": {
                                    "username": player.username,
                                    "score": player.score,
                                },
                            },
                            exclude_ws=websocket,
                        )

                    if result.resume_timer:
                        joined_room.resume_timer(
                            question_timer_broadcaster(incoming_room),
                            question_timeout_handler(incoming_room),
                        )

                elif message_type == "start_game":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host o'yinni boshlay oladi.")

                    message = await joined_room.start_game()
                    await manager.broadcast_to_room(incoming_room, message)

                elif message_type == "open_question":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host savol ocha oladi.")

                    data = require_data(payload)
                    category = str(data.get("category", "")).strip()
                    points = int(data.get("points"))
                    message = await joined_room.open_question(category=category, points=points)
                    await manager.broadcast_to_room(incoming_room, message)
                    joined_room.start_timer(
                        question_timer_broadcaster(incoming_room),
                        question_timeout_handler(incoming_room),
                    )

                elif message_type == "buzz":
                    if joined_role != "player":
                        raise GameError("NOT_PLAYER", "Faqat o'yinchi buzzer bosa oladi.")

                    message = await joined_room.register_buzz(joined_username)
                    await manager.broadcast_to_room(incoming_room, message)

                elif message_type == "judge":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host javobni baholay oladi.")

                    data = require_data(payload)
                    correct = data.get("correct")
                    if not isinstance(correct, bool):
                        raise GameError("INVALID_JUDGE_PAYLOAD", "`correct` qiymati boolean bo'lishi kerak.")

                    messages = await joined_room.judge_answer(correct=correct)
                    await broadcast_room_messages(incoming_room, messages)

                elif message_type == "adjust_score":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host ballni o'zgartira oladi.")

                    data = require_data(payload)
                    target_username = normalize_username(data.get("username"))
                    delta = int(data.get("delta"))
                    message = await joined_room.adjust_score(target_username, delta)
                    await manager.broadcast_to_room(incoming_room, message)

                elif message_type == "chat":
                    data = require_data(payload)
                    text = str(data.get("text", "")).strip()
                    if not text:
                        raise GameError("EMPTY_CHAT", "Chat xabari bo'sh bo'lmasligi kerak.")

                    await manager.broadcast_to_room(
                        incoming_room,
                        {
                            "type": "chat",
                            "data": {
                                "username": joined_username,
                                "role": joined_role,
                                "text": text,
                            },
                        },
                    )

                elif message_type == "end_game":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host o'yinni tugata oladi.")

                    messages = await joined_room.end_game()
                    await broadcast_room_messages(incoming_room, messages)

                elif message_type == "skip_question":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host savolni o'tkazib yubora oladi.")

                    messages = await joined_room.skip_current_question()
                    await broadcast_room_messages(incoming_room, messages)

                elif message_type == "kick_player":
                    if joined_role != "host":
                        raise GameError("NOT_HOST", "Faqat host o'yinchini chiqarib yubora oladi.")

                    data = require_data(payload)
                    target_username = normalize_username(data.get("username"))
                    target_ws, messages = await joined_room.kick_player(target_username)
                    if target_ws is not None:
                        try:
                            await target_ws.send_json(
                                server_message(
                                    "error",
                                    {
                                        "code": "KICKED",
                                        "message": "Host sizni xonadan chiqardi.",
                                    },
                                )
                            )
                        except Exception:
                            pass
                    await broadcast_room_messages(incoming_room, messages)
                    manager.unregister_websocket(target_ws)
                    if target_ws is not None:
                        await target_ws.close(code=4001, reason="Kicked by host")

                else:
                    raise GameError("UNKNOWN_TYPE", f"Noma'lum xabar turi: {message_type}")

            except GameError as exc:
                await send_error(websocket, exc.code, exc.message)
            except (TypeError, ValueError):
                await send_error(websocket, "INVALID_PAYLOAD", "Xabar maydonlari noto'g'ri formatda.")

    except WebSocketDisconnect:
        pass
    finally:
        if joined_room is not None:
            messages = await manager.leave_room(joined_room.room_code, websocket)
            await broadcast_room_messages(joined_room.room_code, messages)


if __name__ == "__main__":
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
