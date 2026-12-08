const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.get('/', (_req, res) => res.json({ ok: true, service: 'MAIN LINE online server', maxPlayersPerRoom: 5 }));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',') : '*', methods: ['GET', 'POST'] },
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e5
});

const MODES = { '1v1': { capacity: 2, blue: 1 }, '2v2': { capacity: 4, blue: 2 }, '2v3': { capacity: 5, blue: 2 } };
const rooms = new Map();
const socketRoom = new Map();
const now = () => Date.now();
const safeName = (v, fallback) => String(v || fallback).replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 18) || fallback;
const safeRoomName = v => String(v || 'غرفة معركة').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 24) || 'غرفة معركة';

function publicRoom(r) {
  return { id: r.id, name: r.name, mode: r.mode, capacity: r.capacity, count: r.players.size, inMatch: r.inMatch,
    hostId: r.hostId, players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, ready: p.ready })) };
}

// Each room owns one authoritative world. Clients render this state locally.
function worldSnapshot(r) {
  return {
    roomId: r.id,
    revision: r.revision || 0,
    players: [...r.players.values()].map(p => ({
      id:p.id, name:p.name, team:p.team, x:p.x, y:p.y, z:p.z, yaw:p.yaw,
      hp:p.hp, dead:p.dead, action:p.action, weapon:p.weapon, movement:p.movement || { running:false, jumping:false, grounded:true, strafe:0 }
    })),
    builds: r.builds.map(b => ({ ...b })),
    nuclearPlatform: r.nuclearPlatform ? { ...r.nuclearPlatform } : null,
    // Persistent world effects let late visitors reconstruct the same battlefield.
    lastNuclearLaunch: r.lastNuclearLaunch ? { ...r.lastNuclearLaunch, target: { ...r.lastNuclearLaunch.target }, platform: { ...r.lastNuclearLaunch.platform } } : null,
    nuclearDetonation: r.nuclearDetonation ? { ...r.nuclearDetonation, target: { ...r.nuclearDetonation.target } } : null,
    explosions: (r.explosions || []).map(e => ({ ...e })),
    projectiles: (r.projectiles || []).filter(q => now() - q.at < 3000).map(q => ({ ...q, origin: { ...q.origin }, direction: { ...q.direction } })),
    environmentEvents: (r.environmentEvents || []).map(e => ({ ...e, position: e.position ? { ...e.position } : undefined })),
    score: { blue:r.blue, red:r.red }
  };
}
function sendWorldState(socket, r) {
  if (!socket || !r) return;
  socket.emit('world:state', worldSnapshot(r));
}
function broadcastWorldState(r) {
  if (!r) return;
  r.revision = (r.revision || 0) + 1;
  io.to(r.id).emit('world:state', worldSnapshot(r));
}
function broadcastRooms() { io.emit('rooms:list', [...rooms.values()].map(publicRoom).filter(r => r.count > 0)); }
function broadcastRoom(r) { io.to(r.id).emit('room:update', publicRoom(r)); broadcastRooms(); }
function getRoom(socket, roomId) {
  const id = socketRoom.get(socket.id);
  if (!id || id !== roomId) return null;
  return rooms.get(id) || null;
}
function assignTeam(r, index) { return index < MODES[r.mode].blue ? 'blue' : 'red'; }
function spawnFor(p) { return p.team === 'blue' ? { x: (p.slot % 2) * 3 - 1.5, y: 0, z: 20 + Math.floor(p.slot / 2) * 3 } : { x: (p.slot % 2) * 3 - 1.5, y: 0, z: -20 - Math.floor((p.slot - MODES[p.mode].blue) / 2) * 3 }; }
function removePlayer(socket, roomId) {
  const r = rooms.get(roomId); if (!r) return;
  const wasHost = r.hostId === socket.id;
  r.players.delete(socket.id); socketRoom.delete(socket.id); socket.leave(roomId);
  io.to(roomId).emit('player:left', { id: socket.id });
  if (!r.players.size) { clearInterval(r.snapshotTimer); clearTimeout(r.nuclearDetonationTimer); rooms.delete(roomId); }
  else {
    if (wasHost) r.hostId = r.players.keys().next().value;
    // A visitor leaving must not destroy or reset the shared world for everyone else.
    broadcastRoom(r);
  }
  broadcastRooms();
}
function finishIfNeeded(r) {
  if (r.blue < 40 && r.red < 40) return;
  r.inMatch = false;
  const winner = r.blue >= 40 ? 'blue' : 'red';
  io.to(r.id).emit('match:end', { winner, blue: r.blue, red: r.red });
  broadcastRoom(r);
}

io.on('connection', socket => {
  socket.emit('rooms:list', [...rooms.values()].map(publicRoom).filter(r => r.players.size));
  socket.on('rooms:list', () => broadcastRooms());

  socket.on('room:create', data => {
    const mode = MODES[data?.mode] ? data.mode : '1v1';
    const id = crypto.randomBytes(4).toString('hex').toUpperCase();
    const r = { id, name: safeRoomName(data?.roomName), mode, capacity: MODES[mode].capacity, hostId: socket.id,
      players: new Map(), builds: [], nuclearPlatform: null, lastNuclearLaunch: null, nuclearDetonation: null,
      nuclearDetonationTimer: null, explosions: [], projectiles: [], environmentEvents: [], inMatch: false, blue: 0, red: 0, revision: 1, snapshotTimer: null };
    rooms.set(id, r); socket.join(id); socketRoom.set(socket.id, id);
    const p = { id: socket.id, name: safeName(data?.name, 'جندي'), team: 'blue', slot: 0, mode, ready: false,
      x: 0, y: 0, z: 20, yaw: 0, hp: 100, dead: false, lastShot: 0, lastMove: 0, action: 'idle', weapon: 'rifle', movement:{running:false,jumping:false,grounded:true,strafe:0} };
    r.players.set(socket.id, p);
    socket.emit('room:joined', { room: publicRoom(r), player: { id: p.id } });
    broadcastRoom(r);
  });

  socket.on('room:join', data => {
    const r = rooms.get(String(data?.roomId || '').toUpperCase());
    if (!r) return socket.emit('room:error', { message: 'الغرفة غير موجودة' });
    if (r.players.size >= r.capacity || r.players.size >= 5) return socket.emit('room:error', { message: 'الغرفة مكتملة — الحد الأقصى 5 لاعبين' });
    if (socketRoom.has(socket.id)) removePlayer(socket, socketRoom.get(socket.id));
    const slot = r.players.size, team = assignTeam(r, slot);
    const p = { id: socket.id, name: safeName(data?.name, 'جندي'), team, slot, mode: r.mode, ready: false,
      x: team === 'blue' ? 0 : 0, y: 0, z: team === 'blue' ? 20 : -20, yaw: team === 'blue' ? Math.PI : 0,
      hp: 100, dead: false, lastShot: 0, lastMove: 0, action: 'idle', weapon: 'rifle', movement:{running:false,jumping:false,grounded:true,strafe:0} };
    r.players.set(socket.id, p); socket.join(r.id); socketRoom.set(socket.id, r.id);
    socket.emit('room:joined', { room: publicRoom(r), player: { id: p.id } });
    if (r.inMatch) {
      const spawn = spawnFor({ ...p, mode:r.mode });
      Object.assign(p, spawn);
      p.yaw = p.team === 'blue' ? Math.PI : 0;
      socket.emit('world:enter', worldSnapshot(r));
      // A visitor and every existing player receive the same canonical roster.
      io.to(r.id).emit('player:joined-world', { id:p.id, name:p.name, team:p.team, x:p.x, y:p.y, z:p.z, yaw:p.yaw, hp:p.hp, dead:p.dead, action:p.action, weapon:p.weapon });
      broadcastWorldState(r);
    }
    broadcastRoom(r);
  });

  socket.on('room:ready', data => {
    const r = getRoom(socket, data?.roomId); if (!r || r.inMatch) return;
    const p = r.players.get(socket.id); p.ready = !!data?.ready; broadcastRoom(r);
  });
  socket.on('room:leave', data => { const id = socketRoom.get(socket.id); if (id) removePlayer(socket, id); });

  // A client can request the canonical room state at any time (e.g. after
  // loading slowly or missing a join/update packet). The server is the source of truth.
  socket.on('world:resync', data => {
    const r = getRoom(socket, data?.roomId);
    if (!r || !r.inMatch) return;
    sendWorldState(socket, r);
  });

  socket.on('match:start', data => {
    const r = getRoom(socket, data?.roomId); if (!r || r.inMatch) return;
    if (r.hostId !== socket.id) return socket.emit('room:error', { message: 'المضيف فقط يستطيع بدء المعركة' });
    if (r.players.size !== r.capacity) return socket.emit('room:error', { message: `يجب اكتمال الغرفة (${r.capacity} لاعبين)` });
    if ([...r.players.values()].some(p => !p.ready)) return socket.emit('room:error', { message: 'يجب أن يكون جميع اللاعبين جاهزين' });
    r.inMatch = true; r.blue = 0; r.red = 0; r.revision=(r.revision||0)+1;
    let i = 0;
    for (const p of r.players.values()) {
      p.slot = i++; p.hp = 100; p.dead = false;
      const spawn = spawnFor({ ...p, mode: r.mode }); Object.assign(p, spawn);
      p.yaw = p.team === 'blue' ? Math.PI : 0;
    }
    io.to(r.id).emit('match:start', worldSnapshot(r));
    clearInterval(r.snapshotTimer);
    let worldSyncTick = 0;
    r.snapshotTimer = setInterval(() => {
      if (!r.inMatch) return;
      const players = [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, z: p.z, yaw: p.yaw, hp: p.hp, dead: p.dead, action: p.action, weapon: p.weapon, movement:p.movement || { running:false, jumping:false, grounded:true, strafe:0 } }));
      r.projectiles=(r.projectiles||[]).filter(q=>now()-q.at<3000);
      io.to(r.id).emit('players:snapshot', players);
      // Full canonical state every second repairs missed build/effect packets without
      // flooding mobile clients with the complete structure list on every movement tick.
      if (++worldSyncTick >= 20) { worldSyncTick = 0; io.to(r.id).emit('world:state', worldSnapshot(r)); }
    }, 50);
    broadcastRoom(r);
  });

  socket.on('player:move', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const t = now(); if (t - p.lastMove < 35) return; p.lastMove = t;
    const nx = Number(data.x), ny = Number(data.y), nz = Number(data.z), yaw = Number(data.yaw);
    if (![nx,ny,nz,yaw].every(Number.isFinite)) return;
    const dt = Math.min(.25, Math.max(.035, (t - (p.lastAcceptedMove || t - 50))/1000));
    const dist = Math.hypot(nx-p.x, nz-p.z);
    if (dist > 22 * dt + 2.5) return;
    let safeX = Math.max(-1000, Math.min(1000, nx));
    let safeZ = Math.max(-1000, Math.min(1000, nz));
    // Server-side horizontal soldier collision: keep every player capsule separated.
    // The client also performs local blocking for immediate touch-control feedback.
    const playerRadius = 1.05;
    for (const other of r.players.values()) {
      if (other.id === p.id || other.dead) continue;
      const dx = safeX - other.x, dz = safeZ - other.z;
      const d = Math.hypot(dx, dz);
      if (d < playerRadius) {
        const nxSafe = d > 0.001 ? dx / d : Math.sin(yaw || 0);
        const nzSafe = d > 0.001 ? dz / d : Math.cos(yaw || 0);
        safeX = other.x + nxSafe * playerRadius;
        safeZ = other.z + nzSafe * playerRadius;
      }
    }
    p.x = Math.max(-1000, Math.min(1000, safeX));
    p.y = Math.max(-20, Math.min(100, ny));
    p.z = Math.max(-1000, Math.min(1000, safeZ));
    p.yaw = yaw; p.lastAcceptedMove = t;
    const mv=data.movement && typeof data.movement==='object' ? data.movement : {};
    p.movement={
      running:!!mv.running,
      jumping:!!mv.jumping,
      grounded:mv.grounded!==false,
      strafe:Number.isFinite(Number(mv.strafe))?Math.max(-1,Math.min(1,Number(mv.strafe))):0
    };
  });

  socket.on('player:shoot', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const shooter = r.players.get(socket.id); if (!shooter || shooter.dead) return;
    const t = now(), weapon = data.weapon === 'rpg' ? 'rpg' : 'rifle';
    const cooldown = weapon === 'rpg' ? 650 : 115;
    if (t - shooter.lastShot < cooldown) return; shooter.lastShot = t;
    let ox=Number(data.ox), oy=Number(data.oy), oz=Number(data.oz), dx=Number(data.dx), dy=Number(data.dy), dz=Number(data.dz);
    if (![ox,oy,oz,dx,dy,dz].every(Number.isFinite)) return;
    const len=Math.hypot(dx,dy,dz); if(len<.5||len>1.5) return; dx/=len;dy/=len;dz/=len;
    // Accept only a firing origin close to the shooter's authoritative position.
    if(Math.hypot(ox-shooter.x, oz-shooter.z)>9 || Math.abs(oy-(shooter.y+1.0))>8) return;
    shooter.weapon = weapon;
    shooter.action = 'fire';
    const shotEvent={id:shooter.id,weapon,ox,oy,oz,dx,dy,dz,at:t};
    if(weapon==='rpg'){
      shotEvent.shotId=crypto.randomBytes(6).toString('hex');
      r.projectiles.push({shotId:shotEvent.shotId,ownerId:shooter.id,weapon:'rpg',origin:{x:ox,y:oy,z:oz},direction:{x:dx,y:dy,z:dz},at:t});
      if(r.projectiles.length>40)r.projectiles.shift();
    }
    socket.to(r.id).emit('player:weapon',{id:shooter.id,weapon,action:'fire'});
    socket.to(r.id).emit('player:action',{id:shooter.id,action:'fire',weapon});
    socket.to(r.id).emit('player:shot',shotEvent);
    setTimeout(() => {
      if (r.players.get(shooter.id) === shooter && shooter.action === 'fire') {
        shooter.action = 'idle';
        io.to(r.id).emit('player:action',{id:shooter.id,action:'idle',weapon:shooter.weapon});
      }
    }, 180);
    let best=null, bestAlong=weapon==='rpg'?115:90;
    for(const target of r.players.values()){
      if(target.id===shooter.id||target.team===shooter.team||target.dead) continue;
      const tx=target.x-ox, ty=(target.y+1.0)-oy, tz=target.z-oz;
      const along=tx*dx+ty*dy+tz*dz; if(along<0||along>bestAlong) continue;
      const px=tx-along*dx, py=ty-along*dy, pz=tz-along*dz;
      const radius=weapon==='rpg'?3.0:1.25;
      if(px*px+py*py+pz*pz<=radius*radius){best=target;bestAlong=along;}
    }
    if(!best) return;
    const damage=weapon==='rpg'?100:35;
    best.hp=Math.max(0,best.hp-damage);
    io.to(r.id).emit('player:hit',{targetId:best.id,damage,from:shooter.id,weapon});
    if(best.hp<=0&&!best.dead){
      best.dead=true;
      if(shooter.team==='blue')r.blue++;else r.red++;
      io.to(r.id).emit('score:update',{blue:r.blue,red:r.red});
      io.to(r.id).emit('player:killed',{killerId:shooter.id,targetId:best.id,killerTeam:shooter.team});
      finishIfNeeded(r);
    }
  });

  socket.on('player:weapon', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const weapon = data?.weapon === 'rpg' ? 'rpg' : data?.weapon === 'rifle' ? 'rifle' : null;
    if (!weapon) return;
    p.weapon = weapon;
    p.action = 'idle';
    socket.to(r.id).emit('player:weapon', { id:p.id, action:'idle', weapon:p.weapon });
    socket.to(r.id).emit('player:action', { id:p.id, action:'idle', weapon:p.weapon });
  });

  socket.on('player:action', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const action = ['idle','fire','reload','jump','crouch','build','aim'].includes(data?.action) ? data.action : 'idle';
    const weapon = data?.weapon === 'rpg' ? 'rpg' : data?.weapon === 'rifle' ? 'rifle' : (p.weapon || 'rifle');
    p.action = action; p.weapon = weapon;
    socket.to(r.id).emit('player:action', { id: p.id, action, weapon });
    if (action === 'fire') setTimeout(() => { if (r.players.get(p.id) === p && p.action === 'fire') { p.action = 'idle'; socket.to(r.id).emit('player:action', { id: p.id, action: 'idle', weapon: p.weapon }); } }, 150);
  });

  socket.on('nuclear:platform', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p||p.dead)return;
    const x=Number(data.x),y=Number(data.y),z=Number(data.z);
    if(![x,y,z].every(Number.isFinite)||Math.hypot(x-p.x,z-p.z)>1200||Math.abs(y)>40)return;
    r.nuclearPlatform={x,y,z,ownerId:p.id};
    broadcastWorldState(r);
    socket.to(r.id).emit('nuclear:platform',r.nuclearPlatform);
  });

  socket.on('nuclear:launch', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p||p.dead)return;
    if(!r.nuclearPlatform&&data?.platform){
      const px=Number(data.platform.x),py=Number(data.platform.y),pz=Number(data.platform.z);
      if([px,py,pz].every(Number.isFinite)&&Math.abs(px)<=1000&&Math.abs(pz)<=1000&&Math.abs(py)<=40)
        r.nuclearPlatform={x:px,y:py,z:pz,ownerId:p.id};
    }
    if(!r.nuclearPlatform)return;
    const x=Number(data?.target?.x),y=Number(data?.target?.y),z=Number(data?.target?.z);
    if(![x,y,z].every(Number.isFinite)||Math.abs(x)>1000||Math.abs(z)>1000||Math.abs(y)>100)return;
    const event={ownerId:p.id,target:{x,y,z},platform:{...r.nuclearPlatform},launchId:crypto.randomBytes(6).toString('hex'),at:now()};
    r.lastNuclearLaunch=event; r.nuclearDetonation=null; r.revision=(r.revision||0)+1;
    clearTimeout(r.nuclearDetonationTimer);
    // Missile timing matches the client sequence: opening + ascent + transit + dive.
    r.nuclearDetonationTimer=setTimeout(()=>{
      if(rooms.get(r.id)!==r || !r.inMatch || r.lastNuclearLaunch?.launchId!==event.launchId)return;
      const detonation={launchId:event.launchId,ownerId:event.ownerId,target:{...event.target},at:now()};
      r.nuclearDetonation=detonation;
      // Nuclear blast destroys structures in the authoritative room state.
      const removedBuildIds=r.builds.filter(b=>Math.hypot(b.x-x,b.z-z)<=24).map(b=>b.id);
      r.builds=r.builds.filter(b=>!removedBuildIds.includes(b.id));
      if(removedBuildIds.length)io.to(r.id).emit('world:remove-build',{ids:removedBuildIds});
      r.revision=(r.revision||0)+1;
      io.to(r.id).emit('nuclear:detonate',detonation);
      broadcastWorldState(r);
    },6300);
    // Include the shooter too: clients use this packet as the shared event identity.
    io.to(r.id).emit('nuclear:launch',event);
    broadcastWorldState(r);
  });

  socket.on('world:build', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead || r.builds.length >= 250) return;
    const allowed = ['wall','roof','roof_square','door','block','mortar'];
    let x=Number(data.x), y=Number(data.y), z=Number(data.z), yaw=Number(data.yaw)||0;
    if (!allowed.includes(data.type) || ![x,y,z,yaw].every(Number.isFinite) || Math.hypot(x-p.x,z-p.z)>35 || Math.abs(y)>40) return;
    const grid=data.type==='block'?1.2:4.0;
    x=Math.round(x/grid)*grid; z=Math.round(z/grid)*grid;
    const shape=['cube','slab','pillar','wide'].includes(data.shape)?data.shape:'cube';
    const blockHeight=shape==='pillar'?1.85:(shape==='slab'?.42:(shape==='wide'?.72:1.2));
    if(data.type==='block'){
      const overlaps=r.builds.some(b=>b.type==='block'&&Math.abs(b.x-x)<.08&&Math.abs(b.z-z)<.08&&y<(b.y+(b.blockHeight||1.2))-.05&&y+blockHeight>b.y+.05);
      if(overlaps)return;
    }
    if(data.type==='door'){
      const removed=r.builds.filter(b=>b.type==='wall'&&Math.abs(b.x-x)<0.3&&Math.abs(b.z-z)<0.3).map(b=>b.id);
      if(removed.length){r.builds=r.builds.filter(b=>!removed.includes(b.id));io.to(r.id).emit('world:remove-build',{ids:removed,type:'wall',x,z});}
    }
    const build={ id: crypto.randomBytes(6).toString('hex'), type:data.type, x, y, z, yaw,
      color:['white','black','navy','sand','red','green','yellow','gray'].includes(data.color)?data.color:'white',
      shape, blockHeight, owner:p.id };
    r.builds.push(build); r.revision=(r.revision||0)+1;
    socket.emit('world:build:accepted',build);
    socket.to(r.id).emit('world:build',build);
  });

  socket.on('world:remove-build', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p||p.dead)return;
    const ids=Array.isArray(data.ids)?data.ids.filter(v=>typeof v==='string').slice(0,50):[];
    const x=Number(data.x), z=Number(data.z);
    if(Number.isFinite(x)&&Number.isFinite(z)&&Math.hypot(x-p.x,z-p.z)>35)return;
    const removed=r.builds.filter(b=>Math.hypot(b.x-p.x,b.z-p.z)<=35 && (ids.includes(b.id) || (Number.isFinite(x)&&Number.isFinite(z)&&b.type===data.type&&Math.hypot(b.x-x,b.z-z)<.35))).map(b=>b.id);
    if(!removed.length)return;
    const removedSet=new Set(removed); r.builds=r.builds.filter(b=>!removedSet.has(b.id));
    r.revision=(r.revision||0)+1; io.to(r.id).emit('world:remove-build',{ids:removed});
  });

  socket.on('world:explosion', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const x=Number(data.x),y=Number(data.y),z=Number(data.z);
    if (![x,y,z].every(Number.isFinite) || Math.hypot(x-p.x,z-p.z)>150 || Math.abs(y)>100) return;
    const event={id:crypto.randomBytes(6).toString('hex'),x,y,z,source:p.id,at:now()};
    r.explosions.push(event); if(r.explosions.length>60)r.explosions.shift();
    // The server owns the persistent build list; destroyed structures stay gone for late visitors.
    const removedBuildIds=r.builds.filter(b=>Math.hypot(b.x-x,b.z-z)<=15).map(b=>b.id);
    r.builds=r.builds.filter(b=>!removedBuildIds.includes(b.id));
    if(removedBuildIds.length)io.to(r.id).emit('world:remove-build',{ids:removedBuildIds});
    r.revision=(r.revision||0)+1;
    io.to(r.id).emit('world:explosion',event);
    broadcastWorldState(r);
  });

  // Shared environmental mutations: tree/rock damage, mortar craters and digging.
  // Events are retained in the room snapshot so late joiners reconstruct the same map.
  socket.on('world:environment', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const type = String(data?.type || '');
    const event = { id: crypto.randomBytes(8).toString('hex'), type, source: p.id, at: now() };
    if (type === 'tree-damage' || type === 'rock-damage') {
      const index = Number(data.index), hp = Number(data.hp);
      const maxIndex = type === 'tree-damage' ? 2000 : 3000;
      if (!Number.isInteger(index) || index < 0 || index >= maxIndex || !Number.isFinite(hp) || hp < 0 || hp > 100) return;
      event.index = index; event.hp = hp;
      if (type === 'tree-damage') event.destroyed = !!data.destroyed;
      else event.broken = !!data.broken;
    } else if (type === 'mortar-impact' || type === 'dig') {
      const x = Number(data?.position?.x), y = Number(data?.position?.y), z = Number(data?.position?.z);
      if (![x,y,z].every(Number.isFinite) || Math.hypot(x-p.x,z-p.z) > 180 || Math.abs(y) > 100) return;
      event.position = { x, y, z };
      if(type==='mortar-impact'){
        const removed=r.builds.filter(b=>Math.hypot(b.x-x,b.z-z)<=4.2).map(b=>b.id);
        if(removed.length){const set=new Set(removed);r.builds=r.builds.filter(b=>!set.has(b.id));io.to(r.id).emit('world:remove-build',{ids:removed});}
      }
      if (type === 'dig') {
        event.radius = Math.max(1, Math.min(30, Number(data.radius) || 4.2));
        event.depth = Math.max(.2, Math.min(15, Number(data.depth) || 1.35));
      }
    } else return;
    r.environmentEvents.push(event);
    if (r.environmentEvents.length > 500) r.environmentEvents.splice(0, r.environmentEvents.length - 500);
    r.revision = (r.revision || 0) + 1;
    io.to(r.id).emit('world:environment', event);
  });

  socket.on('player:dead', data => { const r=getRoom(socket,data?.roomId); if(!r)return; const p=r.players.get(socket.id); if(p){p.dead=true;io.to(r.id).emit('player:dead',{id:p.id});broadcastWorldState(r);} });
  socket.on('player:respawn', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p)return;
    p.dead=false;p.hp=100;
    const base=p.team==='blue'?{x:(p.slot%2)*3-1.5,z:20+Math.floor(p.slot/2)*3}:{x:(p.slot%2)*3-1.5,z:-20-Math.floor((p.slot-MODES[r.mode].blue)/2)*3};
    p.x=base.x;p.y=0;p.z=base.z;
    p.movement={running:false,jumping:false,grounded:true,strafe:0};
    io.to(r.id).emit('player:respawned',{id:p.id,x:p.x,y:p.y,z:p.z});
    broadcastWorldState(r);
  });
  socket.on('match:return', data => {
    const r=getRoom(socket,data?.roomId); if(!r)return;
    r.inMatch=false;r.blue=0;r.red=0;r.builds=[];r.nuclearPlatform=null;r.lastNuclearLaunch=null;r.nuclearDetonation=null;r.explosions=[];r.projectiles=[];r.environmentEvents=[];clearTimeout(r.nuclearDetonationTimer);r.nuclearDetonationTimer=null;clearInterval(r.snapshotTimer);r.snapshotTimer=null;
    for(const p of r.players.values()){p.ready=false;p.dead=false;p.hp=100;}
    io.to(r.id).emit('match:reset');broadcastRoom(r);
  });
  socket.on('disconnect',()=>{const id=socketRoom.get(socket.id);if(id)removePlayer(socket,id);});
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`MAIN LINE online server listening on ${PORT}`));

// test
