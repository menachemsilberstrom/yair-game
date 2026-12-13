/* מי החבר הכי טוב? – צד הלקוח (מסך ראשי + טלפון) */
(() => {
  const qs = new URLSearchParams(location.search);
  const $app = document.getElementById('app');
  const $conn = document.getElementById('conn');
  const MODE = qs.has('host') ? 'host' : qs.get('room') ? 'player' : 'home';
  const LETTERS = 'אבגדהוזחטיכלמנסעפצקרשת';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  const store = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const sstore = (k, v) => { try { v === null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch {} };
  const sread = (k) => { try { return sessionStorage.getItem(k); } catch { return null; } };
  const baseUrl = location.origin + location.pathname;

  // הנתונים מ-questions.js (const גלובלי – לא נמצא על window)
  const createMsg = () => ({
    t: 'create',
    questions: typeof QUESTIONS !== 'undefined' ? QUESTIONS : [],
    titles: typeof TITLES !== 'undefined' ? TITLES : [],
    groomName: typeof GROOM_NAME !== 'undefined' ? GROOM_NAME : 'החתן',
  });

  // ---------- חיבור לשרת ----------
  let ws = null;
  let reconnectTimer = null;
  let onOpen = () => {};
  let onMessage = () => {};

  function connect() {
    clearTimeout(reconnectTimer);
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
    ws.onopen = () => { $conn.hidden = true; onOpen(); };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onMessage(m); };
    ws.onclose = () => {
      $conn.hidden = false;
      reconnectTimer = setTimeout(connect, 1500);
    };
  }
  const send = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
  setInterval(() => send({ t: 'ping' }), 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { connect(); wake(); } });

  let wakeLock = null;
  async function wake() {
    try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => (wakeLock = null)); } } catch {}
  }

  // לחיצות – מאזין אחד לכל הדף
  const actions = {};
  $app.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (el && actions[el.dataset.act]) actions[el.dataset.act](el, e);
  });

  // ---------- טיימר ----------
  let deadline = 0;
  function setDeadline(remaining) { deadline = remaining ? Date.now() + remaining : 0; tick(); }
  function tick() {
    const el = document.getElementById('timer');
    if (!el) return;
    const s = deadline ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : 0;
    el.textContent = s;
    el.classList.toggle('low', s <= 10 && s > 0);
  }
  setInterval(tick, 250);

  const header = (v) => `
    <div class="meta">
      <span>סבב ${v.round}/${v.rounds}</span><span>·</span><span>שאלה ${v.qn}/${v.total}</span>
      ${v.double ? '<span class="badge">ניקוד כפול ×2</span>' : ''}
    </div>`;

  // =====================================================================
  // דף הבית
  // =====================================================================
  if (MODE === 'home') {
    document.body.classList.add('phone');
    $app.innerHTML = `
      <div class="center stack" style="margin-top:8vh">
        <div class="big-emoji">🤵🍻</div>
        <h1>מי החבר הכי טוב?</h1>
        <p class="sub">טריוויה למסיבת הרווקים</p>
        <div class="card stack">
          <h2>יש לי קוד משחק</h2>
          <input type="text" id="code" maxlength="4" placeholder="למשל ABCD" autocomplete="off" style="text-align:center;letter-spacing:.2em;direction:ltr;text-transform:uppercase">
          <button class="btn full" data-act="go">כניסה</button>
        </div>
        <button class="btn ghost full" data-act="host">🖥️ פתיחת משחק חדש (מסך ראשי)</button>
      </div>`;
    actions.go = () => {
      const c = document.getElementById('code').value.trim().toUpperCase();
      if (c) location.href = baseUrl + '?room=' + encodeURIComponent(c);
    };
    actions.host = () => (location.href = baseUrl + '?host');
    document.getElementById('code').addEventListener('keydown', (e) => e.key === 'Enter' && actions.go());
    return;
  }

  // =====================================================================
  // מסך ראשי (טלוויזיה / לפטופ)
  // =====================================================================
  if (MODE === 'host') {
    document.body.classList.add('host');
    let saved = null;
    try { saved = JSON.parse(read('bt_host') || 'null'); } catch {}
    let V = null;
    let key = '';

    onOpen = () => {
      if (saved) send({ t: 'host', code: saved.code, hostKey: saved.hostKey });
      else send(createMsg());
    };
    onMessage = (m) => {
      if (m.t === 'created') { saved = { code: m.code, hostKey: m.hostKey }; store('bt_host', JSON.stringify(saved)); }
      else if (m.t === 'err' && m.code === 'noroom') { saved = null; store('bt_host', null); onOpen(); }
      else if (m.t === 'hv') { V = m.v; render(); }
    };

    actions.start = () => send({ t: 'action', a: 'start' });
    actions.skip = () => send({ t: 'action', a: 'skip' });
    actions.next = () => send({ t: 'action', a: 'next' });
    actions.kick = (el) => send({ t: 'action', a: 'kick', pid: el.dataset.pid });
    actions.newgame = () => {
      if (V && V.phase !== 'lobby' && V.phase !== 'end' && !confirm('להתחיל משחק חדש? המשחק הנוכחי יימחק.')) return;
      saved = null; store('bt_host', null); key = ''; send(createMsg());
    };

    const joinUrl = () => baseUrl + '?room=' + V.code;

    function render() {
      const k = V.phase + '|' + (V.q ?? '') + '|' + V.code;
      const full = k !== key;
      key = k;
      setDeadline(V.remaining);
      if (full) { $app.innerHTML = views[V.phase](); after[V.phase]?.(); }
      const live = document.getElementById('live');
      if (live && lives[V.phase]) live.innerHTML = lives[V.phase]();
      wake();
    }

    const chips = (list, cls) => list.map((p) => `<span class="chip ${p.groom ? 'groom' : ''} ${cls(p)}">${p.groom ? '🤵 ' : ''}${esc(p.name)}</span>`).join('');

    const views = {
      lobby: () => `
        <div class="lobby">
          <div class="stack">
            <h1>מי החבר הכי טוב של <span class="gold" id="gname">${esc(V.groomName)}</span>?</h1>
            <p class="sub">סורקים את הקוד, כותבים שם – ומי שהוא החתן מסמן "אני החתן".</p>
            <div class="card stack">
              <div class="row spread"><h2 style="margin:0">מי בפנים</h2><span class="hint">צריך לפחות 2 חברים כדי להתחיל</span></div>
              <div id="live"></div>
            </div>
            <div class="row">
              <label class="hint" for="gn">שם החתן:</label>
              <input type="text" id="gn" value="${esc(V.groomName)}" maxlength="30" style="max-width:260px;font-size:1rem;padding:10px 14px">
            </div>
          </div>
          <div class="center stack">
            <div class="qrbox"><div id="qr"></div></div>
            <div class="code">${esc(V.code)}</div>
            <div class="url">${esc(joinUrl())}</div>
          </div>
        </div>
        <div class="footer-actions"><button class="btn ghost" data-act="newgame">משחק חדש</button></div>`,
      answer: () => `
        <div class="row spread">${header(V)}<div class="timer" id="timer"></div></div>
        <div class="qbig">${esc(V.qText)}</div>
        <div class="card stack">
          <div class="row spread"><h2 style="margin:0">✍️ כותבים תשובות בטלפון…</h2><button class="btn ghost" data-act="skip">עבור להצבעה ⏭</button></div>
          <div id="live"></div>
        </div>`,
      vote: () => `
        <div class="row spread">${header(V)}<div class="timer" id="timer"></div></div>
        <h2 style="margin:14px 0 4px">${esc(V.qText)}</h2>
        <p class="sub">🗳️ מצביעים בטלפון: מקום ראשון ושני (לא על עצמכם). החתן שווה כפול 👑</p>
        <div class="grid">${V.ballot.map((b, n) => `<div class="ans" style="animation-delay:${n * 0.08}s"><span class="letter">${LETTERS[n] || n + 1}.</span>${esc(b.text)}</div>`).join('')}</div>
        <div class="card stack" style="margin-top:18px">
          <div class="row spread"><b>מי כבר הצביע</b><button class="btn ghost" data-act="skip">לחשיפה ⏭</button></div>
          <div id="live"></div>
        </div>`,
      reveal: () => {
        const maxPts = Math.max(0, ...V.ballot.map((b) => b.pts));
        return `
        <div class="row spread">${header(V)}<button class="btn big" data-act="next">הבא ←</button></div>
        <h2 style="margin:14px 0 20px">${esc(V.qText)}</h2>
        ${V.ballot.length ? `<div class="grid">${V.ballot.map((b, n) => `
          <div class="ans ${b.pts && b.pts === maxPts ? 'top' : ''}" style="animation-delay:${n * 0.25}s">
            ${b.groomPick ? `<span class="crown">👑 הבחירה של ${esc(V.groomName)}</span>` : ''}
            ${esc(b.text)}
            <div class="who"><span>✍️ <b>${esc(b.author)}</b></span><span class="pts">+${fmt(b.pts)}</span></div>
          </div>`).join('')}</div>` : '<p class="sub">אף אחד לא ענה על השאלה הזאת 🤷</p>'}
        `;
      },
      board: () => `
        <div class="row spread">
          <h1 style="margin:0">טבלה אחרי סבב ${V.round}</h1>
          <button class="btn big" data-act="next">${V.nextIsLast ? 'לסבב האחרון ←' : 'לסבב הבא ←'}</button>
        </div>
        ${V.nextIsLast ? '<p style="margin:16px 0"><span class="badge" style="font-size:1.4rem;padding:8px 20px">🔥 הסבב האחרון – ניקוד כפול! הכול עוד פתוח</span></p>' : '<div style="height:16px"></div>'}
        <div class="board">${V.ranking.map((r, i) => `
          <div class="brow ${r.rank === 1 ? 'first' : ''}" style="animation-delay:${i * 0.12}s">
            <span class="pos">${r.rank}</span><span>${esc(r.name)}</span><span class="score">${fmt(r.score)}</span>
          </div>`).join('')}</div>`,
      end: () => {
        const rk = V.ranking;
        const n = rk.length;
        const step = 1.6;
        const winners = rk.filter((r) => r.rank === 1).map((r) => esc(r.name)).join(' ו');
        return `
        <h1 class="center">החבר הכי טוב של <span class="gold">${esc(V.groomName)}</span> הוא…</h1>
        <div class="board" style="margin-top:24px">${rk.map((r, i) => `
          <div class="brow reveal-in ${r.rank === 1 ? 'first' : ''}" style="animation-delay:${(n - 1 - i) * step + 0.5}s">
            <span class="pos">${r.rank === 1 ? '👑' : r.rank}</span>
            <span>${esc(r.name)}<span class="ttl">${esc(r.title)}</span></span>
            <span class="score">${fmt(r.score)}</span>
          </div>`).join('')}</div>
        <div class="center reveal-in" style="animation-delay:${n * step + 0.8}s;margin-top:30px">
          <div class="big-emoji">🏆🍾🎉</div>
          <div class="winner">${winners}</div>
        </div>
        <div class="footer-actions"><button class="btn ghost" data-act="newgame">משחק חדש</button></div>`;
      },
    };

    const lives = {
      lobby: () => {
        const ps = V.players;
        const off = ps.filter((p) => !p.online);
        return `
          <div class="chips">${ps.length ? chips(ps, (p) => (p.online ? '' : 'off')) : '<span class="hint">עוד אף אחד… 👀</span>'}</div>
          ${off.length ? `<p class="hint">מנותקים: ${off.map((p) => `${esc(p.name)} <a href="#" data-act="kick" data-pid="${esc(p.pid)}" style="color:var(--pink)">הסר</a>`).join(' · ')}</p>` : ''}
          <div style="margin-top:16px"><button class="btn big" data-act="start" ${V.canStart ? '' : 'disabled'}>יאללה, מתחילים 🚀</button></div>`;
      },
      answer: () => {
        const fr = V.players.filter((p) => !p.groom);
        const done = fr.filter((p) => p.answered).length;
        return `<p class="hint">${done}/${fr.length} ענו</p><div class="chips">${chips(fr, (p) => (p.answered ? 'done' : p.online ? '' : 'off'))}</div>`;
      },
      vote: () => `<div class="chips">${chips(V.players, (p) => (p.voted ? 'done' : p.online ? '' : 'off'))}</div>`,
    };

    const after = {
      lobby: () => {
        const draw = () => {
          const el = document.getElementById('qr');
          if (!el) return;
          if (window.QRCode) { el.innerHTML = ''; new QRCode(el, { text: joinUrl(), width: 260, height: 260, correctLevel: QRCode.CorrectLevel.M }); }
          else setTimeout(draw, 300);
        };
        draw();
        const gn = document.getElementById('gn');
        let t;
        gn.addEventListener('input', () => {
          document.getElementById('gname').textContent = gn.value || 'החתן';
          clearTimeout(t);
          t = setTimeout(() => send({ t: 'action', a: 'groomName', value: gn.value }), 400);
        });
      },
    };

    $app.innerHTML = '<p class="center sub" style="margin-top:30vh">מתחבר…</p>';
    connect();
    return;
  }

  // =====================================================================
  // טלפון של שחקן
  // =====================================================================
  document.body.classList.add('phone');
  const CODE = qs.get('room').toUpperCase();
  let pid = sread('bt_pid');
  if (!pid) { pid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)); sstore('bt_pid', pid); }
  let me = null;
  try { me = JSON.parse(sread('bt_me_' + CODE) || 'null'); } catch {}
  let V = null;
  let key = '';
  let draft = '';
  let draftQ = -1;
  let editing = false;
  let pick = [null, null];
  let pickQ = -1;
  let errText = '';

  onOpen = () => { if (me) send({ t: 'join', code: CODE, pid, name: me.name, groom: me.groom }); };
  onMessage = (m) => {
    if (m.t === 'welcome') {
      pid = m.pid; sstore('bt_pid', pid);
      me = { name: m.name, groom: m.groom }; sstore('bt_me_' + CODE, JSON.stringify(me));
    } else if (m.t === 'err') {
      me = null; sstore('bt_me_' + CODE, null); errText = m.text; V = null; key = ''; joinForm();
    } else if (m.t === 'pv') {
      V = m.v; render();
    }
  };

  function joinForm() {
    $app.innerHTML = `
      <div class="stack" style="margin-top:6vh">
        <div class="center big-emoji">🍻</div>
        <h1 class="center" style="font-size:2rem">מי החבר הכי טוב?</h1>
        <p class="center sub">משחק <b dir="ltr">${esc(CODE)}</b></p>
        <div class="card stack">
          <input type="text" id="name" maxlength="20" placeholder="השם שלך" autocomplete="off">
          <label class="check"><input type="checkbox" id="groom"> 🤵 אני החתן</label>
          <div class="err">${esc(errText)}</div>
          <button class="btn full big" data-act="join">נכנסים</button>
        </div>
      </div>`;
    const nm = document.getElementById('name');
    nm.addEventListener('keydown', (e) => e.key === 'Enter' && actions.join());
  }
  actions.join = () => {
    const name = document.getElementById('name').value.trim();
    if (!name) { errText = 'צריך שם 🙂'; document.querySelector('.err').textContent = errText; return; }
    me = { name, groom: document.getElementById('groom').checked };
    errText = '';
    $app.innerHTML = '<p class="center sub" style="margin-top:30vh">נכנס…</p>';
    wake();
    if (ws && ws.readyState === 1) onOpen(); else connect();
  };

  actions.send = () => {
    const ta = document.getElementById('ans');
    const text = (ta?.value || '').trim();
    if (!text) return;
    draft = text;
    editing = false;
    send({ t: 'answer', text });
  };
  actions.edit = () => { editing = true; key = ''; render(); };
  actions.pick = (el) => {
    const i = Number(el.dataset.i);
    if (pick[0] === i) pick = [pick[1], null];
    else if (pick[1] === i) pick[1] = null;
    else if (pick[0] === null) pick[0] = i;
    else pick[1] = i;
    key = ''; render();
  };
  actions.vote = () => {
    const opts = V.ballot.filter((b) => !b.mine).length;
    if (pick[0] === null || (opts >= 2 && pick[1] === null)) return;
    send({ t: 'vote', first: pick[0], second: pick[1] });
  };

  function render() {
    if (!V) return;
    if (V.phase === 'answer' && draftQ !== V.q) { draftQ = V.q; draft = ''; editing = false; }
    if (V.phase === 'vote' && pickQ !== V.q) { pickQ = V.q; pick = [null, null]; }
    const k = [V.phase, V.q, V.myAnswer, !!V.myVote, editing, V.rank, V.me.score, V.code].join('|');
    setDeadline(V.remaining);
    if (k === key) return;
    key = k;
    $app.innerHTML = pviews[V.phase]();
    if (V.phase === 'answer' && !V.me.groom && (!V.myAnswer || editing)) {
      const ta = document.getElementById('ans');
      ta.value = draft || V.myAnswer || '';
      ta.addEventListener('input', () => (draft = ta.value));
    }
  }

  const who = () => `<div class="row spread hint" style="margin-bottom:6px"><span>${V.me.groom ? '🤵 ' : ''}${esc(V.me.name)}</span><span>${fmt(V.me.score)} נק׳</span></div>`;
  const phead = () => `${who()}<div class="row spread">${header(V)}<div class="timer" id="timer"></div></div><div class="qbig">${esc(V.qText)}</div>`;

  const pviews = {
    lobby: () => `
      ${who()}
      <div class="center stack" style="margin-top:12vh">
        <div class="big-emoji">${V.me.groom ? '🤵' : '✅'}</div>
        <h2>${V.me.groom ? `${esc(V.me.name)}, אתה החתן!` : 'אתה בפנים!'}</h2>
        <p class="sub">${V.me.groom ? 'אתה לא עונה – אתה שופט. הקול שלך שווה כפול 👑' : 'מחכים שכולם יצטרפו… תסתכלו על המסך הגדול.'}</p>
      </div>`,
    answer: () => {
      if (V.me.groom) return `${phead()}<div class="card center stack"><div class="big-emoji">😈</div><h2>החבר'ה כותבים עליך…</h2><p class="sub">תתכונן לשפוט. הקול שלך שווה כפול.</p></div>`;
      if (V.myAnswer && !editing) return `${phead()}<div class="card stack"><b>✅ נשלח!</b><div style="font-size:1.2rem">${esc(V.myAnswer)}</div><button class="btn ghost full" data-act="edit">✏️ לשנות תשובה</button></div>`;
      return `${phead()}<div class="stack"><textarea id="ans" maxlength="140" placeholder="התשובה שלך…"></textarea><button class="btn full big" data-act="send">שליחה</button></div>`;
    },
    vote: () => {
      const opts = V.ballot.filter((b) => !b.mine).length;
      if (V.myVote) return `${who()}<div class="row spread">${header(V)}<div class="timer" id="timer"></div></div><div class="card center stack" style="margin-top:20px"><div class="big-emoji">🗳️</div><h2>ההצבעה נשלחה</h2><p class="sub">מחכים לשאר…</p></div>`;
      const ready = pick[0] !== null && (opts < 2 || pick[1] !== null);
      return `${who()}<div class="row spread">${header(V)}<div class="timer" id="timer"></div></div>
        <h2 style="font-size:1.25rem;margin:10px 0">${esc(V.qText)}</h2>
        <p class="hint">${V.me.groom ? '👑 הקול שלך שווה כפול. ' : ''}לחיצה ראשונה = 🥇 מקום ראשון, שנייה = 🥈 מקום שני</p>
        ${V.ballot.map((b) => {
          if (b.mine) return `<div class="opt mine"><span class="tag">שלך</span>${esc(b.text)}</div>`;
          const cls = pick[0] === b.i ? 'first' : pick[1] === b.i ? 'second' : '';
          const tag = pick[0] === b.i ? '🥇' : pick[1] === b.i ? '🥈' : '';
          return `<button class="opt ${cls}" data-act="pick" data-i="${b.i}"><span class="tag">${tag}</span>${esc(b.text)}</button>`;
        }).join('')}
        <button class="btn full big" data-act="vote" ${ready ? '' : 'disabled'}>שליחת הצבעה</button>`;
    },
    reveal: () => `${who()}
      <div class="center stack" style="margin-top:10vh">
        <div class="big-emoji">${V.me.groom ? '🤵' : V.gained > 0 ? '🔥' : '🙈'}</div>
        ${V.me.groom ? '<h2>תסתכל על המסך 👀</h2>' : `<h2>${V.gained > 0 ? `+${fmt(V.gained)} נקודות!` : 'אפס נקודות הפעם'}</h2>`}
        ${!V.me.groom && V.rank ? `<p class="sub">אתה במקום ${V.rank} מתוך ${V.count}</p>` : ''}
        <p class="hint">החשיפה על המסך הגדול</p>
      </div>`,
    board: () => `${who()}
      <div class="center stack" style="margin-top:10vh">
        <div class="big-emoji">📊</div>
        ${V.me.groom ? '<h2>הפסקה קטנה – תמלאו כוסות 🍺</h2>' : `<h2>אתה במקום ${V.rank} מתוך ${V.count}</h2><p class="sub">${fmt(V.me.score)} נקודות</p>`}
        ${V.nextIsLast ? '<p><span class="badge">הסבב הבא בניקוד כפול!</span></p>' : ''}
      </div>`,
    end: () => `${who()}
      <div class="center stack" style="margin-top:10vh">
        <p class="hint">תסתכלו על המסך הגדול 👀</p>
        ${V.me.groom ? '<h2>מזל טוב, חתן! 🎉</h2>' : `<div class="reveal-in" style="animation-delay:${V.count * 1.6 + 1}s"><div class="big-emoji">${V.rank === 1 ? '👑' : '🍻'}</div><p class="sub">המקום שלך: ${V.rank} מתוך ${V.count}</p><h1 style="font-size:2.2rem" class="gold">${esc(V.title)}</h1></div>`}
      </div>`,
  };

  if (me) $app.innerHTML = '<p class="center sub" style="margin-top:30vh">מתחבר…</p>';
  else joinForm();
  connect();
})();
