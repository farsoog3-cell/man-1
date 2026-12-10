const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const wss = new WebSocketServer({ port: PORT });

const players = new Map(); // ws -> { id, name, roomId }
const rooms = new Map();   // roomId -> { id, name, hostId, maxPlayers, members: Set<ws> }

let counter = 1;

function createId(prefix) {
  counter += 1;
  return `${prefix}_${counter}_${Math.random().toString(36).slice(2, 6)}`;
}

function safeSend(ws, payloadStr) {
  if (ws && ws.readyState === ws.OPEN) {
    ws.send(payloadStr);
  }
}

function broadcastLobbyState() {
  const friends = [];
  for (const [, p] of players) {
    friends.push({
      id: p.id,
      name: p.name,
      roomId: p.roomId
    });
  }

  const roomList = [];
  for (const [, r] of rooms) {
    const hostPlayer = Array.from(players.values()).find((pl) => pl.id === r.hostId);
    roomList.push({
      id: r.id,
      name: r.name,
      hostName: hostPlayer ? hostPlayer.name : "Host",
      count: r.members.size,
      maxPlayers: r.maxPlayers
    });
  }

  const payload = JSON.stringify({
    type: "lobby_state",
    friends,
    rooms: roomList
  });

  for (const [client] of players) {
    safeSend(client, payload);
  }
}

function removePlayerFromRoom(ws) {
  const p = players.get(ws);
  if (!p || !p.roomId) return;

  const room = rooms.get(p.roomId);
  const oldRoomId = p.roomId;
  p.roomId = null;

  if (room) {
    room.members.delete(ws);
    const leftMsg = JSON.stringify({
      type: "player_left",
      playerId: p.id
    });
    for (const member of room.members) {
      safeSend(member, leftMsg);
    }
    if (room.members.size === 0) {
      rooms.delete(oldRoomId);
    }
  }
}

wss.on("connection", (ws) => {
  const id = createId("p");
  const player = {
    id,
    name: `Player_${counter}`,
    roomId: null
  };
  players.set(ws, player);

  safeSend(ws, JSON.stringify({
    type: "welcome",
    playerId: player.id,
    name: player.name
  }));

  broadcastLobbyState();

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    const p = players.get(ws);
    if (!p) return;

    if (msg.type === "set_name" && typeof msg.name === "string") {
      p.name = msg.name.trim().slice(0, 16) || p.name;
      broadcastLobbyState();
    } else if (msg.type === "create_room") {
      removePlayerFromRoom(ws);
      const roomId = createId("room");
      const maxPlayers = Math.max(2, Math.min(20, Number(msg.maxPlayers) || 6));
      const roomName = (typeof msg.roomName === "string" && msg.roomName.trim())
        ? msg.roomName.trim().slice(0, 24)
        : `${p.name} Room`;

      const room = {
        id: roomId,
        name: roomName,
        hostId: p.id,
        maxPlayers,
        members: new Set([ws])
      };
      rooms.set(roomId, room);
      p.roomId = roomId;

      safeSend(ws, JSON.stringify({
        type: "room_joined",
        room: {
          id: room.id,
          name: room.name,
          maxPlayers: room.maxPlayers
        }
      }));
      broadcastLobbyState();
    } else if (msg.type === "join_room" && typeof msg.roomId === "string") {
      const targetRoom = rooms.get(msg.roomId);
      if (!targetRoom || targetRoom.members.size >= targetRoom.maxPlayers) return;

      removePlayerFromRoom(ws);
      targetRoom.members.add(ws);
      p.roomId = targetRoom.id;

      safeSend(ws, JSON.stringify({
        type: "room_joined",
        room: {
          id: targetRoom.id,
          name: targetRoom.name,
          maxPlayers: targetRoom.maxPlayers
        }
      }));
      broadcastLobbyState();
    } else if (msg.type === "leave_room") {
      removePlayerFromRoom(ws);
      broadcastLobbyState();
    } else if (msg.type === "player_state") {
      const statePacket = JSON.stringify({
        type: "player_state",
        playerId: p.id,
        name: (typeof msg.name === "string" && msg.name.trim()) ? msg.name.trim().slice(0, 16) : p.name,
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        z: Number(msg.z) || 0,
        vx: Number(msg.vx) || 0,
        vy: Number(msg.vy) || 0,
        vz: Number(msg.vz) || 0,
        lives: Number(msg.lives) || 5
      });

      if (p.roomId && rooms.has(p.roomId)) {
        const room = rooms.get(p.roomId);
        for (const member of room.members) {
          if (member !== ws) {
            safeSend(member, statePacket);
          }
        }
      } else {
        for (const [client, other] of players) {
          if (client !== ws && !other.roomId) {
            safeSend(client, statePacket);
          }
        }
      }
    }
  });

  ws.on("close", () => {
    removePlayerFromRoom(ws);
    players.delete(ws);
    broadcastLobbyState();
  });
});

console.log(`Iron Bowl Server running on port ${PORT}`);