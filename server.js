const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const kickedMap = new Map();

function sanitizeRoom(room) {
  return {
    id: room.id,
    name: room.name,
    mode: room.mode, // '1v1' or '2v2'
    maxPlayers: room.mode === '2v2' ? 4 : 2,
    hasPin: Boolean(room.pin),
    started: room.started,
    hostId: room.hostId,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      color: p.color,
      team: p.team,
      ready: p.ready,
      isHost: p.id === room.hostId
    }))
  };
}

function broadcastRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    if (!room.started && room.players.length > 0) {
      list.push(sanitizeRoom(room));
    }
  }
  io.emit('rooms:list', list);
}

function getTakenColors(room, excludeId = null) {
  return room.players.filter(p => p.id !== excludeId).map(p => p.color);
}

const DEFAULT_COLORS = ['#22c55e', '#38bdf8', '#facc15', '#a855f7', '#f97316', '#ec4899'];

function pickAvailableColor(room, preferred) {
  const taken = getTakenColors(room);
  if (preferred && !taken.includes(preferred)) return preferred;
  return DEFAULT_COLORS.find(c => !taken.includes(c)) || '#22c55e';
}

io.on('connection', (socket) => {
  socket.emit('rooms:list', Array.from(rooms.values())
    .filter(r => !r.started && r.players.length > 0)
    .map(sanitizeRoom));

  socket.on('rooms:create', (payload, cb) => {
    try {
      const mode = payload.mode === '2v2' ? '2v2' : '1v1';
      const maxPlayers = mode === '2v2' ? 4 : 2;
      const pin = (payload.pin && String(payload.pin).trim().length === 4)
        ? String(payload.pin).trim().slice(0, 4)
        : '';
      const roomId = 'RM-' + Math.random().toString(36).substring(2, 7).toUpperCase();
      const playerName = (payload.playerName || 'قائد').toString().trim().slice(0, 18) || 'قائد';
      const color = payload.color || '#22c55e';
      const team = Number(payload.team) || 1;

      const room = {
        id: roomId,
        name: (payload.roomName || `سيرفر ${playerName}`).toString().trim().slice(0, 24),
        mode,
        maxPlayers,
        pin,
        hostId: socket.id,
        started: false,
        players: [
          { id: socket.id, name: playerName, color, team, ready: true }
        ]
      };

      rooms.set(roomId, room);
      socket.join(roomId);
      broadcastRoomList();
      if (cb) cb({ ok: true, room: sanitizeRoom(room) });
    } catch (err) {
      if (cb) cb({ ok: false, error: 'تعذر إنشاء السيرفر' });
    }
  });

  socket.on('rooms:join', (payload, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room) return cb && cb({ ok: false, error: 'السيرفر غير موجود' });
    if (room.started) return cb && cb({ ok: false, error: 'المباراة بدأت بالفعل' });
    if (room.players.length >= room.maxPlayers) return cb && cb({ ok: false, error: 'السيرفر ممتلئ' });

    const kickedList = kickedMap.get(room.id) || [];
    if (kickedList.includes(socket.id)) {
      return cb && cb({ ok: false, error: 'تم طردك من هذا السيرفر' });
    }

    if (room.pin && String(payload.pin || '').trim() !== room.pin) {
      return cb && cb({ ok: false, error: 'رمز الدخول المكون من 4 أرقام غير صحيح' });
    }

    const playerName = (payload.playerName || 'لاعب').toString().trim().slice(0, 18) || 'لاعب';
    const assignedColor = pickAvailableColor(room, payload.color);
    const defaultTeam = room.mode === '1v1' ? 2 : (room.players.length % 2 === 0 ? 1 : 2);
    const team = Number(payload.team) || defaultTeam;

    room.players.push({
      id: socket.id,
      name: playerName,
      color: assignedColor,
      team,
      ready: false
    });

    socket.join(room.id);
    io.to(room.id).emit('room:updated', sanitizeRoom(room));
    broadcastRoomList();
    if (cb) cb({ ok: true, room: sanitizeRoom(room) });
  });

  socket.on('room:updatePlayer', (payload, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room) return;
    const p = room.players.find(pl => pl.id === socket.id);
    if (!p) return;

    if (payload.color) {
      const taken = getTakenColors(room, socket.id);
      if (taken.includes(payload.color)) {
        return cb && cb({ ok: false, error: 'هذا اللون مختار من لاعب آخر' });
      }
      p.color = payload.color;
    }
    if (payload.team !== undefined) {
      p.team = Number(payload.team) || 1;
    }
    if (typeof payload.ready === 'boolean') {
      p.ready = socket.id === room.hostId ? true : payload.ready;
    }

    io.to(room.id).emit('room:updated', sanitizeRoom(room));
    if (cb) cb({ ok: true, room: sanitizeRoom(room) });
  });

  socket.on('room:kick', (payload, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room || room.hostId !== socket.id) return;
    if (payload.targetId === socket.id) return;

    const idx = room.players.findIndex(pl => pl.id === payload.targetId);
    if (idx === -1) return;

    const [kicked] = room.players.splice(idx, 1);
    const setArr = kickedMap.get(room.id) || [];
    setArr.push(kicked.id);
    kickedMap.set(room.id, setArr);

    io.to(kicked.id).emit('room:kicked', { roomId: room.id });
    const targetSocket = io.sockets.sockets.get(kicked.id);
    if (targetSocket) targetSocket.leave(room.id);

    io.to(room.id).emit('room:updated', sanitizeRoom(room));
    broadcastRoomList();
    if (cb) cb({ ok: true });
  });

  socket.on('room:start', (payload, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room || room.hostId !== socket.id) {
      return cb && cb({ ok: false, error: 'فقط صاحب السيرفر يمكنه بدء اللعبة' });
    }
    if (room.players.length < 2) {
      return cb && cb({ ok: false, error: 'يلزم وجود لاعبين اثنين على الأقل لبدء المعركة' });
    }
    const allReady = room.players.every(p => p.ready || p.id === room.hostId);
    if (!allReady) {
      return cb && cb({ ok: false, error: 'يجب أن يضغط جميع اللاعبين على مستعد أولاً' });
    }

    room.started = true;
    broadcastRoomList();
    io.to(room.id).emit('match:start', {
      room: sanitizeRoom(room),
      seed: Math.floor(Math.random() * 1000000)
    });
    if (cb) cb({ ok: true });
  });

  socket.on('match:action', (data) => {
    if (!data || !data.roomId) return;
    socket.to(data.roomId).emit('match:action', {
      ...data,
      fromId: socket.id
    });
  });

  function leaveRoom(roomId) {
    const room = rooms.get(roomId);
    if (!room) return;
    const idx = room.players.findIndex(p => p.id === socket.id);
    if (idx === -1) return;
    room.players.splice(idx, 1);
    socket.leave(roomId);

    if (room.players.length === 0) {
      rooms.delete(roomId);
      kickedMap.delete(roomId);
    } else {
      if (room.hostId === socket.id) {
        room.hostId = room.players[0].id;
        room.players[0].ready = true;
      }
      io.to(roomId).emit('room:updated', sanitizeRoom(room));
    }
    broadcastRoomList();
  }

  socket.on('room:leave', (payload) => {
    if (payload && payload.roomId) leaveRoom(payload.roomId);
  });

  socket.on('disconnect', () => {
    for (const roomId of rooms.keys()) {
      leaveRoom(roomId);
    }
  });
});

app.get('/health', (_req, res) => res.json({ status: 'ok', rooms: rooms.size }));

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});