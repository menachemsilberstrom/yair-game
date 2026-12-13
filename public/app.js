```javascript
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
  const baseUrl = location.origin + location.pathname;
  const photoUrl = (code, id) => `/api/rooms/${encodeURIComponent(code)}/photos/${encodeURIComponent(id)}`;

  // הנתונים מ-questions.js (const גלובלי – לא נמצא על window)
  const createMsg = () => ({
    t: 'create',
    questions: typeof QUESTIONS !== 'undefined' ? QUESTIONS : [],
    titles: typeof TITLES !== 'undefined' ? TITLES : [],
    groomName: typeof GROOM_NAME !== 'undefined' ? GROOM_NAME : 'החתן',
  });

  // ---------- אפקטים קוליים (Web Audio API – ללא קבצים חיצוניים) ----------
  let muted = read('bt_muted') === '1';
  let audioCtx = null;
  function getAudio() {
    if (muted) return null;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      return audioCtx;
    } catch { return null; }
  }
  function tone(freq, dur = 0.12, type = 'sine', vol = 0.08, delay = 0) {
    const ctx = getAudio();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }
  const sfx = {
    tick: () => tone(880, 0.06, 'triangle', 0.05),
    phase: () => { tone(523.25, 0.12, 'sine', 0.07, 0); tone(659.25, 0.16, 'sine', 0.07, 0.09); },
    reveal: () => { tone(523.25, 0.14, 'triangle', 0.08, 0); tone(659.25, 0.14, 'triangle', 0.08, 0.08); tone(783.99, 0.24, 'triangle', 0.09, 0.16); },
    win: () => { [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, 0.25, 'triangle', 0.09, i * 0.11)); },
  };

  // ---------- דחיסת תמונות בדפדפן הטלפון לפני העלאה ----------
  function compressImage(file, maxSide = 720, quality = 0.72) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        let { width: w, height: h } = img;
        if (w > maxSide || h > maxSide) {
          const r = Math.min(maxSide / w, maxSide / h);
          w = Math.max(1, Math.round(w * r));
          h = Math.max(1, Math.round(h * r));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        try {
          resolve(canvas.toDataURL('image/jpeg', quality));
        } catch (e) {
          reject(e);
        }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('load_failed')); };
      img.src = url;
    });
  }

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
    if (el && actions[el.dataset.act]) {
      if (el.tagName === 'A') e.preventDefault();
      actions[el.dataset.act](el, e);
    }
  });

  // ---------- טיימר ----------
  let deadline = 0;
  let paused = false;
  let pausedSec = 0;
  let lastTickSec = -1;

  function setDeadline(remaining, isPaused) {
    paused = !!isPaused;
    if (paused) {
      deadline = 0;
      pausedSec = remaining ? Math.max(0, Math.ceil(remaining / 1000)) : 0;
    } else {
      deadline = remaining ? Date.now() + remaining : 0;
      pausedSec = 0;
    }
    tick();
  }

  function tick() {
    const el = document.getElementById('timer');
    if (!el) return;
    const s = paused ? pausedSec : (deadline ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : 0);
    el.textContent = paused ? `⏸ ${s}` : s;
    el.classList.toggle('low', !paused && s <= 10 && s > 0);
    el.classList.toggle('paused', paused);
    if (MODE === 'host' && !paused && s > 0 && s <= 5 && s !== lastTickSec) {
      lastTickSec = s;
      sfx.tick();
    }
    if (s > 5 || s === 0) lastTickSec = -1;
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
    let prevPhase = '';
    let slideTimer = null;
    let slideIdx = 0;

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
    actions.togglePause = () => send({ t: 'action', a: V && V.paused ? 'resume' : 'pause' });
    actions.addTime = () => send({ t: 'action', a: 'addTime' });
    actions.nextPhoto = () => send({ t: 'action', a: 'nextPhoto' });
    actions.mute = () => {
      muted = !muted;
      store('bt_muted', muted ? '1' : '0');
      const btn = document.getElementById('mute-btn');
      if (btn) btn.textContent = muted ? '🔇' : '🔊';
    };
    actions.newgame = () => {
      if (V && V.phase !== 'lobby' && V.phase !== 'end' && !confirm('להתחיל משחק חדש? המשחק הנוכחי יימחק.')) return;
      saved = null; store('bt_host', null); key = ''; send(createMsg());
    };

    const joinUrl = () => baseUrl + '?room=' + V.code;

    function stopSlideshow() {
      clearInterval(slideTimer);
      slideTimer = null;
    }

    function startSlideshow(intervalMs) {
      stopSlideshow();
      const ids = V && V.allPhotos ? V.allPhotos : [];
      if (ids.length <= 1) return;
      slideTimer = setInterval(() => {
        const img = document.getElementById('slide-img');
        const cap = document.getElementById('slide-cap');
        const list = V && V.allPhotos ? V.allPhotos : [];
        if (!img || list.length <= 1) return;
        slideIdx = (slideIdx + 1) % list.length;
        img.classList.add('fade');
        setTimeout(() => {
          img.src = photoUrl(V.code, list[slideIdx]);
          if (cap) cap.textContent = `📸 ${esc(V.groomName)} • תמונה ${slideIdx + 1}/${list.length}`;
          img.classList.remove('fade');
        }, 220);
      }, intervalMs);
    }

    function timerControls() {
      return `
        <div class="timer-wrap">
          <div class="timer" id="timer"></div>
          <div class="tctrl">
            <button class="btn ghost sm" id="pause-btn" data-act="togglePause">${V.paused ? '▶ המשך' : '⏸ השהה'}</button>
            <button class="btn ghost sm" data-act="addTime">+15 שנ׳</button>
            <button class="btn ghost sm" id="mute-btn" data-act="mute" title="צלילים">${muted ? '🔇' : '🔊'}</button>
          </div>
        </div>`;
    }

    function polaroidBox(photoId, caption, allowNext = false) {
      if (!photoId) return '';
      return `
        <div class="polaroid">
          <div class="polaroid-img-wrap">
            <img id="slide-img" src="${photoUrl(V.code, photoId)}" alt="תמונה של ${esc(V.groomName)}">
          </div>
          <div class="polaroid-foot">
            <span id="slide-cap">${caption}</span>
            ${allowNext && V.totalPhotos > 1 ? '<button class="icon-btn" data-act="nextPhoto" title="תמונה אחרת">🔀</button>' : ''}
          </div>
        </div>`;
    }

    function offlineKickHtml(ps) {
      const off = ps.filter((p) => !p.online);
      if (!off.length) return '';
      return `<p class="hint" style="margin-top:8px">מנותקים: ${off.map((p) => `${esc(p.name)} <a href="#" data-act="kick" data-pid="${esc(p.pid)}" style="color:var(--pink)">הסר</a>`).join(' · ')}</p>`;
    }

    function render() {
      const k = [V.phase, V.q ?? '', V.code, V.photoId ?? ''].join('|');
      const full = k !== key;
      const phaseChanged = V.phase !== prevPhase;
      key = k;
      prevPhase = V.phase;
      setDeadline(V.remaining, V.paused);

      if (phaseChanged) {
        if (V.phase === 'answer' || V.phase === 'vote' || V.phase === 'photo_vote') sfx.phase();
        else if (V.phase === 'reveal' || V.phase === 'photo_reveal') sfx.reveal();
        else if (V.phase === 'end') sfx.win();
      }

      if (full) {
        stopSlideshow();
        $app.innerHTML = views[V.phase]();
        after[V.phase]?.();
      } else {
        const pb = document.getElementById('pause-btn');
        if (pb) pb.textContent = V.paused ? '▶ המשך' : '⏸ השהה';
      }
      const live = document.getElementById('live');
      if (live && lives[V.phase]) live.innerHTML = lives[V.phase]();
      wake();
    }

    const chips = (list, cls, showPhotos = false) => list.map((p) => `
      <span class="chip ${p.groom ? 'groom' : ''} ${cls(p)}">
        ${p.groom ? '🤵 ' : ''}${esc(p.name)}
        ${showPhotos && !p.groom ? `<span class="pcount">📸 ${p.photos}/${V.maxPhotos}</span>` : ''}
      </span>`).join('');

    const albumCollage = (photos) => {
      const shown = photos.slice(0, 4);
      return `<div class="collage c${Math.min(4, shown.length)}">${shown.map((id) => `<img src="${photoUrl(V.code, id)}" alt="">`).join('')}</div>`;
    };

    const views = {
      lobby: () => `
        <div class="lobby">
          <div class="stack">
            <h1>מי החבר הכי טוב של <span class="gold" id="gname">${esc(V.groomName)}</span>?</h1>
            <p class="sub">סורקים את הקוד, כותבים שם, ומעלים עד ${V.maxPhotos} תמונות מביכות של החתן (מי שיעלה את ההכי מצחיקות זוכה בניקוד בונוס 🏆).</p>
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
        <div class="footer-actions">
          <button class="btn ghost" data-act="newgame">משחק חדש</button>
          <button class="btn ghost" id="mute-btn" data-act="mute">${muted ? '🔇 צלילים מושתקים' : '🔊 צלילים פעילים'}</button>
        </div>`,
      answer: () => `
        <div class="row spread">${header(V)}${timerControls()}</div>
        <div class="${V.photoId ? 'q-layout' : ''}">
          <div class="stack">
            <div class="qbig">${esc(V.qText)}</div>
            <div class="card stack">
              <div class="row spread"><h2 style="margin:0">✍️ כותבים תשובות בטלפון…</h2><button class="btn ghost" data-act="skip">עבור להצבעה ⏭</button></div>
              <div id="live"></div>
            </div>
          </div>
          ${polaroidBox(V.photoId, `📸 רגעים של ${esc(V.groomName)}`, true)}
        </div>`,
      vote: () => `
        <div class="row spread">${header(V)}${timerControls()}</div>
        <div class="${V.photoId ? 'q-layout q-layout-compact' : ''}">
          <div>
            <h2 style="margin:14px 0 4px">${esc(V.qText)}</h2>
            <p class="sub">🗳️ מצביעים בטלפון: מקום ראשון ושני (לא על עצמכם). החתן שווה כפול 👑</p>
            <div class="grid">${V.ballot.map((b, n) => `<div class="ans" style="animation-delay:${n * 0.08}s"><span class="letter">${LETTERS[n] || n + 1}.</span>${esc(b.text)}</div>`).join('')}</div>
          </div>
          ${polaroidBox(V.photoId, `📸 ${esc(V.groomName)}`, true)}
        </div>
        <div class="card stack" style="margin-top:18px">
          <div class="row spread"><b>מי כבר הצביע</b><button class="btn ghost" data-act="skip">לחשיפה ⏭</button></div>
          <div id="live"></div>
        </div>`,
      reveal: () => {
        const maxPts = Math.max(0, ...V.ballot.map((b) => b.pts));
        return `
        <div class="row spread">${header(V)}<button class="btn big" data-act="next">הבא ←</button></div>
        <div class="${V.photoId ? 'q-layout q-layout-compact' : ''}">
          <div>
            <h2 style="margin:14px 0 20px">${esc(V.qText)}</h2>
            ${V.ballot.length ? `<div class="grid">${V.ballot.map((b, n) => `
              <div class="ans ${b.pts && b.pts === maxPts ? 'top' : ''}" style="animation-delay:${n * 0.25}s">
                ${b.groomPick ? `<span class="crown">👑 הבחירה של ${esc(V.groomName)}</span>` : ''}
                ${esc(b.text)}
                <div class="who"><span>✍️ <b>${esc(b.author)}</b></span><span class="pts">+${fmt(b.pts)}</span></div>
              </div>`).join('')}</div>` : '<p class="sub">אף אחד לא ענה על השאלה הזאת 🤷</p>'}
          </div>
          ${polaroidBox(V.photoId, `📸 ${esc(V.groomName)}`, true)}
        </div>`;
      },
      board: () => {
        const firstPhoto = V.allPhotos && V.allPhotos.length ? V.allPhotos[0] : null;
        return `
        <div class="row spread">
          <h1 style="margin:0">טבלה אחרי סבב ${V.round}</h1>
          <button class="btn big" data-act="next">${V.nextIsLast ? 'לסבב האחרון ←' : 'לסבב הבא ←'}</button>
        </div>
        ${V.nextIsLast ? '<p style="margin:16px 0"><span class="badge" style="font-size:1.4rem;padding:8px 20px">🔥 הסבב האחרון – ניקוד כפול! הכול עוד פתוח</span></p>' : '<div style="height:16px"></div>'}
        <div class="${firstPhoto ? 'q-layout' : ''}">
          <div class="board">${V.ranking.map((r, i) => `
            <div class="brow ${r.rank === 1 ? 'first' : ''}" style="animation-delay:${i * 0.12}s">
              <span class="pos">${r.rank}</span><span>${esc(r.name)}</span><span class="score">${fmt(r.score)}</span>
            </div>`).join('')}</div>
          ${firstPhoto ? polaroidBox(firstPhoto, `📸 ${esc(V.groomName)} • תמונה 1/${V.allPhotos.length}`) : ''}
        </div>`;
      },
      photo_vote: () => `
        <div class="row spread">
          <div class="meta"><span class="badge gold">🏆 שלב בונוס – ניקוד כפול!</span><span>התמונות הכי מביכות של ${esc(V.groomName)}</span></div>
          ${timerControls()}
        </div>
        <h2 style="margin:14px 0 4px">מי העלה את התמונות הכי מצחיקות של <span class="gold">${esc(V.groomName)}</span>?</h2>
        <p class="sub">🗳️ מצביעים בטלפון לאלבום הכי מביך: מקום ראשון (+2 נק׳) ושני (+1 נק׳). הקול של ${esc(V.groomName)} שווה כפול 👑</p>
        <div class="photo-grid">${V.photoBallot.map((b, n) => `
          <div class="album-card" style="animation-delay:${n * 0.08}s">
            <div class="album-title"><span class="letter">אלבום ${LETTERS[n] || n + 1}</span><span class="hint">${b.photos.length} תמונות</span></div>
            ${albumCollage(b.photos)}
          </div>`).join('')}</div>
        <div class="card stack" style="margin-top:18px">
          <div class="row spread"><b>מי כבר הצביע</b><button class="btn ghost" data-act="skip">לחשיפת הבונוס ⏭</button></div>
          <div id="live"></div>
        </div>`,
      photo_reveal: () => {
        const maxPts = Math.max(0, ...V.photoBallot.map((b) => b.pts));
        return `
        <div class="row spread">
          <div class="meta"><span class="badge gold">📸 תוצאות בונוס התמונות</span></div>
          <button class="btn big" data-act="next">לזוכה הגדול 🏆 ←</button>
        </div>
        <h2 style="margin:14px 0 18px">צלמי הפפראצי של <span class="gold">${esc(V.groomName)}</span> נחשפים!</h2>
        <div class="photo-grid">${V.photoBallot.map((b, n) => `
          <div class="album-card ${b.pts && b.pts === maxPts ? 'top' : ''}" style="animation-delay:${n * 0.2}s">
            ${b.groomPick ? `<span class="crown">👑 ${esc(V.groomName)} הכי התפדח</span>` : ''}
            ${b.winner ? `<span class="crown right">📸 צלם הפפראצי</span>` : ''}
            ${albumCollage(b.photos)}
            <div class="who"><span>📸 <b>${esc(b.author)}</b> (${b.
