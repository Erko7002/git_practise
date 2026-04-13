from __future__ import annotations

import copy
import random
import string
import time
from dataclasses import dataclass
from typing import Any

from fastapi import WebSocket

from game import GameError, GameRoom, JoinResult


@dataclass(slots=True)
class ConnectionRecord:
    room_code: str
    username: str
    role: str
    websocket: WebSocket


class ConnectionManager:
    def __init__(self, questions_payload: dict[str, Any]) -> None:
        self.rooms: dict[str, GameRoom] = {}
        self._questions_payload = questions_payload
        self._connections: dict[int, ConnectionRecord] = {}
        self._random = random.SystemRandom()

    async def create_room(self) -> str:
        alphabet = string.ascii_uppercase + string.digits

        while True:
            room_code = "".join(self._random.choice(alphabet) for _ in range(4))
            if room_code not in self.rooms:
                self.rooms[room_code] = GameRoom(room_code, self._questions_payload)
                return room_code

    async def join_room(
        self,
        room_code: str,
        ws: WebSocket,
        username: str,
        role: str,
    ) -> JoinResult:
        room = self.get_room(room_code)
        if room is None:
            raise GameError("ROOM_NOT_FOUND", "Ko'rsatilgan xona topilmadi.")

        result = await room.attach_connection(ws, username, role)
        self._connections[id(ws)] = ConnectionRecord(
            room_code=room_code,
            username=username,
            role=role,
            websocket=ws,
        )
        return result

    async def leave_room(self, room_code: str, ws: WebSocket) -> list[dict[str, Any]]:
        record = self._connections.pop(id(ws), None)
        room = self.get_room(room_code)
        if record is None or room is None:
            return []

        return await room.disconnect_participant(record.username, record.role)

    async def broadcast_to_room(
        self,
        room_code: str,
        message: dict[str, Any],
        exclude_ws: WebSocket | None = None,
    ) -> None:
        room = self.get_room(room_code)
        if room is None:
            return

        payload = self._with_timestamp(message)
        failed: list[WebSocket] = []

        for websocket in room.connected_websockets():
            if exclude_ws is not None and id(websocket) == id(exclude_ws):
                continue

            try:
                await websocket.send_json(payload)
            except Exception:
                failed.append(websocket)

        for websocket in failed:
            await self._silently_drop_socket(websocket)

    async def send_to_player(self, room_code: str, username: str, message: dict[str, Any]) -> None:
        room = self.get_room(room_code)
        if room is None:
            return

        player = room.players.get(username)
        if player and player.is_connected and player.ws is not None:
            await self._safe_send(player.ws, message)

    async def send_to_host(self, room_code: str, message: dict[str, Any]) -> None:
        room = self.get_room(room_code)
        if room is None or room.host is None or room.host.ws is None or not room.host.is_connected:
            return

        await self._safe_send(room.host.ws, message)

    def get_room(self, room_code: str) -> GameRoom | None:
        return self.rooms.get(room_code.upper())

    async def cleanup_empty_rooms(self) -> None:
        empty_rooms: list[str] = []

        for room_code, room in list(self.rooms.items()):
            await room.purge_expired_sessions()
            if room.is_empty():
                room.cancel_timer()
                empty_rooms.append(room_code)

        for room_code in empty_rooms:
            self.rooms.pop(room_code, None)

    def unregister_websocket(self, websocket: WebSocket | None) -> None:
        if websocket is None:
            return
        self._connections.pop(id(websocket), None)

    async def _safe_send(self, websocket: WebSocket, message: dict[str, Any]) -> None:
        payload = self._with_timestamp(message)

        try:
            await websocket.send_json(payload)
        except Exception:
            await self._silently_drop_socket(websocket)

    async def _silently_drop_socket(self, websocket: WebSocket) -> None:
        record = self._connections.pop(id(websocket), None)
        if record is None:
            return

        room = self.get_room(record.room_code)
        if room is None:
            return

        await room.disconnect_participant(record.username, record.role)

    def _with_timestamp(self, message: dict[str, Any]) -> dict[str, Any]:
        payload = copy.deepcopy(message)
        payload.setdefault("timestamp", int(time.time()))
        return payload
