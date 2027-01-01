require("dotenv").config();
const path = require("path");
const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const { createRoom, getRoom, deleteRoom, publicState, currentPosition } = require("./rooms");
const { searchVideos } = require("./youtube");

const PORT = process.env.PORT || 3000;

const app = express();
app.use(cors());
app.use(express.json());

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

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

function broadcastState(roomCode) {
  const room = getRoom(roomCode);
  if (!room) return;
  io.to(roomCode).emit("state-update", publicState(room));
}

io.on("connection", (socket) => {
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
    room.queue.push(track);
    broadcastState(roomCode);
  });

  socket.on("remove-from-queue", ({ roomCode, index }) => {
    const room = getRoom(roomCode);
    if (!room) return;
    if (index < 0 || index >= room.queue.length) return;
    room.queue.splice(index, 1);
    broadcastState(roomCode);
  });

  // Host picks a specific track (usually from the queue) to start playing now.
  socket.on("play-track", ({ roomCode, track }) => {
    const room = getRoom(roomCode);
    if (!room || room.hostId !== socket.id || !track || !track.videoId) return;
    room.nowPlaying = track;
    room.isPlaying = true;
    room.position = 0;
    room.serverTimestamp = Date.now();
    broadcastState(roomCode);
  });

  // Only the host's bridge may drive transport controls
  socket.on("host-control", ({ roomCode, action, payload }) => {
    const room = getRoom(roomCode);
    if (!room || room.hostId !== socket.id) return;

    const queueIndexOfNowPlaying = () =>
      room.queue.findIndex((t) => t.videoId === room.nowPlaying?.videoId);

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
      case "next": {
        const nextIndex = queueIndexOfNowPlaying() + 1;
        if (room.queue[nextIndex]) {
          room.nowPlaying = room.queue[nextIndex];
          room.position = 0;
          room.isPlaying = true;
          room.serverTimestamp = Date.now();
        } else {
          room.isPlaying = false;
        }
        break;
      }
      case "prev": {
        const prevIndex = Math.max(0, queueIndexOfNowPlaying() - 1);
        if (room.queue[prevIndex]) {
          room.nowPlaying = room.queue[prevIndex];
          room.position = 0;
          room.isPlaying = true;
          room.serverTimestamp = Date.now();
        }
        break;
      }
      default:
        return;
    }
    broadcastState(roomCode);
  });

  // Host's bridge reports real YTMDesktop telemetry ~once a second; this is
  // the ground truth everyone else's bridge reconciles against.
  socket.on("heartbeat", ({ roomCode, nowPlaying, isPlaying, position }) => {
    const room = getRoom(roomCode);
    if (!room || room.hostId !== socket.id) return;
    if (nowPlaying) room.nowPlaying = nowPlaying;
    room.isPlaying = isPlaying;
    room.position = position;
    room.serverTimestamp = Date.now();
    io.to(roomCode).volatile.emit("sync", {
      nowPlaying: room.nowPlaying,
      isPlaying: room.isPlaying,
      position: room.position,
      serverTimestamp: room.serverTimestamp,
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
      const nextHostId = room.members.keys().next().value;
      room.hostId = nextHostId;
      io.to(roomCode).emit("host-changed", { hostId: nextHostId });
    }
    io.to(roomCode).emit("member-joined", { count: room.members.size });
  }
});

server.listen(PORT, () => {
  console.log(`YTMusic Jam relay running at http://localhost:${PORT}`);
  if (!process.env.YOUTUBE_API_KEY) {
    console.warn(
      "⚠️  YOUTUBE_API_KEY is not set — search will fail. Copy .env.example to .env and add your key."
    );
  }
});
