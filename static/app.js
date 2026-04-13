const SESSION_KEY = "jeopardy.session";
const FLASH_KEY = "jeopardy.flash";
const ROOM_CODE_RE = /^[A-Z0-9]{4}$/;
const USERNAME_RE = /^[A-Za-z0-9]{1,20}$/;
const FATAL_ERROR_CODES = new Set([
  "ROOM_NOT_FOUND",
  "INVALID_ROOM_CODE",
  "INVALID_USERNAME",
  "USERNAME_TAKEN",
  "HOST_ALREADY_EXISTS",
  "ROOM_MISMATCH",
  "USERNAME_MISMATCH",
  "KICKED",
]);

let audioContext = null;

export function formatConnectionRoom(value = "") {
  return String(value).trim().toUpperCase();
}

export function isValidRoomCode(value = "") {
  return ROOM_CODE_RE.test(formatConnectionRoom(value));
}

export function isValidUsername(value = "") {
  return USERNAME_RE.test(String(value).trim());
}

export function saveSession(session) {
  sessionStorage.setItem(
    SESSION_KEY,
    JSON.stringify({
      room: formatConnectionRoom(session.room),
      username: String(session.username ?? "").trim(),
      role: session.role,
    }),
  );
}

export function loadSession() {
  const raw = sessionStorage.getItem(SESSION_KEY);
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed.room || !parsed.username || !parsed.role) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function setFlash(message, kind = "error") {
  sessionStorage.setItem(FLASH_KEY, JSON.stringify({ message, kind }));
}

export function consumeFlash() {
  const raw = sessionStorage.getItem(FLASH_KEY);
  if (!raw) {
    return null;
  }
  sessionStorage.removeItem(FLASH_KEY);
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function clearSession({ preserveFlash = false } = {}) {
  const flash = preserveFlash ? sessionStorage.getItem(FLASH_KEY) : null;
  sessionStorage.removeItem(SESSION_KEY);
  if (!preserveFlash) {
    sessionStorage.removeItem(FLASH_KEY);
  } else if (flash) {
    sessionStorage.setItem(FLASH_KEY, flash);
  }
}

export async function fetchRooms() {
  const response = await fetch("/api/rooms");
  if (!response.ok) {
    throw new Error("Failed to load rooms");
  }
  return response.json();
}

export function showInlineAlert(element, message, kind = "error") {
  if (!element) {
    return;
  }

  if (!message) {
    element.className = "inline-alert hidden";
    element.textContent = "";
    return;
  }

  element.className = `inline-alert ${kind}`;
  element.textContent = message;
}

export function requireSession(expectedRole = null) {
  const params = new URLSearchParams(window.location.search);
  const querySession = {
    room: formatConnectionRoom(params.get("room") ?? ""),
    username: String(params.get("username") ?? "").trim(),
    role: String(params.get("role") ?? expectedRole ?? "").trim().toLowerCase(),
  };

  const stored = loadSession();
  const candidate = querySession.room && querySession.username && querySession.role ? querySession : stored;

  if (!candidate || !isValidRoomCode(candidate.room) || !isValidUsername(candidate.username)) {
    setFlash("Sessiya topilmadi. Avval lobby orqali kiring.");
    window.location.replace("/");
    throw new Error("Missing session");
  }

  if (expectedRole === "host") {
    candidate.role = "host";
  }

  if (!candidate.role) {
    setFlash("Rol aniqlanmadi. Avval lobby orqali kiring.");
    window.location.replace("/");
    throw new Error("Missing role");
  }

  saveSession(candidate);
  return candidate;
}

export function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function sortPlayers(players = []) {
  return [...players].sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.username.localeCompare(b.username, "uz");
  });
}

export function formatGameState(gameState = "waiting") {
  const mapping = {
    waiting: "Kutish rejimi",
    active: "O'yin faol",
    ended: "O'yin tugagan",
  };
  return mapping[gameState] ?? gameState;
}

export function formatQuestionStatus(status = "") {
  const mapping = {
    answered: "Javob topildi",
    expired: "Vaqt tugadi",
    skipped: "Savol o'tkazildi",
    open: "Savol ochiq",
    available: "Mavjud",
  };
  return mapping[status] ?? status;
}

export function createToastRoot(rootId = "toast-root") {
  return document.getElementById(rootId);
}

export function showToast(root, message, kind = "info", timeout = 2800) {
  if (!root || !message) {
    return;
  }

  const toast = document.createElement("div");
  toast.className = `toast ${kind}`;
  toast.textContent = message;
  root.appendChild(toast);

  window.setTimeout(() => {
    toast.remove();
  }, timeout);
}

export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const input = document.createElement("textarea");
  input.value = text;
  document.body.appendChild(input);
  input.select();
  document.execCommand("copy");
  input.remove();
}

export function vibrate(pattern) {
  if (navigator.vibrate) {
    navigator.vibrate(pattern);
  }
}

export function shakeScreen(target = document.body) {
  if (!target) {
    return;
  }

  target.classList.remove("screen-shake");
  void target.offsetWidth;
  target.classList.add("screen-shake");
  window.setTimeout(() => target.classList.remove("screen-shake"), 460);
}

export function playFeedbackTone(type = "accent") {
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) {
      return;
    }

    if (!audioContext) {
      audioContext = new Context();
    }

    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();

    oscillator.type = type === "success" ? "triangle" : "sine";
    oscillator.frequency.value = type === "danger" ? 180 : type === "success" ? 440 : 520;
    gain.gain.value = 0.0001;

    oscillator.connect(gain);
    gain.connect(audioContext.destination);

    const now = audioContext.currentTime;
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);

    oscillator.start(now);
    oscillator.stop(now + 0.2);
  } catch {
    // Audio feedback optional, so silent fallback is fine.
  }
}

export function updateTimerRing(progressElement, valueElement, secondsRemaining = 0, totalSeconds = 30) {
  if (!progressElement || !valueElement) {
    return;
  }

  const safeTotal = totalSeconds > 0 ? totalSeconds : 30;
  const safeRemaining = Math.max(0, Number(secondsRemaining) || 0);
  const ratio = Math.min(Math.max(safeRemaining / safeTotal, 0), 1);
  const circumference = 301.59;
  const offset = circumference * (1 - ratio);

  progressElement.style.strokeDashoffset = String(offset);
  progressElement.style.stroke = safeRemaining <= 5 ? "var(--danger)" : "var(--accent)";
  valueElement.textContent = String(safeRemaining);
}

export function animateNumber(element, nextValue) {
  if (!element) {
    return;
  }

  const previousValue = Number(element.dataset.value ?? element.textContent ?? 0) || 0;
  const targetValue = Number(nextValue) || 0;
  const startedAt = performance.now();
  const duration = 420;

  function step(now) {
    const progress = Math.min((now - startedAt) / duration, 1);
    const value = Math.round(previousValue + (targetValue - previousValue) * progress);
    element.dataset.value = String(targetValue);
    element.textContent = String(value);
    if (progress < 1) {
      window.requestAnimationFrame(step);
    }
  }

  window.requestAnimationFrame(step);
}

export function renderBoardMarkup(board = {}, { clickable = false, currentQuestion = null, gameState = "waiting" } = {}) {
  const categories = Object.entries(board);
  if (!categories.length) {
    return '<div class="empty-state">Savollar yuklanmoqda...</div>';
  }

  return categories
    .map(([category, cards]) => {
      const cardMarkup = cards
        .map((card) => {
          const points = Number(card.points);
          const status = card.state ?? "available";
          const isAvailable = status === "available" && clickable && gameState === "active" && !currentQuestion;
          const classNames = ["board-cell", status];
          if (status !== "available" && status !== "open") {
            classNames.push("used");
          }
          if (status === "open") {
            classNames.push("open");
          }
          if (isAvailable) {
            classNames.push("host-clickable");
          }

          return `
            <button
              type="button"
              class="${classNames.join(" ")}"
              data-category="${escapeHtml(category)}"
              data-points="${points}"
              ${isAvailable ? "" : "disabled"}
              aria-label="${escapeHtml(category)} ${points}"
            >
              ${points}
            </button>
          `;
        })
        .join("");

      return `
        <div class="board-column">
          <div class="board-category">${escapeHtml(category)}</div>
          ${cardMarkup}
        </div>
      `;
    })
    .join("");
}

export function renderChatMarkup(messages = []) {
  if (!messages.length) {
    return '<div class="empty-state">Chat hali bo\'sh.</div>';
  }

  return messages
    .map(
      (message) => `
        <article class="chat-item">
          <div>
            <strong>${escapeHtml(message.username ?? "System")}</strong>
            <small>${escapeHtml(message.role ?? "info")}</small>
          </div>
          <p>${escapeHtml(message.text ?? "")}</p>
        </article>
      `,
    )
    .join("");
}

function clonePlayers(players = []) {
  return players.map((player) => ({ ...player }));
}

function getDefaultState({ room, username, role }) {
  return {
    room,
    username,
    role,
    players: [],
    board: {},
    usedQuestions: [],
    gameState: "waiting",
    currentQuestion: null,
    lastClosedQuestion: null,
    buzzerOpen: false,
    buzzerWinner: null,
    lockedOutPlayers: [],
    timerSecondsRemaining: 0,
    timerDuration: 30,
    host: null,
    chat: [],
    finalScores: [],
    winner: null,
    connectionStatus: "connecting",
  };
}

export class JeopardyClient {
  constructor({
    room,
    username,
    role,
    onStateChange = () => {},
    onToast = () => {},
    onConnectionChange = () => {},
    onFatalError = () => {},
  }) {
    this.room = room;
    this.username = username;
    this.role = role;
    this.onStateChange = onStateChange;
    this.onToast = onToast;
    this.onConnectionChange = onConnectionChange;
    this.onFatalError = onFatalError;
    this.state = getDefaultState({ room, username, role });
    this.socket = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.intentionalClose = false;
    this.receivedWelcome = false;
  }

  connect() {
    this.intentionalClose = false;
    this._setConnectionStatus(this.reconnectAttempts > 0 ? "connecting" : "connecting");

    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const wsUrl = `${protocol}://${window.location.host}/ws/${encodeURIComponent(this.room)}/${encodeURIComponent(this.username)}`;
    this.socket = new WebSocket(wsUrl);

    this.socket.addEventListener("open", () => {
      this.reconnectAttempts = 0;
      this._setConnectionStatus("online");
      this._sendRaw({
        type: "join",
        room: this.room,
        data: {
          username: this.username,
          role: this.role,
        },
      });
    });

    this.socket.addEventListener("message", (event) => {
      try {
        const payload = JSON.parse(event.data);
        this._handleMessage(payload);
      } catch {
        this.onToast({ message: "Serverdan buzilgan xabar keldi.", kind: "error" });
      }
    });

    this.socket.addEventListener("close", () => {
      this.socket = null;
      if (this.intentionalClose) {
        this._setConnectionStatus("offline");
        return;
      }

      this._setConnectionStatus("offline");
      this._scheduleReconnect();
    });
  }

  close() {
    this.intentionalClose = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
  }

  send(type, data = undefined) {
    const payload = { type, room: this.room };
    if (typeof data !== "undefined") {
      payload.data = data;
    }
    this._sendRaw(payload);
  }

  _sendRaw(payload) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      this.onToast({ message: "Ulanish hali tayyor emas.", kind: "error" });
      return;
    }
    this.socket.send(JSON.stringify(payload));
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.intentionalClose) {
      return;
    }

    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);
    this.reconnectAttempts += 1;
    this._setConnectionStatus("connecting");
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  _setConnectionStatus(status) {
    this.state.connectionStatus = status;
    this.onConnectionChange(status, this.state);
  }

  _emitState(reason, payload) {
    this.onStateChange({
      reason,
      payload,
      state: this.state,
    });
  }

  _handleMessage(message) {
    const { type, data } = message;

    switch (type) {
      case "welcome":
        this.receivedWelcome = true;
        this.state.players = clonePlayers(data.players ?? []);
        this.state.board = data.board ?? {};
        this.state.usedQuestions = data.used_questions ?? [];
        this.state.gameState = data.game_state ?? "waiting";
        this.state.currentQuestion = data.current_question ?? null;
        this.state.lastClosedQuestion = null;
        this.state.buzzerOpen = Boolean(data.buzzer_open);
        this.state.buzzerWinner = data.buzzer_winner ?? null;
        this.state.lockedOutPlayers = data.locked_out_players ?? [];
        this.state.timerSecondsRemaining = data.timer_seconds_remaining ?? 0;
        this.state.timerDuration = data.current_question?.timer_seconds ?? data.timer_seconds_remaining ?? 30;
        this.state.host = data.host ?? null;
        this.state.finalScores = [];
        this.state.winner = null;
        break;

      case "player_joined":
        this._upsertPlayer({
          username: data.username,
          score: data.score ?? 0,
          is_connected: true,
          joined_at: Date.now(),
          questions_answered: 0,
          correct_answers: 0,
          wrong_answers: 0,
        });
        this.onToast({ message: `${data.username} xonaga qo'shildi.`, kind: "info" });
        break;

      case "player_left":
        this.state.players = this.state.players.map((player) =>
          player.username === data.username ? { ...player, is_connected: false } : player,
        );
        this.onToast({ message: `${data.username} ulanmagan holatga o'tdi.`, kind: "info" });
        break;

      case "game_started":
        this.state.gameState = "active";
        this.state.board = data.board ?? this.state.board;
        this.onToast({ message: "O'yin boshlandi.", kind: "success" });
        break;

      case "question_opened":
        this.state.currentQuestion = {
          ...data,
          state: "open",
        };
        this.state.lastClosedQuestion = null;
        this.state.timerSecondsRemaining = data.timer_seconds ?? 30;
        this.state.timerDuration = data.timer_seconds ?? 30;
        this.state.buzzerOpen = true;
        this.state.buzzerWinner = null;
        this.state.lockedOutPlayers = [];
        this._setBoardCellState(data.category, data.points, "open");
        break;

      case "timer_tick":
        this.state.timerSecondsRemaining = data.seconds_remaining ?? 0;
        break;

      case "buzzer_locked":
        this.state.buzzerOpen = false;
        this.state.buzzerWinner = data.winner ?? null;
        this.state.timerSecondsRemaining = Math.ceil(data.time_remaining ?? this.state.timerSecondsRemaining);
        break;

      case "buzzer_released":
        this.state.buzzerOpen = true;
        this.state.buzzerWinner = null;
        this.state.lockedOutPlayers = data.locked_out_players ?? [];
        this.state.timerSecondsRemaining = data.time_remaining ?? this.state.timerSecondsRemaining;
        break;

      case "score_update":
        this._upsertPlayerScore(data.username, data.score, data.delta);
        break;

      case "question_closed":
        this._setBoardCellState(data.category, data.points, data.status ?? "answered");
        this.state.lastClosedQuestion = {
          ...data,
          closedAt: Date.now(),
        };
        this.state.currentQuestion = null;
        this.state.buzzerOpen = false;
        this.state.buzzerWinner = null;
        this.state.lockedOutPlayers = [];
        this.state.timerSecondsRemaining = 0;
        break;

      case "chat":
        this.state.chat = [...this.state.chat, data].slice(-20);
        break;

      case "game_ended":
        this.state.gameState = "ended";
        this.state.finalScores = data.final_scores ?? [];
        this.state.winner = data.winner ?? null;
        this.state.currentQuestion = null;
        this.state.buzzerOpen = false;
        this.state.timerSecondsRemaining = 0;
        break;

      case "error":
        this.onToast({ message: data.message, kind: "error" });
        if (FATAL_ERROR_CODES.has(data.code)) {
          this.close();
          clearSession({ preserveFlash: true });
          setFlash(data.message, "error");
          this.onFatalError(data);
          window.setTimeout(() => window.location.replace("/"), 600);
          return;
        }
        break;

      default:
        break;
    }

    this._emitState(type, data);
  }

  _setBoardCellState(category, points, nextState) {
    const nextBoard = { ...this.state.board };
    const cards = Array.isArray(nextBoard[category]) ? [...nextBoard[category]] : [];
    const index = cards.findIndex((card) => Number(card.points) === Number(points));
    if (index !== -1) {
      cards[index] = { ...cards[index], state: nextState };
      nextBoard[category] = cards;
      this.state.board = nextBoard;
    }
  }

  _upsertPlayer(nextPlayer) {
    const index = this.state.players.findIndex((player) => player.username === nextPlayer.username);
    if (index === -1) {
      this.state.players = [...this.state.players, nextPlayer];
      return;
    }

    const updated = [...this.state.players];
    updated[index] = { ...updated[index], ...nextPlayer };
    this.state.players = updated;
  }

  _upsertPlayerScore(username, score, delta) {
    const player = this.state.players.find((entry) => entry.username === username);
    if (player) {
      this.state.players = this.state.players.map((entry) =>
        entry.username === username ? { ...entry, score } : entry,
      );
    } else {
      this.state.players = [
        ...this.state.players,
        {
          username,
          score,
          is_connected: true,
          joined_at: Date.now(),
          questions_answered: 0,
          correct_answers: 0,
          wrong_answers: 0,
        },
      ];
    }

    this.onToast({
      message: `${username} ${delta >= 0 ? "+" : ""}${delta} ball oldi.`,
      kind: delta >= 0 ? "success" : "info",
    });
  }
}
