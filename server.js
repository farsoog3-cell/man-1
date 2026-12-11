const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

// مسار فحص وإيقاظ السيرفر عند فتح اللعبة
app.get('/', (_req, res) => res.status(200).json({ ok: true }));
app.get('/health', (_req, res) => res.status(200).json({ ok: true, rooms: rooms.size }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingInterval: 10000,
  pingTimeout: 20000,
  transports: ['websocket', 'polling']
});

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const kickedMap = new Map();
const COLORS = ['#22c55e', '#38bdf8', '#facc15', '#a855f7', '#f97316', '#ec4899'];

function sanitizeRoom(room) {
  return {
    id: room.id,
    name: room.name,
    mode: room.mode,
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

function broadcastRooms() {
  const list = [];
  for (const r of rooms.values()) {
    if (!r.started && r.players.length > 0) list.push(sanitizeRoom(r));
  }
  io.emit('rooms:list', list);
}

io.on('connection', (socket) => {
  socket.emit('rooms:list', Array.from(rooms.values())
    .filter(r => !r.started && r.players.length > 0)
    .map(sanitizeRoom));

  socket.on('rooms:get', (cb) => {
    const list = Array.from(rooms.values())
      .filter(r => !r.started && r.players.length > 0)
      .map(sanitizeRoom);
    if (cb) cb(list);
  });

  socket.on('rooms:create', (payload = {}, cb) => {
    const mode = payload.mode === '2v2' ? '2v2' : '1v1';
    const maxPlayers = mode === '2v2' ? 4 : 2;
    const rawPin = String(payload.pin || '').trim();
    const pin = /^\d{4}$/.test(rawPin) ? rawPin : '';
    const roomId = 'S-' + Math.random().toString(36).substring(2, 6).toUpperCase();
    const playerName = String(payload.playerName || 'قائد').trim().slice(0, 18) || 'قائد';
    const color = payload.color || '#22c55e';
    const team = Number(payload.team) || 1;

    const room = {
      id: roomId,
      name: String(payload.roomName || `سيرفر ${playerName}`).trim().slice(0, 24),
      mode,
      maxPlayers,
      pin,
      hostId: socket.id,
      started: false,
      players: [{ id: socket.id, name: playerName, color, team, ready: true }]
    };

    rooms.set(roomId, room);
    socket.join(roomId);
    broadcastRooms();
    if (cb) cb({ ok: true, room: sanitizeRoom(room) });
  });

  socket.on('rooms:join', (payload = {}, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room) return cb && cb({ ok: false, error: 'السيرفر غير موجود' });
    if (room.started) return cb && cb({ ok: false, error: 'المباراة بدأت بالفعل' });
    if (room.players.length >= room.maxPlayers) return cb && cb({ ok: false, error: 'السيرفر ممتلئ' });

    const kicked = kickedMap.get(room.id) || [];
    if (kicked.includes(socket.id)) return cb && cb({ ok: false, error: 'تم طردك من هذا السيرفر' });

    if (room.pin && String(payload.pin || '').trim() !== room.pin) {
      return cb && cb({ ok: false, error: 'رمز الدخول (4 أرقام) غير صحيح' });
    }

    const taken = room.players.map(p => p.color);
    const chosenColor = (payload.color && !taken.includes(payload.color))
      ? payload.color
      : (COLORS.find(c => !taken.includes(c)) || '#38bdf8');

    const playerName = String(payload.playerName || 'لاعب').trim().slice(0, 18) || 'لاعب';
    const team = Number(payload.team) || (room.mode === '1v1' ? 2 : (room.players.length % 2 === 0 ? 1 : 2));

    room.players.push({ id: socket.id, name: playerName, color: chosenColor, team, ready: false });
    socket.join(room.id);
    io.to(room.id).emit('room:updated', sanitizeRoom(room));
    broadcastRooms();
    if (cb) cb({ ok: true, room: sanitizeRoom(room) });
  });

  socket.on('room:updatePlayer', (payload = {}, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room) return;
    const p = room.players.find(pl => pl.id === socket.id);
    if (!p) return;

    if (payload.color) {
      const taken = room.players.filter(pl => pl.id !== socket.id).map(pl => pl.color);
      if (taken.includes(payload.color)) return cb && cb({ ok: false, error: 'هذا اللون محجوز للاعب آخر' });
      p.color = payload.color;
    }
    if (payload.team !== undefined) p.team = Number(payload.team) || 1;
    if (typeof payload.ready === 'boolean') p.ready = (socket.id === room.hostId) ? true : payload.ready;

    io.to(room.id).emit('room:updated', sanitizeRoom(room));
    if (cb) cb({ ok: true, room: sanitizeRoom(room) });
  });

  socket.on('room:kick', (payload = {}) => {
    const room = rooms.get(payload.roomId);
    if (!room || room.hostId !== socket.id || payload.targetId === socket.id) return;
    const idx = room.players.findIndex(pl => pl.id === payload.targetId);
    if (idx === -1) return;

    const [kicked] = room.players.splice(idx, 1);
    const arr = kickedMap.get(room.id) || [];
    arr.push(kicked.id);
    kickedMap.set(room.id, arr);

    io.to(kicked.id).emit('room:kicked', { roomId: room.id });
    const targetSocket = io.sockets.sockets.get(kicked.id);
    if (targetSocket) targetSocket.leave(room.id);

    io.to(room.id).emit('room:updated', sanitizeRoom(room));
    broadcastRooms();
  });

  socket.on('room:start', (payload = {}, cb) => {
    const room = rooms.get(payload.roomId);
    if (!room || room.hostId !== socket.id) return cb && cb({ ok: false, error: 'فقط صاحب السيرفر يمكنه البدء' });
    if (room.players.length < 2) return cb && cb({ ok: false, error: 'يلزم وجود لاعبين اثنين على الأقل' });
    if (!room.players.every(p => p.ready || p.id === room.hostId)) {
      return cb && cb({ ok: false, error: 'يجب أن يضغط جميع اللاعبين على مستعد' });
    }

    room.started = true;
    broadcastRooms();
    io.to(room.id).emit('match:start', {
      room: sanitizeRoom(room),
      seed: Math.floor(Math.random() * 1000000)
    });
    if (cb) cb({ ok: true });
  });

  socket.on('match:action', (data) => {
    if (!data || !data.roomId) return;
    socket.to(data.roomId).emit('match:action', { ...data, fromId: socket.id });
  });

  function cleanupPlayer(roomId) {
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
    broadcastRooms();
  }

  socket.on('room:leave', (payload = {}) => {
    if (payload.roomId) cleanupPlayer(payload.roomId);
  });

  socket.on('disconnect', () => {
    for (const roomId of Array.from(rooms.keys())) cleanupPlayer(roomId);
  });
});

server.listen(PORT, () => console.log(`Lobby server listening on ${PORT}`));