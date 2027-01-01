// ===== YTMusic Jam — browser UI =====
// This page never talks to YouTube or YTMDesktop directly. It only talks to
// the local bridge process (same origin), which does the real work: pairing
// with the local YTMDesktop app and syncing it against the shared room.

const socket = io();

let roomCode = null;
let roomState = null;   // last room state pushed by the bridge
let myRelayId = null;
let isHost = false;
let displayTimer = null;

const $ = (id) => document.getElementById(id);

const lobby = $("lobby");
const room = $("room");
const nameInput = $("nameInput");
const createBtn = $("createBtn");
const joinBtn = $("joinBtn");
const codeInput = $("codeInput");
const lobbyError = $("lobbyError");

const ytmDot = $("ytmDot");
const ytmStatusText = $("ytmStatusText");
const pairBtn = $("pairBtn");
const pairPanel = $("pairPanel");
const pairCode = $("pairCode");

const roomCodeDisplay = $("roomCodeDisplay");
const copyLinkBtn = $("copyLinkBtn");
const memberCountEl = $("memberCount");
const roleTag = $("roleTag");
const ytmTag = $("ytmTag");

const myThumb = $("myThumb");
const myTitle = $("myTitle");
const myChannel = $("myChannel");

const npThumb = $("npThumb");
const npTitle = $("npTitle");
const npChannel = $("npChannel");
const playPauseBtn = $("playPauseBtn");
const prevBtn = $("prevBtn");
const nextBtn = $("nextBtn");
const seekBar = $("seekBar");
const curTimeEl = $("curTime");
const totTimeEl = $("totTime");
const hostHint = $("hostHint");

const searchInput = $("searchInput");
const searchBtn = $("searchBtn");
const searchResults = $("searchResults");
const queueList = $("queueList");
const queueCount = $("queueCount");

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

// ---------- bridge status (pairing with local YTMDesktop) ----------
socket.on("bridge-status", ({ paired, relayConnected, myRelayId: id }) => {
  myRelayId = id;
  updateRoleFromState();

  if (paired) {
    ytmDot.className = "dot ok";
    ytmStatusText.textContent = relayConnected ? "YTMDesktop 연결됨" : "YTMDesktop 연결됨 (릴레이 서버 연결 대기 중)";
    pairBtn.classList.add("hidden");
    pairPanel.classList.add("hidden");
    ytmTag.textContent = "YTM 연결됨";
    ytmTag.className = "tag ok";
  } else {
    ytmDot.className = "dot bad";
    ytmStatusText.textContent = "YTMDesktop과 페어링되지 않음";
    pairBtn.classList.remove("hidden");
    ytmTag.textContent = "YTM 미연결";
    ytmTag.className = "tag bad";
  }
});

pairBtn.addEventListener("click", async () => {
  pairBtn.disabled = true;
  pairPanel.classList.remove("hidden");
  pairCode.textContent = "------";
  try {
    const startRes = await fetch("/api/ytm/pair/start", { method: "POST" }).then((r) => r.json());
    if (startRes.error) throw new Error(startRes.error);
    pairCode.textContent = startRes.code;

    const finishRes = await fetch("/api/ytm/pair/finish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: startRes.code }),
    }).then((r) => r.json());
    if (finishRes.error) throw new Error(finishRes.error);

    pairPanel.classList.add("hidden");
  } catch (err) {
    pairPanel.querySelector(".pair-hint").textContent = `실패: ${err.message}`;
  } finally {
    pairBtn.disabled = false;
  }
});

// ---------- live telemetry from the user's own YTMDesktop ----------
socket.on("ytm-state", ({ nowPlaying, isPlaying: playing }) => {
  if (!nowPlaying) {
    myTitle.textContent = "YTMDesktop과 연결되지 않음";
    myChannel.textContent = "";
    myThumb.style.backgroundImage = "";
    return;
  }
  myTitle.textContent = `${playing ? "▶" : "⏸"} ${nowPlaying.title}`;
  myChannel.textContent = nowPlaying.author || "";
  myThumb.style.backgroundImage = nowPlaying.thumbnail ? `url(${nowPlaying.thumbnail})` : "";
});

// ---------- lobby ----------
createBtn.addEventListener("click", () => {
  const name = nameInput.value.trim() || "Host";
  socket.emit("create-room", name, (res) => {
    if (!res.ok) return showLobbyError(res.error || "방 생성 실패");
    enterRoom(res.state);
  });
});

joinBtn.addEventListener("click", () => {
  const name = nameInput.value.trim() || "Guest";
  const code = codeInput.value.trim().toUpperCase();
  if (!code) return showLobbyError("방 코드를 입력하세요.");
  socket.emit("join-room", { roomCode: code, displayName: name }, (res) => {
    if (!res.ok) return showLobbyError(res.error || "참여 실패");
    enterRoom(res.state);
  });
});

function showLobbyError(msg) {
  lobbyError.textContent = msg;
}

const params = new URLSearchParams(location.search);
if (params.get("room")) codeInput.value = params.get("room").toUpperCase();

function enterRoom(state) {
  roomCode = state.code;
  lobby.classList.add("hidden");
  room.classList.remove("hidden");
  roomCodeDisplay.textContent = state.code;
  applyState(state);
  if (!displayTimer) displayTimer = setInterval(tickDisplay, 500);
}

copyLinkBtn.addEventListener("click", () => {
  const url = `${location.origin}${location.pathname}?room=${roomCode}`;
  navigator.clipboard.writeText(url).then(() => {
    copyLinkBtn.textContent = "✅ 복사됨";
    setTimeout(() => (copyLinkBtn.textContent = "🔗 초대 링크 복사"), 1500);
  });
});

// ---------- room state from the relay (via the bridge) ----------
socket.on("state-update", (state) => applyState(state));
socket.on("sync", (payload) => {
  if (!roomState) return;
  const trackChanged = payload.nowPlaying?.videoId !== roomState.nowPlaying?.videoId;
  roomState = { ...roomState, ...payload };
  renderRoomNowPlaying(roomState);
  if (trackChanged) renderQueue(roomState);
});
socket.on("member-joined", ({ count }) => {
  memberCountEl.textContent = `${count}명 참여 중`;
});
socket.on("host-changed", ({ hostId }) => {
  if (roomState) roomState.hostId = hostId;
  updateRoleFromState();
});

function updateRoleFromState() {
  isHost = !!roomState && !!myRelayId && roomState.hostId === myRelayId;
  roleTag.textContent = isHost ? "HOST" : "GUEST";
  roleTag.className = `tag ${isHost ? "ok" : ""}`;
  [playPauseBtn, prevBtn, nextBtn, seekBar].forEach((el) => (el.disabled = !isHost));
  hostHint.textContent = isHost
    ? ""
    : "재생/일시정지/탐색은 호스트만 조작할 수 있습니다. 당신의 YTMDesktop은 자동으로 동기화됩니다.";
}

function applyState(state) {
  roomState = state;
  memberCountEl.textContent = `${state.memberCount || 1}명 참여 중`;
  updateRoleFromState();
  renderQueue(state);
  renderRoomNowPlaying(state);
}

function renderRoomNowPlaying(state) {
  const track = state.nowPlaying;
  if (!track) {
    npTitle.textContent = "재생할 곡을 추가해 주세요";
    npChannel.textContent = "";
    npThumb.style.backgroundImage = "";
    playPauseBtn.textContent = "▶";
    totTimeEl.textContent = "0:00";
    return;
  }
  npTitle.textContent = track.title;
  npChannel.textContent = track.author || track.channelTitle || "";
  npThumb.style.backgroundImage = track.thumbnail ? `url(${track.thumbnail})` : "";
  playPauseBtn.textContent = state.isPlaying ? "⏸" : "▶";
  totTimeEl.textContent = fmtTime(track.durationSeconds);
}

// Purely cosmetic progress bar — the bridge backend does the real syncing.
function tickDisplay() {
  if (!roomState || !roomState.nowPlaying) return;
  const pos = roomState.isPlaying
    ? roomState.position + (Date.now() - roomState.serverTimestamp) / 1000
    : roomState.position;
  curTimeEl.textContent = fmtTime(pos);
  const dur = roomState.nowPlaying.durationSeconds || 0;
  if (dur > 0) seekBar.value = String(Math.min(100, (pos / dur) * 100));
}

function renderQueue(state) {
  queueCount.textContent = state.queue.length;
  queueList.innerHTML = "";
  state.queue.forEach((track, idx) => {
    const active = state.nowPlaying && state.nowPlaying.videoId === track.videoId;
    const row = document.createElement("div");
    row.className = `track-row${active ? " active" : ""}`;
    row.innerHTML = `
      <img src="${track.thumbnail || ""}" alt="" />
      <div class="track-meta">
        <div class="track-title">${escapeHtml(track.title)}</div>
        <div class="track-channel">${escapeHtml(track.channelTitle || track.author || "")}</div>
      </div>
      <button class="play-track" ${isHost ? "" : "disabled"} title="이 곡 재생">▶</button>
      <button class="remove-track" title="삭제">✕</button>
    `;
    row.querySelector(".play-track").addEventListener("click", () => {
      if (!isHost) return;
      socket.emit("play-track", { roomCode, track });
    });
    row.querySelector(".remove-track").addEventListener("click", () => {
      socket.emit("remove-from-queue", { roomCode, index: idx });
    });
    queueList.appendChild(row);
  });
}

// ---------- host transport controls ----------
playPauseBtn.addEventListener("click", () => {
  if (!isHost || !roomState) return;
  socket.emit("host-control", { roomCode, action: roomState.isPlaying ? "pause" : "play" });
});
prevBtn.addEventListener("click", () => {
  if (!isHost) return;
  socket.emit("host-control", { roomCode, action: "prev" });
});
nextBtn.addEventListener("click", () => {
  if (!isHost) return;
  socket.emit("host-control", { roomCode, action: "next" });
});
seekBar.addEventListener("change", () => {
  if (!isHost || !roomState || !roomState.nowPlaying) return;
  const dur = roomState.nowPlaying.durationSeconds || 0;
  const time = (Number(seekBar.value) / 100) * dur;
  socket.emit("host-control", { roomCode, action: "seek", payload: { time } });
});

// ---------- search ----------
async function runSearch() {
  const q = searchInput.value.trim();
  if (!q) return;
  searchResults.innerHTML = `<div class="track-row"><div class="track-meta">검색 중...</div></div>`;
  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    renderSearchResults(data.results || []);
  } catch (err) {
    searchResults.innerHTML = `<div class="track-row"><div class="track-meta">검색 실패: ${escapeHtml(err.message)}</div></div>`;
  }
}
searchBtn.addEventListener("click", runSearch);
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") runSearch();
});

function renderSearchResults(results) {
  searchResults.innerHTML = "";
  if (results.length === 0) {
    searchResults.innerHTML = `<div class="track-row"><div class="track-meta">검색 결과가 없습니다.</div></div>`;
    return;
  }
  results.forEach((track) => {
    const row = document.createElement("div");
    row.className = "track-row";
    row.innerHTML = `
      <img src="${track.thumbnail || ""}" alt="" />
      <div class="track-meta">
        <div class="track-title">${escapeHtml(track.title)}</div>
        <div class="track-channel">${escapeHtml(track.channelTitle || "")} · ${fmtTime(track.durationSeconds)}</div>
      </div>
      <button class="add-track" title="큐에 추가">＋</button>
    `;
    row.querySelector(".add-track").addEventListener("click", () => {
      socket.emit("add-to-queue", { roomCode, track });
    });
    searchResults.appendChild(row);
  });
}
