const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;

// خادم HTTP مخفي
const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  });
  res.end(JSON.stringify({ status: "ok" }));
});

const wss = new WebSocket.Server({ server });

const players = new Map(); // playerId -> { id, name, ws, roomId }
const rooms = new Map();   // roomId -> { id, name, maxPlayers, hostId, hostName, players: Set<id>, blocks: Map<key, blockData> }

function broadcastLobbyState() {
  const activeFriends = [];
  for (const [, p] of players) {
    activeFriends.push({
      id: p.id,
      name: p.name,
      roomId: p.roomId || null
    });
  }

  const publicRooms = [];
  for (const [, r] of rooms) {
    if (r.players.size > 0) {
      publicRooms.push({
        id: r.id,
        name: r.name,
        hostName: r.hostName,
        count: r.players.size,
        maxPlayers: r.maxPlayers
      });
    }
  }

  const payload = JSON.stringify({
    type: "lobby_state",
    friends: activeFriends,
    rooms: publicRooms
  });

  for (const [, p] of players) {
    if (p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(payload);
    }
  }
}

function broadcastToRoom(roomId, data, excludePlayerId = null) {
  const room = rooms.get(roomId);
  if (!room) return;
  const payload = JSON.stringify(data);
  for (const pid of room.players) {
    if (pid === excludePlayerId) continue;
    const target = players.get(pid);
    if (target && target.ws.readyState === WebSocket.OPEN) {
      target.ws.send(payload);
    }
  }
}

function leaveCurrentRoom(player) {
  if (!player || !player.roomId) return;
  const room = rooms.get(player.roomId);
  if (room) {
    room.players.delete(player.id);
    broadcastToRoom(room.id, {
      type: "player_left",
      playerId: player.id
    });
    if (room.players.size === 0) {
      rooms.delete(room.id);
    }
  }
  player.roomId = null;
}

wss.on("connection", (ws) => {
  const playerId = "P_" + Math.random().toString(36).substring(2, 9).toUpperCase();
  const player = {
    id: playerId,
    name: "Player_" + playerId.slice(-4),
    ws,
    roomId: null
  };
  players.set(playerId, player);

  ws.send(JSON.stringify({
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

    if (msg.type === "set_name") {
      const cleanName = String(msg.name || "").trim().slice(0, 18);
      if (cleanName) {
        player.name = cleanName;
        broadcastLobbyState();
      }
    } else if (msg.type === "create_room") {
      leaveCurrentRoom(player);
      const roomId = "RM_" + Math.random().toString(36).substring(2, 8).toUpperCase();
      const maxPlayers = Math.min(20, Math.max(2, Number(msg.maxPlayers) || 6));
      const roomName = String(msg.roomName || `${player.name}'s Server`).trim().slice(0, 26);

      const room = {
        id: roomId,
        name: roomName,
        maxPlayers,
        hostId: player.id,
        hostName: player.name,
        players: new Set([player.id]),
        blocks: new Map()
      };

      rooms.set(roomId, room);
      player.roomId = roomId;

      ws.send(JSON.stringify({
        type: "room_joined",
        room: {
          id: room.id,
          name: room.name,
          maxPlayers: room.maxPlayers,
          blocks: []
        }
      }));

      broadcastLobbyState();
    } else if (msg.type === "join_room") {
      const room = rooms.get(msg.roomId);
      if (!room) {
        ws.send(JSON.stringify({ type: "error", message: "Room not found" }));
        return;
      }
      if (room.players.size >= room.maxPlayers) {
        ws.send(JSON.stringify({ type: "error", message: "Room is full" }));
        return;
      }

      leaveCurrentRoom(player);
      room.players.add(player.id);
      player.roomId = room.id;

      ws.send(JSON.stringify({
        type: "room_joined",
        room: {
          id: room.id,
          name: room.name,
          maxPlayers: room.maxPlayers,
          blocks: Array.from(room.blocks.values())
        }
      }));

      broadcastToRoom(room.id, {
        type: "player_joined",
        player: { id: player.id, name: player.name }
      }, player.id);

      broadcastLobbyState();
    } else if (msg.type === "leave_room") {
      leaveCurrentRoom(player);
      broadcastLobbyState();
    } else if (msg.type === "player_state") {
      if (!player.roomId) return;
      broadcastToRoom(player.roomId, {
        type: "player_state",
        playerId: player.id,
        name: player.name,
        x: msg.x,
        y: msg.y,
        z: msg.z,
        yaw: msg.yaw,
        pitch: msg.pitch,
        holding: msg.holding || null
      }, player.id);
    } else if (msg.type === "block_place") {
      if (!player.roomId) return;
      const room = rooms.get(player.roomId);
      if (!room) return;
      const blockData = {
        key: msg.key,
        itemId: msg.itemId,
        gx: msg.gx,
        gy: msg.gy,
        gz: msg.gz,
        yaw: msg.yaw || 0
      };
      room.blocks.set(msg.key, blockData);
      broadcastToRoom(player.roomId, {
        type: "block_place",
        block: blockData
      }, player.id);
    } else if (msg.type === "block_remove") {
      if (!player.roomId) return;
      const room = rooms.get(player.roomId);
      if (!room) return;
      room.blocks.delete(msg.key);
      broadcastToRoom(player.roomId, {
        type: "block_remove",
        key: msg.key
      }, player.id);
    }
  });

  ws.on("error", () => {
    leaveCurrentRoom(player);
    players.delete(playerId);
    broadcastLobbyState();
  });

  ws.on("close", () => {
    leaveCurrentRoom(player);
    players.delete(playerId);
    broadcastLobbyState();
  });
});

server.listen(PORT, () => {
  console.log("Hidden relay server running on port " + PORT);
});