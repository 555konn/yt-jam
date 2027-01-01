// In-memory room store. One process only (fine for local/dev use).

const rooms = new Map();

function randomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
  let code = "";
  for (let i = 0; i < 5; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}

function createRoom(hostSocketId) {
  let code;
  do {
    code = randomCode();
  } while (rooms.has(code));

  const room = {
    code,
    hostId: hostSocketId,
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    position: 0, // seconds of playback position at serverTimestamp
    serverTimestamp: Date.now(),
    members: new Map(), // socketId -> { name }
  };
  rooms.set(code, room);
  return room;
}

function getRoom(code) {
  return rooms.get((code || "").toUpperCase());
}

function deleteRoom(code) {
  rooms.delete(code);
}

function publicState(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    queue: room.queue,
    currentIndex: room.currentIndex,
    isPlaying: room.isPlaying,
    position: room.position,
    serverTimestamp: room.serverTimestamp,
    memberCount: room.members.size,
  };
}

module.exports = { rooms, createRoom, getRoom, deleteRoom, publicState };
