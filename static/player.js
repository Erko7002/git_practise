import {
  JeopardyClient,
  animateNumber,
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
  vibrate,
} from "/static/app.js";

const session = requireSession();
const isSpectator = session.role === "spectator";
const toastRoot = createToastRoot();

const elements = {
  title: document.getElementById("player-title"),
  roomCode: document.getElementById("player-room-code"),
  connection: document.getElementById("player-connection"),
  gameState: document.getElementById("player-game-state"),
  board: document.getElementById("player-board"),
  nameCard: document.getElementById("player-name-card"),
  scoreBadge: document.getElementById("player-score-badge"),
  buzzButton: document.getElementById("buzz-button"),
  buzzCaption: document.getElementById("buzz-caption"),
  buzzWinner: document.getElementById("player-buzz-winner"),
  timerProgress: document.getElementById("player-timer-progress"),
  timerValue: document.getElementById("player-timer-value"),
  scoreboard: document.getElementById("player-scoreboard"),
  chatList: document.getElementById("player-chat-list"),
  chatForm: document.getElementById("player-chat-form"),
  chatInput: document.getElementById("player-chat-input"),
  modal: document.getElementById("question-modal"),
  modalCategory: document.getElementById("modal-category"),
  modalTitle: document.getElementById("modal-title"),
  modalQuestion: document.getElementById("modal-question"),
  modalAnswer: document.getElementById("modal-answer"),
  finale: document.getElementById("player-finale"),
  finalWinner: document.getElementById("player-final-winner"),
  finalScoreList: document.getElementById("player-final-score-list"),
};

elements.title.textContent = isSpectator ? "Tomoshabin paneli" : "O'yinchi paneli";
elements.nameCard.textContent = session.username;
elements.roomCode.textContent = session.room;

let highlightedPlayer = null;
let resolvedQuestion = null;
let resolvedQuestionTimer = null;
let lastQuestionPrompt = null;

const client = new JeopardyClient({
  room: session.room,
  username: session.username,
  role: session.role,
  onStateChange: ({ reason, payload, state }) => {
    if (reason === "score_update") {
      highlightedPlayer = payload.username;
    }

    if (reason === "question_opened") {
      lastQuestionPrompt = payload;
      resolvedQuestion = null;
      clearResolvedQuestion();
    }

    if (reason === "buzzer_locked") {
      if (payload.winner === session.username) {
        playFeedbackTone("success");
        vibrate([60, 30, 120]);
        shakeScreen(document.body);
      } else {
        playFeedbackTone("accent");
      }
    }

    if (reason === "question_closed") {
      playFeedbackTone(payload.status === "expired" ? "danger" : "success");
      resolvedQuestion = { ...payload, prompt: lastQuestionPrompt?.question ?? "" };
      clearResolvedQuestion();
      resolvedQuestionTimer = window.setTimeout(() => {
        resolvedQuestion = null;
        render(state);
      }, 3200);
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
    elements.connection.className = status;
  },
});

function clearResolvedQuestion() {
  if (resolvedQuestionTimer) {
    window.clearTimeout(resolvedQuestionTimer);
    resolvedQuestionTimer = null;
  }
}

function getCurrentPlayer(state) {
  return state.players.find((player) => player.username === session.username) ?? null;
}

function renderScoreboard(state) {
  const players = sortPlayers(state.players);
  const previousScores = new Map(
    [...elements.scoreboard.querySelectorAll("[data-score-username]")].map((node) => [
      node.dataset.scoreUsername,
      Number(node.dataset.value ?? node.textContent ?? 0),
    ]),
  );

  if (!players.length) {
    elements.scoreboard.innerHTML = '<div class="empty-state">O\'yinchilar kutilmoqda.</div>';
    return;
  }

  elements.scoreboard.innerHTML = players
    .map((player, index) => {
      const isMe = player.username === session.username;
      const isHighlighted = highlightedPlayer === player.username;
      return `
        <article class="scoreboard-card ${player.is_connected ? "" : "offline"} ${isHighlighted ? "score-flash" : ""}">
          <div class="scoreboard-head">
            <div class="scoreboard-mainline">
              <span class="avatar-pill">${index + 1}</span>
              <div class="player-meta">
                <strong>${escapeHtml(player.username)} ${isMe ? "- Siz" : ""}</strong>
                <small>${player.is_connected ? "Ulangan" : "Reconnect kutilmoqda"}</small>
              </div>
            </div>
            <span class="score-chip" data-score-username="${escapeHtml(player.username)}">${player.score}</span>
          </div>
        </article>
      `;
    })
    .join("");

  players.forEach((player) => {
    const scoreEl = elements.scoreboard.querySelector(`[data-score-username="${CSS.escape(player.username)}"]`);
    if (!scoreEl) {
      return;
    }
    const previous = previousScores.get(player.username);
    scoreEl.dataset.value = String(previous ?? player.score);
    animateNumber(scoreEl, player.score);
  });

  highlightedPlayer = null;
}

function renderBuzzState(state) {
  const player = getCurrentPlayer(state);
  const currentScore = player?.score ?? 0;
  const previousValue = Number(elements.scoreBadge.dataset.value ?? currentScore);
  elements.scoreBadge.dataset.value = String(previousValue);
  animateNumber(elements.scoreBadge, currentScore);

  const lockedOut = state.lockedOutPlayers.includes(session.username);
  const hasQuestion = Boolean(state.currentQuestion);
  const iWon = state.buzzerWinner === session.username;
  const winnerExists = Boolean(state.buzzerWinner);

  elements.buzzButton.classList.remove("is-live", "is-winning", "is-locked");

  if (isSpectator) {
    elements.buzzButton.disabled = true;
    elements.buzzButton.classList.add("is-locked");
    elements.buzzCaption.textContent = "Tomoshabin buzz qilolmaydi";
    return;
  }

  if (iWon) {
    elements.buzzButton.disabled = true;
    elements.buzzButton.classList.add("is-winning");
    elements.buzzCaption.textContent = "Siz birinchi bo'ldingiz!";
    return;
  }

  if (!hasQuestion || state.gameState !== "active") {
    elements.buzzButton.disabled = true;
    elements.buzzCaption.textContent = "Savol ochilganda faol bo'ladi";
    return;
  }

  if (lockedOut) {
    elements.buzzButton.disabled = true;
    elements.buzzButton.classList.add("is-locked");
    elements.buzzCaption.textContent = "Bu savol uchun bloklangansiz";
    return;
  }

  if (state.buzzerOpen && !winnerExists) {
    elements.buzzButton.disabled = false;
    elements.buzzButton.classList.add("is-live");
    elements.buzzCaption.textContent = "Birinchi bo'lib bosing";
    return;
  }

  elements.buzzButton.disabled = true;
  elements.buzzButton.classList.add("is-locked");
  elements.buzzCaption.textContent = winnerExists
    ? `${state.buzzerWinner} javob beryapti`
    : "Buzzer vaqtincha yopiq";
}

function renderQuestionModal(state) {
  const current = state.currentQuestion;
  const resolved = resolvedQuestion;
  const shouldShow = Boolean(current || resolved);

  elements.modal.classList.toggle("hidden", !shouldShow);
  elements.modal.setAttribute("aria-hidden", String(!shouldShow));

  if (current) {
    elements.modalCategory.textContent = `${current.category} - ${current.points}`;
    elements.modalTitle.textContent = "Savol ochildi";
    elements.modalQuestion.textContent = current.question;
    elements.modalAnswer.classList.add("hidden");
    elements.modalAnswer.textContent = "";
    return;
  }

  if (resolved) {
    elements.modalCategory.textContent = `${resolved.category} - ${resolved.points}`;
    elements.modalTitle.textContent = formatQuestionStatus(resolved.status);
    elements.modalQuestion.textContent = resolved.prompt || "Savol yakunlandi.";
    elements.modalAnswer.textContent = `To'g'ri javob: ${resolved.answer}`;
    elements.modalAnswer.classList.remove("hidden");
  }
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
  elements.board.style.setProperty("--category-count", String(Object.keys(state.board).length || 5));
  elements.board.innerHTML = renderBoardMarkup(state.board, {
    clickable: false,
    currentQuestion: state.currentQuestion,
    gameState: state.gameState,
  });
  elements.buzzWinner.textContent = state.buzzerWinner ?? (state.buzzerOpen ? "Buzzer ochiq" : "Kutilmoqda");
  elements.chatList.innerHTML = renderChatMarkup(state.chat);
  elements.chatList.scrollTop = elements.chatList.scrollHeight;
  updateTimerRing(elements.timerProgress, elements.timerValue, state.timerSecondsRemaining, state.timerDuration || 30);
  renderBuzzState(state);
  renderScoreboard(state);
  renderQuestionModal(state);
  renderFinale(state);
}

elements.buzzButton.addEventListener("click", () => {
  if (elements.buzzButton.disabled || isSpectator) {
    return;
  }

  vibrate([20]);
  client.send("buzz");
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
