require("dotenv").config();
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { createRoom, getRoom, deleteRoom, publicState } = require("./rooms");
const { searchVideos, getRelatedVideos, getChartVideos } = require("./youtube");
const googleAuth = require("./googleAuth");

const PORT = process.env.PORT || 3000;
const DRIFT_SEEK_THRESHOLD = 0.3; // seconds — hard seek if drift exceeds this
const DRIFT_NUDGE_THRESHOLD = 0.05; // seconds — gentle playbackRate nudge above this
const AUTO_QUEUE_MIN_UPCOMING = 3; // keep at least this many tracks queued after the current one
const AUTO_QUEUE_FILL_COUNT = 8;

const app = express();
app.set("trust proxy", 1); // Railway terminates TLS, so req.protocol must come from the proxy
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ results: [] });
  try {
    const results = await searchVideos(q);
    res.json({ results });
  } catch (err) {
    console.error("Search error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Cached because the chart is the same for everyone and barely moves, while
// each call costs API quota.
let chartCache = { at: 0, region: null, results: [] };
const CHART_TTL_MS = 30 * 60 * 1000;

app.get("/api/chart", async (req, res) => {
  const region = (req.query.region || "KR").toUpperCase();
  if (chartCache.region === region && Date.now() - chartCache.at < CHART_TTL_MS) {
    return res.json({ results: chartCache.results });
  }
  try {
    const results = await getChartVideos(region);
    chartCache = { at: Date.now(), region, results };
    res.json({ results });
  } catch (err) {
    console.error("Chart error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/similar", async (req, res) => {
  const { videoId, channelTitle, title } = req.query;
  if (!videoId) return res.json({ results: [] });
  try {
    const results = await getRelatedVideos({ videoId, channelTitle, title });
    res.json({ results });
  } catch (err) {
    console.error("Similar error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------- Google account (YouTube library) ----------
const SID_COOKIE = "ytjam_sid";

function readSid(req) {
  const header = req.headers.cookie || "";
  const match = header.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${SID_COOKIE}=`));
  return match ? match.slice(SID_COOKIE.length + 1) : null;
}

function requireSession(req, res) {
  const session = googleAuth.getSession(readSid(req));
  if (!session || !session.tokens) {
    res.status(401).json({ error: "not-connected" });
    return null;
  }
  return session;
}

app.get("/auth/google", (req, res) => {
  if (!googleAuth.isConfigured()) {
    return res.status(503).send("Google 연동이 아직 설정되지 않았습니다 (서버에 OAuth 키 필요).");
  }
  let sid = readSid(req);
  if (!sid || !googleAuth.sessions.has(sid)) {
    sid = googleAuth.newSessionId();
    googleAuth.sessions.set(sid, {});
    res.setHeader(
      "Set-Cookie",
      `${SID_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
    );
  }
  const room = typeof req.query.room === "string" ? req.query.room : undefined;
  res.redirect(googleAuth.buildConsentUrl(req, sid, room));
});

app.get("/auth/google/callback", async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.redirect(`/?google=denied`);
  const entry = googleAuth.consumeState(state);
  if (!code || !entry) return res.redirect(`/?google=invalid`);

  try {
    const tokens = await googleAuth.exchangeCode(code, req);
    const session = googleAuth.sessions.get(entry.sid) || {};
    session.tokens = tokens;
    session.profile = await googleAuth.fetchChannelProfile(session);
    googleAuth.sessions.set(entry.sid, session);
    const roomParam = entry.room ? `room=${encodeURIComponent(entry.room)}&` : "";
    res.redirect(`/?${roomParam}google=connected`);
  } catch (err) {
    console.error("Google callback error:", err.message);
    res.redirect("/?google=failed");
  }
});

app.post("/auth/logout", (req, res) => {
  const sid = readSid(req);
  if (sid) googleAuth.sessions.delete(sid);
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  const session = googleAuth.getSession(readSid(req));
  res.json({
    configured: googleAuth.isConfigured(),
    connected: Boolean(session && session.tokens),
    profile: session?.profile || null,
  });
});

app.get("/api/me/liked", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    res.json({ results: await googleAuth.fetchLikedMusic(session) });
  } catch (err) {
    console.error("Liked music error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/me/playlists", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  try {
    res.json({ results: await googleAuth.fetchMyPlaylists(session) });
  } catch (err) {
    console.error("Playlists error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/me/playlist", async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  const playlistId = req.query.id;
  if (!playlistId) return res.json({ results: [] });
  try {
    res.json({ results: await googleAuth.fetchPlaylistTracks(session, playlistId) });
  } catch (err) {
    console.error("Playlist items error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

function broadcastState(roomCode) {
  const room = getRoom(roomCode);
  if (!room) return;
  io.to(roomCode).emit("state-update", publicState(room));
}

function currentPosition(room) {
  if (!room.isPlaying) return room.position;
  return room.position + (Date.now() - room.serverTimestamp) / 1000;
}

// Keeps the queue topped up with "related songs" after whatever is currently
// playing, the way YouTube Music's own radio / Spotify Jam's queue does.
async function maybeAutoFillQueue(roomCode) {
  const room = getRoom(roomCode);
  if (!room || room.currentIndex === -1) return;
  const remaining = room.queue.length - (room.currentIndex + 1);
  if (remaining >= AUTO_QUEUE_MIN_UPCOMING || room._autoFilling) return;

  const seedTrack = room.queue[room.currentIndex];
  if (!seedTrack) return;

  room._autoFilling = true;
  try {
    const related = await getRelatedVideos(seedTrack);
    const existingIds = new Set(room.queue.map((t) => t.videoId));
    const additions = related
      .filter((t) => !existingIds.has(t.videoId))
      .slice(0, AUTO_QUEUE_FILL_COUNT)
      .map((t) => ({ ...t, auto: true }));

    if (additions.length > 0) {
      room.queue.push(...additions);
      broadcastState(roomCode);
    }
  } catch (err) {
    console.error("Auto-queue fill failed:", err.message);
  } finally {
    room._autoFilling = false;
  }
}

io.on("connection", (socket) => {
  // --- clock sync ---
  socket.on("ping-sync", (clientSentAt) => {
    socket.emit("pong-sync", { clientSentAt, serverTime: Date.now() });
  });

  socket.on("create-room", (displayName, cb) => {
    const room = createRoom(socket.id);
    room.members.set(socket.id, { name: displayName || "Host" });
    socket.join(room.code);
    socket.data.roomCode = room.code;
    cb({ ok: true, state: publicState(room) });
  });

  socket.on("join-room", ({ roomCode, displayName }, cb) => {
    const room = getRoom(roomCode);
    if (!room) return cb({ ok: false, error: "존재하지 않는 방 코드입니다." });
    room.members.set(socket.id, { name: displayName || "Guest" });
    socket.join(room.code);
    socket.data.roomCode = room.code;
    cb({ ok: true, state: publicState(room) });
    socket.to(room.code).emit("member-joined", { count: room.members.size });
  });

  socket.on("add-to-queue", ({ roomCode, track }) => {
    const room = getRoom(roomCode);
    if (!room || !track || !track.videoId) return;
    room.queue.push({ ...track, auto: false });
    if (room.currentIndex === -1) {
      room.currentIndex = 0;
      room.isPlaying = true;
      room.position = 0;
      room.serverTimestamp = Date.now();
    }
    broadcastState(roomCode);
    maybeAutoFillQueue(roomCode);
  });

  socket.on("remove-from-queue", ({ roomCode, index }) => {
    const room = getRoom(roomCode);
    if (!room) return;
    if (index < 0 || index >= room.queue.length) return;
    room.queue.splice(index, 1);
    if (index < room.currentIndex) room.currentIndex -= 1;
    broadcastState(roomCode);
  });

  // Only the host may drive playback
  socket.on("host-control", ({ roomCode, action, payload }) => {
    const room = getRoom(roomCode);
    if (!room || room.hostId !== socket.id) return;

    switch (action) {
      case "play":
        room.isPlaying = true;
        room.serverTimestamp = Date.now();
        break;
      case "pause":
        room.position = currentPosition(room);
        room.isPlaying = false;
        room.serverTimestamp = Date.now();
        break;
      case "seek":
        room.position = Math.max(0, payload.time);
        room.serverTimestamp = Date.now();
        break;
      case "select":
        room.currentIndex = payload.index;
        room.position = 0;
        room.isPlaying = true;
        room.serverTimestamp = Date.now();
        break;
      case "next": {
        const nextIndex = room.currentIndex + 1;
        if (nextIndex < room.queue.length) {
          room.currentIndex = nextIndex;
          room.position = 0;
          room.isPlaying = true;
          room.serverTimestamp = Date.now();
        } else {
          room.isPlaying = false;
          room.position = 0;
        }
        break;
      }
      case "prev": {
        const prevIndex = Math.max(0, room.currentIndex - 1);
        room.currentIndex = prevIndex;
        room.position = 0;
        room.isPlaying = true;
        room.serverTimestamp = Date.now();
        break;
      }
      default:
        return;
    }
    broadcastState(roomCode);
    maybeAutoFillQueue(roomCode);
  });

  // Host sends its real playback position ~once a second; followers correct drift
  // The heartbeat reports the host's real playback position only. isPlaying is
  // owned by explicit host commands (play/pause/next/prev/select) — deriving it
  // from a sampled player state used to latch the room into "paused" whenever a
  // sample landed in the gap between loading a track and it actually starting.
  socket.on("heartbeat", ({ roomCode, position }) => {
    const room = getRoom(roomCode);
    if (!room || room.hostId !== socket.id) return;
    room.position = position;
    room.serverTimestamp = Date.now();
    socket.to(roomCode).volatile.emit("sync", {
      position: room.position,
      serverTimestamp: room.serverTimestamp,
      isPlaying: room.isPlaying,
      driftSeekThreshold: DRIFT_SEEK_THRESHOLD,
      driftNudgeThreshold: DRIFT_NUDGE_THRESHOLD,
    });
  });

  socket.on("leave-room", () => handleLeave(socket));
  socket.on("disconnect", () => handleLeave(socket));

  function handleLeave(socket) {
    const roomCode = socket.data.roomCode;
    if (!roomCode) return;
    const room = getRoom(roomCode);
    if (!room) return;
    room.members.delete(socket.id);
    socket.leave(roomCode);

    if (room.members.size === 0) {
      deleteRoom(roomCode);
      return;
    }

    if (room.hostId === socket.id) {
      // promote the next remaining member to host
      const nextHostId = room.members.keys().next().value;
      room.hostId = nextHostId;
      io.to(roomCode).emit("host-changed", { hostId: nextHostId });
    }
    io.to(roomCode).emit("member-joined", { count: room.members.size });
  }
});

server.listen(PORT, () => {
  console.log(`YouTube Jam server running at http://localhost:${PORT}`);
  if (!process.env.YOUTUBE_API_KEY) {
    console.warn(
      "⚠️  YOUTUBE_API_KEY is not set — search will fail. Copy .env.example to .env and add your key."
    );
  }
});
