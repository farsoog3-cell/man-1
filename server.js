'use strict';

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map(x => x.trim()) : '*',
    methods: ['GET', 'POST']
  },
  pingInterval: 20000,
  pingTimeout: 30000,
  maxHttpBufferSize: 1e5,
  transports: ['websocket', 'polling'],
  // Recover rooms and missed packets after short mobile-network interruptions.
  connectionStateRecovery: { maxDisconnectionDuration: 120000, skipMiddlewares: true }
});

const MODES = {
  '1v1': { capacity: 2, blue: 1 },
  '2v2': { capacity: 4, blue: 2 },
  '2v3': { capacity: 5, blue: 2 }
};
const rooms = new Map();
const socketRoom = new Map();
const disconnectTimers = new Map();
const now = () => Date.now();
const finite = v => Number.isFinite(Number(v));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v)));
const safeName = (v, fallback = 'جندي') =>
  String(v || fallback).replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 18) || fallback;
const safeRoomName = v =>
  String(v || 'غرفة معركة').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 24) || 'غرفة معركة';

app.get('/', (_req, res) => res.json({
  ok: true,
  service: 'MAIN LINE multiplayer server',
  version: '2.4.0',
  maxPlayersPerRoom: 5,
  synchronized: ['players', 'combat', 'construction', 'explosions']
}));
app.get('/health', (_req, res) => res.json({
  ok: true,
  version: '2.4.0',
  rooms: rooms.size,
  players: [...rooms.values()].reduce((n, r) => n + r.players.size, 0),
  activeMatches: [...rooms.values()].filter(r => r.inMatch).length
}));

function publicRoom(r) {
  return {
    id: r.id, name: r.name, mode: r.mode, capacity: r.capacity,
    count: r.players.size, inMatch: r.inMatch, hostId: r.hostId,
    players: [...r.players.values()].map(p => ({
      id: p.id, name: p.name, team: p.team, ready: p.ready
    }))
  };
}
function roomList() {
  const seen = new Set();
  return [...rooms.values()].filter(r => {
    if (!r.players.size || seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  }).map(publicRoom);
}
function broadcastRooms() { io.emit('rooms:list', roomList()); }
function broadcastRoom(r) {
  io.to(r.id).emit('room:update', publicRoom(r));
  broadcastRooms();
}
function getRoom(socket, roomId) {
  const id = socketRoom.get(socket.id);
  if (!id || id !== String(roomId || '').toUpperCase()) return null;
  return rooms.get(id) || null;
}
function assignTeam(r) {
  const blue = [...r.players.values()].filter(p => p.team === 'blue').length;
  const red = [...r.players.values()].filter(p => p.team === 'red').length;
  return blue < MODES[r.mode].blue && (blue <= red || red >= r.capacity - MODES[r.mode].blue)
    ? 'blue' : 'red';
}
function spawnFor(p) {
  const blueSlots = MODES[p.mode].blue;
  if (p.team === 'blue') return {
    x: (p.slot % 2) * 3 - 1.5, y: 0,
    z: 20 + Math.floor(p.slot / 2) * 3
  };
  const enemySlot = Math.max(0, p.slot - blueSlots);
  return { x: (enemySlot % 2) * 3 - 1.5, y: 0, z: -20 - Math.floor(enemySlot / 2) * 3 };
}
function removePlayer(socket, roomId) {
  const r = rooms.get(roomId);
  if (!r) { socketRoom.delete(socket.id); return; }
  const wasHost = r.hostId === socket.id;
  const removedPlayer = r.players.get(socket.id);
  if (removedPlayer?.respawnTimer) clearTimeout(removedPlayer.respawnTimer);
  r.players.delete(socket.id);
  socketRoom.delete(socket.id);
  socket.leave(roomId);
  io.to(roomId).emit('player:left', { id: socket.id });
  if (!r.players.size) {
    if (r.snapshotTimer) clearInterval(r.snapshotTimer);
    for (const p of r.players.values()) if (p.respawnTimer) clearTimeout(p.respawnTimer);
    rooms.delete(roomId);
  } else {
    if (wasHost) r.hostId = r.players.keys().next().value;
    if (r.inMatch) {
      r.inMatch = false;
      r.blue = 0; r.red = 0;
      if (r.snapshotTimer) clearInterval(r.snapshotTimer);
      r.snapshotTimer = null; r.worldObjects.clear();
      for (const p of r.players.values()) {
        if (p.respawnTimer) clearTimeout(p.respawnTimer); p.respawnTimer = null;
        p.ready = false; p.dead = false; p.hp = 100;
        p.moving = false; p.running=false; p.jumping=false; p.speed = 0; p.shootingUntil = 0;
      }
      io.to(r.id).emit('match:reset');
    }
    broadcastRoom(r);
  }
  broadcastRooms();
}
function finishIfNeeded(r) {
  if (r.blue < 40 && r.red < 40) return;
  r.inMatch = false;
  if (r.snapshotTimer) clearInterval(r.snapshotTimer);
  r.snapshotTimer = null;
  const winner = r.blue >= 40 ? 'blue' : 'red';
  io.to(r.id).emit('match:end', { winner, blue: r.blue, red: r.red });
  broadcastRoom(r);
}
function validWorldEvent(d) {
  const allowed = new Set([
    'build:place', 'build:remove', 'build:toggle', 'mortar:fire', 'mortar:impact',
    'nuclear:detonate', 'nuclear:launch', 'nuclear:complete', 'weapon:impact', 'mortar:remove', 'pad:remove'
  ]);
  if (!d || !allowed.has(d.type)) return false;
  const p = d.position || d.start || d.origin;
  if (p && ![p.x, p.y, p.z].every(finite)) return false;
  if (d.target && ![d.target.x, d.target.y, d.target.z].every(finite)) return false;
  if (['build:place','build:remove','build:toggle','mortar:fire','mortar:impact','nuclear:detonate','nuclear:complete','weapon:impact','mortar:remove','pad:remove'].includes(d.type) && !p) return false;
  if (d.mortarPosition && ![d.mortarPosition.x,d.mortarPosition.y,d.mortarPosition.z].every(finite)) return false;
  if (d.type === 'nuclear:launch' && (!d.position || !d.target)) return false;
  if (d.type === 'build:place' && !['wall', 'roof', 'roof_square', 'door', 'block', 'mortar', 'pad'].includes(d.buildType)) return false;
  return true;
}

function scheduleAutoRespawn(r, p, delay = 5000) {
  if (p.respawnTimer) clearTimeout(p.respawnTimer);
  p.dead = true; p.hp = 0; p.moving = false; p.running=false; p.jumping=false; p.speed = 0; p.shootingUntil = 0;
  p.respawnAt = now() + delay;
  p.respawnTimer = setTimeout(() => {
    p.respawnTimer = null;
    p.respawnAt = 0;
    // The player must still belong to this exact room. Do not depend on a transient inMatch flag.
    if (rooms.get(r.id) !== r || r.players.get(p.id) !== p) return;
    p.dead = false; p.hp = 100; p.pitch=0; p.moving = false; p.running=false; p.jumping=false; p.speed = 0; p.shootingUntil = 0;
    Object.assign(p, spawnFor(p));
    const payload = { id:p.id, x:p.x, y:p.y, z:p.z, automatic:true, hp:p.hp };
    io.to(r.id).emit('player:respawned', payload);
    io.to(r.id).emit('players:snapshot', [...r.players.values()].map(q => ({ id:q.id, name:q.name, team:q.team, x:q.x, y:q.y, z:q.z, yaw:q.yaw, pitch:q.pitch||0, dead:q.dead, hp:q.hp, moving:q.moving, running:!!q.running, jumping:!!q.jumping, weapon:q.weapon, shooting:q.shootingUntil > now() })));
  }, delay);
}

io.on('connection', socket => {
  const pendingDisconnect = disconnectTimers.get(socket.id);
  if (pendingDisconnect) { clearTimeout(pendingDisconnect); disconnectTimers.delete(socket.id); }
  socket.emit('rooms:list', roomList());
  socket.on('net:ping', (_data, ack) => { if (typeof ack === 'function') ack({ serverTime: now() }); });
  socket.on('room:resume', () => {
    const id = socketRoom.get(socket.id);
    const r = id && rooms.get(id);
    if (!r || !r.players.has(socket.id)) return;
    socket.emit('room:resumed', {
      room: publicRoom(r),
      players: [...r.players.values()].map(p => ({ id:p.id, name:p.name, team:p.team, x:p.x, y:p.y, z:p.z, yaw:p.yaw, pitch:p.pitch||0, dead:p.dead, hp:p.hp, moving:p.moving, running:!!p.running, jumping:!!p.jumping, speed:p.speed||0, weapon:p.weapon, shooting:p.shootingUntil > now() })),
      worldObjects: [...r.worldObjects.values()], blue:r.blue, red:r.red, inMatch:r.inMatch
    });
  });
  socket.on('rooms:list', () => socket.emit('rooms:list', roomList()));

  socket.on('room:create', data => {
    // One live room membership per socket: repeated taps/retries cannot create duplicates.
    const currentId = socketRoom.get(socket.id);
    if (currentId && rooms.has(currentId)) {
      const current = rooms.get(currentId);
      socket.emit('room:joined', { room: publicRoom(current), player: { id: socket.id } });
      return;
    }
    const mode = MODES[data?.mode] ? data.mode : '1v1';
    const id = crypto.randomBytes(4).toString('hex').toUpperCase();
    const r = {
      id, name: safeRoomName(data?.roomName), mode, capacity: MODES[mode].capacity,
      hostId: socket.id, players: new Map(), inMatch: false,
      blue: 0, red: 0, snapshotTimer: null, worldSeq: 0, worldObjects: new Map()
    };
    const p = {
      id: socket.id, name: safeName(data?.name), team: 'blue', slot: 0, mode,
      ready: false, x: 0, y: 0, z: 20, yaw: 0, pitch:0, hp: 100, dead: false,
      moving: false, running:false, jumping:false, weapon: 'none', shootingUntil: 0,
      lastShot: 0, lastMove: 0, lastWorldEvent: 0, lastActionAt:0
    };
    r.players.set(socket.id, p);
    rooms.set(id, r);
    socket.join(id);
    socketRoom.set(socket.id, id);
    socket.emit('room:joined', { room: publicRoom(r), player: { id: p.id } });
    broadcastRoom(r);
  });

  socket.on('room:join', data => {
    const id = String(data?.roomId || '').toUpperCase();
    const r = rooms.get(id);
    if (!r) return socket.emit('room:error', { message: 'الغرفة غير موجودة' });
    if (socketRoom.get(socket.id) === id && r.players.has(socket.id)) {
      return socket.emit('room:joined', { room: publicRoom(r), player: { id: socket.id } });
    }
    if (r.inMatch) return socket.emit('room:error', { message: 'المعركة بدأت بالفعل' });
    if (r.players.size >= r.capacity) return socket.emit('room:error', { message: 'الغرفة مكتملة' });
    const previous = socketRoom.get(socket.id);
    if (previous) removePlayer(socket, previous);
    const slot = r.players.size;
    const team = assignTeam(r);
    const p = {
      id: socket.id, name: safeName(data?.name), team, slot, mode: r.mode,
      ready: false, x: 0, y: 0, z: team === 'blue' ? 20 : -20,
      yaw: team === 'blue' ? Math.PI : 0, pitch:0, hp: 100, dead: false,
      moving: false, running:false, jumping:false, weapon: 'none', shootingUntil: 0,
      lastShot: 0, lastMove: 0, lastWorldEvent: 0, lastActionAt:0
    };
    r.players.set(socket.id, p);
    socket.join(id);
    socketRoom.set(socket.id, id);
    socket.emit('room:joined', { room: publicRoom(r), player: { id: p.id } });
    broadcastRoom(r);
  });

  socket.on('room:ready', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || r.inMatch) return;
    const p = r.players.get(socket.id);
    if (!p) return;
    p.ready = !!data?.ready;
    broadcastRoom(r);
  });
  socket.on('room:leave', () => {
    const id = socketRoom.get(socket.id);
    if (id) removePlayer(socket, id);
  });

  socket.on('match:start', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || r.inMatch) return;
    if (r.hostId !== socket.id) return socket.emit('room:error', { message: 'المضيف فقط يستطيع بدء المعركة' });
    if (r.players.size !== r.capacity) return socket.emit('room:error', { message: `يجب اكتمال الغرفة (${r.capacity} لاعبين)` });
    if ([...r.players.values()].some(p => !p.ready)) return socket.emit('room:error', { message: 'يجب أن يكون جميع اللاعبين جاهزين' });
    r.inMatch = true; r.blue = 0; r.red = 0; r.worldSeq = 0; r.worldObjects.clear();
    let i = 0;
    for (const p of r.players.values()) {
      p.slot = i++; p.pitch=0; p.hp = 100; p.dead = false; p.respawnAt = 0; if(p.respawnTimer)clearTimeout(p.respawnTimer); p.respawnTimer=null;
      p.moving = false; p.running=false; p.jumping=false; p.shootingUntil = 0; p.weapon = 'none';
      Object.assign(p, spawnFor({ ...p, mode: r.mode }));
      p.yaw = p.team === 'blue' ? Math.PI : 0;
    }
    io.to(r.id).emit('match:start', {
      players: [...r.players.values()].map(p => ({
        id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, z: p.z,
        yaw: p.yaw, pitch:p.pitch||0, moving: false, running:false, jumping:false, weapon: p.weapon, dead: false
      }))
    });
    if (r.snapshotTimer) clearInterval(r.snapshotTimer);
    r.snapshotTimer = setInterval(() => {
      if (!r.inMatch) return;
      io.to(r.id).emit('players:snapshot', [...r.players.values()].map(p => ({
        id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, z: p.z,
        yaw: p.yaw, pitch:p.pitch||0, dead: p.dead, hp: p.hp, moving: p.moving, running:!!p.running, jumping:!!p.jumping, speed:p.speed||0,
        weapon: p.weapon, shooting: p.shootingUntil > now()
      })));
    }, 50);
    broadcastRoom(r);
  });

  socket.on('player:move', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id);
    if (!p || p.dead) return;
    const t = now();
    if (t - p.lastMove < 35) return;
    const nx = Number(data.x), ny = Number(data.y), nz = Number(data.z), yaw = Number(data.yaw);
    if (![nx, ny, nz, yaw].every(Number.isFinite)) return;
    const elapsed = Math.min(1.5, Math.max(.035, (t - (p.lastAcceptedMove || t - 50)) / 1000));
    const dt = Math.min(.5, elapsed);
    const dist = Math.hypot(nx - p.x, nz - p.z);
    // Allow accumulated movement after delayed packets instead of freezing a player on weak links.
    if (dist > 22 * elapsed + 3.0) return;
    p.moving = dist > 0.025;
    p.speed = dt > 0 ? dist / dt : 0;
    p.x = clamp(nx, -1000, 1000);
    p.y = clamp(ny, -20, 100);
    p.z = clamp(nz, -1000, 1000);
    p.yaw = yaw;
    p.pitch = finite(data.pitch) ? clamp(data.pitch,-1.2,1.2) : (p.pitch||0);
    p.weapon = ['rifle','rpg','hammer','none'].includes(data.weapon) ? data.weapon : 'none';
    p.running = !!data.running;
    p.jumping = !!data.jumping;
    p.lastMove = t;
    p.lastAcceptedMove = t;
  });

  socket.on('player:shoot', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || !r.inMatch) return;
    const shooter = r.players.get(socket.id);
    if (!shooter || shooter.dead) return;
    const t = now(), weapon = data.weapon === 'rpg' ? 'rpg' : 'rifle';
    const cooldown = weapon === 'rpg' ? 650 : 115;
    if (t - shooter.lastShot < cooldown) return;
    const ox = Number(data.ox), oy = Number(data.oy), oz = Number(data.oz);
    let dx = Number(data.dx), dy = Number(data.dy), dz = Number(data.dz);
    if (![ox, oy, oz, dx, dy, dz].every(Number.isFinite)) return;
    const len = Math.hypot(dx, dy, dz);
    if (len < .5 || len > 1.5) return;
    dx /= len; dy /= len; dz /= len;
    if (Math.hypot(ox - shooter.x, oz - shooter.z) > 9 || Math.abs(oy - (shooter.y + 1.0)) > 8) return;
    shooter.lastShot = t;
    shooter.shootingUntil = t + 240;
    shooter.weapon = weapon;
    // Relay every valid shot, including misses, so other clients see muzzle flash/tracers/projectiles.
    io.to(r.id).emit('combat:shot', {
      id: shooter.id, name: shooter.name, team: shooter.team, weapon,
      origin: { x: ox, y: oy, z: oz }, direction: { x: dx, y: dy, z: dz }, at: t
    });
    let best = null, bestAlong = weapon === 'rpg' ? 115 : 90;
    for (const target of r.players.values()) {
      if (target.id === shooter.id || target.team === shooter.team || target.dead) continue;
      const tx = target.x - ox, ty = (target.y + 1.0) - oy, tz = target.z - oz;
      const along = tx * dx + ty * dy + tz * dz;
      if (along < 0 || along > bestAlong) continue;
      const px = tx - along * dx, py = ty - along * dy, pz = tz - along * dz;
      const radius = weapon === 'rpg' ? 3.0 : 1.25;
      if (px * px + py * py + pz * pz <= radius * radius) { best = target; bestAlong = along; }
    }
    if (!best) return;
    const damage = weapon === 'rpg' ? 100 : 35;
    best.hp = Math.max(0, best.hp - damage);
    io.to(best.id).emit('player:hit', { targetId: best.id, damage, from: shooter.id, weapon });
    io.to(r.id).emit('player:damaged', { targetId: best.id, damage, from: shooter.id, hp: best.hp });
    if (best.hp <= 0 && !best.dead) {
      best.dead = true; best.moving = false;
      scheduleAutoRespawn(r, best, 5000);
      if (shooter.team === 'blue') r.blue++; else r.red++;
      io.to(r.id).emit('score:update', { blue: r.blue, red: r.red });
      io.to(r.id).emit('player:killed', { killerId: shooter.id, targetId: best.id, killerTeam: shooter.team });
      finishIfNeeded(r);
    }
  });

  socket.on('player:action', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id);
    if (!p || p.dead) return;
    const action = ['hammer','build','jump','reload'].includes(data?.action) ? data.action : null;
    if (!action) return;
    const t = now();
    if (t - (p.lastActionAt || 0) < 70) return;
    p.lastActionAt = t;
    if (data.weapon && ['rifle','rpg','hammer','none'].includes(data.weapon)) p.weapon = data.weapon;
    io.to(r.id).emit('player:action', { id:p.id, action, weapon:p.weapon, at:t });
  });

  socket.on('world:event', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || !r.inMatch || !validWorldEvent(data)) return;
    const p = r.players.get(socket.id);
    if (!p || p.dead) return;
    const t = now();
    if (!p.worldEventWindowStart || t - p.worldEventWindowStart >= 1000) { p.worldEventWindowStart = t; p.worldEventCount = 0; }
    if (p.worldEventCount >= 30) return;
    p.worldEventCount++;
    const event = {
      type: data.type,
      playerId: socket.id,
      seq: ++r.worldSeq,
      position: data.position ? {
        x: clamp(data.position.x, -1000, 1000),
        y: clamp(data.position.y, -20, 100),
        z: clamp(data.position.z, -1000, 1000)
      } : undefined,
      target: data.target ? {
        x: clamp(data.target.x, -1000, 1000),
        y: clamp(data.target.y, -20, 100),
        z: clamp(data.target.z, -1000, 1000)
      } : undefined,
      buildType: data.buildType,
      isOpen: typeof data.isOpen === 'boolean' ? data.isOpen : undefined,
      mortarPosition: data.mortarPosition ? {x:clamp(data.mortarPosition.x,-1000,1000),y:clamp(data.mortarPosition.y,-20,100),z:clamp(data.mortarPosition.z,-1000,1000)} : undefined,
      yaw: finite(data.yaw) ? clamp(data.yaw, -1000, 1000) : 0,
      at: t
    };
    const prunedWorldObjects = [];
    if (event.type === 'build:place') {
      const key = `${event.buildType}:${Math.round(event.position.x*10)}:${Math.round(event.position.y*10)}:${Math.round(event.position.z*10)}`;
      r.worldObjects.set(key, event);
      // Keep snapshots bounded on long-running matches and mobile clients.
      while (r.worldObjects.size > 1200) {
        const oldestKey = r.worldObjects.keys().next().value;
        const oldest = r.worldObjects.get(oldestKey);
        r.worldObjects.delete(oldestKey);
        if (oldest?.position) prunedWorldObjects.push(oldest);
      }
    } else if (event.type === 'build:toggle' && event.position) {
      for (const [key, obj] of r.worldObjects) if (obj.buildType === 'door' && obj.position && Math.hypot(obj.position.x-event.position.x,obj.position.y-event.position.y,obj.position.z-event.position.z)<1.0) { obj.isOpen = event.isOpen; r.worldObjects.set(key,obj); }
    } else if (event.type === 'weapon:impact' && event.position) {
      for (const [key,obj] of r.worldObjects) if (obj.position && Math.hypot(obj.position.x-event.position.x,obj.position.y-event.position.y,obj.position.z-event.position.z)<15) r.worldObjects.delete(key);
    } else if (event.type === 'mortar:impact' && event.position) {
      for (const [key,obj] of r.worldObjects) {
        if (!obj.position) continue;
        const radius = obj.buildType === 'mortar' ? 2.6 : (obj.buildType === 'pad' ? 4.5 : 4.2);
        if (Math.hypot(obj.position.x-event.position.x,obj.position.y-event.position.y,obj.position.z-event.position.z) < radius) r.worldObjects.delete(key);
      }
    } else if (event.type === 'nuclear:complete' && event.position) {
      for (const [key,obj] of r.worldObjects) if (obj.position && Math.hypot(obj.position.x-event.position.x,obj.position.y-event.position.y,obj.position.z-event.position.z)<24) r.worldObjects.delete(key);
    } else if ((event.type === 'mortar:remove' || event.type === 'pad:remove') && event.position) {
      const wantedType = event.type === 'mortar:remove' ? 'mortar' : 'pad';
      for (const [key,obj] of r.worldObjects) if (obj.buildType === wantedType && obj.position && Math.hypot(obj.position.x-event.position.x,obj.position.y-event.position.y,obj.position.z-event.position.z)<1.8) r.worldObjects.delete(key);
    } else if (event.type === 'build:remove' && event.position) {
      for (const [key, obj] of r.worldObjects) {
        if (!['mortar','pad'].includes(obj.buildType) && obj.position && Math.hypot(obj.position.x-event.position.x, obj.position.y-event.position.y, obj.position.z-event.position.z) < 1.0) r.worldObjects.delete(key);
      }
    }
    io.to(r.id).emit('world:event', event);
    for (const oldest of prunedWorldObjects) io.to(r.id).emit('world:event', {
      type:'world:prune', playerId:null, seq:++r.worldSeq,
      buildType:oldest.buildType, position:oldest.position
    });
  });

  socket.on('player:dead', (data, ack) => {
    const r = getRoom(socket, data?.roomId);
    const p = r && r.players.get(socket.id);
    if (!r || !p) { if (typeof ack === 'function') ack({ok:false}); return; }
    if (!p.respawnTimer) scheduleAutoRespawn(r, p, 5000);
    if (typeof ack === 'function') ack({ok:true, respawnAt:p.respawnAt || now()+5000});
  });
  socket.on('player:respawn', (data, ack) => {
    const r = getRoom(socket, data?.roomId);
    const p = r && r.players.get(socket.id);
    if (!r || !p) { if (typeof ack === 'function') ack({ok:false}); return; }
    if (!p.dead && !p.respawnTimer) {
      const payload = { id:p.id, x:p.x, y:p.y, z:p.z, automatic:true, hp:p.hp };
      io.to(r.id).emit('player:respawned', payload);
      if (typeof ack === 'function') ack({ok:true, alreadyAlive:true});
      return;
    }
    if (p.respawnTimer) clearTimeout(p.respawnTimer);
    p.respawnTimer = null; p.respawnAt = 0;
    p.dead = false; p.hp = 100; p.pitch=0; p.moving = false; p.running=false; p.jumping=false; p.speed = 0; p.shootingUntil = 0;
    Object.assign(p, spawnFor(p));
    const payload = { id:p.id, x:p.x, y:p.y, z:p.z, automatic:false, hp:p.hp };
    io.to(r.id).emit('player:respawned', payload);
    if (typeof ack === 'function') ack({ok:true});
  });
  socket.on('match:return', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || r.hostId !== socket.id) return;
    r.inMatch = false; r.blue = 0; r.red = 0; r.worldObjects.clear();
    if (r.snapshotTimer) clearInterval(r.snapshotTimer);
    r.snapshotTimer = null; r.worldObjects.clear();
    for (const p of r.players.values()) {
      if (p.respawnTimer) clearTimeout(p.respawnTimer); p.respawnTimer = null;
      p.ready = false; p.dead = false; p.hp = 100;
      p.moving = false; p.running=false; p.jumping=false; p.speed = 0; p.shootingUntil = 0;
    }
    io.to(r.id).emit('match:reset');
    broadcastRoom(r);
  });
  socket.on('disconnect', () => {
    const id = socketRoom.get(socket.id);
    if (!id) return;
    // Keep the player slot for the recovery window; Socket.IO can restore the same socket id and missed packets.
    const timer = setTimeout(() => {
      disconnectTimers.delete(socket.id);
      const currentId = socketRoom.get(socket.id);
      if (currentId) removePlayer({ id: socket.id, leave: () => {} }, currentId);
    }, 125000);
    disconnectTimers.set(socket.id, timer);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`MAIN LINE multiplayer server v2.4 listening on ${PORT}`));
