"use strict";

const http = require("http");
const express = require("express");
const crypto = require("crypto");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 10000);
const MAX_ROOMS = 500;
const ROOM_TTL_MS = 30 * 60 * 1000;
const MAX_PLAYERS = 6;
const MIN_PLAYERS_TO_START = 2;

const app = express();
app.disable("x-powered-by");
app.get("/", (_req, res) => res.status(200).type("text/plain").send("Syria Game Multiplayer Server is online"));
app.get("/health", (_req, res) => res.json({
  ok: true,
  service: "syria-game-multiplayer",
  protocol: "socket.io",
  rooms: rooms.size,
  players: io.engine.clientsCount,
  uptime: Math.floor(process.uptime())
}));

const server = http.createServer(app);
const io = new Server(server, {
  path: "/socket.io/",
  cors: {
    origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",").map(v => v.trim()) : "*",
    methods: ["GET", "POST"],
    credentials: false
  },
  // WebSocket-only: avoid XHR polling failures behind reverse proxies.
  transports: ["websocket"],
  allowUpgrades: false,
  pingInterval: 20000,
  pingTimeout: 30000,
  connectTimeout: 20000,
  maxHttpBufferSize: 1e6
});

const rooms = new Map();
const socketRoom = new Map();
const socketPlayer = new Map();

const now = () => Date.now();
const makeId = () => crypto.randomBytes(3).toString("hex").toUpperCase();
const cleanText = (value, max = 22, fallback = "Player") =>
  String(value ?? "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max) || fallback;
const validColor = value => /^#[0-9a-fA-F]{6}$/.test(String(value || "")) ? String(value) : "#2563eb";
const clamp = (n, min, max, fallback = min) => {
  const value = Number(n);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
};
const isConnected = p => !!p && p.connected !== false;

function publicPlayer(p) {
  return {
    id: p.id, name: p.name, color: p.color, team: p.team,
    ready: !!p.ready, alive: p.alive !== false,
    kills: p.kills || 0, deaths: p.deaths || 0,
    position: { ...p.position }, rotation: p.rotation || 0,
    health: p.health
  };
}

function roomView(room) {
  const players = [...room.players.values()].map(publicPlayer);
  return {
    id: room.id,
    name: room.name,
    capacity: room.capacity,
    hostId: room.hostId,
    players,
    count: players.length,
    status: room.status,
    createdAt: room.createdAt,
    mapSeed: room.mapSeed
  };
}

function listRooms() {
  return [...rooms.values()]
    .filter(room => room.status === "waiting" && room.players.size < room.capacity)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(room => ({
      id: room.id,
      name: room.name,
      players: room.players.size,
      count: room.players.size,
      capacity: room.capacity,
      status: room.status,
      hostName: room.players.get(room.hostId)?.name || "Host"
    }));
}

function emitRooms(target = null) {
  const payload = listRooms();
  if (target) target.emit("rooms:list", payload);
  else io.emit("rooms:list", payload);
}

function sendRoom(room) {
  const view = roomView(room);
  io.to(room.id).emit("room:update", view);
  emitRooms();
  return view;
}

function membership(socket) {
  const roomId = socketRoom.get(socket.id);
  const room = roomId ? rooms.get(roomId) : null;
  const player = room ? room.players.get(socket.id) : null;
  return room && player ? { room, player } : null;
}

function startRoom(room, reason = "host") {
  if (!room || room.status !== "waiting") return false;
  if (room.players.size < MIN_PLAYERS_TO_START) return false;
  if ([...room.players.values()].some(p => !isConnected(p))) return false;
  room.status = "playing";
  room.startedAt = now();
  room.lastActivity = now();
  for (const player of room.players.values()) player.ready = true;
  const view = roomView(room);
  io.to(room.id).emit("game:started", { ...view, startReason: reason, startedAt: room.startedAt });
  io.to(room.id).emit("room:update", view);
  emitRooms();
  return true;
}

function removePlayer(socket, reason = "left") {
  const roomId = socketRoom.get(socket.id);
  if (!roomId) return;
  const room = rooms.get(roomId);
  socketRoom.delete(socket.id);
  socketPlayer.delete(socket.id);
  socket.leave(roomId);
  if (!room) return;

  room.players.delete(socket.id);
  room.lastActivity = now();
  if (room.players.size === 0) {
    rooms.delete(roomId);
  } else {
    if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
    if (room.status === "playing") {
      room.status = "waiting";
      room.startedAt = null;
      for (const player of room.players.values()) player.ready = false;
      io.to(roomId).emit("game:stopped", { reason: "player-left", room: roomView(room) });
    }
    io.to(roomId).emit("player:left", { playerId: socket.id, reason });
    sendRoom(room);
  }
  emitRooms();
}

function createPlayer(socket, data, team) {
  return {
    id: socket.id,
    name: cleanText(data.name, 22, `Player-${socket.id.slice(0, 4)}`),
    color: validColor(data.color),
    team,
    ready: false,
    alive: true,
    kills: 0,
    deaths: 0,
    health: 5,
    position: { x: team === 1 ? -2.2 : 2.2, y: 0, z: 2.2 },
    rotation: 0,
    connected: true
  };
}

io.on("connection", socket => {
  emitRooms(socket);

  socket.on("rooms:request", () => emitRooms(socket));

  socket.on("room:create", (data = {}, ack = () => {}) => {
    if (typeof ack !== "function") ack = () => {};
    if (socketRoom.has(socket.id)) removePlayer(socket, "switch-room");
    if (rooms.size >= MAX_ROOMS) return ack({ ok: false, error: "الخادم ممتلئ بالغرف حالياً" });

    let id;
    do { id = makeId(); } while (rooms.has(id));
    const capacity = Math.round(clamp(data.capacity, 2, MAX_PLAYERS, 2));
    const room = {
      id,
      name: cleanText(data.roomName, 28, `Room ${id}`),
      capacity,
      hostId: socket.id,
      status: "waiting",
      mapSeed: crypto.randomBytes(4).readUInt32BE(0),
      createdAt: now(),
      lastActivity: now(),
      startedAt: null,
      players: new Map()
    };
    const player = createPlayer(socket, data, 1);
    room.players.set(socket.id, player);
    rooms.set(id, room);
    socket.join(id);
    socketRoom.set(socket.id, id);
    socketPlayer.set(socket.id, player);
    const view = roomView(room);
    ack({ ok: true, room: view, isHost: true });
    sendRoom(room);
  });

  socket.on("room:join", (data = {}, ack = () => {}) => {
    if (typeof ack !== "function") ack = () => {};
    const roomId = String(data.roomId || "").trim().toUpperCase();
    const room = rooms.get(roomId);
    if (!room) return ack({ ok: false, error: "الغرفة غير موجودة أو أُغلقت" });
    if (room.status !== "waiting") return ack({ ok: false, error: "المباراة بدأت بالفعل" });
    if (room.players.size >= room.capacity) return ack({ ok: false, error: "الغرفة ممتلئة" });
    if (socketRoom.has(socket.id)) removePlayer(socket, "switch-room");

    const team = room.players.size + 1;
    const player = createPlayer(socket, data, team);
    room.players.set(socket.id, player);
    room.lastActivity = now();
    socket.join(room.id);
    socketRoom.set(socket.id, room.id);
    socketPlayer.set(socket.id, player);

    const view = roomView(room);
    ack({ ok: true, room: view, isHost: false });
    socket.to(room.id).emit("player:joined", publicPlayer(player));
    sendRoom(room);

    // A full room starts both clients together. No bots are ever inserted.
    if (room.players.size >= room.capacity) startRoom(room, "room-full");
  });

  socket.on("room:leave", () => removePlayer(socket, "left"));

  socket.on("player:ready", (ready, ack = () => {}) => {
    const m = membership(socket);
    if (!m) return ack({ ok: false, error: "لست داخل غرفة" });
    m.player.ready = !!ready;
    m.room.lastActivity = now();
    sendRoom(m.room);
    ack({ ok: true, room: roomView(m.room) });
  });

  socket.on("game:start", (ack = () => {}) => {
    const m = membership(socket);
    if (!m) return ack({ ok: false, error: "لست داخل غرفة" });
    if (m.room.hostId !== socket.id) return ack({ ok: false, error: "مضيف الغرفة فقط يمكنه بدء المباراة" });
    if (m.room.players.size < MIN_PLAYERS_TO_START) return ack({ ok: false, error: "انتظر دخول لاعب حقيقي آخر" });
    const ok = startRoom(m.room, "host");
    ack({ ok, error: ok ? null : "تعذر بدء المباراة" });
  });

  socket.on("player:state", (state = {}) => {
    const m = membership(socket);
    if (!m || m.room.status !== "playing") return;
    const p = m.player;
    const pos = state.position || {};
    p.position = {
      x: clamp(pos.x, -500, 500, p.position.x),
      y: clamp(pos.y, -100, 500, p.position.y),
      z: clamp(pos.z, -500, 500, p.position.z)
    };
    p.rotation = clamp(state.rotation, -1000, 1000, p.rotation);
    if (Number.isFinite(Number(state.health))) p.health = clamp(state.health, 0, 5, p.health);
    p.alive = state.alive !== false && p.health > 0;
    m.room.lastActivity = now();
    socket.to(m.room.id).volatile.emit("player:state", {
      id: p.id, position: p.position, rotation: p.rotation,
      health: p.health, alive: p.alive, at: now()
    });
  });

  socket.on("combat:shot", (shot = {}) => {
    const m = membership(socket);
    if (!m || m.room.status !== "playing") return;
    const point = value => ({
      x: clamp(value?.x, -500, 500, 0),
      y: clamp(value?.y, -100, 500, 0),
      z: clamp(value?.z, -500, 500, 0)
    });
    socket.to(m.room.id).emit("combat:shot", {
      shooterId: socket.id,
      start: point(shot.start), end: point(shot.end), at: now()
    });
  });

  socket.on("combat:damage", (data = {}, ack = () => {}) => {
    const m = membership(socket);
    if (!m || m.room.status !== "playing") return ack({ ok: false, error: "المباراة غير نشطة" });
    const target = m.room.players.get(String(data.targetId || ""));
    if (!target || target.id === socket.id || !target.alive) return ack({ ok: false, error: "الهدف غير متاح" });
    const amount = 1;
    target.health = Math.max(0, target.health - amount);
    if (target.health === 0) {
      target.alive = false;
      target.deaths += 1;
      m.player.kills += 1;
    }
    io.to(m.room.id).emit("player:damaged", {
      targetId: target.id, attackerId: socket.id,
      health: target.health, alive: target.alive,
      attackerKills: m.player.kills
    });
    ack({ ok: true, health: target.health });
  });

  socket.on("disconnect", reason => removePlayer(socket, reason || "disconnect"));
});

setInterval(() => {
  const cutoff = now() - ROOM_TTL_MS;
  for (const [id, room] of rooms) {
    if (room.lastActivity < cutoff) {
      io.to(id).emit("room:closed", { reason: "timeout" });
      for (const socketId of room.players.keys()) {
        socketRoom.delete(socketId);
        socketPlayer.delete(socketId);
      }
      rooms.delete(id);
    }
  }
  emitRooms();
}, 60_000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Syria Game multiplayer listening on ${PORT}`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
