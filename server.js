// שרת המשחק: מגיש את האתר (תיקיית public) ומנהל את כל מצב המשחק דרך WebSocket + העלאת תמונות.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const ANSWER_MS = (Number(process.env.ANSWER_SEC) || 45) * 1000;
const VOTE_MS = (Number(process.env.VOTE_SEC) || 45) * 1000;
const PHOTO_VOTE_MS = (Number(process.env.PHOTO_VOTE_SEC) || 60) * 1000;
const PER_ROUND = 5;
const ROOM_TTL_MS = 10 * 60 * 60 * 1000; // חדר נמחק אחרי 10 שעות בלי פעילות
const MAX_PHOTOS_PER_PLAYER = 10;
const MAX_PHOTO_BYTES = 450 * 1024; // ~450KB לתמונה דחוסה
const MAX_BODY_BYTES = 700 * 1024;

// ---------- הגשת קבצים + API תמונות ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('bad_json'), { status: 400 }));
      }
    });
    req.on('error', () => reject(Object.assign(new Error('read_err'), { status: 400 })));
  });
}

function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  const mime = m[1] === 'image/jpg' ? 'image/jpeg' : m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > MAX_PHOTO_BYTES) return null;
  return { mime, buf };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    res.end('ok');
    return;
  }

  // API תמונות חדר: POST /api/rooms/:code/photos | GET/DELETE /api/rooms/:code/photos/:photoId
  const photoMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4})\/photos(?:\/([A-Za-z0-9_-]+))?$/);
  if (photoMatch) {
    const code = photoMatch[1].toUpperCase();
    const photoId = photoMatch[2] || null;
    const r = rooms.get(code);
    if (!r) {
      sendJson(res, 404, { err: 'החדר לא נמצא' });
      return;
    }

    if (req.method === 'GET' && photoId) {
      const ph = r.photos.get(photoId);
      if (!ph) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': ph.mime,
        'Content-Length': ph.buf.length,
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(ph.buf);
      return;
    }

    if (req.method === 'POST' && !photoId) {
      if (r.phase !== 'lobby') {
        sendJson(res, 400, { err: 'אפשר להעלות תמונות רק לפני שהמשחק מתחיל' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES);
      } catch (e) {
        sendJson(res, e.status || 400, { err: e.status === 413 ? 'התמונה גדולה מדי' : 'בקשה לא תקינה' });
        return;
      }
      const pid = String(body.pid || '').slice(0, 40);
      const p = r.players.get(pid);
      if (!p || p.groom) {
        sendJson(res, 403, { err: 'רק חברים במשחק יכולים להעלות תמונות' });
        return;
      }
      const mineCount = playerPhotoIds(r, pid).length;
      if (mineCount >= MAX_PHOTOS_PER_PLAYER) {
        sendJson(res, 400, { err: `הגעת למקסימום של ${MAX_PHOTOS_PER_PLAYER} תמונות` });
        return;
      }
      const parsed = parseDataUrl(body.dataUrl);
      if (!parsed) {
        sendJson(res, 400, { err: 'פורמט תמונה לא תקין או קובץ גדול מדי' });
        return;
      }
      const id = crypto.randomBytes(8).toString('hex');
      r.photos.set(id, { id, pid, mime: parsed.mime, buf: parsed.buf, createdAt: Date.now() });
      r.photoDeck = [];
      broadcast(r);
      sendJson(res, 200, { ok: true, id, count: mineCount + 1 });
      return;
    }

    if (req.method === 'DELETE' && photoId) {
      if (r.phase !== 'lobby') {
        sendJson(res, 400, { err: 'אפשר למחוק תמונות רק בלובי' });
        return;
      }
      const pid = String(url.searchParams.get('pid') || '').slice(0, 40);
      const ph = r.photos.get(photoId);
      if (!ph || ph.pid !== pid) {
        sendJson(res, 404, { err: 'התמונה לא נמצאה' });
        return;
      }
      r.photos.delete(photoId);
      r.photoDeck = [];
      broadcast(r);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 405, { err: 'method not allowed' });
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

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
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
    phase: 'lobby', // lobby | answer | vote | reveal | board | photo_vote | photo_reveal | end
    q: -1,
    players: new Map(), // pid -> {name, groom, score, sockets:Set}
    answers: new Map(), // pid -> text
    ballot: [], // [{pid, text}] מעורבב
    votes: new Map(), // pid -> [first, second|null]
    gained: new Map(), // pid -> points in this question
    groomPick: null,
    // תמונות החתן + שלב בונוס
    photos: new Map(), // photoId -> {id, pid, mime, buf, createdAt}
    photoDeck: [], // רשימת מזהי תמונות מעורבבת להצגה בשאלות
    currentPhotoId: null,
    photoBallot: [], // [{pid, photos:[id...]}] מעורבב לשלב הבונוס
    photoVotes: new Map(), // voterPid -> [firstIdx, secondIdx|null]
    photoGained: new Map(), // ownerPid -> bonus points
    photoGroomPick: null,
    photoWinnerPid: null,
    // טיימר והשהיה
    deadline: 0,
    paused: false,
    pausedRemaining: 0,
    timerFn: null,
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
const playerPhotoIds = (r, pid) => [...r.photos.values()].filter((x) => x.pid === pid).map((x) => x.id);
const allPhotoIds = (r) => [...r.photos.keys()];

function pickNextPhoto(r) {
  const ids = allPhotoIds(r);
  if (!ids.length) {
    r.currentPhotoId = null;
    return null;
  }
  r.photoDeck = r.photoDeck.filter((id) => r.photos.has(id));
  if (!r.photoDeck.length) {
    r.photoDeck = shuffle(ids);
    if (r.photoDeck.length > 1 && r.photoDeck[0] === r.currentPhotoId) {
      r.photoDeck.push(r.photoDeck.shift());
    }
  }
  r.currentPhotoId = r.photoDeck.shift();
  return r.currentPhotoId;
}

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
    .map(([pid, p]) => ({
      pid,
      name: p.name,
      score: p.score,
      photoWinner: r.photoWinnerPid === pid,
    }))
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

// מי יכול להצביע על אלבומי תמונות (יש לפחות אלבום אחד שאינו שלו)
function eligiblePhoto(r, pid) {
  return r.photoBallot.map((b, i) => (b.pid === pid ? -1 : i)).filter((i) => i >= 0);
}

// ---------- טיימר והשהיה ----------
function clearTimer(r) {
  clearTimeout(r.timer);
  r.timer = null;
  r.timerFn = null;
  r.deadline = 0;
  r.paused = false;
  r.pausedRemaining = 0;
}

function setTimer(r, ms, fn) {
  clearTimeout(r.timer);
  r.paused = false;
  r.pausedRemaining = 0;
  r.timerFn = fn;
  r.deadline = Date.now() + ms;
  r.timer = setTimeout(fn, ms);
}

function pauseTimer(r) {
  if (r.paused || !r.timerFn) return;
  clearTimeout(r.timer);
  r.timer = null;
  r.pausedRemaining = Math.max(1000, r.deadline - Date.now());
  r.deadline = 0;
  r.paused = true;
  broadcast(r);
}

function resumeTimer(r) {
  if (!r.paused || !r.timerFn) return;
  const ms = Math.max(1000, r.pausedRemaining);
  r.paused = false;
  r.pausedRemaining = 0;
  r.deadline = Date.now() + ms;
  r.timer = setTimeout(r.timerFn, ms);
  broadcast(r);
}

function addTime(r, extraMs) {
  if (!r.timerFn) return;
  if (r.paused) {
    r.pausedRemaining = Math.min(300000, r.pausedRemaining + extraMs);
  } else {
    const rem = Math.min(300000, Math.max(0, r.deadline - Date.now()) + extraMs);
    clearTimeout(r.timer);
    r.deadline = Date.now() + rem;
    r.timer = setTimeout(r.timerFn, rem);
  }
  broadcast(r);
}

function getRemaining(r) {
  if (r.paused) return r.pausedRemaining;
  return r.deadline ? Math.max(0, r.deadline - Date.now()) : 0;
}

// ---------- מעברי שלבים ----------
function startQuestion(r, q) {
  r.q = q;
  r.phase = 'answer';
  r.answers = new Map();
  r.votes = new Map();
  r.ballot = [];
  r.gained = new Map();
  r.groomPick = null;
  pickNextPhoto(r);
  setTimer(r, ANSWER_MS, () => startVote(r));
  broadcast(r);
}

function startVote(r) {
  if (r.phase !== 'answer') return;
  clearTimer(r);
  const entries = shuffle([...r.answers.entries()].map(([pid, text]) => ({ pid, text })));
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
  clearTimer(r);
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
  broadcast(r);
}

// שלב בונוס: הצבעת קהל לתמונות הכי מביכות של החתן
function buildPhotoBallot(r) {
  const byOwner = new Map();
  for (const ph of r.photos.values()) {
    const p = r.players.get(ph.pid);
    if (!p || p.groom) continue;
    if (!byOwner.has(ph.pid)) byOwner.set(ph.pid, []);
    byOwner.get(ph.pid).push(ph.id);
  }
  return shuffle([...byOwner.entries()].map(([pid, photos]) => ({ pid, photos })));
}

function startPhotoVote(r) {
  clearTimer(r);
  const ballot = buildPhotoBallot(r);
  if (ballot.length < 2) {
    r.phase = 'end';
    broadcast(r);
    return;
  }
  r.photoBallot = ballot;
  r.photoVotes = new Map();
  r.photoGained = new Map();
  r.photoGroomPick = null;
  r.photoWinnerPid = null;
  r.phase = 'photo_vote';
  setTimer(r, PHOTO_VOTE_MS, () => doPhotoReveal(r));
  broadcast(r);
}

function doPhotoReveal(r) {
  if (r.phase !== 'photo_vote') return;
  clearTimer(r);
  r.photoGained = new Map();
  for (const [voter, [first, second]] of r.photoVotes) {
    const p = r.players.get(voter);
    const w = p && p.groom ? 2 : 1;
    const add = (idx, pts) => {
      const b = r.photoBallot[idx];
      if (!b) return;
      r.photoGained.set(b.pid, (r.photoGained.get(b.pid) || 0) + pts);
    };
    add(first, 2 * w);
    if (second !== null && second !== undefined) add(second, 1 * w);
    if (p && p.groom) r.photoGroomPick = first;
  }
  let bestPts = 0;
  let bestPid = null;
  for (const [pid, pts] of r.photoGained) {
    const p = r.players.get(pid);
    if (p) p.score += pts;
    if (pts > bestPts) {
      bestPts = pts;
      bestPid = pid;
    }
  }
  r.photoWinnerPid = bestPts > 0 ? bestPid : null;
  r.phase = 'photo_reveal';
  broadcast(r);
}

function next(r) {
  if (r.phase === 'reveal') {
    if (r.q + 1 >= total(r)) {
      if (buildPhotoBallot(r).length >= 2) {
        startPhotoVote(r);
        return;
      }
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
  } else if (r.phase === 'photo_reveal') {
    r.phase = 'end';
    broadcast(r);
  }
}

function checkAdvance(r) {
  if (r.phase === 'answer') {
    const need = friends(r).filter(([, p]) => online(p));
    if (need.length && need.every(([pid]) => r.answers.has(pid))) startVote(r);
  } else if (r.phase === 'vote') {
    const need = [...r.players.entries()].filter(([pid, p]) => online(p) && eligible(r, pid).length);
    if (need.length && need.every(([pid]) => r.votes.has(pid))) doReveal(r);
  } else if (r.phase === 'photo_vote') {
    const need = [...r.players.entries()].filter(([pid, p]) => online(p) && eligiblePhoto(r, pid).length);
    if (need.length && need.every(([pid]) => r.photoVotes.has(pid))) doPhotoReveal(r);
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
    maxPhotos: MAX_PHOTOS_PER_PLAYER,
    totalPhotos: r.photos.size,
  };
  if (r.q >= 0 && ['answer', 'vote', 'reveal'].includes(r.phase)) {
    v.q = r.q;
    v.qn = r.q + 1;
    v.qText = qText(r);
    v.round = roundOf(r.q);
    v.double = isLastRound(r, r.q);
    v.photoId = r.currentPhotoId;
  }
  if (r.phase === 'answer' || r.phase === 'vote' || r.phase === 'photo_vote') {
    v.remaining = getRemaining(r);
    v.paused = r.paused;
  }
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
    voted: r.phase === 'photo_vote' ? r.photoVotes.has(pid) : r.votes.has(pid),
    photos: playerPhotoIds(r, pid).length,
  }));
  v.canStart = friends(r).length >= 2;
  v.allPhotos = allPhotoIds(r);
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
  if (r.phase === 'photo_vote') {
    v.photoBallot = r.photoBallot.map((b, i) => ({ i, photos: b.photos }));
  }
  if (r.phase === 'photo_reveal') {
    v.photoBallot = r.photoBallot
      .map((b, i) => ({
        i,
        photos: b.photos,
        author: r.players.get(b.pid)?.name || '?',
        pts: r.photoGained.get(b.pid) || 0,
        groomPick: r.photoGroomPick === i,
        winner: r.photoWinnerPid === b.pid,
      }))
      .sort((a, b) => b.pts - a.pts);
  }
  if (['board', 'end', 'reveal', 'photo_reveal'].includes(r.phase)) v.ranking = ranking(r);
  return v;
}

function playerView(r, pid) {
  const p = r.players.get(pid);
  const v = common(r);
  v.me = { name: p.name, groom: p.groom, score: p.score };
  if (r.phase === 'lobby') {
    v.myPhotos = playerPhotoIds(r, pid);
  }
  if (r.phase === 'answer') v.myAnswer = r.answers.get(pid) || null;
  if (r.phase === 'vote') {
    v.ballot = r.ballot.map((b, i) => ({ i, text: b.text, mine: b.pid === pid }));
    v.myVote = r.votes.get(pid) || null;
  }
  if (r.phase === 'reveal') v.gained = r.gained.get(pid) || 0;
  if (r.phase === 'photo_vote') {
    v.photoBallot = r.photoBallot.map((b, i) => ({ i, photos: b.photos, mine: b.pid === pid }));
    v.myPhotoVote = r.photoVotes.get(pid) || null;
  }
  if (r.phase === 'photo_reveal') {
    v.photoGained = r.photoGained.get(pid) || 0;
    v.photoWinner = r.photoWinnerPid === pid;
  }
  if (['board', 'end', 'reveal', 'photo_reveal'].includes(r.phase)) {
    const rk = ranking(r);
    const me = rk.find((x) => x.pid === pid);
    v.count = rk.length;
    if (me) {
      v.rank = me.rank;
      v.title = me.title;
      v.photoWinner = me.photoWinner;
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
    } else if (t === 'photo_vote' && r.phase === 'photo_vote') {
      const ok = eligiblePhoto(r, ws.pid);
      const first = Number(msg.first);
      const second = msg.second === null || msg.second === undefined ? null : Number(msg.second);
      if (!ok.includes(first)) return;
      if (second !== null && (!ok.includes(second) || second === first)) return;
      if (second === null && ok.length >= 2) return;
      r.photoVotes.set(ws.pid, [first, second]);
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
    else if (a === 'skip' && r.phase === 'photo_vote') doPhotoReveal(r);
    else if (a === 'next') next(r);
    else if (a === 'pause' && ['answer', 'vote', 'photo_vote'].includes(r.phase)) pauseTimer(r);
    else if (a === 'resume' && ['answer', 'vote', 'photo_vote'].includes(r.phase)) resumeTimer(r);
    else if (a === 'addTime' && ['answer', 'vote', 'photo_vote'].includes(r.phase)) addTime(r, 15000);
    else if (a === 'nextPhoto' && ['answer', 'vote', 'reveal'].includes(r.phase)) {
      pickNextPhoto(r);
      broadcast(r);
    } else if (a === 'groomName' && r.phase === 'lobby') {
      r.groomName = String(msg.value || '').trim().slice(0, 30) || 'החתן';
      broadcast(r);
    } else if (a === 'kick') {
      const targetPid = String(msg.pid);
      const p = r.players.get(targetPid);
      if (p && !online(p)) {
        r.players.delete(targetPid);
        if (r.phase === 'lobby') {
          for (const [id, ph] of r.photos) {
            if (ph.pid === targetPid) r.photos.delete(id);
          }
          r.photoDeck = [];
        }
        broadcast(r);
        checkAdvance(r);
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
      clearTimer(r);
      rooms.delete(code);
    }
  }
}, 15000);

server.listen(PORT, () => console.log(`🎉 המשחק רץ על http://localhost:${PORT}`));
