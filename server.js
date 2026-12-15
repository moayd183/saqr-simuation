'use strict';
// Saqr simulator: serves the game page and relays online rooms (the room's host runs the match).
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib');
const {WebSocketServer} = require('ws');

const PORT = process.env.PORT || 3000;
const html = fs.readFileSync(path.join(__dirname, 'index.html'));
const gz = zlib.gzipSync(html, {level: 9});

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  if (url === '/healthz') { res.writeHead(200, {'Content-Type': 'text/plain'}); res.end('ok'); return; }
  if (url !== '/' && url !== '/index.html') { res.writeHead(404, {'Content-Type': 'text/plain'}); res.end('not found'); return; }
  const h = {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'};
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { h['Content-Encoding'] = 'gzip'; res.writeHead(200, h); res.end(gz); }
  else { res.writeHead(200, h); res.end(html); }
});

const MODELS = new Set(['E', 'A', 'B', 'C']);
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms = new Map();   // code -> room
let nextId = 1;

const send = (ws, m) => { try { if (ws.readyState === 1) ws.send(typeof m === 'string' ? m : JSON.stringify(m)); } catch (e) {} };
const cleanName = n => String(n || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 14) || 'لاعب';
const cleanModel = m => (MODELS.has(m) ? m : 'E');
function newCode() { for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += CODE_CH[Math.random() * CODE_CH.length | 0]; if (!rooms.has(c)) return c; } }

function lobby(room) {
  return {t: 'lobby', code: room.code, size: room.size, host: room.host, playing: room.playing,
    slots: room.slots.map(id => { const p = id && room.players.get(id); return p ? {id: p.id, name: p.name, model: p.model} : null; })};
}
function broadcast(room, m, except) { const s = typeof m === 'string' ? m : JSON.stringify(m); for (const p of room.players.values()) if (p.ws !== except) send(p.ws, s); }
function pushLobby(room) { broadcast(room, lobby(room)); }

function leave(ws) {
  const me = ws.me; if (!me || !me.room) return;
  const room = me.room; me.room = null;
  room.players.delete(me.id);
  const i = room.slots.indexOf(me.id); if (i >= 0) room.slots[i] = null;
  if (room.host === me.id || room.players.size === 0) {   // the host runs the match: without it the room ends
    broadcast(room, {t: 'closed'}); for (const p of room.players.values()) p.room = null;
    rooms.delete(room.code); return;
  }
  if (room.playing) { const h = room.players.get(room.host); if (h) send(h.ws, {t: 'left', id: me.id}); }
  pushLobby(room);
}

const wss = new WebSocketServer({server, path: '/ws', maxPayload: 64 * 1024});
wss.on('connection', ws => {
  ws.me = {id: 'p' + nextId++, ws, name: 'لاعب', model: 'E', room: null};
  ws.alive = true; ws.on('pong', () => { ws.alive = true; });
  ws.on('message', data => {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    const me = ws.me, room = me.room;
    switch (m.t) {
      case 'create': {
        leave(ws);
        const size = m.size === 4 ? 4 : 2, code = newCode();
        me.name = cleanName(m.name); me.model = cleanModel(m.model);
        const r = {code, size, host: me.id, playing: false, players: new Map([[me.id, me]]), slots: Array(size).fill(null)};
        r.slots[0] = me.id; me.room = r; rooms.set(code, r);
        send(ws, {t: 'joined', code, id: me.id}); pushLobby(r); break;
      }
      case 'join': {
        const r = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!r) { send(ws, {t: 'err', e: 'noRoom'}); break; }
        if (r === room) { send(ws, lobby(r)); break; }
        if (r.playing) { send(ws, {t: 'err', e: 'busy'}); break; }
        // fill the team with fewer players first
        const free = r.slots.map((id, i) => (id ? -1 : i)).filter(i => i >= 0);
        if (!free.length) { send(ws, {t: 'err', e: 'full'}); break; }
        leave(ws);
        const cnt = t => r.slots.filter((id, i) => id && i % 2 === t).length;
        const want = cnt(0) <= cnt(1) ? 0 : 1, slot = free.find(i => i % 2 === want) ?? free[0];
        me.name = cleanName(m.name); me.model = cleanModel(m.model);
        r.players.set(me.id, me); r.slots[slot] = me.id; me.room = r;
        send(ws, {t: 'joined', code: r.code, id: me.id}); pushLobby(r); break;
      }
      case 'slot': {
        if (!room || room.playing) break; const i = m.slot | 0;
        if (i < 0 || i >= room.size || room.slots[i]) break;
        room.slots[room.slots.indexOf(me.id)] = null; room.slots[i] = me.id; pushLobby(room); break;
      }
      case 'model': if (room && !room.playing) { me.model = cleanModel(m.model); pushLobby(room); } break;
      case 'name': if (room && !room.playing) { me.name = cleanName(m.name); pushLobby(room); } break;
      case 'start': {
        if (!room || room.host !== me.id || room.playing) break;
        const time = [60, 120, 300].includes(m.time) ? m.time : 120, lvl = [0, 1, 2].includes(m.lvl) ? m.lvl : 1, ai = cleanModel(m.ai === 'E' ? 'B' : m.ai);
        room.playing = true;
        const cfg = {host: room.host, time, lvl, slots: room.slots.map((id, i) => { const p = id && room.players.get(id);
          return {team: i % 2 ? 'red' : 'blue', id: p ? p.id : null, name: p ? p.name : '', model: p ? p.model : ai}; })};
        broadcast(room, {t: 'start', cfg}); pushLobby(room); break;
      }
      case 'end': if (room && room.host === me.id) { room.playing = false; pushLobby(room); } break;
      case 's': if (room && room.host === me.id) broadcast(room, data.toString(), ws); break;          // match state: host -> players
      case 'in': if (room && room.playing) { const h = room.players.get(room.host); if (h && h !== me) send(h.ws, {t: 'in', id: me.id, c: m.c, k: m.k ? 1 : 0}); } break;   // input: player -> host
      case 'leave': leave(ws); break;
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => {});
});
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} } }, 25000);

server.listen(PORT, () => console.log('Saqr simulator on port ' + PORT));
