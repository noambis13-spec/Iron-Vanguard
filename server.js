'use strict';
/* Iron Vanguard - lobby and relay server.
   The room creator's browser runs the battle simulation (host).
   This server only manages rooms, teams, ready state and relays messages. */
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, maxHttpBufferSize: 1e6, pingInterval: 10000, pingTimeout: 20000 });

app.disable('x-powered-by');
app.get('/health', (req, res) => res.json({ ok: true, rooms: rooms.size }));
/* find index.html wherever it was uploaded (same folder, public/, src/, parent folder or working directory) */
const fs = require('fs');
const CANDIDATES = [
  __dirname, path.join(__dirname, 'public'), path.join(__dirname, 'src'), path.join(__dirname, 'client'), path.join(__dirname, 'dist'),
  path.join(__dirname, '..'), path.join(__dirname, '..', 'public'), process.cwd(), path.join(process.cwd(), 'public'), path.join(process.cwd(), 'src')
].map(d => path.join(d, 'index.html'));
function findIndex() { for (const f of CANDIDATES) { try { if (fs.statSync(f).isFile()) return f; } catch (e) { /* next */ } } return null; }
function sendIndex(req, res) {
  const f = findIndex();
  if (f) return res.sendFile(f);
  res.status(500).type('text/plain').send('index.html was not found next to server.js. Upload index.html to the same folder as server.js in the repository.');
}
app.get('/', sendIndex);
app.get('/index.html', sendIndex);

const rooms = new Map();      // code -> room
const socketRoom = new Map(); // socket id -> code
const MAX = { 1: 2, 2: 10, 3: 20 };

function makeCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(Math.floor(100000 + Math.random() * 900000));
    if (!rooms.has(c)) return c;
  }
  return null;
}
function cleanName(n) {
  return String(n || '').replace(/[<>&"'`]/g, '').trim().slice(0, 14);
}
function publicState(r) {
  return {
    code: r.code, mode: r.mode, host: r.host, started: r.started,
    players: r.players.map(p => ({ id: p.id, name: p.name, team: p.team, ready: p.ready }))
  };
}
function broadcast(r) { io.to(r.code).emit('lobby:state', publicState(r)); }
function teamCount(r, t) { return r.players.filter(p => p.team === t).length; }

function dropFromRoom(socket, reason) {
  const code = socketRoom.get(socket.id);
  if (!code) return;
  socketRoom.delete(socket.id);
  const r = rooms.get(code);
  socket.leave(code);
  if (!r) return;
  const i = r.players.findIndex(p => p.id === socket.id);
  if (i < 0) return;
  if (socket.id === r.host) {
    // the host runs the simulation, so the room ends with him
    io.to(code).emit('lobby:closed', { reason: reason || 'host' });
    for (const p of r.players) {
      socketRoom.delete(p.id);
      const s = io.sockets.sockets.get(p.id);
      if (s) s.leave(code);
    }
    rooms.delete(code);
    return;
  }
  r.players.splice(i, 1);
  if (r.started) io.to(r.host).emit('g:left', { id: socket.id });
  else broadcast(r);
  if (r.players.length === 0) rooms.delete(code);
}

io.on('connection', socket => {
  socket.on('lobby:create', (data, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const name = cleanName(data && data.name);
    const mode = Number(data && data.mode);
    if (!name) return ack({ ok: false, err: 'name' });
    if (!MAX[mode]) return ack({ ok: false, err: 'conn' });
    dropFromRoom(socket);
    const code = makeCode();
    if (!code) return ack({ ok: false, err: 'full' });
    const r = { code, mode, host: socket.id, started: false, players: [{ id: socket.id, name, team: 0, ready: false }] };
    rooms.set(code, r);
    socketRoom.set(socket.id, code);
    socket.join(code);
    ack({ ok: true, code });
    broadcast(r);
  });

  socket.on('lobby:join', (data, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const name = cleanName(data && data.name);
    const code = String((data && data.code) || '').replace(/\D/g, '');
    if (!name) return ack({ ok: false, err: 'name' });
    if (code.length !== 6) return ack({ ok: false, err: 'code' });
    const r = rooms.get(code);
    if (!r) return ack({ ok: false, err: 'notfound' });
    if (r.started) return ack({ ok: false, err: 'started' });
    if (r.players.length >= MAX[r.mode]) return ack({ ok: false, err: 'full' });
    dropFromRoom(socket);
    let team = 0;
    if (r.mode === 1) team = 1;                       // PVP: the guest commands Red
    else if (r.mode === 3) team = teamCount(r, 1) < teamCount(r, 0) ? 1 : 0;
    if (teamCount(r, team) >= 10) team = 1 - team;
    r.players.push({ id: socket.id, name, team, ready: false });
    socketRoom.set(socket.id, code);
    socket.join(code);
    ack({ ok: true, code });
    broadcast(r);
  });

  socket.on('lobby:ready', data => {
    const r = rooms.get(socketRoom.get(socket.id));
    if (!r || r.started) return;
    const p = r.players.find(x => x.id === socket.id);
    if (!p) return;
    p.ready = !!(data && data.ready);
    broadcast(r);
  });

  socket.on('lobby:team', data => {
    const r = rooms.get(socketRoom.get(socket.id));
    if (!r || r.started || r.host !== socket.id || r.mode !== 3) return;
    const p = r.players.find(x => x.id === (data && data.id));
    const team = Number(data && data.team) === 1 ? 1 : 0;
    if (!p || p.team === team) return;
    if (teamCount(r, team) >= 10) return;
    p.team = team;
    p.ready = false;        // a moved player has to confirm again
    broadcast(r);
  });

  socket.on('lobby:start', ack => {
    ack = typeof ack === 'function' ? ack : () => {};
    const r = rooms.get(socketRoom.get(socket.id));
    if (!r || r.started || r.host !== socket.id) return ack({ ok: false, err: 'lb.conn' });
    if (r.players.length < 2) return ack({ ok: false, err: 'lb.need2' });
    if (!r.players.every(p => p.ready)) return ack({ ok: false, err: 'lb.needAll' });
    if (r.mode === 1 && !(teamCount(r, 0) === 1 && teamCount(r, 1) === 1)) return ack({ ok: false, err: 'lb.pvpNeed' });
    if (r.mode === 2) r.players.forEach(p => { p.team = 0; });
    r.started = true;
    // the host is listed first so that he commands his team (slot 0)
    const ordered = [r.players.find(p => p.id === r.host)].concat(r.players.filter(p => p.id !== r.host));
    const slots = [0, 0];
    const list = ordered.map(p => ({ peer: p.id, name: p.name, team: p.team, slot: slots[p.team]++ }));
    io.to(r.code).emit('game:start', { mode: r.mode, players: list });
    ack({ ok: true });
  });

  socket.on('lobby:leave', () => dropFromRoom(socket));

  // in-game relay: inputs and actions go to the host, snapshots go to everybody else
  socket.on('g:in', d => {
    const r = rooms.get(socketRoom.get(socket.id));
    if (!r || !r.started || socket.id === r.host) return;
    io.to(r.host).volatile.emit('g:in', { from: socket.id, d });
  });
  socket.on('g:act', a => {
    const r = rooms.get(socketRoom.get(socket.id));
    if (!r || !r.started || socket.id === r.host) return;
    io.to(r.host).emit('g:act', { from: socket.id, a });
  });
  socket.on('g:snap', d => {
    const r = rooms.get(socketRoom.get(socket.id));
    if (!r || !r.started || socket.id !== r.host) return;
    socket.volatile.to(r.code).emit('g:snap', d);
  });

  socket.on('disconnect', () => dropFromRoom(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Iron Vanguard server listening on ' + PORT));
