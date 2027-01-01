require("dotenv").config();
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { io: ioClient } = require("socket.io-client");
const { YtmCompanion, TrackState } = require("./ytmCompanion");
const { loadToken, saveToken } = require("./config");

const RELAY_URL = process.env.RELAY_URL || "http://localhost:3000";
const BRIDGE_PORT = process.env.BRIDGE_PORT || 4100;
const APP_ID = process.env.APP_ID || "ytmusicjam";
const APP_NAME = process.env.APP_NAME || "YTMusic Jam Bridge";
const APP_VERSION = process.env.APP_VERSION || "1.0.0";

// A real desktop app's seek is heavier than a web player's, so correction is
// gentler and less frequent than the browser-embed version of this project:
// no playbackRate nudging is available here, only hard seeks.
const HARD_SEEK_THRESHOLD = 1.2; // seconds
const CORRECTION_INTERVAL_MS = 1500;
const HEARTBEAT_INTERVAL_MS = 1000;

const ytm = new YtmCompanion({
  host: process.env.YTM_HOST || "127.0.0.1",
  port: Number(process.env.YTM_PORT) || 9863,
  appId: APP_ID,
  appName: APP_NAME,
  appVersion: APP_VERSION,
  token: loadToken(),
});

let lastYtmState = null;   // raw StateOutput from the companion socket
let clockOffset = 0;       // estimated serverTime - Date.now(), vs the relay
let bestRtt = Infinity;
let roomState = null;      // last full room state from the relay
let roomCode = null;
let myRelayId = null;
let lastCommandedVideoId = null;

// ---------- relay connection (outbound, to the shared room server) ----------
const relay = ioClient(RELAY_URL, { autoConnect: true });

relay.on("connect", () => {
  myRelayId = relay.id;
  warmUpClockSync();
  broadcastBridgeStatus();
});
relay.on("disconnect", () => broadcastBridgeStatus());

function warmUpClockSync() {
  bestRtt = Infinity;
  let rounds = 0;
  const handle = setInterval(() => {
    relay.emit("ping-sync", Date.now());
    rounds += 1;
    if (rounds >= 6) clearInterval(handle);
  }, 200);
}
relay.on("pong-sync", ({ clientSentAt, serverTime }) => {
  const now = Date.now();
  const rtt = now - clientSentAt;
  if (rtt < bestRtt) {
    bestRtt = rtt;
    clockOffset = serverTime + rtt / 2 - now;
  }
});
setInterval(() => relay.emit("ping-sync", Date.now()), 15000);

relay.on("state-update", (state) => {
  roomState = state;
  io.emit("state-update", state);
});
relay.on("sync", (payload) => {
  if (roomState) roomState = { ...roomState, ...payload };
  io.emit("sync", payload);
});
relay.on("member-joined", (p) => io.emit("member-joined", p));
relay.on("host-changed", (p) => {
  if (roomState) roomState.hostId = p.hostId;
  io.emit("host-changed", p);
});

function serverNow() {
  return Date.now() + clockOffset;
}
function expectedPosition(state) {
  if (!state || !state.nowPlaying) return 0;
  if (!state.isPlaying) return state.position;
  return state.position + (serverNow() - state.serverTimestamp) / 1000;
}
function isHost() {
  return !!roomState && !!myRelayId && roomState.hostId === myRelayId;
}

// ---------- local web UI (express + its own socket.io server) ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/search", async (req, res) => {
  try {
    const url = `${RELAY_URL}/api/search?q=${encodeURIComponent(req.query.q || "")}`;
    const r = await fetch(url);
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/ytm/status", (req, res) => {
  res.json({
    paired: !!ytm.token,
    connected: !!lastYtmState,
    nowPlaying: trackFromYtmState(lastYtmState),
  });
});

app.post("/api/ytm/pair/start", async (req, res) => {
  try {
    const code = await ytm.requestAuthCode();
    res.json({ code });
  } catch (err) {
    res.status(500).json({ error: friendlyYtmError(err) });
  }
});

// This call blocks on the companion server's side until the user clicks
// Allow inside the YTMDesktop app (or it times out / is denied).
app.post("/api/ytm/pair/finish", async (req, res) => {
  try {
    const token = await ytm.requestAuthToken(req.body.code);
    saveToken(token);
    startYtmRealtime();
    broadcastBridgeStatus();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: friendlyYtmError(err) });
  }
});

function friendlyYtmError(err) {
  if (/fetch failed|ECONNREFUSED/i.test(err.message)) {
    return "YTMDesktop 앱에 연결할 수 없습니다. 앱이 실행 중인지, 설정에서 Companion Server가 켜져 있는지 확인하세요.";
  }
  return err.message;
}

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

io.on("connection", (socket) => {
  broadcastBridgeStatus(socket);
  if (roomState) socket.emit("state-update", roomState);

  socket.on("create-room", (displayName, cb) =>
    relay.emit("create-room", displayName, (res) => {
      if (res.ok) {
        roomCode = res.state.code;
        roomState = res.state;
      }
      cb(res);
    })
  );
  socket.on("join-room", (payload, cb) =>
    relay.emit("join-room", payload, (res) => {
      if (res.ok) {
        roomCode = res.state.code;
        roomState = res.state;
      }
      cb(res);
    })
  );
  socket.on("add-to-queue", (payload) => relay.emit("add-to-queue", payload));
  socket.on("remove-from-queue", (payload) => relay.emit("remove-from-queue", payload));
  socket.on("play-track", (payload) => relay.emit("play-track", payload));
  socket.on("host-control", (payload) => relay.emit("host-control", payload));
});

function broadcastBridgeStatus(target = io) {
  target.emit("bridge-status", {
    paired: !!ytm.token,
    relayConnected: relay.connected,
    myRelayId,
  });
}

// ---------- YTMDesktop realtime telemetry + the sync engine ----------
function trackFromYtmState(state) {
  const v = state?.video;
  if (!v) return null;
  return {
    videoId: v.id,
    title: v.title,
    author: v.author,
    thumbnail: v.thumbnails?.[v.thumbnails.length - 1]?.url || v.thumbnails?.[0]?.url,
    durationSeconds: v.durationSeconds,
  };
}

function startYtmRealtime() {
  ytm.connectRealtime((state) => {
    lastYtmState = state;
    io.emit("ytm-state", {
      nowPlaying: trackFromYtmState(state),
      isPlaying: state.player.trackState === TrackState.PLAYING,
      position: state.player.videoProgress,
    });
  });
}
if (ytm.token) startYtmRealtime();

// Host's bridge: forward real telemetry to the relay as ground truth.
setInterval(() => {
  if (!lastYtmState || !roomCode || !isHost()) return;
  relay.emit("heartbeat", {
    roomCode,
    nowPlaying: trackFromYtmState(lastYtmState),
    isPlaying: lastYtmState.player.trackState === TrackState.PLAYING,
    position: lastYtmState.player.videoProgress,
  });
}, HEARTBEAT_INTERVAL_MS);

// Every bridge (host included) reconciles its own local YTMDesktop app
// against the relay's authoritative nowPlaying/position/isPlaying. This is
// what makes the host's own search/queue/transport controls actually drive
// their local app: a host-control command only updates the relay optimistically,
// so the host's own correction pass is what turns it into a real local command.
// The host's next heartbeat then reports the real resulting state back as
// ground truth, so this never fights itself.
setInterval(async () => {
  if (!roomState || !roomState.nowPlaying || !lastYtmState) return;
  const target = roomState;
  const targetTrack = target.nowPlaying;
  const localVideoId = lastYtmState.video?.id;

  try {
    if (localVideoId !== targetTrack.videoId) {
      if (lastCommandedVideoId !== targetTrack.videoId) {
        lastCommandedVideoId = targetTrack.videoId;
        await ytm.changeVideo(targetTrack.videoId);
      }
      return;
    }
    lastCommandedVideoId = null;

    const expected = expectedPosition(target);
    const actual = lastYtmState.player.videoProgress;
    if (Math.abs(expected - actual) > HARD_SEEK_THRESHOLD) {
      await ytm.seekTo(Math.max(0, expected));
    }

    const playing = lastYtmState.player.trackState === TrackState.PLAYING;
    if (target.isPlaying && !playing) await ytm.play();
    if (!target.isPlaying && playing) await ytm.pause();
  } catch (err) {
    console.error("Sync error:", err.message);
  }
}, CORRECTION_INTERVAL_MS);

server.listen(BRIDGE_PORT, () => {
  console.log(`YTMusic Jam bridge running at http://localhost:${BRIDGE_PORT}`);
  console.log(`Relay: ${RELAY_URL}`);
  if (!ytm.token) {
    console.warn("⚠️  Not paired with YTMDesktop yet — open the bridge page to pair.");
  }
});
