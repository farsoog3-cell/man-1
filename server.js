'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*', methods: ['GET','POST'] }, pingInterval: 25000, pingTimeout: 20000 });
const PORT = process.env.PORT || 3000;
const rooms = new Map();
const clean = (v,n,def='') => String(v ?? def).trim().replace(/[<>]/g,'').slice(0,n) || def;
const publicRoom = r => ({ id:r.id, name:r.name, access:r.access, maxPlayers:r.maxPlayers, status:r.status, hostId:r.hostId, players:[...r.players.values()].map(p=>({id:p.id,name:p.name,ready:p.ready})) });
function directory(){ return [...rooms.values()].filter(r=>r.status==='waiting').map(publicRoom); }
function publish(){ io.emit('room:list',directory()); }
function update(r){ io.to(r.id).emit('room:update',publicRoom(r)); publish(); }
function removePlayer(socketId){
  for(const r of rooms.values()){
    if(!r.players.has(socketId)) continue;
    if(r.hostId===socketId){ rooms.delete(r.id); io.to(r.id).emit('room:closed',{roomId:r.id}); io.in(r.id).socketsLeave(r.id); publish(); return; }
    r.players.delete(socketId); update(r); return;
  }
}
app.get('/',(req,res)=>res.json({ok:true,service:'Al-Shaheen public multiplayer',rooms:rooms.size}));
app.get('/health',(req,res)=>res.json({ok:true,rooms:rooms.size,uptime:Math.round(process.uptime())}));
app.get('/api/rooms',(req,res)=>res.json(directory()));
io.on('connection',socket=>{
  socket.emit('room:list',directory());
  socket.on('room:list:request',()=>socket.emit('room:list',directory()));
  socket.on('room:create',(data={},ack=()=>{})=>{
    const maxPlayers=Math.max(2,Math.min(8,Number(data.maxPlayers)||2));
    const id=crypto.randomBytes(4).toString('hex').toUpperCase();
    const room={id,name:clean(data.name,24,'Battle Room'),access:data.access==='private'?'private':'public',maxPlayers,status:'waiting',hostId:socket.id,players:new Map(),createdAt:Date.now()};
    room.players.set(socket.id,{id:socket.id,name:clean(data.playerName,18,'Commander'),ready:true});
    rooms.set(id,room); socket.join(id); ack({ok:true,room:publicRoom(room)}); update(room);
  });
  socket.on('room:join',(data={},ack=()=>{})=>{
    const r=rooms.get(String(data.roomId||''));
    if(!r||r.status!=='waiting') return ack({ok:false,error:'ROOM NOT AVAILABLE'});
    if(r.players.size>=r.maxPlayers) return ack({ok:false,error:'ROOM IS FULL'});
    if(r.players.has(socket.id)) return ack({ok:true,room:publicRoom(r)});
    r.players.set(socket.id,{id:socket.id,name:clean(data.playerName,18,'Commander'),ready:false});
    socket.join(r.id); ack({ok:true,room:publicRoom(r)}); update(r);
  });
  socket.on('room:ready',(data={},ack=()=>{})=>{
    const r=rooms.get(String(data.roomId||'')); const p=r?.players.get(socket.id);
    if(!r||!p||socket.id===r.hostId) return ack({ok:false,error:'READY STATUS NOT AVAILABLE'});
    p.ready=!!data.ready; ack({ok:true,room:publicRoom(r)}); update(r);
  });
  socket.on('room:start',(data={},ack=()=>{})=>{
    const r=rooms.get(String(data.roomId||''));
    if(!r||r.hostId!==socket.id) return ack({ok:false,error:'HOST PERMISSION REQUIRED'});
    if(r.players.size<2) return ack({ok:false,error:'WAIT FOR AT LEAST ONE MORE PLAYER'});
    if([...r.players.values()].some(p=>!p.ready)) return ack({ok:false,error:'ALL PLAYERS MUST BE READY'});
    r.status='started'; ack({ok:true,room:publicRoom(r)}); io.to(r.id).emit('room:started',{roomId:r.id}); publish();
  });
  // In-match synchronization: only the host may publish authoritative world snapshots.
  socket.on('game:state',(data={},ack=()=>{})=>{
    const r=rooms.get(String(data.roomId||''));
    if(!r || r.status!=='started' || r.hostId!==socket.id) return ack({ok:false,error:'HOST AUTHORITY REQUIRED'});
    const state=data.state;
    if(!state || typeof state!=='object') return ack({ok:false,error:'INVALID GAME STATE'});
    let packed;
    try { packed=JSON.stringify(state); } catch { return ack({ok:false,error:'INVALID GAME STATE'}); }
    if(packed.length>180000) return ack({ok:false,error:'GAME STATE TOO LARGE'});
    socket.to(r.id).volatile.emit('game:state', {roomId:r.id, state});
    ack({ok:true});
  });
  // Clients send intent; host receives it for authoritative validation and execution.
  socket.on('game:command',(data={},ack=()=>{})=>{
    const r=rooms.get(String(data.roomId||''));
    const player=r?.players.get(socket.id);
    if(!r || r.status!=='started' || !player) return ack({ok:false,error:'NOT IN ACTIVE ROOM'});
    if(!data.command || typeof data.command!=='object') return ack({ok:false,error:'INVALID COMMAND'});
    let packed;
    try { packed=JSON.stringify(data.command); } catch { return ack({ok:false,error:'INVALID COMMAND'}); }
    if(packed.length>4096) return ack({ok:false,error:'COMMAND TOO LARGE'});
    io.to(r.hostId).emit('game:command', {roomId:r.id, playerId:socket.id, command:data.command});
    ack({ok:true});
  });
  socket.on('room:leave',(data={},ack=()=>{})=>{removePlayer(socket.id);socket.leave(String(data.roomId||''));ack({ok:true});});
  socket.on('disconnect',()=>removePlayer(socket.id));
});
// Remove abandoned rooms after a day if the host disappears unexpectedly.
setInterval(()=>{const cutoff=Date.now()-24*60*60*1000;for(const [id,r] of rooms)if(r.createdAt<cutoff)rooms.delete(id);publish();},60*60*1000).unref();
server.listen(PORT,'0.0.0.0',()=>console.log(`Al-Shaheen multiplayer listening on ${PORT}`));
