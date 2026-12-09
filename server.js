const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

io.on('connection', (socket) => {
  // Host creates a room
  socket.on('createRoom', ({ categories }) => {
    const code = generateRoomCode();
    const room = {
      code,
      hostId: socket.id,
      categories,
      players: {}, // socketId -> { id, name, score, lockedOut }
      usedTiles: {}, // "catIdx-qIdx" -> true
      currentClue: null, // { catIdx, qIdx, category, value, question, answer, unlocked, winnerId, revealed }
    };
    rooms.set(code, room);
    socket.join(code);
    socket.roomCode = code;
    socket.isHost = true;
    socket.emit('roomCreated', { code, room: sanitizeForHost(room) });
  });

  // Player joins a room
  socket.on('joinRoom', ({ code, name }) => {
    const cleanCode = (code || '').trim().toUpperCase();
    const room = rooms.get(cleanCode);
    if (!room) {
      return socket.emit('errorMsg', 'Room not found. Check the code and try again.');
    }
    const cleanName = (name || 'Player').trim().slice(0, 18);
    room.players[socket.id] = {
      id: socket.id,
      name: cleanName,
      score: 0,
      lockedOut: false,
    };
    socket.join(cleanCode);
    socket.roomCode = cleanCode;
    socket.isHost = false;

    socket.emit('joinedRoom', {
      code: cleanCode,
      playerId: socket.id,
      state: sanitizeForPlayer(room, socket.id),
    });
    broadcastState(room);
  });

  // Host selects a tile (Players DO NOT receive question text!)
  socket.on('selectTile', ({ catIdx, qIdx }) => {
    const room = getHostRoom(socket);
    if (!room) return;
    const cat = room.categories[catIdx];
    const item = cat && cat.questions[qIdx];
    if (!item) return;

    // Reset player lockouts for this new question
    Object.values(room.players).forEach((p) => (p.lockedOut = false));

    room.currentClue = {
      catIdx,
      qIdx,
      category: cat.name,
      value: item.value,
      question: item.question,
      answer: item.answer,
      unlocked: false,
      winnerId: null,
      revealed: false,
    };
    broadcastState(room);
  });

  // Host finishes reading out loud and unlocks buzzers
  socket.on('unlockBuzzers', () => {
    const room = getHostRoom(socket);
    if (!room || !room.currentClue) return;
    room.currentClue.unlocked = true;
    room.currentClue.winnerId = null;
    broadcastState(room);
  });

  // Player buzzes in
  socket.on('buzzIn', () => {
    const room = rooms.get(socket.roomCode);
    if (!room || !room.currentClue) return;
    const clue = room.currentClue;
    const player = room.players[socket.id];

    if (!player || player.lockedOut || !clue.unlocked || clue.winnerId) {
      return; // Ignore if locked, already won, or player already guessed wrong
    }

    // First valid buzz wins immediately
    clue.winnerId = socket.id;
    clue.unlocked = false;
    broadcastState(room);
    io.to(room.code).emit('buzzSound', { winnerName: player.name });
  });

  // Host judges answer: Correct or Wrong
  socket.on('judgeAnswer', ({ correct }) => {
    const room = getHostRoom(socket);
    if (!room || !room.currentClue || !room.currentClue.winnerId) return;

    const clue = room.currentClue;
    const player = room.players[clue.winnerId];
    if (!player) return;

    if (correct) {
      player.score += clue.value;
      clue.winnerId = null;
      clue.unlocked = false;
      clue.revealed = true;
      room.usedTiles[`${clue.catIdx}-${clue.qIdx}`] = true;
    } else {
      player.score -= clue.value;
      player.lockedOut = true;
      clue.winnerId = null;
      // Re-open buzzers if any player hasn't guessed yet
      const anyoneLeft = Object.values(room.players).some((p) => !p.lockedOut);
      clue.unlocked = anyoneLeft;
    }
    broadcastState(room);
  });

  // Host reveals question & answer to everyone on their phones
  socket.on('revealToAll', () => {
    const room = getHostRoom(socket);
    if (!room || !room.currentClue) return;
    room.currentClue.revealed = true;
    room.currentClue.unlocked = false;
    room.usedTiles[`${room.currentClue.catIdx}-${room.currentClue.qIdx}`] = true;
    broadcastState(room);
  });

  // Host closes active clue back to board
  socket.on('closeClue', () => {
    const room = getHostRoom(socket);
    if (!room) return;
    if (room.currentClue) {
      room.usedTiles[`${room.currentClue.catIdx}-${room.currentClue.qIdx}`] = true;
    }
    room.currentClue = null;
    broadcastState(room);
  });

  // Host manually adjusts score
  socket.on('adjustScore', ({ playerId, delta }) => {
    const room = getHostRoom(socket);
    if (!room || !room.players[playerId]) return;
    room.players[playerId].score += delta;
    broadcastState(room);
  });

  // Host updates custom categories/questions
  socket.on('updateCategories', ({ categories }) => {
    const room = getHostRoom(socket);
    if (!room) return;
    room.categories = categories;
    room.usedTiles = {};
    room.currentClue = null;
    broadcastState(room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.roomCode);
    if (!room) return;
    if (socket.isHost) {
      io.to(room.code).emit('errorMsg', 'Host disconnected. Game ended.');
      rooms.delete(room.code);
    } else {
      delete room.players[socket.id];
      if (room.currentClue && room.currentClue.winnerId === socket.id) {
        room.currentClue.winnerId = null;
        room.currentClue.unlocked = true;
      }
      broadcastState(room);
    }
  });
});

function getHostRoom(socket) {
  const room = rooms.get(socket.roomCode);
  return room && room.hostId === socket.id ? room : null;
}

function sanitizeForHost(room) {
  return {
    code: room.code,
    categories: room.categories,
    players: Object.values(room.players),
    usedTiles: room.usedTiles,
    currentClue: room.currentClue,
  };
}

function sanitizeForPlayer(room, playerId) {
  const clue = room.currentClue;
  const winner = clue && clue.winnerId ? room.players[clue.winnerId] : null;
  return {
    code: room.code,
    me: room.players[playerId] || null,
    players: Object.values(room.players),
    currentClue: clue
      ? {
          category: clue.category,
          value: clue.value,
          unlocked: clue.unlocked,
          winnerId: clue.winnerId,
          winnerName: winner ? winner.name : null,
          revealed: clue.revealed,
          // Strictly hidden until host clicks Reveal to All!
          question: clue.revealed ? clue.question : null,
          answer: clue.revealed ? clue.answer : null,
        }
      : null,
  };
}

function broadcastState(room) {
  io.to(room.hostId).emit('hostState', sanitizeForHost(room));
  Object.keys(room.players).forEach((pid) => {
    io.to(pid).emit('playerState', sanitizeForPlayer(room, pid));
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
