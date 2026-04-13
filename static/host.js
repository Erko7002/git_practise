import {
  JeopardyClient,
  animateNumber,
  copyText,
  createToastRoot,
  escapeHtml,
  formatGameState,
  formatQuestionStatus,
  playFeedbackTone,
  renderBoardMarkup,
  renderChatMarkup,
  requireSession,
  shakeScreen,
  showToast,
  sortPlayers,
  updateTimerRing,
} from "/static/app.js";

const session = requireSession("host");
const toastRoot = createToastRoot();

const elements = {
  connection: document.getElementById("host-connection"),
  roomCode: document.getElementById("room-code"),
  copyRoom: document.getElementById("copy-room"),
  startGame: document.getElementById("start-game"),
  endGame: document.getElementById("end-game"),
  playerCount: document.getElementById("player-count"),
  playerList: document.getElementById("host-player-list"),
  board: document.getElementById("host-board"),
  gameState: document.getElementById("host-game-state"),
  timerProgress: document.getElementById("timer-progress"),
  timerValue: document.getElementById("timer-value"),
  questionStatus: document.getElementById("question-status"),
  buzzWinner: document.getElementById("buzz-winner"),
  questionControls: document.getElementById("question-controls"),
  judgeCorrect: document.getElementById("judge-correct"),
  judgeWrong: document.getElementById("judge-wrong"),
  skipQuestion: document.getElementById("skip-question"),
  chatList: document.getElementById("chat-list"),
  chatForm: document.getElementById("chat-form"),
  chatInput: document.getElementById("chat-input"),
  finale: document.getElementById("host-finale"),
  finalWinner: document.getElementById("final-winner"),
  finalScoreList: document.getElementById("final-score-list"),
};

elements.roomCode.textContent = session.room;

let highlightedPlayer = null;

const client = new JeopardyClient({
  room: session.room,
  username: session.username,
  role: "host",
  onStateChange: ({ reason, payload, state }) => {
    if (reason === "score_update") {
      highlightedPlayer = payload.username;
    }

    if (reason === "buzzer_locked") {
      playFeedbackTone("accent");
      shakeScreen(document.body);
    }

    if (reason === "question_closed") {
      playFeedbackTone(payload.status === "expired" ? "danger" : "success");
    }

    render(state);
  },
  onToast: ({ message, kind }) => showToast(toastRoot, message, kind),
  onConnectionChange: (status) => {
    const labels = {
      online: "Online",
      offline: "Offline",
      connecting: "Qayta ulanmoqda",
    };
    elements.connection.textContent = labels[status] ?? status;
    elements.connection.className = `connection-pill ${status}`;
  },
});

function renderPlayerList(state) {
  const players = sortPlayers(state.players);
  const previousScores = new Map(
    [...elements.playerList.querySelectorAll("[data-score-username]")].map((node) => [
      node.dataset.scoreUsername,
      Number(node.dataset.value ?? node.textContent ?? 0),
    ]),
  );

  if (!players.length) {
    elements.playerList.innerHTML = '<div class="empty-state">Hali o\'yinchi qo\'shilmadi.</div>';
    return;
  }

  elements.playerList.innerHTML = players
    .map((player) => {
      const isHighlighted = highlightedPlayer === player.username;
      const connectionLabel = player.is_connected ? "online" : "offline";
      return `
        <article class="player-card ${player.is_connected ? "" : "offline"} ${isHighlighted ? "score-flash" : ""}">
          <div class="player-head">
            <div class="player-mainline">
              <span class="avatar-pill">${escapeHtml(player.username.slice(0, 1).toUpperCase())}</span>
              <div class="player-meta">
                <strong>${escapeHtml(player.username)}</strong>
                <small>${player.is_connected ? "Ulangan" : "Reconnect kutilmoqda"}</small>
              </div>
            </div>
            <span class="meta-chip ${connectionLabel}">${player.is_connected ? "Live" : "Offline"}</span>
          </div>
          <div class="player-head">
            <strong>Ball</strong>
            <span class="score-chip" data-score-username="${escapeHtml(player.username)}">${player.score}</span>
          </div>
          <div class="player-actions">
            <button class="mini-button" type="button" data-action="adjust" data-delta="100" data-username="${escapeHtml(player.username)}">+100</button>
            <button class="mini-button" type="button" data-action="adjust" data-delta="-100" data-username="${escapeHtml(player.username)}">-100</button>
            <button class="mini-button" type="button" data-action="custom" data-username="${escapeHtml(player.username)}">Custom</button>
            <button class="mini-button is-danger" type="button" data-action="kick" data-username="${escapeHtml(player.username)}">Chiqarish</button>
          </div>
        </article>
      `;
    })
    .join("");

  players.forEach((player) => {
    const scoreEl = elements.playerList.querySelector(`[data-score-username="${CSS.escape(player.username)}"]`);
    if (!scoreEl) {
      return;
    }
    const previous = previousScores.get(player.username);
    scoreEl.dataset.value = String(previous ?? player.score);
    animateNumber(scoreEl, player.score);
  });

  highlightedPlayer = null;
}

function renderQuestionState(state) {
  const current = state.currentQuestion;
  const closed = state.lastClosedQuestion;
  const hasCurrent = Boolean(current);
  const canJudge = Boolean(current && state.buzzerWinner);

  elements.questionControls.classList.toggle("hidden", !hasCurrent);
  elements.judgeCorrect.disabled = !canJudge;
  elements.judgeWrong.disabled = !canJudge;
  elements.skipQuestion.disabled = !hasCurrent;

  if (current) {
    elements.questionStatus.innerHTML = `
      <div class="eyebrow">${escapeHtml(current.category)} - ${current.points}</div>
      <div>${escapeHtml(current.question)}</div>
      ${current.hint ? `<small>Hint: ${escapeHtml(current.hint)}</small>` : ""}
    `;
    elements.buzzWinner.textContent = state.buzzerWinner ?? (state.buzzerOpen ? "Buzzer ochiq" : "Kutilmoqda");
    return;
  }

  if (closed) {
    elements.questionStatus.innerHTML = `
      <div class="eyebrow">${escapeHtml(closed.category)} - ${closed.points}</div>
      <div>To'g'ri javob: <strong>${escapeHtml(closed.answer)}</strong></div>
      <small>${formatQuestionStatus(closed.status)}</small>
    `;
    elements.buzzWinner.textContent = "Savol yopildi";
    return;
  }

  elements.questionStatus.textContent = "Savol tanlanmagan.";
  elements.buzzWinner.textContent = "Kutilmoqda";
}

function renderFinale(state) {
  const isVisible = state.gameState === "ended";
  elements.finale.classList.toggle("hidden", !isVisible);
  elements.finale.setAttribute("aria-hidden", String(!isVisible));

  if (!isVisible) {
    return;
  }

  elements.finalWinner.textContent = state.winner
    ? `G'olib: ${state.winner}`
    : "O'yin natijalari tayyor.";

  elements.finalScoreList.innerHTML = (state.finalScores ?? [])
    .map(
      (player, index) => `
        <article class="scoreboard-card">
          <div class="scoreboard-head">
            <div class="scoreboard-mainline">
              <span class="avatar-pill">${index + 1}</span>
              <div class="player-meta">
                <strong>${escapeHtml(player.username)}</strong>
                <small>${index === 0 ? "Top natija" : "Final hisob"}</small>
              </div>
            </div>
            <span class="score-chip">${player.score}</span>
          </div>
        </article>
      `,
    )
    .join("");
}

function render(state) {
  elements.gameState.textContent = formatGameState(state.gameState);
  elements.playerCount.textContent = String(state.players.length);
  elements.board.style.setProperty("--category-count", String(Object.keys(state.board).length || 5));
  elements.board.innerHTML = renderBoardMarkup(state.board, {
    clickable: true,
    currentQuestion: state.currentQuestion,
    gameState: state.gameState,
  });
  elements.startGame.disabled = state.gameState !== "waiting";
  elements.endGame.disabled = state.gameState === "ended";

  renderPlayerList(state);
  renderQuestionState(state);
  elements.chatList.innerHTML = renderChatMarkup(state.chat);
  elements.chatList.scrollTop = elements.chatList.scrollHeight;
  updateTimerRing(elements.timerProgress, elements.timerValue, state.timerSecondsRemaining, state.timerDuration || 30);
  renderFinale(state);
}

elements.copyRoom.addEventListener("click", async () => {
  await copyText(session.room);
  showToast(toastRoot, "Xona kodi nusxalandi.", "success");
});

elements.startGame.addEventListener("click", () => client.send("start_game"));
elements.endGame.addEventListener("click", () => client.send("end_game"));
elements.judgeCorrect.addEventListener("click", () => client.send("judge", { correct: true }));
elements.judgeWrong.addEventListener("click", () => client.send("judge", { correct: false }));
elements.skipQuestion.addEventListener("click", () => client.send("skip_question"));

elements.board.addEventListener("click", (event) => {
  const button = event.target.closest("[data-category][data-points]");
  if (!button || button.disabled) {
    return;
  }

  client.send("open_question", {
    category: button.dataset.category,
    points: Number(button.dataset.points),
  });
});

elements.playerList.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action][data-username]");
  if (!button) {
    return;
  }

  const username = button.dataset.username;
  const action = button.dataset.action;

  if (action === "kick") {
    client.send("kick_player", { username });
    return;
  }

  if (action === "adjust") {
    client.send("adjust_score", {
      username,
      delta: Number(button.dataset.delta ?? 0),
    });
    return;
  }

  if (action === "custom") {
    const input = window.prompt(`${username} uchun delta kiriting`, "200");
    if (input === null) {
      return;
    }

    const delta = Number.parseInt(input, 10);
    if (Number.isNaN(delta)) {
      showToast(toastRoot, "Delta butun son bo'lishi kerak.", "error");
      return;
    }

    client.send("adjust_score", { username, delta });
  }
});

elements.chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = elements.chatInput.value.trim();
  if (!text) {
    return;
  }

  client.send("chat", { text });
  elements.chatInput.value = "";
});

client.connect();
