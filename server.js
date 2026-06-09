const express    = require('express');
const { createServer } = require('http');
const { Server }  = require('socket.io');
const path        = require('path');

const app        = express();
const httpServer = createServer(app);
const io         = new Server(httpServer, { pingTimeout: 10000 });

app.use(express.static(path.join(__dirname, 'public')));

// ── Shared physics constants (mirror client) ──────────────────────────────────
const PITCH_X = 40, PITCH_Y = 40, PITCH_W = 820, PITCH_H = 480;
const GOAL_W  = 14,  GOAL_H  = 110;
const GOAL_Y  = PITCH_Y + (PITCH_H - GOAL_H) / 2;
const PLAYER_R = 14, PLAYER_SPEED = 3.2;
const BALL_R   = 9,  BALL_FRICTION = 0.985, BALL_SPEED_CAP = 11;
const TICK_MS  = Math.round(1000 / 60);   // ~16 ms
const CELEBRATION_MS = 2500;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// ── Room management ───────────────────────────────────────────────────────────
const rooms = new Map();

function makeCode() {
  const C = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 4 }, () => C[Math.random() * C.length | 0]).join(''); }
  while (rooms.has(code));
  return code;
}

function freshState() {
  return {
    players: [
      { x: PITCH_X + PITCH_W * 0.25, y: PITCH_Y + PITCH_H / 2, vx: 0, vy: 0, keys: {} },
      { x: PITCH_X + PITCH_W * 0.75, y: PITCH_Y + PITCH_H / 2, vx: 0, vy: 0, keys: {} },
    ],
    ball:       { x: PITCH_X + PITCH_W / 2, y: PITCH_Y + PITCH_H / 2, vx: 0, vy: 0 },
    score:      [0, 0],
    timeLeft:   180,
    timerAccum: 0,
    suddenDeath: false,
    phase:      'playing',       // playing | goalCelebration | ended
    celebTimer: 0,
  };
}

function kickoff(gs) {
  gs.players[0].x = PITCH_X + PITCH_W * 0.25;  gs.players[0].y = PITCH_Y + PITCH_H / 2;
  gs.players[0].vx = 0; gs.players[0].vy = 0;
  gs.players[1].x = PITCH_X + PITCH_W * 0.75;  gs.players[1].y = PITCH_Y + PITCH_H / 2;
  gs.players[1].vx = 0; gs.players[1].vy = 0;
  gs.ball.x  = PITCH_X + PITCH_W / 2;  gs.ball.y  = PITCH_Y + PITCH_H / 2;
  gs.ball.vx = 0; gs.ball.vy = 0;
}

// ── Authoritative physics (one fixed step per tick) ──────────────────────────
function physicsStep(gs) {
  // Players
  gs.players.forEach(p => {
    let ax = 0, ay = 0;
    if (p.keys.up)    ay -= 1;
    if (p.keys.down)  ay += 1;
    if (p.keys.left)  ax -= 1;
    if (p.keys.right) ax += 1;
    if (ax || ay) { const l = Math.sqrt(ax*ax+ay*ay); ax /= l; ay /= l; }
    p.vx = ax * PLAYER_SPEED;  p.vy = ay * PLAYER_SPEED;
    p.x  = clamp(p.x + p.vx, PITCH_X + PLAYER_R, PITCH_X + PITCH_W - PLAYER_R);
    p.y  = clamp(p.y + p.vy, PITCH_Y + PLAYER_R, PITCH_Y + PITCH_H - PLAYER_R);
  });

  // Player-player separation
  const [p0, p1] = gs.players;
  const pdx = p1.x-p0.x, pdy = p1.y-p0.y, pd = Math.sqrt(pdx*pdx+pdy*pdy);
  if (pd < PLAYER_R*2 && pd > 0) {
    const nx = pdx/pd, ny = pdy/pd, ov = (PLAYER_R*2-pd)/2;
    p0.x -= nx*ov; p0.y -= ny*ov;
    p1.x += nx*ov; p1.y += ny*ov;
  }

  // Ball
  const b = gs.ball;
  b.vx *= BALL_FRICTION; b.vy *= BALL_FRICTION;
  const spd = Math.sqrt(b.vx*b.vx+b.vy*b.vy);
  if (spd > BALL_SPEED_CAP) { b.vx = b.vx/spd*BALL_SPEED_CAP; b.vy = b.vy/spd*BALL_SPEED_CAP; }
  b.x += b.vx; b.y += b.vy;

  if (b.y - BALL_R < PITCH_Y)           { b.y = PITCH_Y + BALL_R;             b.vy *= -0.7; }
  if (b.y + BALL_R > PITCH_Y + PITCH_H) { b.y = PITCH_Y + PITCH_H - BALL_R;   b.vy *= -0.7; }
  if (b.x - BALL_R < PITCH_X) {
    if (b.y >= GOAL_Y && b.y <= GOAL_Y + GOAL_H) {
      if (b.x + BALL_R < PITCH_X - GOAL_W) { b.x = PITCH_X - GOAL_W + BALL_R; b.vx *= -0.5; }
    } else { b.x = PITCH_X + BALL_R; b.vx *= -0.7; }
  }
  if (b.x + BALL_R > PITCH_X + PITCH_W) {
    if (b.y >= GOAL_Y && b.y <= GOAL_Y + GOAL_H) {
      if (b.x - BALL_R > PITCH_X + PITCH_W + GOAL_W) { b.x = PITCH_X + PITCH_W + GOAL_W - BALL_R; b.vx *= -0.5; }
    } else { b.x = PITCH_X + PITCH_W - BALL_R; b.vx *= -0.7; }
  }

  // Player–ball collisions
  gs.players.forEach(p => {
    const dx = b.x-p.x, dy = b.y-p.y, dist = Math.sqrt(dx*dx+dy*dy);
    const min = PLAYER_R + BALL_R;
    if (dist < min && dist > 0) {
      const nx = dx/dist, ny = dy/dist;
      const rv = (b.vx-p.vx)*nx + (b.vy-p.vy)*ny;
      b.vx -= 2*rv*nx; b.vy -= 2*rv*ny;
      b.vx += p.vx*1.2; b.vy += p.vy*1.2;
      b.x = p.x + nx*(min+1); b.y = p.y + ny*(min+1);
    }
  });
}

function goalCheck(gs) {
  const b = gs.ball;
  if (b.x - BALL_R < PITCH_X - GOAL_W/2 && b.y > GOAL_Y && b.y < GOAL_Y+GOAL_H) return 1; // P2 scores
  if (b.x + BALL_R > PITCH_X+PITCH_W+GOAL_W/2 && b.y > GOAL_Y && b.y < GOAL_Y+GOAL_H) return 0; // P1 scores
  return -1;
}

// ── Room game loop ─────────────────────────────────────────────────────────────
function startLoop(room) {
  const gs = room.gs;
  let last = Date.now();

  room.loop = setInterval(() => {
    const now = Date.now();
    const dt  = now - last;
    last = now;

    if (gs.phase === 'playing') {
      physicsStep(gs);

      // Countdown timer
      gs.timerAccum += dt;
      while (gs.timerAccum >= 1000) {
        gs.timerAccum -= 1000;
        if (!gs.suddenDeath) {
          gs.timeLeft = Math.max(0, gs.timeLeft - 1);
          if (gs.timeLeft === 0) {
            if (gs.score[0] === gs.score[1]) {
              gs.suddenDeath = true;
              io.to(room.code).emit('suddenDeath');
            } else {
              gs.phase = 'ended';
              io.to(room.code).emit('gameEnd', { score: gs.score });
              stopLoop(room);
              return;
            }
          }
        }
      }

      // Goal check
      const scorer = goalCheck(gs);
      if (scorer >= 0) {
        gs.score[scorer]++;
        gs.phase = 'goalCelebration';
        gs.celebTimer = CELEBRATION_MS;
        io.to(room.code).emit('goal', { scorer, score: gs.score.slice() });
        kickoff(gs);
        if (gs.suddenDeath) {
          gs.phase = 'ended';
          io.to(room.code).emit('gameEnd', { score: gs.score });
          stopLoop(room);
          return;
        }
      }

    } else if (gs.phase === 'goalCelebration') {
      gs.celebTimer -= dt;
      if (gs.celebTimer <= 0) gs.phase = 'playing';
    }

    // Broadcast state to room (thin payload)
    io.to(room.code).emit('tick', {
      p0: { x: gs.players[0].x, y: gs.players[0].y },
      p1: { x: gs.players[1].x, y: gs.players[1].y },
      bx: gs.ball.x, by: gs.ball.y, bvx: gs.ball.vx, bvy: gs.ball.vy,
      tl: gs.timeLeft,
      sd: gs.suddenDeath,
      ph: gs.phase,
    });
  }, TICK_MS);
}

function stopLoop(room) {
  if (room.loop) { clearInterval(room.loop); room.loop = null; }
}

// ── Socket.io ─────────────────────────────────────────────────────────────────
io.on('connection', socket => {
  console.log(`+ ${socket.id}`);

  socket.on('createRoom', () => {
    if (socket.data.room) return; // already in a room
    const code = makeCode();
    const room = { code, sockets: [socket, null], gs: freshState(), loop: null };
    rooms.set(code, room);
    socket.join(code);
    socket.data.room  = code;
    socket.data.index = 0;
    socket.emit('roomCreated', { code });
    console.log(`Room ${code} created`);
  });

  socket.on('joinRoom', raw => {
    const code = String(raw).toUpperCase().trim();
    const room = rooms.get(code);
    if (!room)             return socket.emit('joinError', 'Room not found.');
    if (room.sockets[1])   return socket.emit('joinError', 'Room is full.');
    if (room.sockets[0] === socket) return socket.emit('joinError', 'Already in this room.');

    room.sockets[1] = socket;
    socket.join(code);
    socket.data.room  = code;
    socket.data.index = 1;

    // Tell each client their player index
    room.sockets[0].emit('gameStart', { playerIndex: 0 });
    socket.emit('gameStart', { playerIndex: 1 });

    startLoop(room);
    console.log(`Room ${code} started`);
  });

  socket.on('keyState', keys => {
    const room = rooms.get(socket.data.room);
    if (!room) return;
    const idx = socket.data.index;
    if (idx === undefined) return;
    room.gs.players[idx].keys = {
      up:    !!keys.up,
      down:  !!keys.down,
      left:  !!keys.left,
      right: !!keys.right,
    };
  });

  socket.on('disconnect', () => {
    console.log(`- ${socket.id}`);
    const code = socket.data.room;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    stopLoop(room);
    rooms.delete(code);

    const otherIdx = socket.data.index === 0 ? 1 : 0;
    const other    = room.sockets[otherIdx];
    if (other?.connected) {
      other.emit('opponentDisconnected');
      other.data.room  = undefined;
      other.data.index = undefined;
      other.leave(code);
    }
    console.log(`Room ${code} closed`);
  });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => console.log(`Pixel Football → http://localhost:${PORT}`));
