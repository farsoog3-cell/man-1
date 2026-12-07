const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.use(cors({ origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',') : true }));
app.get('/health', (_req,res) => res.json({ ok:true, service:'fps-multiplayer', rooms: rooms.size }));
app.get('/api/rooms', (_req,res) => res.json(publicRooms()));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',') : '*', methods:['GET','POST'] },
  transports:['websocket','polling'],
  pingInterval:25000,
  pingTimeout:20000
});
const rooms = new Map();
const socketRoom = new Map();
const playerData = new Map();

function cleanName(v, fallback) {
  return String(v || fallback).replace(/[<>]/g,'').trim().slice(0,24) || fallback;
}
function roomView(r) {
  return { id:r.id, name:r.name, maxPlayers:r.maxPlayers, players:r.players.size, status:r.players.size>=2?'playing':'waiting', createdAt:r.createdAt };
}
function publicRooms() {
  return [...rooms.values()].filter(r=>r.players.size<r.maxPlayers).map(roomView);
}
function leave(socket, announce=true) {
  const roomId=socketRoom.get(socket.id);
  if(!roomId) return;
  const room=rooms.get(roomId);
  socketRoom.delete(socket.id);
  playerData.delete(socket.id);
  socket.leave(roomId);
  if(!room) return;
  room.players.delete(socket.id);
  if(announce) io.to(roomId).emit('player:left',{id:socket.id,count:room.players.size});
  if(room.players.size===0) rooms.delete(roomId);
  else io.to(roomId).emit('room:updated',roomView(room));
  io.emit('rooms:list',publicRooms());
}
function fail(socket,message){ socket.emit('room:error',{message}); }
function join(socket,roomId) {
  const room=rooms.get(String(roomId));
  if(!room) return fail(socket,'الغرفة غير موجودة أو تم إغلاقها.');
  if(socketRoom.has(socket.id)) leave(socket,false);
  if(room.players.size>=room.maxPlayers) return fail(socket,'الغرفة ممتلئة، اختر غرفة أخرى.');
  const player={id:socket.id,name:'Player',x:0,y:0,z:0,rotation:0,color:'#2563eb',health:5};
  room.players.set(socket.id,player);
  socketRoom.set(socket.id,room.id);
  socket.join(room.id);
  socket.emit('room:joined',{room:roomView(room),players:[...room.players.values()]});
  socket.to(room.id).emit('player:joined',{...player,count:room.players.size});
  io.to(room.id).emit('room:updated',roomView(room));
  io.emit('rooms:list',publicRooms());
}
io.on('connection',socket=>{
  socket.on('rooms:list',()=>socket.emit('rooms:list',publicRooms()));
  socket.on('room:create',data=>{
    if(socketRoom.has(socket.id)) leave(socket);
    const max=Math.max(2,Math.min(8,Number(data?.maxPlayers)||4));
    const id=crypto.randomBytes(4).toString('hex').toUpperCase();
    const room={id,name:cleanName(data?.name,'غرفة جديدة'),maxPlayers:max,players:new Map(),createdAt:Date.now()};
    rooms.set(id,room);
    join(socket,id);
  });
  socket.on('room:join',data=>join(socket,data?.roomId));
  socket.on('room:rejoin',data=>{ if(data?.roomId && rooms.has(data.roomId) && !socketRoom.has(socket.id)) join(socket,data.roomId); });
  socket.on('room:leave',()=>leave(socket));
  socket.on('player:update',data=>{
    const roomId=socketRoom.get(socket.id), room=rooms.get(roomId);
    if(!room) return;
    const p=room.players.get(socket.id); if(!p) return;
    const n=v=>Number.isFinite(Number(v))?Math.max(-500,Math.min(500,Number(v))):0;
    p.x=n(data?.x);p.y=n(data?.y);p.z=n(data?.z);p.rotation=n(data?.rotation);
    p.color=/^#[0-9a-f]{6}$/i.test(data?.color||'')?data.color:'#2563eb';
    p.health=Math.max(0,Math.min(5,Number(data?.health)||0));
    socket.to(roomId).volatile.emit('player:update',p);
  });
  socket.on('player:fire',data=>{
    const roomId=socketRoom.get(socket.id); if(!roomId) return;
    const n=v=>Number.isFinite(Number(v))?Math.max(-500,Math.min(500,Number(v))):0;
    socket.to(roomId).emit('player:fire',{id:socket.id,x:n(data?.x),y:n(data?.y),z:n(data?.z),tx:n(data?.tx),ty:n(data?.ty),tz:n(data?.tz)});
  });
  socket.on('disconnect',()=>leave(socket));
});
const PORT=process.env.PORT||3000;
server.listen(PORT,'0.0.0.0',()=>console.log(`Multiplayer server listening on ${PORT}`));
