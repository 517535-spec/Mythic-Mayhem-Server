/**
 * ╔══════════════════════════════════════════════════════════════╗
 * ║        MYTHIC MAYHEM  –  Multiplayer Game Server            ║
 * ║        Node.js + Express + Socket.io                        ║
 * ║                                                             ║
 * ║  Start:  node server.js                                     ║
 * ║  Or:     npm start                                          ║
 * ║  Port:   3000  (set PORT env var to override)               ║
 * ╚══════════════════════════════════════════════════════════════╝
 */

const express   = require('express');
const http      = require('http');
const { Server } = require('socket.io');
const path      = require('path');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingInterval: 2000,
  pingTimeout:  6000,
});

const PORT = process.env.PORT || 3000;

// Serve the game client
app.use(express.static(path.join(__dirname)));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'mythic-mayhem-v2.html'));
});

// ─────────────────────────────────────────────────────────────────
//  WORLD CONSTANTS  (must match client-side values)
// ─────────────────────────────────────────────────────────────────
const MAP_SIZE   = 360;
const TICK_RATE  = 20;          // server ticks per second
const MAX_PLAYERS_PER_ROOM = 8;
const NPC_COUNT_PER_WAVE   = 6;
const CHEST_POSITIONS = [
  [15,10],[-14,8],[5,-18],[-8,25],[22,-12],
  [-20,-15],[0,34],[10,-34],[28,20],[-26,-22],
];

// Faction colors list (same as client)
const FACTION_NAMES = ['Demons','Undead','Ferals','Bandits'];

// ─────────────────────────────────────────────────────────────────
//  HELPER: simple 2-D height formula matching client World.getY()
// ─────────────────────────────────────────────────────────────────
function getY(x, z) {
  const base = Math.sin(x*.025)*4 + Math.cos(z*.03)*3.5 +
               Math.sin((x+z)*.02)*3 + Math.sin(x*.06)*1.5 +
               Math.cos(z*.05)*1.2 +
               (Math.sqrt(x*x+(z+25)*(z+25))<22 ? 1.8 : 0);
  // biome offset
  if (x>100 && z>80)   return base + Math.sin(x*.08)*2 + Math.cos(z*.08)*2 + 1;
  if (x<-80 && z<-50)  return base + Math.sin(x*.04)*3 + 0.5;
  if (z<-130)          return base + Math.cos(z*.03)*4 + 2;
  if (x<-100 && z>60)  return base * 0.4 - 0.5;
  return base;
}

// ─────────────────────────────────────────────────────────────────
//  ROOM  (authoritative world state per game room)
// ─────────────────────────────────────────────────────────────────
class Room {
  constructor(id) {
    this.id       = id;
    this.players  = {};           // socketId → PlayerState
    this.npcs     = [];           // NpcState[]
    this.chests   = [];           // ChestState[]
    this.wave     = 1;
    this.waveTimer= 0;
    this.killFeed = [];           // last 8 events
    this.tickCount= 0;

    this._spawnChests();
    this._spawnNpcWave();
  }

  // ── Chest initialisation ──────────────────────────────────
  _spawnChests() {
    this.chests = CHEST_POSITIONS.map(([x, z], idx) => ({
      id: idx, x, z, groundY: getY(x, z), opened: false, rarity: null
    }));
  }

  // ── NPC wave ─────────────────────────────────────────────
  _spawnNpcWave() {
    const count = NPC_COUNT_PER_WAVE + this.wave * 2;
    this.npcs = [];
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 30 + Math.random() * 40;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const faction = Math.floor(Math.random() * 4);
      const maxHp   = 50 + this.wave * 8;
      this.npcs.push({
        id: `npc_${this.id}_${Date.now()}_${i}`,
        x, z, y: getY(x, z) + 1,
        faction,
        hp: maxHp, maxHp,
        state: 'patrol',
        speed: 0.036 + this.wave * 0.003,
        alive: true,
        patrolAngle: Math.random() * Math.PI * 2,
        atkCd: 0,
      });
    }
  }

  // ── Per-tick NPC AI (lightweight, authoritative) ──────────
  tickNpcs(dt, players) {
    const playerArr = Object.values(players);

    this.npcs.forEach(npc => {
      if (!npc.alive) return;

      // Find nearest player
      let nearPlayer = null, nearDist = Infinity;
      playerArr.forEach(p => {
        if (p.isDead) return;
        const dx = p.x - npc.x, dz = p.z - npc.z;
        const d = Math.sqrt(dx*dx + dz*dz);
        if (d < nearDist) { nearDist = d; nearPlayer = p; }
      });

      // Find nearest enemy NPC (faction fight)
      let nearEnemy = null, nearEnemyDist = 16;
      this.npcs.forEach(e => {
        if (!e.alive || e.id === npc.id || e.faction === npc.faction) return;
        const dx = e.x - npc.x, dz = e.z - npc.z;
        const d = Math.sqrt(dx*dx + dz*dz);
        if (d < nearEnemyDist) { nearEnemyDist = d; nearEnemy = e; }
      });

      // State machine
      if (nearPlayer && nearDist < 2.4)       npc.state = 'attackPlayer';
      else if (nearPlayer && nearDist < 22)   npc.state = 'chasePlayer';
      else if (nearEnemy)                     npc.state = 'factionFight';
      else                                    npc.state = 'patrol';

      const s = npc.speed;

      if (npc.state === 'chasePlayer' && nearPlayer) {
        const dx = nearPlayer.x - npc.x, dz = nearPlayer.z - npc.z;
        const d  = Math.sqrt(dx*dx + dz*dz) || 1;
        npc.x += (dx/d) * s * 1.15;
        npc.z += (dz/d) * s * 1.15;
      } else if (npc.state === 'factionFight' && nearEnemy) {
        const dx = nearEnemy.x - npc.x, dz = nearEnemy.z - npc.z;
        const d  = Math.sqrt(dx*dx + dz*dz) || 1;
        if (d > 1.8) { npc.x += (dx/d)*s; npc.z += (dz/d)*s; }
        else if (npc.atkCd <= 0) {
          nearEnemy.hp -= 5 + this.wave;
          if (nearEnemy.hp <= 0) nearEnemy.alive = false;
          npc.atkCd = 60;
        }
      } else if (npc.state === 'patrol') {
        npc.patrolAngle += 0.008;
        npc.x += Math.cos(npc.patrolAngle) * s * 0.4;
        npc.z += Math.sin(npc.patrolAngle) * s * 0.4;
      }

      // Attack player
      if (npc.state === 'attackPlayer' && npc.atkCd <= 0 && nearPlayer) {
        nearPlayer.hp -= 7 + this.wave * 0.5;
        if (nearPlayer.hp < 0) nearPlayer.hp = 0;
        npc.atkCd = 80;
      }
      if (npc.atkCd > 0) npc.atkCd -= dt;

      // Clamp to map
      npc.x = Math.max(-170, Math.min(170, npc.x));
      npc.z = Math.max(-170, Math.min(170, npc.z));
      npc.y = getY(npc.x, npc.z) + 1;
    });
  }

  // ── Kill feed helper ──────────────────────────────────────
  addKillFeed(killer, victim, type = 'npc') {
    const entry = { killer, victim, type, t: Date.now() };
    this.killFeed.unshift(entry);
    if (this.killFeed.length > 8) this.killFeed.pop();
    return entry;
  }

  // ── Wave progression ──────────────────────────────────────
  tickWave() {
    const aliveNpcs = this.npcs.filter(n => n.alive).length;
    if (aliveNpcs === 0) {
      this.wave++;
      this.waveTimer = 300; // 15s at 20 ticks/s
      return true; // wave cleared
    }
    return false;
  }

  // ── Snapshot for broadcast ────────────────────────────────
  snapshot() {
    return {
      npcs: this.npcs.map(n => ({
        id: n.id, x: +n.x.toFixed(2), z: +n.z.toFixed(2), y: +n.y.toFixed(2),
        faction: n.faction, hp: +n.hp.toFixed(0), maxHp: n.maxHp,
        state: n.state, alive: n.alive
      })),
      chests: this.chests.map(c => ({ id: c.id, opened: c.opened, rarity: c.rarity })),
      wave: this.wave,
    };
  }
}

// ─────────────────────────────────────────────────────────────────
//  RARITY ROLLER  (server-authoritative)
// ─────────────────────────────────────────────────────────────────
const RARITIES = [
  { name:'Common',   chance:.50, dmgBonus:0,  wKey:'dagger'     },
  { name:'Rare',     chance:.80, dmgBonus:14, wKey:'longsword'  },
  { name:'Epic',     chance:.95, dmgBonus:30, wKey:'magicstaff' },
  { name:'Legendary',chance:1.0, dmgBonus:55, wKey:'crossbow'   },
];
function rollRarity() {
  const r = Math.random();
  return RARITIES.find(ra => r < ra.chance) || RARITIES[0];
}

// ─────────────────────────────────────────────────────────────────
//  ROOMS MAP
// ─────────────────────────────────────────────────────────────────
const rooms = new Map(); // roomId → Room

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, new Room(roomId));
    console.log(`[Room] Created room "${roomId}"`);
  }
  return rooms.get(roomId);
}

// ─────────────────────────────────────────────────────────────────
//  SOCKET.IO EVENTS
// ─────────────────────────────────────────────────────────────────
io.on('connection', socket => {
  let currentRoom = null;
  let playerName  = 'Unknown';

  console.log(`[+] Connected: ${socket.id}`);

  // ── JOIN ROOM ────────────────────────────────────────────
  socket.on('joinRoom', ({ room, name, skinId, startWeapon }) => {
    roomId     = room || 'default';
    playerName = (name || 'Hero').substring(0, 18);

    // Leave previous room if any
    if (currentRoom) {
      socket.leave(currentRoom.id);
      delete currentRoom.players[socket.id];
      socket.to(currentRoom.id).emit('playerLeft', { id: socket.id });
    }

    const r = getOrCreateRoom(roomId);

    // Check capacity
    if (Object.keys(r.players).length >= MAX_PLAYERS_PER_ROOM) {
      socket.emit('roomFull', { room: roomId });
      return;
    }

    currentRoom = r;
    socket.join(roomId);

    // Register player state
    r.players[socket.id] = {
      id:       socket.id,
      name:     playerName,
      skinId:   skinId || 'knight',
      startWeapon: startWeapon || 'longsword',
      x: 0, y: 500, z: 15,
      yaw: 0, pitch: 0,
      hp: 100, maxHp: 100,
      gold: 180, diamonds: 0,
      kills: 0,
      isDead:   false,
      phase:    'skydive',   // skydive | dragon | ground
      dragonSkin: null,
      animState: 'skydive',  // for remote rendering pose
    };

    // Ack to joiner: current room snapshot + all existing players
    socket.emit('joinedRoom', {
      you: socket.id,
      room: roomId,
      players: r.players,
      world: r.snapshot(),
      wave: r.wave,
      killFeed: r.killFeed,
    });

    // Tell everyone else
    socket.to(roomId).emit('playerJoined', {
      player: r.players[socket.id]
    });

    console.log(`[Room "${roomId}"] ${playerName} joined (${Object.keys(r.players).length} players)`);
  });

  // ── PLAYER POSITION UPDATE (client → server) ─────────────
  socket.on('playerMove', data => {
    if (!currentRoom) return;
    const p = currentRoom.players[socket.id];
    if (!p || p.isDead) return;

    // Update authoritative state
    p.x     = data.x;
    p.y     = data.y;
    p.z     = data.z;
    p.yaw   = data.yaw;
    p.pitch = data.pitch;
    p.phase = data.phase;
    p.dragonSkin = data.dragonSkin || null;
    p.animState  = data.animState  || 'ground';

    // Relay to everyone else in room (exclude sender)
    socket.to(currentRoom.id).emit('playerMoved', {
      id: socket.id,
      x: p.x, y: p.y, z: p.z,
      yaw: p.yaw, pitch: p.pitch,
      phase: p.phase,
      dragonSkin: p.dragonSkin,
      animState: p.animState,
    });
  });

  // ── ATTACK NPC (client hit → server validates) ───────────
  socket.on('attackNpc', ({ npcId, dmg }) => {
    if (!currentRoom) return;
    const npc = currentRoom.npcs.find(n => n.id === npcId && n.alive);
    if (!npc) return;

    npc.hp -= Math.min(dmg, 200); // sanity clamp
    if (npc.hp <= 0) {
      npc.alive = false;
      const p = currentRoom.players[socket.id];
      if (p) {
        p.gold  += 50;
        p.kills += 1;
      }
      const killEntry = currentRoom.addKillFeed(playerName, `${FACTION_NAMES[npc.faction]} NPC`);
      io.to(currentRoom.id).emit('npcKilled', {
        npcId, killerId: socket.id, killerName: playerName,
        killFeed: currentRoom.killFeed
      });
    } else {
      // Just broadcast damage (for hit-marker sync)
      socket.to(currentRoom.id).emit('npcDamaged', { npcId, hp: npc.hp, maxHp: npc.maxHp });
    }
  });

  // ── ATTACK PLAYER (PvP) ──────────────────────────────────
  socket.on('attackPlayer', ({ targetId, dmg }) => {
    if (!currentRoom) return;
    const target = currentRoom.players[targetId];
    const me     = currentRoom.players[socket.id];
    if (!target || target.isDead || !me) return;

    target.hp -= Math.min(dmg, 200);
    if (target.hp <= 0) {
      target.hp     = 0;
      target.isDead = true;

      // Loot transfer
      const goldWon     = Math.floor(target.gold * 0.5);
      const diamondWon  = target.diamonds;
      me.gold     += goldWon;
      me.diamonds += diamondWon;
      me.kills    += 1;
      target.gold     = Math.floor(target.gold * 0.5);
      target.diamonds = 0;

      const killEntry = currentRoom.addKillFeed(me.name, target.name, 'pvp');

      // Notify the victim
      io.to(targetId).emit('youDied', {
        killerName: me.name,
        goldLost: goldWon, diamondsLost: diamondWon
      });
      // Notify the killer
      socket.emit('pvpKill', {
        victimName: target.name,
        goldWon, diamondWon,
      });
      // Tell room
      io.to(currentRoom.id).emit('playerKilled', {
        killerId: socket.id, killerName: me.name,
        victimId: targetId,  victimName: target.name,
        killFeed: currentRoom.killFeed,
      });
    } else {
      // Tell target they took damage
      io.to(targetId).emit('tookDamage', { dmg, attackerId: socket.id });
    }
  });

  // ── OPEN CHEST ───────────────────────────────────────────
  socket.on('openChest', ({ chestId }) => {
    if (!currentRoom) return;
    const chest = currentRoom.chests.find(c => c.id === chestId && !c.opened);
    if (!chest) return;

    chest.opened = true;
    chest.rarity = rollRarity();

    io.to(currentRoom.id).emit('chestOpened', {
      chestId,
      rarity: chest.rarity,
      openedBy: socket.id,
      openedByName: playerName,
    });
  });

  // ── EMOTE ─────────────────────────────────────────────────
  socket.on('emote', () => {
    if (!currentRoom) return;
    socket.to(currentRoom.id).emit('playerEmote', { id: socket.id });
  });

  // ── PLAYER DEATH (self-reported: e.g. storm) ─────────────
  socket.on('selfDied', () => {
    if (!currentRoom) return;
    const p = currentRoom.players[socket.id];
    if (p) p.isDead = true;
    socket.to(currentRoom.id).emit('remotePlayerDied', { id: socket.id });
  });

  // ── RESPAWN REQUEST ───────────────────────────────────────
  socket.on('respawn', () => {
    if (!currentRoom) return;
    const p = currentRoom.players[socket.id];
    if (!p) return;
    p.isDead   = false;
    p.hp       = p.maxHp;
    p.x = 0; p.y = 500; p.z = 15;
    p.phase    = 'skydive';
    socket.emit('respawnAck', { hp: p.hp });
    socket.to(currentRoom.id).emit('playerRespawned', { id: socket.id });
  });

  // ── DISCONNECT ────────────────────────────────────────────
  socket.on('disconnect', () => {
    console.log(`[-] Disconnected: ${socket.id} (${playerName})`);
    if (!currentRoom) return;
    delete currentRoom.players[socket.id];
    socket.to(currentRoom.id).emit('playerLeft', { id: socket.id });
    // Clean up empty room
    if (Object.keys(currentRoom.players).length === 0) {
      rooms.delete(currentRoom.id);
      console.log(`[Room] Removed empty room "${currentRoom.id}"`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────
//  SERVER TICK LOOP  –  NPC AI + world state broadcast
// ─────────────────────────────────────────────────────────────────
const TICK_MS = 1000 / TICK_RATE;

setInterval(() => {
  rooms.forEach((room, roomId) => {
    if (Object.keys(room.players).length === 0) return;

    room.tickCount++;

    // Run NPC AI
    room.tickNpcs(1, room.players);

    // Check wave completion
    if (room.tickWave()) {
      room.waveTimer = 300;
      io.to(roomId).emit('waveComplete', { wave: room.wave - 1 });
    }

    // Spawn next wave after timer
    if (room.waveTimer > 0) {
      room.waveTimer--;
      if (room.waveTimer === 0) {
        room._spawnNpcWave();
        io.to(roomId).emit('waveStart', { wave: room.wave, npcCount: room.npcs.length });
      }
    }

    // Broadcast world snapshot every tick
    // Player positions are relayed per-move event; NPC state needs broadcast
    if (room.tickCount % 1 === 0) {  // every tick
      io.to(roomId).emit('worldTick', room.snapshot());
    }

    // Broadcast all player states every 2 ticks (gold, hp, kills)
    if (room.tickCount % 2 === 0) {
      const playerStates = {};
      Object.values(room.players).forEach(p => {
        playerStates[p.id] = { hp: p.hp, gold: p.gold, diamonds: p.diamonds, kills: p.kills, isDead: p.isDead };
      });
      io.to(roomId).emit('playerStates', playerStates);
    }
  });
}, TICK_MS);

// ─────────────────────────────────────────────────────────────────
//  HTTP ROUTES  –  Room list API
// ─────────────────────────────────────────────────────────────────
app.get('/api/rooms', (req, res) => {
  const list = [];
  rooms.forEach((room, id) => {
    list.push({
      id, players: Object.keys(room.players).length,
      wave: room.wave, maxPlayers: MAX_PLAYERS_PER_ROOM,
    });
  });
  res.json({ rooms: list, total: rooms.size });
});

// ─────────────────────────────────────────────────────────────────
//  START
// ─────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n╔═══════════════════════════════════════╗`);
  console.log(`║  MYTHIC MAYHEM  –  Game Server        ║`);
  console.log(`║  http://localhost:${PORT}               ║`);
  console.log(`║  Tick rate: ${TICK_RATE}/s                     ║`);
  console.log(`║  Max ${MAX_PLAYERS_PER_ROOM} players/room                ║`);
  console.log(`╚═══════════════════════════════════════╝\n`);
});
