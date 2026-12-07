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
// Static environment layout mirrors populateWorldTreesAndRocks() in the client.
const TREE_COORDS = [
  [-18,-14,1.05],[16,-18,1.15],[-26,12,.95],[24,16,1.1],[-42,-28,1.2],[38,-32,1],[-48,26,1.12],[46,28,1.25],
  [6,-38,1.08],[-10,42,1.18],[58,-8,1],[-62,-6,1.15],[14,-64,1.22],[-28,-58,.96],[34,56,1.14],[-54,-52,1.2],
  [74,24,1.08],[-76,32,1.02],[0,-82,1.3],[68,-54,1.12],[-88,-74,1.18],[86,72,1.22],[-95,68,1.08],[92,-84,1.15],
  [-110,0,1.25],[112,8,1.1],[0,96,1.2],[-36,86,1.05],[48,-96,1.14],[-78,-104,1.28],[104,-42,1.02],[-102,-48,1.16]
];
const TREE_POSITIONS = TREE_COORDS.map(([x,z,scale]) => ({x,z,scale}));
const ROCK_POSITIONS = TREE_COORDS.flatMap(([x,z],i) => [0.6,2.5,4.4].map((base,r)=>{
  const a=base+(i%3)*0.4, d=2.6+(r%2)*1.4, scale=0.72+((i+r)%3)*0.22;
  return {x:x+Math.cos(a)*d,z:z+Math.sin(a)*d,scale};
}));
function seededForestRandom(seed){const v=Math.sin(seed*127.1+311.7)*43758.5453;return v-Math.floor(v);}
function streamedTreeFromCell(gx,gz,n){
  const base=(gx+1400)*7919+(gz+1700)*104729;
  const a=seededForestRandom(base+n*17),b=seededForestRandom(base+n*31+9);
  let x=gx*92+(a-.5)*78,z=gz*92+(b-.5)*78;
  if(Math.hypot(x-gx*92,z-gz*92)<22){const angle=seededForestRandom(base+n*59+5)*Math.PI*2;x=gx*92+Math.cos(angle)*27;z=gz*92+Math.sin(angle)*27;}
  const scale=.82+seededForestRandom(base+n*43+3)*.58;
  return {key:String(base+n),seed:base+n,x,z,scale,cellX:gx,cellZ:gz,treeN:n};
}
function streamedTreesNear(x,z,radius){
  const out=[],pad=39;
  const minX=Math.floor((x-radius-pad)/92),maxX=Math.ceil((x+radius+pad)/92);
  const minZ=Math.floor((z-radius-pad)/92),maxZ=Math.ceil((z+radius+pad)/92);
  for(let gx=minX;gx<=maxX;gx++)for(let gz=minZ;gz<=maxZ;gz++)for(let n=0;n<5;n++)out.push(streamedTreeFromCell(gx,gz,n));
  return out;
}
const makeEnvironmentState = () => ({
  treeStates: TREE_POSITIONS.map(()=>({hp:4,destroyed:false})),
  rockStates: ROCK_POSITIONS.map(()=>({hp:4,broken:false,scale:1}))
});
function rememberEnvironmentEvent(r,event){
  r.environmentEvents.push(event);
  if(r.environmentEvents.length>1000)r.environmentEvents.splice(0,r.environmentEvents.length-1000);
  r.revision=(r.revision||0)+1;
}
function applyBlastToEnvironment(r,center,radius,rockMaxPieces=Infinity){
  for(let i=0;i<TREE_POSITIONS.length;i++){
    const t=TREE_POSITIONS[i],st=r.treeStates[i];
    if(!st.destroyed&&Math.hypot(t.x-center.x,t.z-center.z)<=radius){
      st.hp=0;st.destroyed=true;
      rememberEnvironmentEvent(r,{id:crypto.randomBytes(8).toString('hex'),type:'tree-damage',index:i,hp:0,destroyed:true,source:center.source||'server',at:now()});
    }
  }
  let rockPieces=0;
  for(let i=0;i<ROCK_POSITIONS.length;i++){
    const t=ROCK_POSITIONS[i],st=r.rockStates[i];
    if(!st.broken&&Math.hypot(t.x-center.x,t.z-center.z)<=radius){
      if(rockPieces>=rockMaxPieces)continue;
      st.hp=0;st.broken=true;rockPieces++;
      rememberEnvironmentEvent(r,{id:crypto.randomBytes(8).toString('hex'),type:'rock-damage',index:i,hp:0,broken:true,source:center.source||'server',at:now()});
    }
  }
  for(const t of streamedTreesNear(center.x,center.z,radius)){
    if(Math.hypot(t.x-center.x,t.z-center.z)>radius)continue;
    const st=r.streamedTreeStates[t.key]||(r.streamedTreeStates[t.key]={hp:4,destroyed:false});
    st.hp=0;st.destroyed=true;
  }
}
function authoritativeGroundHeight(r,x,z){
  let y=0;
  for(const c of (r.terrainMutations||[])){
    const d=Math.hypot(x-c.x,z-c.z);
    if(d<c.radius){const n=d/c.radius,bowl=Math.pow(Math.max(0,1-n*n),1.35);y=Math.min(y,c.y-c.depth*bowl);}
  }
  return y;
}
function canServerOccupy(r,x,z){
  if(Math.abs(x)>590||Math.abs(z)>590)return false;
  for(let i=0;i<TREE_POSITIONS.length;i++){
    const t=TREE_POSITIONS[i];if(!r.treeStates[i]?.destroyed&&Math.hypot(x-t.x,z-t.z)<1.05*t.scale)return false;
  }
  for(let i=0;i<ROCK_POSITIONS.length;i++){
    const t=ROCK_POSITIONS[i];if(!r.rockStates[i]?.broken&&Math.hypot(x-t.x,z-t.z)<.78*t.scale)return false;
  }
  for(const t of streamedTreesNear(x,z,2.0)){
    const state=r.streamedTreeStates[t.key];
    if(!state?.destroyed&&Math.hypot(x-t.x,z-t.z)<1.05*t.scale)return false;
  }
  for(const b of r.builds){
    const dx=x-b.x,dz=z-b.z,c=Math.cos(b.yaw||0),sn=Math.sin(b.yaw||0),lx=dx*c-dz*sn,lz=dx*sn+dz*c;
    if(b.type==='wall'&&Math.abs(lx)<2.08&&Math.abs(lz)<.55)return false;
    if(b.type==='block'&&Math.abs(lx)<.624&&Math.abs(lz)<.624)return false;
    if(b.type==='door'&&!b.isOpen&&Math.abs(lx)<1.96&&Math.abs(lz)<.52)return false;
  }
  return true;
}
function isValidRpgTarget(r,target){
  const ground=authoritativeGroundHeight(r,target.x,target.z);
  if(target.y<=ground+2.2)return true;
  for(const t of TREE_POSITIONS){if(Math.hypot(t.x-target.x,t.z-target.z)<=3.8&&target.y<=ground+5.5*t.scale)return true;}
  for(const t of streamedTreesNear(target.x,target.z,4)){const st=r.streamedTreeStates[t.key];if(!st?.destroyed&&Math.hypot(t.x-target.x,t.z-target.z)<=3.8&&target.y<=ground+5.5*t.scale)return true;}
  for(const t of ROCK_POSITIONS){if(Math.hypot(t.x-target.x,t.z-target.z)<=2.6&&Math.abs(target.y-ground)<=3)return true;}
  for(const b of r.builds){if(Math.hypot(b.x-target.x,b.z-target.z)<=3.5&&Math.abs(target.y-b.y)<=5)return true;}
  for(const p of r.players.values()){if(Math.hypot(p.x-target.x,p.y+1-target.y,p.z-target.z)<=4)return true;}
  return false;
}
function pointSegmentDistance(point,a,b){
  const vx=b.x-a.x,vy=b.y-a.y,vz=b.z-a.z,wx=point.x-a.x,wy=point.y-a.y,wz=point.z-a.z;
  const len=vx*vx+vy*vy+vz*vz;if(len<1e-8)return Math.hypot(wx,wy,wz);
  const t=Math.max(0,Math.min(1,(wx*vx+wy*vy+wz*vz)/len));
  return Math.hypot(point.x-(a.x+t*vx),point.y-(a.y+t*vy),point.z-(a.z+t*vz));
}
function applyPlayerBlastDamage(r,center,radius,sourceId,damage){
  const attacker=r.players.get(sourceId);
  for(const target of r.players.values()){
    if(target.dead)continue;
    if(attacker&&target.team===attacker.team)continue;
    const d=Math.hypot(target.x-center.x,(target.y+1)-center.y,target.z-center.z);
    if(d>radius)continue;
    target.hp=Math.max(0,target.hp-damage);
    io.to(target.id).emit('player:hit',{targetId:target.id,damage,hp:target.hp,from:sourceId,weapon:'explosion'});
    if(target.hp<=0&&!target.dead){
      target.dead=true;
      if(attacker){if(attacker.team==='blue')r.blue++;else r.red++;}
      io.to(r.id).emit('score:update',{blue:r.blue,red:r.red});
      io.to(r.id).emit('player:killed',{killerId:sourceId,targetId:target.id,killerTeam:attacker?.team||'environment'});
    }
  }
  finishIfNeeded(r);
}
function impactAuthoritativeMortar(r,q,point){
  if(q.impacted)return;q.impacted=true;
  const event={id:crypto.randomBytes(8).toString('hex'),type:'mortar-impact',position:{x:point.x,y:point.y,z:point.z},source:q.ownerId,projectileId:q.id,at:now(),radius:4.2,depth:1.35};
  r.builds=r.builds.filter(b=>Math.hypot(b.x-point.x,b.z-point.z)>4.2);
  r.terrainMutations.push({id:event.id,x:point.x,y:point.y,z:point.z,radius:4.2,depth:1.35,kind:'mortar',at:event.at});
  if(r.terrainMutations.length>300)r.terrainMutations.shift();
  applyBlastToEnvironment(r,{...point,source:q.ownerId},5.5,6);
  if(r.nuclearPlatform&&Math.hypot(r.nuclearPlatform.x-point.x,r.nuclearPlatform.z-point.z)<4.5)r.nuclearPlatform=null;
  applyPlayerBlastDamage(r,point,4.8,q.ownerId,65);
  rememberEnvironmentEvent(r,event);
  r.mortarProjectiles=r.mortarProjectiles.filter(v=>v.id!==q.id);
  io.to(r.id).emit('world:environment',event);
  broadcastWorldState(r);
}
function tickAuthoritativeMortarProjectiles(r,dt){
  if(!r.mortarProjectiles?.length)return;
  for(const q of [...r.mortarProjectiles]){
    q.age=(now()-q.at)/1000;q.velocity.y-=17.5*dt;
    const next={x:q.pos.x+q.velocity.x*dt,y:q.pos.y+q.velocity.y*dt,z:q.pos.z+q.velocity.z*dt};q.pos=next;
    const floor=authoritativeGroundHeight(r,next.x,next.z)+0.16;
    const speed=Math.hypot(q.velocity.x,q.velocity.y,q.velocity.z);
    const reached=Math.hypot(next.x-q.dest.x,next.y-q.dest.y,next.z-q.dest.z)<Math.max(.8,speed*dt);
    if(next.y<=floor||reached||q.age>7){
      const impact=next.y<=floor?{x:next.x,y:floor,z:next.z}:{...q.dest};
      impactAuthoritativeMortar(r,q,impact);
    }
  }
}

function impactAuthoritativeRpg(r,q,point){
  if(q.impacted)return; q.impacted=true;
  const event={id:crypto.randomBytes(8).toString('hex'),x:point.x,y:point.y,z:point.z,source:q.ownerId,projectileId:q.shotId,at:now()};
  r.explosions.push(event); if(r.explosions.length>100)r.explosions.shift();
  r.terrainMutations.push({id:event.id,x:point.x,y:point.y,z:point.z,radius:8.5,depth:5.2,kind:'rpg',at:event.at});
  if(r.terrainMutations.length>300)r.terrainMutations.shift();
  r.builds=r.builds.filter(b=>Math.hypot(b.x-point.x,b.z-point.z)>15);
  applyBlastToEnvironment(r,{...point,source:q.ownerId},18,12);
  applyPlayerBlastDamage(r,point,15,q.ownerId,100);
  io.to(r.id).emit('world:explosion',event);
  r.projectiles=r.projectiles.filter(p=>p.shotId!==q.shotId);
  broadcastWorldState(r);
}
function tickAuthoritativeProjectiles(r,dt){
  if(!r.projectiles?.length)return;
  for(const q of [...r.projectiles]){
    const speed=72, step=speed*dt;
    q.age=(now()-q.at)/1000;
    const previous={...q.pos};
    const next={x:q.pos.x+q.direction.x*step,y:q.pos.y+q.direction.y*step,z:q.pos.z+q.direction.z*step};
    q.pos=next;
    const target=q.target;
    const reached=target&&Math.hypot(next.x-target.x,next.y-target.y,next.z-target.z)<=step+0.8;
    const floor=authoritativeGroundHeight(r,next.x,next.z);
    let playerImpact=null;
    const owner=r.players.get(q.ownerId);
    for(const p of r.players.values()){
      if(p.dead||p.id===q.ownerId||(owner&&p.team===owner.team))continue;
      if(pointSegmentDistance({x:p.x,y:p.y+1,z:p.z},previous,next)<=2.1){playerImpact={x:p.x,y:p.y+1,z:p.z};break;}
    }
    if(playerImpact||next.y<=floor+0.15||reached||q.age>=3.5){
      const impact=playerImpact||((next.y<=floor+0.15)?{x:next.x,y:floor,z:next.z}:target?{...target}:{...next});
      impactAuthoritativeRpg(r,q,impact);
    }
  }
}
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
      hp:p.hp, dead:p.dead, action:p.action, weapon:p.weapon
    })),
    builds: r.builds.map(b => ({ ...b })),
    nuclearPlatform: r.nuclearPlatform ? { ...r.nuclearPlatform } : null,
    // Persistent world effects let late visitors reconstruct the same battlefield.
    lastNuclearLaunch: r.lastNuclearLaunch ? { ...r.lastNuclearLaunch, target: { ...r.lastNuclearLaunch.target }, platform: { ...r.lastNuclearLaunch.platform } } : null,
    nuclearDetonation: r.nuclearDetonation ? { ...r.nuclearDetonation, target: { ...r.nuclearDetonation.target } } : null,
    explosions: (r.explosions || []).map(e => ({ ...e })),
    projectiles: (r.projectiles || []).filter(q => now() - q.at < 3500).map(q => ({ ...q, origin: { ...q.origin }, pos:{...q.pos}, direction: { ...q.direction }, target:q.target?{...q.target}:null })),
    mortarProjectiles: (r.mortarProjectiles || []).filter(q=>now()-q.at<7000).map(q=>({...q,origin:{...q.origin},pos:{...q.pos},velocity:{...q.velocity},dest:{...q.dest}})),
    environmentEvents: (r.environmentEvents || []).map(e => ({ ...e, position: e.position ? { ...e.position } : undefined })),
    treeStates: (r.treeStates || []).map(v => ({...v})),
    streamedTreeStates: {...(r.streamedTreeStates||{})},
    rockStates: (r.rockStates || []).map(v => ({...v})),
    terrainMutations: (r.terrainMutations || []).map(v => ({...v})),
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
      nuclearDetonationTimer: null, explosions: [], projectiles: [], mortarProjectiles: [], environmentEvents: [], ...makeEnvironmentState(), streamedTreeStates: {}, terrainMutations: [], inMatch: false, blue: 0, red: 0, revision: 1, snapshotTimer: null };
    rooms.set(id, r); socket.join(id); socketRoom.set(socket.id, id);
    const p = { id: socket.id, name: safeName(data?.name, 'جندي'), team: 'blue', slot: 0, mode, ready: false,
      x: 0, y: 0, z: 20, yaw: 0, hp: 100, dead: false, walkSensitivity:1, moveSensitivity:1, lastShot: 0, lastMove: 0, action: 'idle', weapon: 'rifle' };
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
      hp: 100, dead: false, walkSensitivity:1, moveSensitivity:1, lastShot: 0, lastMove: 0, action: 'idle', weapon: 'rifle' };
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
      const players = [...r.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, z: p.z, yaw: p.yaw, hp: p.hp, dead: p.dead, action: p.action, weapon: p.weapon }));
      tickAuthoritativeProjectiles(r,0.05);
      tickAuthoritativeMortarProjectiles(r,0.05);
      r.projectiles=(r.projectiles||[]).filter(q=>now()-q.at<3500);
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
    const walkSensitivity=Number(data.walkSensitivity),moveSensitivity=Number(data.moveSensitivity);
    if(Number.isFinite(walkSensitivity))p.walkSensitivity=Math.max(.4,Math.min(2.5,walkSensitivity));
    if(Number.isFinite(moveSensitivity))p.moveSensitivity=Math.max(.5,Math.min(2.2,moveSensitivity));
    const dt = Math.min(.25, Math.max(.035, (t - (p.lastAcceptedMove || t - 50))/1000));
    const dist = Math.hypot(nx-p.x, nz-p.z);
    const maxHorizontalSpeed=12.8*p.walkSensitivity*p.moveSensitivity;
    const maxVerticalSpeed=22*p.moveSensitivity;
    // Server validates against the actual sensitivity range exposed by the game settings.
    if (dist > maxHorizontalSpeed * dt + 0.42 || Math.abs(ny-p.y) > maxVerticalSpeed * dt + 0.55) return;
    if(!canServerOccupy(r,nx,nz))return;
    const floor=authoritativeGroundHeight(r,nx,nz);
    if(ny<floor-0.6)return;
    p.x = nx; p.y = Math.max(-20, Math.min(100, ny)); p.z = nz;
    p.yaw = Math.atan2(Math.sin(yaw),Math.cos(yaw)); p.lastAcceptedMove = t;
  });

  socket.on('player:shoot', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const shooter = r.players.get(socket.id); if (!shooter || shooter.dead) return;
    const t = now(), weapon = data.weapon === 'rpg' ? 'rpg' : 'rifle';
    const cooldown = weapon === 'rpg' ? 650 : 100;
    if (t - shooter.lastShot < cooldown) return; shooter.lastShot = t;
    let ox=Number(data.ox), oy=Number(data.oy), oz=Number(data.oz), dx=Number(data.dx), dy=Number(data.dy), dz=Number(data.dz);
    if (![ox,oy,oz,dx,dy,dz].every(Number.isFinite)) return;
    const len=Math.hypot(dx,dy,dz); if(len<.5||len>1.5) return; dx/=len;dy/=len;dz/=len;
    // Accept only a firing origin close to the shooter's authoritative position.
    if(Math.hypot(ox-shooter.x, oz-shooter.z)>9 || Math.abs(oy-(shooter.y+1.0))>8) return;
    shooter.lastShotRay={ox,oy,oz,dx,dy,dz,at:t,weapon};
    shooter.weapon = weapon;
    shooter.action = 'fire';
    const shotEvent={id:shooter.id,weapon,ox,oy,oz,dx,dy,dz,at:t,age:0};
    if(weapon==='rpg'){
      shotEvent.shotId=crypto.randomBytes(6).toString('hex');
      const tx=Number(data.tx),ty=Number(data.ty),tz=Number(data.tz);
      let target=null;
      if([tx,ty,tz].every(Number.isFinite)){
        const vx=tx-ox,vy=ty-oy,vz=tz-oz,range=Math.hypot(vx,vy,vz),along=vx*dx+vy*dy+vz*dz;
        const off=Math.hypot(vx-along*dx,vy-along*dy,vz-along*dz);
        if(range>=2&&range<=260&&along>0&&off<=4){const candidate={x:tx,y:ty,z:tz};if(isValidRpgTarget(r,candidate))target=candidate;}
      }
      r.projectiles.push({shotId:shotEvent.shotId,ownerId:shooter.id,weapon:'rpg',origin:{x:ox,y:oy,z:oz},pos:{x:ox,y:oy,z:oz},direction:{x:dx,y:dy,z:dz},target,at:t,age:0});
      if(r.projectiles.length>40)r.projectiles.shift();
    }
    socket.to(r.id).emit('player:action',{id:shooter.id,action:'fire',weapon});
    socket.to(r.id).emit('player:shot',shotEvent);
    setTimeout(() => {
      if (r.players.get(shooter.id) === shooter && shooter.action === 'fire') {
        shooter.action = 'idle';
        io.to(r.id).emit('player:action',{id:shooter.id,action:'idle',weapon:shooter.weapon});
      }
    }, 180);
    if(weapon==='rpg') return; // RPG damage is applied only by the server when its simulated projectile impacts.
    let best=null, bestAlong=90;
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
    io.to(best.id).emit('player:hit',{targetId:best.id,damage,hp:best.hp,from:shooter.id,weapon});
    if(best.hp<=0&&!best.dead){
      best.dead=true;
      if(shooter.team==='blue')r.blue++;else r.red++;
      io.to(r.id).emit('score:update',{blue:r.blue,red:r.red});
      io.to(r.id).emit('player:killed',{killerId:shooter.id,targetId:best.id,killerTeam:shooter.team});
      finishIfNeeded(r);
    }
  });

  socket.on('mortar:fire', data => {
    const r=getRoom(socket,data?.roomId);if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id);if(!p||p.dead||now()-(p.lastMortarShot||0)<1500)return;
    const sx=Number(data?.start?.x),sy=Number(data?.start?.y),sz=Number(data?.start?.z);
    const tx=Number(data?.target?.x),ty=Number(data?.target?.y),tz=Number(data?.target?.z);
    if(![sx,sy,sz,tx,ty,tz].every(Number.isFinite))return;
    if(Math.hypot(sx-p.x,sz-p.z)>16||Math.hypot(tx-sx,tz-sz)>115||Math.abs(sy)>50||Math.abs(ty)>100)return;
    if(!isValidRpgTarget(r,{x:tx,y:ty,z:tz}))return;
    const mortar=r.builds.find(b=>b.type==='mortar'&&Math.hypot(b.x-p.x,b.z-p.z)<=12&&Math.hypot(b.x-sx,b.z-sz)<=5);
    if(!mortar)return;
    const horizontal={x:tx-sx,z:tz-sz},distance=Math.max(2,Math.hypot(horizontal.x,horizontal.z));
    horizontal.x/=distance;horizontal.z/=distance;
    const flight=Math.max(.72,distance/29),gravity=17.5;
    const velocity={x:horizontal.x*29,y:(ty-sy+.5*gravity*flight*flight)/flight,z:horizontal.z*29};
    const q={id:crypto.randomBytes(8).toString('hex'),ownerId:p.id,origin:{x:sx,y:sy,z:sz},pos:{x:sx,y:sy,z:sz},velocity,dest:{x:tx,y:ty,z:tz},at:now(),age:0};
    p.lastMortarShot=now();r.mortarProjectiles.push(q);if(r.mortarProjectiles.length>30)r.mortarProjectiles.shift();
    socket.to(r.id).emit('mortar:launch',q);
  });

  socket.on('player:weapon', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const weapon = data?.weapon === 'rpg' ? 'rpg' : data?.weapon === 'rifle' ? 'rifle' : null;
    if (!weapon) return;
    p.weapon = weapon;
    p.action = 'idle';
    socket.to(r.id).emit('player:action', { id:p.id, action:'idle', weapon:p.weapon });
  });

  socket.on('player:action', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const action = ['idle','fire','reload','jump','crouch','build','aim'].includes(data?.action) ? data.action : 'idle';
    const weapon = data?.weapon === 'rpg' ? 'rpg' : 'rifle';
    p.action = action; p.weapon = weapon;
    socket.to(r.id).emit('player:action', { id: p.id, action, weapon });
    if (action === 'fire') setTimeout(() => { if (r.players.get(p.id) === p && p.action === 'fire') { p.action = 'idle'; socket.to(r.id).emit('player:action', { id: p.id, action: 'idle', weapon: p.weapon }); } }, 150);
  });

  socket.on('nuclear:platform', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p||p.dead)return;
    const x=Number(data.x),y=Number(data.y),z=Number(data.z);
    if(![x,y,z].every(Number.isFinite)||Math.hypot(x-p.x,z-p.z)>1200||Math.abs(y)>40)return;
    r.nuclearPlatform={x,y,z,ownerId:p.id,hp:5};
    broadcastWorldState(r);
    socket.to(r.id).emit('nuclear:platform',r.nuclearPlatform);
  });

  socket.on('nuclear:damage-platform', data => {
    const r=getRoom(socket,data?.roomId);if(!r||!r.inMatch||!r.nuclearPlatform)return;
    const p=r.players.get(socket.id);if(!p||p.dead)return;
    if(Math.hypot(r.nuclearPlatform.x-p.x,r.nuclearPlatform.z-p.z)>7)return;
    r.nuclearPlatform.hp=Math.max(0,(Number.isFinite(r.nuclearPlatform.hp)?r.nuclearPlatform.hp:5)-1);
    if(r.nuclearPlatform.hp<=0){r.nuclearPlatform=null;io.to(r.id).emit('nuclear:platform:removed',{});}
    else io.to(r.id).emit('nuclear:platform',r.nuclearPlatform);
    broadcastWorldState(r);
  });
  socket.on('nuclear:launch', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p||p.dead)return;
    if(!r.nuclearPlatform&&data?.platform){
      const px=Number(data.platform.x),py=Number(data.platform.y),pz=Number(data.platform.z);
      if([px,py,pz].every(Number.isFinite)&&Math.abs(px)<=1000&&Math.abs(pz)<=1000&&Math.abs(py)<=40)
        r.nuclearPlatform={x:px,y:py,z:pz,ownerId:p.id,hp:5};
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
      r.builds=r.builds.filter(b=>Math.hypot(b.x-x,b.z-z)>24);
      r.terrainMutations.push({id:event.launchId,x,y,z,radius:34,depth:18,kind:'nuclear',at:now()});
      if(r.terrainMutations.length>300)r.terrainMutations.shift();
      applyBlastToEnvironment(r,{x,y,z,source:p.id},34,30);
      applyPlayerBlastDamage(r,{x,y,z},34,p.id,100);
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
    const x=Number(data.x), y=Number(data.y), z=Number(data.z), yaw=Number(data.yaw)||0;
    if (!allowed.includes(data.type) || ![x,y,z,yaw].every(Number.isFinite) || Math.hypot(x-p.x,z-p.z)>35 || Math.abs(y)>40) return;
    if(data.type==='door'){
      const removed=r.builds.filter(b=>b.type==='wall'&&Math.abs(b.x-x)<0.3&&Math.abs(b.z-z)<0.3).map(b=>b.id);
      if(removed.length){r.builds=r.builds.filter(b=>!removed.includes(b.id));io.to(r.id).emit('world:remove-build',{ids:removed,type:'wall',x,z});}
    }
    const build={ id: crypto.randomBytes(6).toString('hex'), type:data.type, x, y, z, yaw, color:['white','black','navy'].includes(data.color)?data.color:'white', owner:p.id, isOpen:false, hp:data.type==='mortar'?3:undefined };
    r.builds.push(build); r.revision=(r.revision||0)+1;
    socket.emit('world:build:accepted',build);
    socket.to(r.id).emit('world:build',build);
  });

  socket.on('world:damage-build', data => {
    const r=getRoom(socket,data?.roomId);if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id);if(!p||p.dead)return;
    const b=r.builds.find(v=>v.type==='mortar'&&(data.id?v.id===data.id:Math.hypot(v.x-Number(data.x),v.z-Number(data.z))<0.65));
    if(!b||Math.hypot(b.x-p.x,b.z-p.z)>7)return;
    b.hp=Math.max(0,(Number.isFinite(b.hp)?b.hp:3)-1);
    const event={id:b.id,type:'mortar',hp:b.hp,destroyed:b.hp<=0,x:b.x,z:b.z};
    if(b.hp<=0)r.builds=r.builds.filter(v=>v.id!==b.id);
    r.revision=(r.revision||0)+1;io.to(r.id).emit('world:damage-build',event);
  });
  socket.on('world:door', data => {
    const r=getRoom(socket,data?.roomId);if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id);if(!p||p.dead)return;
    const b=r.builds.find(v=>v.type==='door'&&(data.id?v.id===data.id:Math.hypot(v.x-Number(data.x),v.z-Number(data.z))<0.65));
    if(!b||Math.hypot(b.x-p.x,b.z-p.z)>12)return;
    b.isOpen=!!data.isOpen;r.revision=(r.revision||0)+1;
    io.to(r.id).emit('world:door',{id:b.id,isOpen:b.isOpen,x:b.x,z:b.z});
  });
  socket.on('world:remove-build', data => {
    const r=getRoom(socket,data?.roomId);if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id);if(!p||p.dead)return;
    const targets=r.builds.filter(b=>(data.id?b.id===data.id:(b.type===data.type&&Math.hypot(b.x-Number(data.x),b.z-Number(data.z))<0.65)));
    const ids=targets.filter(b=>Math.hypot(b.x-p.x,b.z-p.z)<=18).map(b=>b.id);
    if(!ids.length)return;
    r.builds=r.builds.filter(b=>!ids.includes(b.id));r.revision=(r.revision||0)+1;
    io.to(r.id).emit('world:remove-build',{ids});
  });

  // RPG impacts are produced by tickAuthoritativeProjectiles(); clients cannot choose an explosion position.
  socket.on('world:explosion', () => { /* legacy client packet intentionally ignored */ });

  // Shared environmental mutations: tree/rock damage, mortar craters and digging.
  // Events are retained in the room snapshot so late joiners reconstruct the same map.
  socket.on('world:environment', data => {
    const r = getRoom(socket, data?.roomId); if (!r || !r.inMatch) return;
    const p = r.players.get(socket.id); if (!p || p.dead) return;
    const type = String(data?.type || '');
    const event = { id: crypto.randomBytes(8).toString('hex'), type, source: p.id, at: now() };
    if (type === 'tree-damage' || type === 'rock-damage') {
      if (now() - (p.lastEnvironmentHit || 0) < 45) return;
      let state,target,index=Number(data.index);
      if(type==='tree-damage'&&data.treeKey!==undefined){
        const gx=Number(data.cellX),gz=Number(data.cellZ),n=Number(data.treeN);
        if(!Number.isInteger(gx)||!Number.isInteger(gz)||!Number.isInteger(n)||n<0||n>=5||Math.abs(gx)>30||Math.abs(gz)>30)return;
        target=streamedTreeFromCell(gx,gz,n);
        const dx=Number(data.x),dz=Number(data.z),sc=Number(data.scale);
        if(![dx,dz,sc].every(Number.isFinite)||String(data.treeKey)!==target.key||Math.abs(dx-target.x)>.08||Math.abs(dz-target.z)>.08||Math.abs(sc-target.scale)>.01)return;
        state=r.streamedTreeStates[target.key]||(r.streamedTreeStates[target.key]={hp:4,destroyed:false});
        event.treeKey=target.key;event.cellX=gx;event.cellZ=gz;event.treeN=n;event.x=target.x;event.z=target.z;event.scale=target.scale;
      }else{
        const states = type === 'tree-damage' ? r.treeStates : r.rockStates;
        const positions = type === 'tree-damage' ? TREE_POSITIONS : ROCK_POSITIONS;
        if (!Number.isInteger(index) || index < 0 || index >= states.length) return;
        target=positions[index];state=states[index];
        if(type==='tree-damage')event.index=index;
      }
      if (Math.hypot(target.x-p.x,target.z-p.z)>115) return;
      const tool=data.tool==='hammer'?'hammer':'rifle';
      if(tool==='hammer'){
        if(Math.hypot(target.x-p.x,target.z-p.z)>5.2)return;
      }else{
        const ray=p.lastShotRay;
        if(!ray||ray.weapon!=='rifle'||now()-ray.at>320)return;
        const oy=type==='tree-damage'?1.8:0.65;
        const vx=target.x-ray.ox,vy=oy-ray.oy,vz=target.z-ray.oz;
        const along=vx*ray.dx+vy*ray.dy+vz*ray.dz;
        if(along<0||along>125)return;
        const px=vx-along*ray.dx,py=vy-along*ray.dy,pz=vz-along*ray.dz;
        if(Math.hypot(px,py,pz)>(type==='tree-damage'?3.2:2.1))return;
      }
      event.tool=tool;
      if (type === 'tree-damage' ? state.destroyed : state.broken) return;
      p.lastEnvironmentHit = now();
      state.hp = Math.max(0,state.hp-1);
      if(type==='tree-damage'){state.destroyed=state.hp<=0;event.hp=state.hp;event.destroyed=state.destroyed;}
      else {state.scale=(Number.isFinite(state.scale)?state.scale:1)*(tool==='hammer'?.88:.95);state.broken=state.hp<=0;event.index=index;event.hp=state.hp;event.scale=state.scale;event.broken=state.broken;}
    } else if (type === 'dig') {
      const x = Number(data?.position?.x), y = Number(data?.position?.y), z = Number(data?.position?.z);
      if (![x,y,z].every(Number.isFinite) || Math.hypot(x-p.x,z-p.z) > 180 || Math.abs(y) > 100) return;
      event.position = { x, y, z };
      event.radius = Math.max(1, Math.min(30, Number(data.radius) || 4.2));
      event.depth = Math.max(.2, Math.min(15, Number(data.depth) || 1.35));
      r.terrainMutations.push({id:event.id,x,y,z,radius:event.radius,depth:event.depth,kind:'dig',at:event.at});
      if(r.terrainMutations.length>300)r.terrainMutations.shift();
    } else return;
    rememberEnvironmentEvent(r,event);
    io.to(r.id).emit('world:environment', event);
  });

  socket.on('player:damage', data => {
    const r=getRoom(socket,data?.roomId);if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id);if(!p||p.dead)return;
    if(data?.cause!=='fall'||now()-(p.lastFallDamage||0)<350)return;
    const amount=Number(data.amount);if(!Number.isFinite(amount)||amount<1||amount>40)return;
    p.lastFallDamage=now();p.hp=Math.max(0,p.hp-Math.round(amount));
    if(p.hp<=0)p.dead=true;
    socket.emit('player:health',{hp:p.hp,dead:p.dead,cause:'fall'});
  });
  socket.on('player:dead', data => { const r=getRoom(socket,data?.roomId); if(!r)return; const p=r.players.get(socket.id); if(p)p.dead=true; });
  socket.on('player:respawn', data => {
    const r=getRoom(socket,data?.roomId); if(!r||!r.inMatch)return;
    const p=r.players.get(socket.id); if(!p)return;
    p.dead=false;p.hp=100;
    const base=p.team==='blue'?{x:(p.slot%2)*3-1.5,z:20+Math.floor(p.slot/2)*3}:{x:(p.slot%2)*3-1.5,z:-20-Math.floor((p.slot-MODES[r.mode].blue)/2)*3};
    p.x=base.x;p.y=0;p.z=base.z;
    socket.emit('player:respawned',{id:p.id,x:p.x,y:p.y,z:p.z});
  });
  socket.on('match:return', data => {
    const r=getRoom(socket,data?.roomId); if(!r)return;
    r.inMatch=false;r.blue=0;r.red=0;r.builds=[];r.nuclearPlatform=null;r.lastNuclearLaunch=null;r.nuclearDetonation=null;r.explosions=[];r.projectiles=[];r.mortarProjectiles=[];r.environmentEvents=[];r.treeStates=TREE_POSITIONS.map(()=>({hp:4,destroyed:false}));r.rockStates=ROCK_POSITIONS.map(()=>({hp:4,broken:false,scale:1}));r.streamedTreeStates={};r.terrainMutations=[];clearTimeout(r.nuclearDetonationTimer);r.nuclearDetonationTimer=null;clearInterval(r.snapshotTimer);r.snapshotTimer=null;
    for(const p of r.players.values()){p.ready=false;p.dead=false;p.hp=100;}
    io.to(r.id).emit('match:reset');broadcastRoom(r);
  });
  socket.on('disconnect',()=>{const id=socketRoom.get(socket.id);if(id)removePlayer(socket,id);});
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`MAIN LINE online server listening on ${PORT}`));

