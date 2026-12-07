'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const MAX_ROOMS = 500;
const ROOM_TTL_MS = 30 * 60 * 1000;
const TICK_RATE = 20;

const app = express();
app.disable('x-powered-by');
app.use(express.static(__dirname, { extensions: ['html'] }));
app.get('/', (_req, res) => res.type('text').send('Syria Game Multiplayer Server is online'));
app.get('/health', (_req, res) => res.json({
  ok: true, service: 'syria-game-multiplayer', protocol: 'socket.io',
  rooms: rooms.size, players: io.engine.clientsCount
}));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CORS_ORIGIN || '*', methods: ['GET', 'POST'] },
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e6
});

const rooms = new Map();
const socketRoom = new Map();
const socketPlayer = new Map();

const cleanText = (v, max = 18, fallback = 'لاعب') =>
  String(v ?? '').replace(/[<>]/g, '').trim().slice(0, max) || fallback;
const validColor = v => /^#[0-9a-fA-F]{6}$/.test(String(v)) ? String(v) : '#2563eb';
const publicPlayer = p => ({
  id: p.id, name: p.name, color: p.color, team: p.team,
  ready: p.ready, alive: p.alive, kills: p.kills, deaths: p.deaths,
  position: p.position, rotation: p.rotation, health: p.health
});
function roomView(room) {
  return {
    id: room.id, name: room.name, capacity: room.capacity,
    hostId: room.hostId,
    players: [...room.players.values()].map(publicPlayer),
    count: room.players.size, status: room.status
  };
}
function listRooms() {
  return [...rooms.values()]
    .filter(r => r.status !== 'closed')
    .map(r => ({ id: r.id, name: r.name, capacity: r.capacity,
      players: r.players.size, count: r.players.size, status: r.status }));
}
function emitRooms() { io.emit('rooms:list', listRooms()); }
function sendRoom(room) {
  io.to(room.id).emit('room:update', roomView(room));
  emitRooms();
}
function removePlayer(socket, reason = 'left') {
  const roomId = socketRoom.get(socket.id);
  if (!roomId) return;
  const room = rooms.get(roomId);
  socketRoom.delete(socket.id);
  socketPlayer.delete(socket.id);
  socket.leave(roomId);
  if (!room) return;
  room.players.delete(socket.id);
  if (room.players.size === 0) {
    rooms.delete(roomId);
  } else {
    if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
    // If one participant leaves, return the remaining participant to a joinable lobby.
    if (room.players.size < 2) {
      room.status = 'waiting';
      for (const p of room.players.values()) p.ready = false;
    }
    io.to(roomId).emit('player:left', { playerId: socket.id, reason });
    sendRoom(room);
  }
  emitRooms();
}
function getMembership(socket) {
  const id = socketRoom.get(socket.id);
  const room = id && rooms.get(id);
  const player = room && room.players.get(socket.id);
  return room && player ? { room, player } : null;
}

io.engine.on('connection_error', err => {
  console.error('Socket.IO connection error:', err.code, err.message);
});

io.on('connection', socket => {
  console.log('Client connected:', socket.id);
  socket.emit('rooms:list', listRooms());

  socket.on('rooms:request', () => socket.emit('rooms:list', listRooms()));
  socket.on('rooms:list:request', () => socket.emit('rooms:list', listRooms()));

  socket.on('room:create', (data = {}, ack = () => {}) => {
    if (socketRoom.has(socket.id)) removePlayer(socket, 'switch-room');
    if (rooms.size >= MAX_ROOMS) return ack({ ok: false, error: 'الخادم ممتلئ بالغرف حالياً' });
    const capacity = Math.max(1, Math.min(6, Number(data.capacity) || 2));
    const id = crypto.randomBytes(4).toString('hex').toUpperCase();
    const room = {
      id, name: cleanText(data.roomName, 28, `غرفة ${id}`),
      capacity, hostId: socket.id, status: 'waiting',
      createdAt: Date.now(), lastActivity: Date.now(), players: new Map()
    };
    const player = {
      id: socket.id, name: cleanText(data.name), color: validColor(data.color),
      team: 1, ready: false, alive: true, kills: 0, deaths: 0,
      health: 5, position: { x: 0, y: 0, z: 2.2 }, rotation: 0
    };
    room.players.set(socket.id, player);
    rooms.set(id, room);
    socket.join(id);
    socketRoom.set(socket.id, id);
    socketPlayer.set(socket.id, player);
    room.lastActivity = Date.now();
    ack({ ok: true, room: roomView(room), isHost: true });
    sendRoom(room);
  });

  socket.on('room:join', (data = {}, ack = () => {}) => {
    const room = rooms.get(String(data.roomId || '').toUpperCase());
    if (!room) return ack({ ok: false, error: 'الغرفة غير موجودة' });
    if (room.status !== 'waiting') return ack({ ok: false, error: 'اللعبة بدأت بالفعل' });
    if (room.players.size >= room.capacity) return ack({ ok: false, error: 'الغرفة ممتلئة' });
    if (socketRoom.has(socket.id)) removePlayer(socket, 'switch-room');
    const player = {
      id: socket.id, name: cleanText(data.name), color: validColor(data.color),
      team: room.players.size % 2 === 0 ? 1 : 2,
      ready: false, alive: true, kills: 0, deaths: 0,
      health: 5, position: { x: 0, y: 0, z: 2.2 }, rotation: 0
    };
    room.players.set(socket.id, player);
    room.lastActivity = Date.now();
    socket.join(room.id);
    socketRoom.set(socket.id, room.id);
    socketPlayer.set(socket.id, player);
    socket.to(room.id).emit('player:joined', publicPlayer(player));
    // A room becomes a live match as soon as its second player joins.
    // This event is broadcast to the host and the joining player alike.
    if (room.players.size >= 2 && room.status === 'waiting') {
      room.status = 'playing';
      for (const p of room.players.values()) p.ready = true;
    }
    room.lastActivity = Date.now();
    const snapshot = roomView(room);
    ack({ ok: true, room: snapshot, isHost: false });
    sendRoom(room);
    if (room.status === 'playing') {
      io.to(room.id).emit('game:started', snapshot);
    }
  });

  socket.on('room:leave', () => removePlayer(socket, 'left'));

  socket.on('player:ready', (ready, ack = () => {}) => {
    const m = getMembership(socket);
    if (!m) return ack({ ok: false, error: 'لست داخل غرفة' });
    m.player.ready = !!ready;
    m.room.lastActivity = Date.now();
    sendRoom(m.room);
    ack({ ok: true });
  });

  socket.on('game:start', (ack = () => {}) => {
    const m = getMembership(socket);
    if (!m) return ack({ ok: false, error: 'لست داخل غرفة' });
    if (m.room.hostId !== socket.id) return ack({ ok: false, error: 'مضيف الغرفة فقط يمكنه بدء اللعب' });
    if (m.room.players.size < 2) return ack({ ok: false, error: 'تحتاج الغرفة إلى لاعبين اثنين على الأقل' });
    if (m.room.status !== 'playing') {
      m.room.status = 'playing';
      for (const p of m.room.players.values()) p.ready = true;
      m.room.lastActivity = Date.now();
      const snapshot = roomView(m.room);
      io.to(m.room.id).emit('game:started', snapshot);
      sendRoom(m.room);
    }
    ack({ ok: true });
  });

  // Client sends compact state; server validates and relays it to other room members.
  socket.on('player:state', (state = {}) => {
    const m = getMembership(socket);
    if (!m || m.room.status !== 'playing') return;
    const p = m.player;
    const pos = state.position || {};
    const num = (v, fallback) => Number.isFinite(Number(v)) ? Math.max(-500, Math.min(500, Number(v))) : fallback;
    p.position = { x: num(pos.x, p.position.x), y: num(pos.y, p.position.y), z: num(pos.z, p.position.z) };
    p.rotation = num(state.rotation, p.rotation);
    p.health = Math.max(0, Math.min(5, Number(state.health) || p.health));
    p.alive = state.alive !== false && p.health > 0;
    m.room.lastActivity = Date.now();
    socket.to(m.room.id).volatile.emit('player:state', {
      id: p.id, position: p.position, rotation: p.rotation,
      health: p.health, alive: p.alive, at: Date.now()
    });
  });

  // Combat event relay. A later client-side authoritative hit check can replace this relay.
  socket.on('combat:shot', (shot = {}) => {
    const m = getMembership(socket);
    if (!m || m.room.status !== 'playing') return;
    const point = v => ({
      x: Math.max(-500, Math.min(500, Number(v?.x) || 0)),
      y: Math.max(-100, Math.min(500, Number(v?.y) || 0)),
      z: Math.max(-500, Math.min(500, Number(v?.z) || 0))
    });
    socket.to(m.room.id).emit('combat:shot', {
      shooterId: socket.id, start: point(shot.start), end: point(shot.end), at: Date.now()
    });
  });

  socket.on('combat:damage', (data = {}, ack = () => {}) => {
    const m = getMembership(socket);
    if (!m || m.room.status !== 'playing') return ack({ ok: false });
    const target = m.room.players.get(String(data.targetId));
    if (!target || target.id === socket.id || !target.alive) return ack({ ok: false });
    // Basic rate/amount bounds; production games should validate hits server-side.
    const amount = Math.max(1, Math.min(1, Number(data.amount) || 1));
    target.health = Math.max(0, target.health - amount);
    if (target.health === 0) {
      target.alive = false;
      target.deaths++;
      m.player.kills++;
    }
    io.to(m.room.id).emit('player:damaged', {
      targetId: target.id, attackerId: socket.id,
      health: target.health, alive: target.alive,
      attackerKills: m.player.kills
    });
    ack({ ok: true, health: target.health });
  });

  socket.on('disconnect', reason => {
    console.log('Client disconnected:', socket.id, reason);
    removePlayer(socket, 'disconnect');
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (now - room.lastActivity > ROOM_TTL_MS) {
      io.to(id).emit('room:closed', { reason: 'timeout' });
      for (const sid of room.players.keys()) {
        socketRoom.delete(sid); socketPlayer.delete(sid);
      }
      rooms.delete(id);
    }
  }
  emitRooms();
}, 60_000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Multiplayer server listening on ${PORT}`);
});
