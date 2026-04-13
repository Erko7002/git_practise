from __future__ import annotations

import asyncio
import math
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from fastapi import WebSocket


def unix_timestamp() -> int:
    return int(time.time())


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class GameError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(slots=True)
class SessionState:
    username: str
    role: str
    ws: WebSocket | None
    is_connected: bool = True
    joined_at: int = field(default_factory=unix_timestamp)
    disconnected_at: float | None = None

    def reconnect(self, websocket: WebSocket) -> None:
        self.ws = websocket
        self.is_connected = True
        self.disconnected_at = None

    def disconnect(self) -> None:
        self.ws = None
        self.is_connected = False
        self.disconnected_at = time.monotonic()


@dataclass(slots=True)
class PlayerState(SessionState):
    score: int = 0
    questions_answered: int = 0
    correct_answers: int = 0
    wrong_answers: int = 0

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "username": self.username,
            "score": self.score,
            "is_connected": self.is_connected,
            "joined_at": self.joined_at,
            "questions_answered": self.questions_answered,
            "correct_answers": self.correct_answers,
            "wrong_answers": self.wrong_answers,
        }


@dataclass(slots=True)
class QuestionCard:
    category: str
    points: int
    question: str
    answer: str
    hint: str | None
    state: str = "available"
    opened_at: int | None = None
    closed_at: int | None = None

    def board_dict(self) -> dict[str, Any]:
        return {
            "points": self.points,
            "state": self.state,
        }


@dataclass(slots=True)
class JoinResult:
    room: "GameRoom"
    username: str
    role: str
    reconnected: bool
    resume_timer: bool


class GameRoom:
    MAX_PLAYERS = 6
    RECONNECT_TTL_SECONDS = 60
    DEFAULT_TIMER_SECONDS = 30

    def __init__(self, room_code: str, questions_payload: dict[str, Any]) -> None:
        self.room_code = room_code
        self.host: SessionState | None = None
        self.players: dict[str, PlayerState] = {}
        self.spectators: dict[str, SessionState] = {}
        self.board = self._build_board(questions_payload)
        self.category_order = list(self.board.keys())
        self.used_questions: set[tuple[str, int]] = set()
        self.game_state = "waiting"
        self.current_question: QuestionCard | None = None
        self.current_question_key: tuple[str, int] | None = None
        self.buzzer_open = False
        self.buzzer_winner: str | None = None
        self.locked_out_players: set[str] = set()
        self.timer_task: asyncio.Task[None] | None = None
        self.timer_seconds_remaining = 0
        self.timer_deadline_monotonic: float | None = None
        self.timer_paused = False
        self.created_at = utc_now()
        self.started_at: int | None = None
        self.ended_at: int | None = None
        self._lock = asyncio.Lock()

    @property
    def host_ws(self) -> WebSocket | None:
        return self.host.ws if self.host else None

    def _build_board(self, questions_payload: dict[str, Any]) -> dict[str, dict[int, QuestionCard]]:
        board: dict[str, dict[int, QuestionCard]] = {}

        for category_data in questions_payload.get("categories", []):
            category_name = str(category_data["name"])
            category_questions: dict[int, QuestionCard] = {}

            for item in category_data.get("questions", []):
                points = int(item["points"])
                category_questions[points] = QuestionCard(
                    category=category_name,
                    points=points,
                    question=str(item["question"]),
                    answer=str(item["answer"]),
                    hint=item.get("hint"),
                )

            board[category_name] = dict(sorted(category_questions.items()))

        return board

    async def attach_connection(
        self,
        websocket: WebSocket,
        username: str,
        role: str,
    ) -> JoinResult:
        async with self._lock:
            self._purge_expired_sessions_locked()

            if role == "host":
                result = self._attach_host_locked(websocket, username)
            elif role == "player":
                result = self._attach_player_locked(websocket, username)
            elif role == "spectator":
                result = self._attach_spectator_locked(websocket, username)
            else:
                raise GameError("INVALID_ROLE", "Role host, player yoki spectator bo'lishi kerak.")

            return result

    def _attach_host_locked(self, websocket: WebSocket, username: str) -> JoinResult:
        if self.host is None:
            self._ensure_username_available_locked(username)
            self.host = SessionState(username=username, role="host", ws=websocket)
            return JoinResult(self, username, "host", reconnected=False, resume_timer=False)

        if self.host.username != username:
            raise GameError("HOST_ALREADY_EXISTS", "Ushbu xonada allaqachon host mavjud.")

        if self.host.is_connected:
            raise GameError("USERNAME_TAKEN", "Bu foydalanuvchi nomi allaqachon ishlatilgan.")

        if not self._within_reconnect_window(self.host):
            self.host = SessionState(username=username, role="host", ws=websocket)
            return JoinResult(self, username, "host", reconnected=False, resume_timer=False)

        self.host.reconnect(websocket)
        resume_timer = self.current_question is not None and self.timer_paused
        return JoinResult(self, username, "host", reconnected=True, resume_timer=resume_timer)

    def _attach_player_locked(self, websocket: WebSocket, username: str) -> JoinResult:
        player = self.players.get(username)

        if player is not None:
            if player.is_connected:
                raise GameError("USERNAME_TAKEN", "Bu foydalanuvchi nomi allaqachon ishlatilgan.")

            if self._within_reconnect_window(player):
                player.reconnect(websocket)
                return JoinResult(self, username, "player", reconnected=True, resume_timer=False)

            del self.players[username]

        self._ensure_username_available_locked(username)

        if len(self.players) >= self.MAX_PLAYERS:
            raise GameError("ROOM_FULL", "Xonadagi o'yinchilar soni maksimumga yetgan.")

        self.players[username] = PlayerState(username=username, role="player", ws=websocket)
        return JoinResult(self, username, "player", reconnected=False, resume_timer=False)

    def _attach_spectator_locked(self, websocket: WebSocket, username: str) -> JoinResult:
        spectator = self.spectators.get(username)

        if spectator is not None:
            if spectator.is_connected:
                raise GameError("USERNAME_TAKEN", "Bu foydalanuvchi nomi allaqachon ishlatilgan.")

            if self._within_reconnect_window(spectator):
                spectator.reconnect(websocket)
                return JoinResult(self, username, "spectator", reconnected=True, resume_timer=False)

            del self.spectators[username]

        self._ensure_username_available_locked(username)
        self.spectators[username] = SessionState(username=username, role="spectator", ws=websocket)
        return JoinResult(self, username, "spectator", reconnected=False, resume_timer=False)

    async def disconnect_participant(self, username: str, role: str) -> list[dict[str, Any]]:
        async with self._lock:
            if role == "host":
                if self.host and self.host.username == username and self.host.is_connected:
                    self.host.disconnect()
                    self._pause_timer_locked()
                return []

            if role == "player":
                player = self.players.get(username)
                if not player or not player.is_connected:
                    return []

                messages: list[dict[str, Any]] = [{"type": "player_left", "data": {"username": username}}]
                winner_disconnected = self.buzzer_winner == username
                player.disconnect()

                if winner_disconnected:
                    self.buzzer_winner = None
                    self.buzzer_open = self._has_eligible_players_locked()
                    if self.current_question is not None and self.current_question.state == "open":
                        messages.append(
                            {
                                "type": "buzzer_released",
                                "data": {
                                    "locked_out_players": sorted(self.locked_out_players),
                                    "time_remaining": self._whole_seconds_remaining_locked(),
                                },
                            }
                        )

                self.locked_out_players.discard(username)
                return messages

            if role == "spectator":
                spectator = self.spectators.get(username)
                if spectator and spectator.is_connected:
                    spectator.disconnect()
                return []

            return []

    async def purge_expired_sessions(self) -> None:
        async with self._lock:
            self._purge_expired_sessions_locked()

    def _purge_expired_sessions_locked(self) -> None:
        expired_players = [
            username
            for username, player in self.players.items()
            if not player.is_connected and not self._within_reconnect_window(player)
        ]
        for username in expired_players:
            self.players.pop(username, None)
            self.locked_out_players.discard(username)
            if self.buzzer_winner == username:
                self.buzzer_winner = None

        expired_spectators = [
            username
            for username, spectator in self.spectators.items()
            if not spectator.is_connected and not self._within_reconnect_window(spectator)
        ]
        for username in expired_spectators:
            self.spectators.pop(username, None)

        if self.host and not self.host.is_connected and not self._within_reconnect_window(self.host):
            self.host = None

    def _within_reconnect_window(self, participant: SessionState) -> bool:
        if participant.disconnected_at is None:
            return False

        return (time.monotonic() - participant.disconnected_at) <= self.RECONNECT_TTL_SECONDS

    def _ensure_username_available_locked(self, username: str) -> None:
        if self.host and self.host.username == username:
            raise GameError("USERNAME_TAKEN", "Bu foydalanuvchi nomi allaqachon ishlatilgan.")

        if username in self.players:
            raise GameError("USERNAME_TAKEN", "Bu foydalanuvchi nomi allaqachon ishlatilgan.")

        if username in self.spectators:
            raise GameError("USERNAME_TAKEN", "Bu foydalanuvchi nomi allaqachon ishlatilgan.")

    def connected_websockets(self) -> list[WebSocket]:
        sockets: list[WebSocket] = []

        if self.host and self.host.is_connected and self.host.ws is not None:
            sockets.append(self.host.ws)

        for player in self.players.values():
            if player.is_connected and player.ws is not None:
                sockets.append(player.ws)

        for spectator in self.spectators.values():
            if spectator.is_connected and spectator.ws is not None:
                sockets.append(spectator.ws)

        return sockets

    async def start_game(self) -> dict[str, Any]:
        async with self._lock:
            if self.game_state == "ended":
                raise GameError("GAME_ALREADY_ENDED", "Tugagan o'yinni qayta boshlab bo'lmaydi.")

            self.game_state = "active"
            if self.started_at is None:
                self.started_at = unix_timestamp()

            return {
                "type": "game_started",
                "data": {
                    "room": self.room_code,
                    "game_state": self.game_state,
                    "board": self.board_snapshot(),
                },
            }

    async def open_question(self, category: str, points: int) -> dict[str, Any]:
        async with self._lock:
            if self.game_state != "active":
                raise GameError("GAME_NOT_ACTIVE", "Savol ochish uchun o'yin faol bo'lishi kerak.")

            if self.current_question is not None:
                raise GameError("QUESTION_ALREADY_OPEN", "Avval joriy savolni yakunlang.")

            card = self._get_question_locked(category, points)
            if card.state != "available":
                raise GameError("QUESTION_ALREADY_USED", "Bu savol allaqachon ishlatilgan.")

            card.state = "open"
            card.opened_at = unix_timestamp()
            card.closed_at = None
            self.current_question = card
            self.current_question_key = (category, points)
            self.buzzer_open = True
            self.buzzer_winner = None
            self.locked_out_players.clear()
            self.timer_seconds_remaining = self.DEFAULT_TIMER_SECONDS
            self.timer_deadline_monotonic = time.monotonic() + self.DEFAULT_TIMER_SECONDS
            self.timer_paused = False

            return {
                "type": "question_opened",
                "data": {
                    "category": category,
                    "points": points,
                    "question": card.question,
                    "hint": card.hint,
                    "timer_seconds": self.DEFAULT_TIMER_SECONDS,
                },
            }

    async def register_buzz(self, username: str) -> dict[str, Any]:
        async with self._lock:
            if self.game_state != "active":
                raise GameError("GAME_NOT_ACTIVE", "Buzz qilish uchun o'yin faol bo'lishi kerak.")

            if self.current_question is None or self.current_question.state != "open":
                raise GameError("BUZZER_CLOSED", "Hozircha faol savol yo'q.")

            if username not in self.players:
                raise GameError("NOT_PLAYER", "Faqat o'yinchi buzzer bosa oladi.")

            if not self.players[username].is_connected:
                raise GameError("NOT_PLAYER", "Faqat ulangan o'yinchi buzzer bosa oladi.")

            if username in self.locked_out_players:
                raise GameError(
                    "ALREADY_LOCKED_OUT",
                    "Noto'g'ri javobdan keyin shu savol uchun qayta buzz qilib bo'lmaydi.",
                )

            if not self.buzzer_open:
                raise GameError("BUZZER_CLOSED", "Buzzer hozir bloklangan.")

            self.buzzer_open = False
            self.buzzer_winner = username

            return {
                "type": "buzzer_locked",
                "data": {
                    "winner": username,
                    "time_remaining": round(self._exact_time_remaining_locked(), 1),
                },
            }

    async def judge_answer(self, correct: bool) -> list[dict[str, Any]]:
        async with self._lock:
            if self.current_question is None or self.current_question.state != "open":
                raise GameError("NO_ACTIVE_QUESTION", "Baholash uchun faol savol mavjud emas.")

            if self.buzzer_winner is None:
                raise GameError("NO_ACTIVE_BUZZ", "Hozircha hech kim buzz qilmagan.")

            player = self.players[self.buzzer_winner]
            points = self.current_question.points
            delta = points if correct else -points

            player.score += delta
            player.questions_answered += 1

            score_message = {
                "type": "score_update",
                "data": {
                    "username": player.username,
                    "score": player.score,
                    "delta": delta,
                },
            }

            if correct:
                player.correct_answers += 1
                close_message = self._close_current_question_locked("answered")
                messages = [score_message, close_message]
            else:
                player.wrong_answers += 1
                self.locked_out_players.add(player.username)
                self.buzzer_winner = None
                self.buzzer_open = self._has_eligible_players_locked()
                messages = [
                    score_message,
                    {
                        "type": "buzzer_released",
                        "data": {
                            "locked_out_players": sorted(self.locked_out_players),
                            "time_remaining": self._whole_seconds_remaining_locked(),
                        },
                    },
                ]

            if self._all_questions_resolved_locked():
                messages.append(self._build_game_ended_message_locked())

            return messages

    async def adjust_score(self, username: str, delta: int) -> dict[str, Any]:
        async with self._lock:
            player = self.players.get(username)
            if player is None:
                raise GameError("PLAYER_NOT_FOUND", "Bunday o'yinchi topilmadi.")

            player.score += delta
            return {
                "type": "score_update",
                "data": {
                    "username": username,
                    "score": player.score,
                    "delta": delta,
                },
            }

    async def expire_current_question(self) -> list[dict[str, Any]]:
        async with self._lock:
            if self.current_question is None or self.current_question.state != "open":
                return []

            close_message = self._close_current_question_locked("expired")
            messages = [close_message]

            if self._all_questions_resolved_locked():
                messages.append(self._build_game_ended_message_locked())

            return messages

    async def skip_current_question(self) -> list[dict[str, Any]]:
        async with self._lock:
            if self.current_question is None or self.current_question.state != "open":
                raise GameError("NO_ACTIVE_QUESTION", "O'tkazib yuborish uchun faol savol bo'lishi kerak.")

            close_message = self._close_current_question_locked("skipped")
            messages = [close_message]

            if self._all_questions_resolved_locked():
                messages.append(self._build_game_ended_message_locked())

            return messages

    async def end_game(self) -> list[dict[str, Any]]:
        async with self._lock:
            messages: list[dict[str, Any]] = []

            if self.current_question is not None and self.current_question.state == "open":
                messages.append(self._close_current_question_locked("skipped"))

            messages.append(self._build_game_ended_message_locked())
            return messages

    async def kick_player(self, username: str) -> tuple[WebSocket | None, list[dict[str, Any]]]:
        async with self._lock:
            player = self.players.pop(username, None)
            if player is None:
                raise GameError("PLAYER_NOT_FOUND", "Bunday o'yinchi topilmadi.")

            if self.buzzer_winner == username:
                self.buzzer_winner = None
                self.buzzer_open = self._has_eligible_players_locked()

            self.locked_out_players.discard(username)
            messages: list[dict[str, Any]] = [{"type": "player_left", "data": {"username": username}}]

            if self.current_question is not None and self.current_question.state == "open":
                messages.append(
                    {
                        "type": "buzzer_released",
                        "data": {
                            "locked_out_players": sorted(self.locked_out_players),
                            "time_remaining": self._whole_seconds_remaining_locked(),
                        },
                    }
                )

            return player.ws, messages

    def start_timer(
        self,
        broadcaster,
        on_expire,
    ) -> None:
        self.cancel_timer()
        self.timer_task = asyncio.create_task(self._run_timer(broadcaster, on_expire))

    def resume_timer(
        self,
        broadcaster,
        on_expire,
    ) -> None:
        if self.current_question is None or self.current_question.state != "open":
            return

        if self.timer_seconds_remaining <= 0:
            return

        self.timer_deadline_monotonic = time.monotonic() + self.timer_seconds_remaining
        self.timer_paused = False
        self.start_timer(broadcaster, on_expire)

    def cancel_timer(self) -> None:
        if self.timer_task and not self.timer_task.done():
            self.timer_task.cancel()
        self.timer_task = None

    async def _run_timer(self, broadcaster, on_expire) -> None:
        try:
            while True:
                async with self._lock:
                    if self.current_question is None or self.current_question.state != "open":
                        self.timer_task = None
                        return

                    seconds_remaining = self._whole_seconds_remaining_locked()
                    self.timer_seconds_remaining = seconds_remaining

                # Timer server tomonda yuradi, shu sabab barcha mijozlar bir xil countdown ko'radi.
                await broadcaster(
                    {
                        "type": "timer_tick",
                        "data": {"seconds_remaining": seconds_remaining},
                    }
                )

                if seconds_remaining <= 0:
                    async with self._lock:
                        self.timer_task = None
                    await on_expire()
                    return

                await asyncio.sleep(1)
        except asyncio.CancelledError:
            raise
        finally:
            if self.timer_task and self.timer_task.done():
                self.timer_task = None

    def _pause_timer_locked(self) -> None:
        if self.current_question is None or self.current_question.state != "open":
            return

        self.timer_seconds_remaining = self._whole_seconds_remaining_locked()
        self.timer_deadline_monotonic = None
        self.timer_paused = True
        self.cancel_timer()

    def _get_question_locked(self, category: str, points: int) -> QuestionCard:
        category_cards = self.board.get(category)
        if category_cards is None or points not in category_cards:
            raise GameError("QUESTION_NOT_FOUND", "Bunday savol topilmadi.")

        return category_cards[points]

    def _close_current_question_locked(self, status: str) -> dict[str, Any]:
        if self.current_question is None or self.current_question_key is None:
            raise GameError("NO_ACTIVE_QUESTION", "Faol savol mavjud emas.")

        self.cancel_timer()
        self.current_question.state = status
        self.current_question.closed_at = unix_timestamp()
        self.used_questions.add(self.current_question_key)

        message = {
            "type": "question_closed",
            "data": {
                "category": self.current_question.category,
                "points": self.current_question.points,
                "answer": self.current_question.answer,
                "status": status,
            },
        }

        self.current_question = None
        self.current_question_key = None
        self.buzzer_open = False
        self.buzzer_winner = None
        self.locked_out_players.clear()
        self.timer_seconds_remaining = 0
        self.timer_deadline_monotonic = None
        self.timer_paused = False
        return message

    def _exact_time_remaining_locked(self) -> float:
        if self.timer_deadline_monotonic is None:
            return float(self.timer_seconds_remaining)

        return max(self.timer_deadline_monotonic - time.monotonic(), 0.0)

    def _whole_seconds_remaining_locked(self) -> int:
        return max(math.ceil(self._exact_time_remaining_locked()), 0)

    def _has_eligible_players_locked(self) -> bool:
        return any(
            player.is_connected and username not in self.locked_out_players
            for username, player in self.players.items()
        )

    def _all_questions_resolved_locked(self) -> bool:
        if self.current_question is not None:
            return False

        return all(card.state != "available" for cards in self.board.values() for card in cards.values())

    def _build_game_ended_message_locked(self) -> dict[str, Any]:
        self.cancel_timer()
        self.game_state = "ended"
        self.ended_at = unix_timestamp()

        final_scores = [
            {"username": player.username, "score": player.score}
            for player in sorted(self.players.values(), key=lambda item: (-item.score, item.username))
        ]
        winner = final_scores[0]["username"] if final_scores else None

        return {
            "type": "game_ended",
            "data": {
                "final_scores": final_scores,
                "winner": winner,
            },
        }

    def board_snapshot(self) -> dict[str, list[dict[str, Any]]]:
        return {
            category: [card.board_dict() for _, card in sorted(cards.items())]
            for category, cards in self.board.items()
        }

    def used_questions_snapshot(self) -> list[list[Any]]:
        return [[category, points] for category, points in sorted(self.used_questions)]

    def current_question_snapshot(self) -> dict[str, Any] | None:
        if self.current_question is None:
            return None

        return {
            "category": self.current_question.category,
            "points": self.current_question.points,
            "question": self.current_question.question,
            "hint": self.current_question.hint,
            "state": self.current_question.state,
            "timer_seconds_remaining": self._whole_seconds_remaining_locked(),
            "buzzer_open": self.buzzer_open,
            "buzzer_winner": self.buzzer_winner,
            "locked_out_players": sorted(self.locked_out_players),
        }

    def welcome_payload(self) -> dict[str, Any]:
        players = [
            player.to_public_dict()
            for player in sorted(self.players.values(), key=lambda item: (-item.score, item.username))
        ]

        return {
            "room": self.room_code,
            "players": players,
            "board": self.board_snapshot(),
            "used_questions": self.used_questions_snapshot(),
            "game_state": self.game_state,
            "current_question": self.current_question_snapshot(),
            "buzzer_open": self.buzzer_open,
            "buzzer_winner": self.buzzer_winner,
            "locked_out_players": sorted(self.locked_out_players),
            "timer_seconds_remaining": self._whole_seconds_remaining_locked()
            if self.current_question is not None
            else 0,
            "host": {
                "username": self.host.username,
                "is_connected": self.host.is_connected,
            }
            if self.host
            else None,
        }

    def room_summary(self) -> dict[str, Any]:
        connected_players = sum(1 for player in self.players.values() if player.is_connected)
        connected_spectators = sum(1 for spectator in self.spectators.values() if spectator.is_connected)

        return {
            "room_code": self.room_code,
            "game_state": self.game_state,
            "host_connected": bool(self.host and self.host.is_connected),
            "players_connected": connected_players,
            "spectators_connected": connected_spectators,
            "created_at": int(self.created_at.timestamp()),
        }

    def is_empty(self) -> bool:
        host_present = self.host is not None
        has_players = bool(self.players)
        has_spectators = bool(self.spectators)
        return not any([host_present, has_players, has_spectators])
