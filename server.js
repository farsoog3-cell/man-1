const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  });
  res.end(JSON.stringify({ status: "ok" }));
});

const wss = new WebSocket.Server({ server });

const players = new Map(); // playerId -> { id, name, ws, roomId, lobbyId, friends: Set<id>, pendingRequests: Set<id> }
const lobbies = new Map(); // lobbyId -> { id, hostId, members: Set<id> }
const rooms = new Map();   // roomId -> { id, name, maxPlayers, hasVillage, hostId, hostName, players: Set<id>, blocks: Map<key, blockData> }

function broadcastGlobalState() {
  const publicRooms = [];
  for (const [, r] of rooms) {
    if (r.players.size > 0) {
      publicRooms.push({
        id: r.id,
        name: r.name,
        hostId: r.hostId,
        hostName: r.hostName,
        count: r.players.size,
        maxPlayers: r.maxPlayers,
        hasVillage: r.hasVillage
      });
    }
  }

  for (const [, p] of players) {
    if (p.ws.readyState !== WebSocket.OPEN) continue;

    const friendsList = [];
    for (const fid of p.friends) {
      const fp = players.get(fid);
      friendsList.push({
        id: fid,
        name: fp ? fp.name : fid,
        online: !!fp,
        roomId: fp ? fp.roomId : null,
        lobbyId: fp ? fp.lobbyId : null
      });
    }

    const incomingRequests = [];
    for (const reqId of p.pendingRequests) {
      const rp = players.get(reqId);
      if (rp) {
        incomingRequests.push({ id: rp.id, name: rp.name });
      }
    }

    const lobby = lobbies.get(p.lobbyId);
    const lobbyMembers = [];
    if (lobby) {
      for (const mid of lobby.members) {
        const mp = players.get(mid);
        if (mp) {
          lobbyMembers.push({
            id: mp.id,
            name: mp.name,
            isHost: lobby.hostId === mp.id
          });
        }
      }
    }

    p.ws.send(JSON.stringify({
      type: "sync_state",
      friends: friendsList,
      friendRequests: incomingRequests,
      lobby: lobby ? { id: lobby.id, hostId: lobby.hostId, members: lobbyMembers } : null,
      rooms: publicRooms
    }));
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

function leaveCurrentLobby(player) {
  if (!player || !player.lobbyId) return;
  const oldLobby = lobbies.get(player.lobbyId);
  if (oldLobby) {
    oldLobby.members.delete(player.id);
    if (oldLobby.members.size === 0) {
      lobbies.delete(oldLobby.id);
    } else if (oldLobby.hostId === player.id) {
      oldLobby.hostId = Array.from(oldLobby.members)[0];
    }
  }
  const soloLobbyId = "LB_" + player.id;
  lobbies.set(soloLobbyId, {
    id: soloLobbyId,
    hostId: player.id,
    members: new Set([player.id])
  });
  player.lobbyId = soloLobbyId;
}

function leaveCurrentRoom(player) {
  if (!player || !player.roomId) return;
  const room = rooms.get(player.roomId);
  if (room) {
    if (room.hostId === player.id) {
      // صاحب السيرفر خرج: إخراج جميع اللاعبين وإغلاق الغرفة
      for (const pid of room.players) {
        const member = players.get(pid);
        if (member) {
          member.roomId = null;
          if (pid !== player.id && member.ws.readyState === WebSocket.OPEN) {
            member.ws.send(JSON.stringify({
              type: "room_closed",
              reason: "host_left"
            }));
          }
        }
      }
      rooms.delete(room.id);
    } else {
      room.players.delete(player.id);
      broadcastToRoom(room.id, {
        type: "player_left",
        playerId: player.id
      });
      if (room.players.size === 0) {
        rooms.delete(room.id);
      }
    }
  }
  player.roomId = null;
}

wss.on("connection", (ws) => {
  const playerId = "P_" + Math.random().toString(36).substring(2, 8).toUpperCase();
  const soloLobbyId = "LB_" + playerId;

  const player = {
    id: playerId,
    name: "Player_" + playerId.slice(-4),
    ws,
    roomId: null,
    lobbyId: soloLobbyId,
    friends: new Set(),
    pendingRequests: new Set()
  };

  lobbies.set(soloLobbyId, {
    id: soloLobbyId,
    hostId: playerId,
    members: new Set([playerId])
  });

  players.set(playerId, player);

  ws.send(JSON.stringify({
    type: "welcome",
    playerId: player.id,
    name: player.name
  }));

  broadcastGlobalState();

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
        broadcastGlobalState();
      }
    } else if (msg.type === "search_player") {
      const q = String(msg.query || "").trim().toLowerCase();
      const results = [];
      if (q) {
        for (const [, p] of players) {
          if (p.id !== player.id && p.name.toLowerCase().includes(q)) {
            results.push({
              id: p.id,
              name: p.name,
              isFriend: player.friends.has(p.id)
            });
          }
        }
      }
      ws.send(JSON.stringify({ type: "search_results", results }));
    } else if (msg.type === "friend_request") {
      const target = players.get(msg.targetId);
      if (target && target.id !== player.id && !player.friends.has(target.id)) {
        target.pendingRequests.add(player.id);
        broadcastGlobalState();
      }
    } else if (msg.type === "friend_accept") {
      const requester = players.get(msg.requesterId);
      player.pendingRequests.delete(msg.requesterId);
      if (requester) {
        player.friends.add(requester.id);
        requester.friends.add(player.id);
      }
      broadcastGlobalState();
    } else if (msg.type === "friend_remove") {
      const target = players.get(msg.targetId);
      player.friends.delete(msg.targetId);
      if (target) {
        target.friends.delete(player.id);
      }
      broadcastGlobalState();
    } else if (msg.type === "invite_lobby") {
      const target = players.get(msg.targetId);
      const lobby = lobbies.get(player.lobbyId);
      if (target && lobby && lobby.members.size < 4 && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({
          type: "lobby_invite",
          fromId: player.id,
          fromName: player.name,
          lobbyId: lobby.id
        }));
      }
    } else if (msg.type === "accept_lobby_invite") {
      const targetLobby = lobbies.get(msg.lobbyId);
      if (targetLobby && targetLobby.members.size < 4) {
        leaveCurrentLobby(player);
        lobbies.delete(player.lobbyId);
        targetLobby.members.add(player.id);
        player.lobbyId = targetLobby.id;
        broadcastGlobalState();
      }
    } else if (msg.type === "leave_lobby") {
      leaveCurrentLobby(player);
      broadcastGlobalState();
    } else if (msg.type === "create_room") {
      leaveCurrentRoom(player);
      const roomId = "RM_" + Math.random().toString(36).substring(2, 8).toUpperCase();
      const maxPlayers = Math.min(20, Math.max(2, Number(msg.maxPlayers) || 6));
      const hasVillage = msg.hasVillage !== false;
      const roomName = String(msg.roomName || `${player.name}'s World`).trim().slice(0, 26);

      const room = {
        id: roomId,
        name: roomName,
        maxPlayers,
        hasVillage,
        hostId: player.id,
        hostName: player.name,
        players: new Set([player.id]),
        blocks: new Map()
      };

      rooms.set(roomId, room);
      player.roomId = roomId;

      const joinPayload = {
        type: "room_joined",
        room: {
          id: room.id,
          name: room.name,
          hostId: room.hostId,
          maxPlayers: room.maxPlayers,
          hasVillage: room.hasVillage,
          blocks: []
        }
      };

      ws.send(JSON.stringify(joinPayload));

      // إدخال أعضاء اللوبي المجتمعين مع المضيف تلقائياً
      const lobby = lobbies.get(player.lobbyId);
      if (lobby) {
        for (const mid of lobby.members) {
          if (mid === player.id) continue;
          const member = players.get(mid);
          if (member && room.players.size < room.maxPlayers) {
            leaveCurrentRoom(member);
            room.players.add(member.id);
            member.roomId = room.id;
            if (member.ws.readyState === WebSocket.OPEN) {
              member.ws.send(JSON.stringify(joinPayload));
            }
          }
        }
      }

      broadcastGlobalState();
    } else if (msg.type === "request_join_room") {
      const room = rooms.get(msg.roomId);
      if (!room) {
        ws.send(JSON.stringify({ type: "toast", text: "Room not found" }));
        return;
      }
      if (room.players.size >= room.maxPlayers) {
        ws.send(JSON.stringify({ type: "toast", text: "Room is full" }));
        return;
      }
      const host = players.get(room.hostId);
      if (host && host.ws.readyState === WebSocket.OPEN) {
        host.ws.send(JSON.stringify({
          type: "join_approval_request",
          requesterId: player.id,
          requesterName: player.name,
          roomId: room.id,
          roomName: room.name
        }));
      }
    } else if (msg.type === "respond_join_room") {
      const room = rooms.get(msg.roomId);
      const requester = players.get(msg.requesterId);
      if (!room || room.hostId !== player.id || !requester) return;

      if (!msg.approved) {
        if (requester.ws.readyState === WebSocket.OPEN) {
          requester.ws.send(JSON.stringify({ type: "toast", text: "Join request declined" }));
        }
        return;
      }

      if (room.players.size >= room.maxPlayers) {
        if (requester.ws.readyState === WebSocket.OPEN) {
          requester.ws.send(JSON.stringify({ type: "toast", text: "Room is full" }));
        }
        return;
      }

      leaveCurrentRoom(requester);
      room.players.add(requester.id);
      requester.roomId = room.id;

      requester.ws.send(JSON.stringify({
        type: "room_joined",
        room: {
          id: room.id,
          name: room.name,
          hostId: room.hostId,
          maxPlayers: room.maxPlayers,
          hasVillage: room.hasVillage,
          blocks: Array.from(room.blocks.values())
        }
      }));

      broadcastGlobalState();
    } else if (msg.type === "leave_room") {
      leaveCurrentRoom(player);
      broadcastGlobalState();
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
    } else if (msg.type === "combat_event") {
      if (!player.roomId) return;
      broadcastToRoom(player.roomId, {
        type: "combat_event",
        fromId: player.id,
        ...msg.payload
      }, player.id);
    }
  });

  ws.on("error", () => {
    leaveCurrentRoom(player);
    leaveCurrentLobby(player);
    lobbies.delete(player.lobbyId);
    players.delete(playerId);
    broadcastGlobalState();
  });

  ws.on("close", () => {
    leaveCurrentRoom(player);
    leaveCurrentLobby(player);
    lobbies.delete(player.lobbyId);
    players.delete(playerId);
    broadcastGlobalState();
  });
});

server.listen(PORT, () => {
  console.log("Hidden relay server running on port " + PORT);
});