// שרת המשחק: מגיש את האתר (תיקיית public) ומנהל את כל מצב המשחק דרך WebSocket.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const ANSWER_MS = (Number(process.env.ANSWER_SEC) || 45) * 1000;
const VOTE_MS = (Number(process.env.VOTE_SEC) || 45) * 1000;
const PER_ROUND = 5;
const ROOM_TTL_MS = 10 * 60 * 60 * 1000; // חדר נמחק אחרי 10 שעות בלי פעילות

// ---------- הגשת קבצים ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    res.end('ok');
    return;
  }
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { p = '/'; }
  if (p === '/') p = '/index.html';
  const fp = path.normalize(path.join(PUB, p));
  if (!fp.startsWith(PUB + path.sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  fs.readFile(fp, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---------- חדרים ----------
const rooms = new Map();
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function cleanStrList(list, max, maxLen) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => typeof x === 'string' && x.trim())
    .slice(0, max)
    .map((x) => x.trim().slice(0, maxLen));
}

function createRoom(msg) {
  const questions = cleanStrList(msg.questions, 60, 300);
  const titles = cleanStrList(msg.titles, 20, 60);
  const room = {
    code: newCode(),
    hostKey: crypto.randomBytes(12).toString('hex'),
    questions: questions.length ? questions : ['מה {name} הכי אוהב לאכול?'],
    titles: titles.length ? titles : ['החבר הכי טוב'],
    groomName: String(msg.groomName || 'החתן').trim().slice(0, 30) || 'החתן',
    phase: 'lobby', // lobby | answer | vote | reveal | board | end
    q: -1,
    players: new Map(), // pid -> {name, groom, score, sockets:Set}
    answers: new Map(), // pid -> text
    ballot: [], // [{pid, text}] מעורבב
    votes: new Map(), // pid -> [first, second|null]
    gained: new Map(), // pid -> points in this question
    groomPick: null,
    deadline: 0,
    timer: null,
    hosts: new Set(),
    touched: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

const total = (r) => r.questions.length;
const roundOf = (q) => Math.floor(q / PER_ROUND) + 1;
const rounds = (r) => Math.ceil(total(r) / PER_ROUND);
const isLastRound = (r, q) => roundOf(q) === rounds(r);
const qText = (r) => (r.q >= 0 ? r.questions[r.q].split('{name}').join(r.groomName) : '');
const online = (p) => p.sockets.size > 0;
const friends = (r) => [...r.players.entries()].filter(([, p]) => !p.groom);

function titleFor(r, rankIdx, n) {
  const T = r.titles;
  if (T.length === 1 || rankIdx === 0) return T[0];
  if (rankIdx === n - 1) return T[T.length - 1];
  const mid = T.slice(1, -1);
  if (!mid.length) return T[T.length - 1];
  const k = Math.round(((rankIdx - 1) * (mid.length - 1)) / Math.max(1, n - 3));
  return mid[Math.min(mid.length - 1, Math.max(0, k))];
}

function ranking(r) {
  const arr = friends(r)
    .map(([pid, p]) => ({ pid, name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
  let rankIdx = 0;
  arr.forEach((x, i) => {
    if (i > 0 && x.score < arr[i - 1].score) rankIdx = i;
    x.rank = rankIdx + 1;
    x.title = titleFor(r, rankIdx, arr.length);
  });
  return arr;
}

// מי יכול להצביע על תשובות (יש לפחות תשובה אחת שאינה שלו)
function eligible(r, pid) {
  return r.ballot.map((b, i) => (b.pid === pid ? -1 : i)).filter((i) => i >= 0);
}

// ---------- מעברי שלבים ----------
function setTimer(r, ms, fn) {
  clearTimeout(r.timer);
  r.deadline = Date.now() + ms;
  r.timer = setTimeout(fn, ms);
}

function startQuestion(r, q) {
  r.q = q;
  r.phase = 'answer';
  r.answers = new Map();
  r.votes = new Map();
  r.ballot = [];
  r.gained = new Map();
  r.groomPick = null;
  setTimer(r, ANSWER_MS, () => startVote(r));
  broadcast(r);
}

function startVote(r) {
  if (r.phase !== 'answer') return;
  clearTimeout(r.timer);
  const entries = [...r.answers.entries()].map(([pid, text]) => ({ pid, text }));
  for (let i = entries.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
  r.ballot = entries;
  if (entries.length < 2) {
    // אין על מה להצביע – ישר לחשיפה
    doReveal(r);
    return;
  }
  r.phase = 'vote';
  setTimer(r, VOTE_MS, () => doReveal(r));
  broadcast(r);
}

function doReveal(r) {
  if (r.phase !== 'vote' && r.phase !== 'answer') return;
  clearTimeout(r.timer);
  const mult = isLastRound(r, r.q) ? 2 : 1;
  r.gained = new Map();
  for (const [voter, [first, second]] of r.votes) {
    const p = r.players.get(voter);
    const w = (p && p.groom ? 2 : 1) * mult;
    const add = (idx, pts) => {
      const b = r.ballot[idx];
      if (!b) return;
      r.gained.set(b.pid, (r.gained.get(b.pid) || 0) + pts);
    };
    add(first, 1 * w);
    if (second !== null && second !== undefined) add(second, 0.5 * w);
    if (p && p.groom) r.groomPick = first;
  }
  for (const [pid, pts] of r.gained) {
    const p = r.players.get(pid);
    if (p) p.score += pts;
  }
  r.phase = 'reveal';
  r.deadline = 0;
  broadcast(r);
}

function next(r) {
  if (r.phase === 'reveal') {
    if (r.q + 1 >= total(r)) {
      r.phase = 'end';
    } else if ((r.q + 1) % PER_ROUND === 0) {
      r.phase = 'board';
    } else {
      startQuestion(r, r.q + 1);
      return;
    }
    broadcast(r);
  } else if (r.phase === 'board') {
    startQuestion(r, r.q + 1);
  }
}

function checkAdvance(r) {
  if (r.phase === 'answer') {
    const need = friends(r).filter(([, p]) => online(p));
    if (need.length && need.every(([pid]) => r.answers.has(pid))) startVote(r);
  } else if (r.phase === 'vote') {
    const need = [...r.players.entries()].filter(([pid, p]) => online(p) && eligible(r, pid).length);
    if (need.length && need.every(([pid]) => r.votes.has(pid))) doReveal(r);
  }
}

// ---------- מה כל אחד רואה ----------
function common(r) {
  const v = {
    code: r.code,
    phase: r.phase,
    groomName: r.groomName,
    total: total(r),
    rounds: rounds(r),
  };
  if (r.q >= 0 && ['answer', 'vote', 'reveal'].includes(r.phase)) {
    v.q = r.q;
    v.qn = r.q + 1;
    v.qText = qText(r);
    v.round = roundOf(r.q);
    v.double = isLastRound(r, r.q);
  }
  if (r.phase === 'answer' || r.phase === 'vote') v.remaining = Math.max(0, r.deadline - Date.now());
  if (r.phase === 'board') {
    v.round = roundOf(r.q);
    v.nextIsLast = isLastRound(r, r.q + 1);
  }
  return v;
}

function hostView(r) {
  const v = common(r);
  v.players = [...r.players.entries()].map(([pid, p]) => ({
    pid,
    name: p.name,
    groom: p.groom,
    score: p.score,
    online: online(p),
    answered: r.answers.has(pid),
    voted: r.votes.has(pid),
  }));
  v.canStart = friends(r).length >= 2;
  if (r.phase === 'vote') v.ballot = r.ballot.map((b, i) => ({ i, text: b.text }));
  if (r.phase === 'reveal') {
    v.ballot = r.ballot
      .map((b, i) => ({
        i,
        text: b.text,
        author: r.players.get(b.pid)?.name || '?',
        pts: r.gained.get(b.pid) || 0,
        groomPick: r.groomPick === i,
      }))
      .sort((a, b) => b.pts - a.pts);
  }
  if (r.phase === 'board' || r.phase === 'end' || r.phase === 'reveal') v.ranking = ranking(r);
  return v;
}

function playerView(r, pid) {
  const p = r.players.get(pid);
  const v = common(r);
  v.me = { name: p.name, groom: p.groom, score: p.score };
  if (r.phase === 'answer') v.myAnswer = r.answers.get(pid) || null;
  if (r.phase === 'vote') {
    v.ballot = r.ballot.map((b, i) => ({ i, text: b.text, mine: b.pid === pid }));
    v.myVote = r.votes.get(pid) || null;
  }
  if (r.phase === 'reveal') v.gained = r.gained.get(pid) || 0;
  if (r.phase === 'board' || r.phase === 'end' || r.phase === 'reveal') {
    const rk = ranking(r);
    const me = rk.find((x) => x.pid === pid);
    v.count = rk.length;
    if (me) {
      v.rank = me.rank;
      v.title = me.title;
    }
  }
  return v;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(r) {
  r.touched = Date.now();
  const hv = hostView(r);
  for (const ws of r.hosts) send(ws, { t: 'hv', v: hv });
  for (const [pid, p] of r.players) {
    if (!p.sockets.size) continue;
    const pv = playerView(r, pid);
    for (const ws of p.sockets) send(ws, { t: 'pv', v: pv });
  }
}

// ---------- הודעות ----------
function detach(ws) {
  const r = ws.room;
  if (!r) return;
  if (ws.role === 'host') r.hosts.delete(ws);
  if (ws.role === 'player') r.players.get(ws.pid)?.sockets.delete(ws);
  ws.room = null;
}

function handle(ws, msg) {
  const t = msg && msg.t;
  if (t === 'ping') return;

  if (t === 'create') {
    detach(ws);
    const r = createRoom(msg);
    ws.room = r;
    ws.role = 'host';
    r.hosts.add(ws);
    send(ws, { t: 'created', code: r.code, hostKey: r.hostKey });
    broadcast(r);
    return;
  }

  if (t === 'host') {
    const r = rooms.get(String(msg.code || '').toUpperCase());
    if (!r || r.hostKey !== msg.hostKey) {
      send(ws, { t: 'err', code: 'noroom', text: 'המשחק לא נמצא' });
      return;
    }
    detach(ws);
    ws.room = r;
    ws.role = 'host';
    r.hosts.add(ws);
    broadcast(r);
    return;
  }

  if (t === 'join') {
    const r = rooms.get(String(msg.code || '').toUpperCase());
    if (!r) {
      send(ws, { t: 'err', code: 'noroom', text: 'לא מצאתי משחק עם הקוד הזה' });
      return;
    }
    const name = String(msg.name || '').trim().slice(0, 20);
    if (!name) {
      send(ws, { t: 'err', code: 'name', text: 'צריך שם' });
      return;
    }
    let pid = String(msg.pid || '').slice(0, 40) || crypto.randomUUID();
    let p = r.players.get(pid);
    if (!p) {
      const same = [...r.players.entries()].find(([, x]) => x.name === name);
      if (same) {
        if (online(same[1])) {
          send(ws, { t: 'err', code: 'name', text: 'השם הזה כבר תפוס – תוסיף אות או אימוג׳י' });
          return;
        }
        [pid, p] = same; // התחברות מחדש עם אותו שם
      }
    }
    if (!p) {
      if (msg.groom && [...r.players.values()].some((x) => x.groom)) {
        send(ws, { t: 'err', code: 'groom', text: 'כבר יש חתן במשחק 🙂' });
        return;
      }
      if (r.players.size >= 20) {
        send(ws, { t: 'err', code: 'full', text: 'המשחק מלא' });
        return;
      }
      p = { name, groom: !!msg.groom, score: 0, sockets: new Set() };
      r.players.set(pid, p);
    }
    detach(ws);
    ws.room = r;
    ws.role = 'player';
    ws.pid = pid;
    p.sockets.add(ws);
    send(ws, { t: 'welcome', pid, name: p.name, groom: p.groom });
    broadcast(r);
    return;
  }

  const r = ws.room;
  if (!r) return;

  if (ws.role === 'player') {
    const p = r.players.get(ws.pid);
    if (!p) return;
    if (t === 'answer' && r.phase === 'answer' && !p.groom) {
      const text = String(msg.text || '').trim().slice(0, 140);
      if (!text) return;
      r.answers.set(ws.pid, text);
      broadcast(r);
      checkAdvance(r);
    } else if (t === 'vote' && r.phase === 'vote') {
      const ok = eligible(r, ws.pid);
      const first = Number(msg.first);
      const second = msg.second === null || msg.second === undefined ? null : Number(msg.second);
      if (!ok.includes(first)) return;
      if (second !== null && (!ok.includes(second) || second === first)) return;
      if (second === null && ok.length >= 2) return;
      r.votes.set(ws.pid, [first, second]);
      broadcast(r);
      checkAdvance(r);
    }
    return;
  }

  if (ws.role === 'host' && t === 'action') {
    const a = msg.a;
    if (a === 'start' && r.phase === 'lobby' && friends(r).length >= 2) startQuestion(r, 0);
    else if (a === 'skip' && r.phase === 'answer') startVote(r);
    else if (a === 'skip' && r.phase === 'vote') doReveal(r);
    else if (a === 'next') next(r);
    else if (a === 'groomName' && r.phase === 'lobby') {
      r.groomName = String(msg.value || '').trim().slice(0, 30) || 'החתן';
      broadcast(r);
    } else if (a === 'kick' && r.phase === 'lobby') {
      const p = r.players.get(String(msg.pid));
      if (p && !online(p)) {
        r.players.delete(String(msg.pid));
        broadcast(r);
      }
    }
  }
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    try { handle(ws, msg); } catch (e) { console.error(e); }
  });
  ws.on('close', () => {
    const r = ws.room;
    detach(ws);
    if (r) {
      broadcast(r);
      checkAdvance(r);
    }
  });
});

// זיהוי טלפונים שנעלמו + ניקוי חדרים ישנים
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (now - r.touched > ROOM_TTL_MS) {
      clearTimeout(r.timer);
      rooms.delete(code);
    }
  }
}, 15000);

server.listen(PORT, () => console.log(`🎉 המשחק רץ על http://localhost:${PORT}`));
