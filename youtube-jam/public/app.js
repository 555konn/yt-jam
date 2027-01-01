// ===== YT Jam client =====
// Drives: clock sync, room/queue UI, and strict-sync playback of a shared
// YouTube IFrame player across every member of a room.

const socket = io();

const SEEK_THRESHOLD = 0.3;   // seconds of drift => hard seek
const NUDGE_THRESHOLD = 0.05; // seconds of drift => gentle playbackRate nudge
const HEARTBEAT_MS = 1000;
const CORRECTION_MS = 400;

let clockOffset = 0;       // estimated serverTime - Date.now()
let bestRtt = Infinity;

let roomCode = null;
let isHost = false;
let myId = null;

let player = null;
let ytApiReady = false;
let playerReady = false;
let pendingVideoLoad = null; // { videoId, startSeconds, play }

let lastState = null;      // last full room state from server
let heartbeatTimer = null;
let correctionTimer = null;

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const lobby = $("lobby");
const room = $("room");
const nameInput = $("nameInput");
const createBtn = $("createBtn");
const joinBtn = $("joinBtn");
const codeInput = $("codeInput");
const lobbyError = $("lobbyError");

const roomCodeDisplay = $("roomCodeDisplay");
const copyLinkBtn = $("copyLinkBtn");
const memberCountEl = $("memberCount");
const roleTag = $("roleTag");
const syncTag = $("syncTag");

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
const muteBtn = $("muteBtn");

const searchInput = $("searchInput");
const searchBtn = $("searchBtn");
const searchResults = $("searchResults");
const queueList = $("queueList");
const queueCount = $("queueCount");

const viewTabs = document.querySelectorAll(".view-tab");
const views = {
  home: $("homeView"),
  search: $("searchView"),
  queue: $("queueView"),
};

const googleBar = $("googleBar");
const googleBarTitle = $("googleBarTitle");
const googleBarSub = $("googleBarSub");
const googleConnectBtn = $("googleConnectBtn");
const googleLogoutBtn = $("googleLogoutBtn");
const shelfPlaylists = $("shelfPlaylists");
const shelfPlaylistsWrap = $("shelfPlaylistsWrap");
const shelfLiked = $("shelfLiked");
const shelfLikedWrap = $("shelfLikedWrap");

const moodChips = $("moodChips");
const shelfListenAgain = $("shelfListenAgain");
const shelfSimilar = $("shelfSimilar");
const shelfSimilarWrap = $("shelfSimilarWrap");
const similarTitle = $("similarTitle");
const shelfChart = $("shelfChart");

// ---------- view tabs ----------
function showView(name) {
  viewTabs.forEach((t) => t.classList.toggle("active", t.dataset.view === name));
  Object.entries(views).forEach(([key, el]) => el.classList.toggle("hidden", key !== name));
}
viewTabs.forEach((tab) => {
  tab.addEventListener("click", () => showView(tab.dataset.view));
});

// ---------- helpers ----------
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function serverNow() {
  return Date.now() + clockOffset;
}

function expectedPosition(state) {
  if (!state) return 0;
  if (!state.isPlaying) return state.position;
  return state.position + (serverNow() - state.serverTimestamp) / 1000;
}

// ---------- clock sync ----------
function syncClockOnce() {
  const clientSentAt = Date.now();
  socket.emit("ping-sync", clientSentAt);
}

socket.on("pong-sync", ({ clientSentAt, serverTime }) => {
  const clientReceivedAt = Date.now();
  const rtt = clientReceivedAt - clientSentAt;
  if (rtt < bestRtt) {
    bestRtt = rtt;
    const estimatedServerAtReceipt = serverTime + rtt / 2;
    clockOffset = estimatedServerAtReceipt - clientReceivedAt;
  }
});

function warmUpClockSync() {
  bestRtt = Infinity;
  let rounds = 0;
  const handle = setInterval(() => {
    syncClockOnce();
    rounds += 1;
    if (rounds >= 6) clearInterval(handle);
  }, 200);
}
warmUpClockSync();
setInterval(syncClockOnce, 15000); // keep refining slowly over time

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

// prefill room code from ?room=XXXXX
const params = new URLSearchParams(location.search);
if (params.get("room")) codeInput.value = params.get("room").toUpperCase();

const GOOGLE_RESULT_MESSAGES = {
  connected: "✅ Google 계정이 연결되었습니다. 닉네임을 넣고 다시 참여하세요.",
  denied: "Google 연결이 취소되었습니다.",
  invalid: "연결 요청이 만료되었습니다. 다시 시도해 주세요.",
  failed: "Google 연결에 실패했습니다. 다시 시도해 주세요.",
};
if (params.get("google")) {
  showLobbyError(GOOGLE_RESULT_MESSAGES[params.get("google")] || "");
}

function enterRoom(state) {
  roomCode = state.code;
  myId = socket.id;
  lobby.classList.add("hidden");
  room.classList.remove("hidden");
  roomCodeDisplay.textContent = state.code;
  applyState(state);
  ensurePlayer();
  loadHome();
}

copyLinkBtn.addEventListener("click", () => {
  const url = `${location.origin}${location.pathname}?room=${roomCode}`;
  navigator.clipboard.writeText(url).then(() => {
    copyLinkBtn.textContent = "✅ 복사됨";
    setTimeout(() => (copyLinkBtn.textContent = "🔗 초대 링크 복사"), 1500);
  });
});

// ---------- YouTube IFrame player ----------
window.onYouTubeIframeAPIReady = function () {
  ytApiReady = true;
  if (roomCode) ensurePlayer();
};

// Race guard: on a slower/higher-latency connection, YouTube's widget script
// can finish loading (and fire the global callback above) before this file
// has even executed, so the callback assignment above arrives too late and
// is never invoked. If the API is already fully loaded by the time we get
// here, just pick that up directly instead of waiting for a callback that
// already happened.
if (window.YT && window.YT.Player) {
  ytApiReady = true;
}

function ensurePlayer() {
  if (!ytApiReady || player) return;
  player = new YT.Player("player", {
    height: "100%",
    width: "100%",
    playerVars: { playsinline: 1, controls: 0, disablekb: 1, rel: 0 },
    events: {
      onReady: () => {
        playerReady = true;
        player.mute(); // start muted: browsers block unmuted autoplay triggered by remote events
        if (pendingVideoLoad) {
          doLoadVideo(pendingVideoLoad);
          pendingVideoLoad = null;
        }
        startCorrectionLoop();
        if (isHost) startHeartbeat();
      },
      onStateChange: onPlayerStateChange,
    },
  });
}

let loadedVideoId = null;

function doLoadVideo({ videoId, startSeconds, play }) {
  if (!videoId) return;
  loadedVideoId = videoId;
  if (play) player.loadVideoById({ videoId, startSeconds: startSeconds || 0 });
  else player.cueVideoById({ videoId, startSeconds: startSeconds || 0 });
}

function loadVideoIfNeeded(state) {
  const track = state.queue[state.currentIndex];
  if (!track) return;
  if (!playerReady) {
    pendingVideoLoad = { videoId: track.videoId, startSeconds: expectedPosition(state), play: state.isPlaying };
    return;
  }
  // Compare against what we last asked for, not getVideoData(): while a track
  // is still loading the player keeps reporting the previous video, which made
  // every follow-up state update restart the load from zero.
  if (loadedVideoId !== track.videoId) {
    doLoadVideo({ videoId: track.videoId, startSeconds: expectedPosition(state), play: state.isPlaying });
  } else if (state.isPlaying) {
    player.playVideo();
  } else {
    player.pauseVideo();
  }
}

function onPlayerStateChange(e) {
  if (!isHost) return;
  // Host reaching the natural end of a track auto-advances the shared queue.
  if (e.data === YT.PlayerState.ENDED) {
    socket.emit("host-control", { roomCode, action: "next" });
  }
}

// ---------- host heartbeat (broadcasts real position) ----------
function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!player || !playerReady || !isHost) return;
    socket.emit("heartbeat", { roomCode, position: player.getCurrentTime() });
  }, HEARTBEAT_MS);
}
function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

// ---------- drift correction loop (runs for everyone; harmless for host) ----------
function startCorrectionLoop() {
  if (correctionTimer) clearInterval(correctionTimer);
  correctionTimer = setInterval(() => {
    if (!player || !playerReady || !lastState || lastState.currentIndex === -1) return;
    if (isHost) {
      // The host doesn't chase the room's clock, but it does have to honour the
      // room's intended play/pause state: loadVideoById can land in "cued"
      // instead of actually starting, which would otherwise sit at 0:00.
      const ytState = player.getPlayerState();
      if (lastState.isPlaying && ytState !== YT.PlayerState.PLAYING && ytState !== YT.PlayerState.BUFFERING) {
        player.playVideo();
      }
      if (!lastState.isPlaying && ytState === YT.PlayerState.PLAYING) {
        player.pauseVideo();
      }
      updateTransportUI();
      return;
    }
    const expected = expectedPosition(lastState);
    const actual = player.getCurrentTime();
    const drift = expected - actual;
    const absDrift = Math.abs(drift);

    if (absDrift > SEEK_THRESHOLD) {
      player.seekTo(expected, true);
      player.setPlaybackRate(1);
      setSyncTag(false);
    } else if (absDrift > NUDGE_THRESHOLD) {
      player.setPlaybackRate(drift > 0 ? 1.06 : 0.94);
      setSyncTag(false);
    } else {
      player.setPlaybackRate(1);
      setSyncTag(true);
    }

    if (lastState.isPlaying && player.getPlayerState() !== YT.PlayerState.PLAYING) player.playVideo();
    if (!lastState.isPlaying && player.getPlayerState() === YT.PlayerState.PLAYING) player.pauseVideo();

    updateTransportUI();
  }, CORRECTION_MS);
}

function setSyncTag(ok) {
  syncTag.textContent = ok ? "SYNC OK" : "SYNCING…";
  syncTag.className = `tag ${ok ? "sync-ok" : "sync-bad"}`;
}

function updateTransportUI() {
  if (!player || !playerReady || !lastState) return;
  const dur = player.getDuration() || 0;
  const cur = player.getCurrentTime() || 0;
  curTimeEl.textContent = fmtTime(cur);
  totTimeEl.textContent = fmtTime(dur);
  if (dur > 0) seekBar.value = String((cur / dur) * 100);
  playPauseBtn.textContent = lastState.isPlaying ? "⏸" : "▶";
}

// ---------- server state handling ----------
socket.on("state-update", (state) => {
  applyState(state);
});

socket.on("sync", (payload) => {
  if (!lastState) return;
  lastState = { ...lastState, ...payload };
});

socket.on("member-joined", ({ count }) => {
  memberCountEl.textContent = `${count}명 참여 중`;
});

socket.on("host-changed", ({ hostId }) => {
  if (lastState) lastState.hostId = hostId;
  isHost = hostId === socket.id;
  updateRoleUI();
  if (isHost) startHeartbeat();
  else stopHeartbeat();
});

function applyState(state) {
  lastState = state;
  isHost = state.hostId === socket.id;
  memberCountEl.textContent = `${state.memberCount || 1}명 참여 중`;
  updateRoleUI();
  renderQueue(state);
  renderNowPlaying(state);
  loadVideoIfNeeded(state);
  trackHistoryFromState(state);
}

let lastRecordedVideoId = null;
function trackHistoryFromState(state) {
  const track = state.queue[state.currentIndex];
  if (!track || track.videoId === lastRecordedVideoId) return;
  lastRecordedVideoId = track.videoId;
  recordHistory(track);
  renderShelf(shelfListenAgain, readHistory(), "");
  loadSimilarShelf();
}

function updateRoleUI() {
  roleTag.textContent = isHost ? "HOST" : "GUEST";
  roleTag.className = `tag ${isHost ? "sync-ok" : ""}`;
  [playPauseBtn, prevBtn, nextBtn, seekBar].forEach((el) => (el.disabled = !isHost));
  hostHint.textContent = isHost
    ? ""
    : "재생/일시정지/탐색은 호스트만 조작할 수 있습니다. 당신의 화면은 자동으로 동기화됩니다.";
}

function renderNowPlaying(state) {
  const track = state.queue[state.currentIndex];
  if (!track) {
    npTitle.textContent = "재생할 곡을 추가해 주세요";
    npChannel.textContent = "";
    npThumb.style.backgroundImage = "";
    playPauseBtn.textContent = "▶";
    return;
  }
  npTitle.textContent = track.title;
  npChannel.textContent = track.channelTitle || "";
  npThumb.style.backgroundImage = track.thumbnail ? `url(${track.thumbnail})` : "";
  playPauseBtn.textContent = state.isPlaying ? "⏸" : "▶";
}

function renderQueue(state) {
  queueCount.textContent = state.queue.length;
  queueList.innerHTML = "";
  state.queue.forEach((track, idx) => {
    const row = document.createElement("div");
    row.className = `track-row${idx === state.currentIndex ? " active" : ""}`;
    row.innerHTML = `
      <img src="${track.thumbnail || ""}" alt="" />
      <div class="track-meta">
        <div class="track-title">${escapeHtml(track.title)}</div>
        <div class="track-channel">${track.auto ? '<span class="auto-badge">믹스</span>' : ""}${escapeHtml(track.channelTitle || "")}</div>
      </div>
      <button class="play-track" ${isHost ? "" : "disabled"} title="이 곡 재생">▶</button>
      <button class="remove-track" title="삭제">✕</button>
    `;
    row.querySelector(".play-track").addEventListener("click", () => {
      if (!isHost) return;
      socket.emit("host-control", { roomCode, action: "select", payload: { index: idx } });
    });
    row.querySelector(".remove-track").addEventListener("click", () => {
      socket.emit("remove-from-queue", { roomCode, index: idx });
    });
    queueList.appendChild(row);
  });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

// ---------- host transport controls ----------
playPauseBtn.addEventListener("click", () => {
  if (!isHost || !lastState) return;
  const action = lastState.isPlaying ? "pause" : "play";
  socket.emit("host-control", { roomCode, action });
});
prevBtn.addEventListener("click", () => {
  if (!isHost) return;
  socket.emit("host-control", { roomCode, action: "prev" });
});
nextBtn.addEventListener("click", () => {
  if (!isHost) return;
  socket.emit("host-control", { roomCode, action: "next" });
});
muteBtn.addEventListener("click", () => {
  if (!player || !playerReady) return;
  if (player.isMuted()) {
    player.unMute();
    muteBtn.textContent = "🔊 음소거";
  } else {
    player.mute();
    muteBtn.textContent = "🔇 음소거 해제";
  }
});
seekBar.addEventListener("change", () => {
  if (!isHost || !player || !playerReady) return;
  const dur = player.getDuration() || 0;
  const time = (Number(seekBar.value) / 100) * dur;
  socket.emit("host-control", { roomCode, action: "seek", payload: { time } });
  player.seekTo(time, true);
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

// ---------- home screen (recommendations) ----------
const HISTORY_KEY = "ytjam.history";
const HISTORY_MAX = 30;
const MOODS = [
  { label: "Relax", query: "relaxing chill music playlist" },
  { label: "Energize", query: "energetic upbeat hype songs" },
  { label: "Feel good", query: "feel good happy songs" },
  { label: "Sad", query: "sad emotional ballad" },
  { label: "Workout", query: "workout gym hype music" },
  { label: "Romance", query: "romantic love songs" },
  { label: "Party", query: "party dance hits" },
  { label: "Commute", query: "commute driving playlist" },
  { label: "Focus", query: "focus study lofi instrumental" },
];

function readHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function recordHistory(track) {
  if (!track || !track.videoId) return;
  try {
    const history = readHistory().filter((t) => t.videoId !== track.videoId);
    history.unshift({
      videoId: track.videoId,
      title: track.title,
      channelTitle: track.channelTitle,
      thumbnail: track.thumbnail,
      durationSeconds: track.durationSeconds,
      playedAt: Date.now(),
    });
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, HISTORY_MAX)));
  } catch {
    // storage unavailable (private mode) — recommendations just stay empty
  }
}

function makeShelfCard(track) {
  const card = document.createElement("button");
  card.className = "shelf-card";
  card.innerHTML = `
    <div class="shelf-art" style="background-image:url(${track.thumbnail || ""})"></div>
    <div class="shelf-card-title">${escapeHtml(track.title)}</div>
    <div class="shelf-card-sub">${escapeHtml(track.channelTitle || "")}</div>
  `;
  card.addEventListener("click", () => {
    socket.emit("add-to-queue", { roomCode, track });
    card.querySelector(".shelf-card-sub").textContent = "재생목록에 추가됨";
  });
  return card;
}

function renderShelf(container, tracks, emptyText) {
  container.innerHTML = "";
  if (!tracks || tracks.length === 0) {
    container.innerHTML = `<div class="shelf-empty">${escapeHtml(emptyText)}</div>`;
    return;
  }
  tracks.forEach((track) => container.appendChild(makeShelfCard(track)));
}

function renderMoodChips() {
  moodChips.innerHTML = "";
  MOODS.forEach((mood) => {
    const chip = document.createElement("button");
    chip.className = "mood-chip";
    chip.textContent = mood.label;
    chip.addEventListener("click", () => {
      searchInput.value = mood.query;
      showView("search");
      runSearch();
    });
    moodChips.appendChild(chip);
  });
}

// ---------- Google account (YouTube library) ----------
let likedTracks = [];

function makePlaylistCard(playlist) {
  const card = document.createElement("button");
  card.className = "shelf-card";
  card.innerHTML = `
    <div class="shelf-art" style="background-image:url(${playlist.thumbnail || ""})"></div>
    <div class="shelf-card-title">${escapeHtml(playlist.title)}</div>
    <div class="shelf-card-sub">${playlist.itemCount}곡</div>
  `;
  const sub = card.querySelector(".shelf-card-sub");
  card.addEventListener("click", async () => {
    sub.textContent = "불러오는 중...";
    try {
      const res = await fetch(`/api/me/playlist?id=${encodeURIComponent(playlist.playlistId)}`);
      const data = await res.json();
      const tracks = data.results || [];
      tracks.forEach((track) => socket.emit("add-to-queue", { roomCode, track }));
      sub.textContent = `${tracks.length}곡 추가됨`;
    } catch {
      sub.textContent = "불러오지 못했습니다";
    }
  });
  return card;
}

async function loadLibraryShelves() {
  try {
    const [playlistRes, likedRes] = await Promise.all([
      fetch("/api/me/playlists"),
      fetch("/api/me/liked"),
    ]);
    const playlists = (await playlistRes.json()).results || [];
    likedTracks = (await likedRes.json()).results || [];

    shelfPlaylistsWrap.classList.toggle("hidden", playlists.length === 0);
    shelfPlaylists.innerHTML = "";
    playlists.forEach((p) => shelfPlaylists.appendChild(makePlaylistCard(p)));

    shelfLikedWrap.classList.toggle("hidden", likedTracks.length === 0);
    renderShelf(shelfLiked, likedTracks, "");

    if (readHistory().length === 0) loadSimilarShelf();
  } catch {
    shelfPlaylistsWrap.classList.add("hidden");
    shelfLikedWrap.classList.add("hidden");
  }
}

async function loadGoogleState() {
  try {
    const res = await fetch("/api/me");
    const me = await res.json();
    googleBar.classList.remove("hidden");

    if (me.connected) {
      googleBarTitle.textContent = me.profile?.name
        ? `${me.profile.name} 계정 연결됨`
        : "Google 계정 연결됨";
      googleBarSub.textContent = "내 플레이리스트와 좋아요 음악을 불러왔습니다";
      googleConnectBtn.classList.add("hidden");
      googleLogoutBtn.classList.remove("hidden");
      loadLibraryShelves();
    } else {
      googleBarTitle.textContent = "Google 계정 연결";
      googleBarSub.textContent = me.configured
        ? "내 좋아요 음악과 플레이리스트를 불러옵니다"
        : "서버에 OAuth 키가 아직 설정되지 않았습니다";
      googleConnectBtn.classList.toggle("hidden", !me.configured);
      googleLogoutBtn.classList.add("hidden");
      shelfPlaylistsWrap.classList.add("hidden");
      shelfLikedWrap.classList.add("hidden");
      likedTracks = [];
    }
  } catch {
    googleBar.classList.add("hidden");
  }
}

googleConnectBtn.addEventListener("click", () => {
  // Carry the room code through the Google round-trip so coming back lands on
  // the same room instead of an empty lobby.
  window.location.href = roomCode ? `/auth/google?room=${encodeURIComponent(roomCode)}` : "/auth/google";
});
googleLogoutBtn.addEventListener("click", async () => {
  await fetch("/auth/logout", { method: "POST" });
  loadGoogleState();
});

async function loadSimilarShelf() {
  const history = readHistory();
  const seed = history[0] || likedTracks[0];
  if (!seed) {
    shelfSimilarWrap.classList.add("hidden");
    return;
  }
  shelfSimilarWrap.classList.remove("hidden");
  similarTitle.textContent = seed.channelTitle || seed.title;
  renderShelf(shelfSimilar, [], "불러오는 중...");
  try {
    const params = new URLSearchParams({
      videoId: seed.videoId,
      channelTitle: seed.channelTitle || "",
      title: seed.title || "",
    });
    const res = await fetch(`/api/similar?${params}`);
    const data = await res.json();
    renderShelf(shelfSimilar, data.results, "추천을 불러오지 못했습니다.");
  } catch {
    renderShelf(shelfSimilar, [], "추천을 불러오지 못했습니다.");
  }
}

async function loadChartShelf() {
  renderShelf(shelfChart, [], "불러오는 중...");
  try {
    const res = await fetch("/api/chart?region=KR");
    const data = await res.json();
    renderShelf(shelfChart, data.results, "인기곡을 불러오지 못했습니다.");
  } catch {
    renderShelf(shelfChart, [], "인기곡을 불러오지 못했습니다.");
  }
}

function loadHome() {
  renderMoodChips();
  renderShelf(
    shelfListenAgain,
    readHistory(),
    "아직 들은 곡이 없습니다. 검색해서 한 곡 틀어보면 여기에 쌓입니다."
  );
  loadChartShelf();
  loadSimilarShelf();
  loadGoogleState();
}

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
