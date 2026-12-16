// 2048 AI — PewPlay
// Slide the tiles, merge equal numbers and reach 2048. A built-in expectimax player can suggest
// the next move (Hint) or play by itself (Auto-play); you can take over again at any moment.
// Plain script (no modules): works by opening index.html directly.
// Zero-bar HUD: mode panel top-left, big scoreboard top-centre, red
// fullscreen + pause/sound top-right (also in the menu). Swipe anywhere.
(function () {
  'use strict';

  const GAME_ID = '2048-with-ai';
  const N = 4;
  const WIN = 2048;
  const SPEEDS = ['Slow', 'Normal', 'Fast'];
  const SPEED_DELAY = [520, 170, 25];     // pause between AI moves (ms)
  const SPEED_ANIM = [130, 110, 70];      // slide animation (ms)
  const SPEED_CAP = [5, 5, 3];            // deepest search allowed
  const DIRS = ['Up', 'Right', 'Down', 'Left'];
  const ARROWS = ['↑', '→', '↓', '←'];

  // ── AI engine ────────────────────────────────────────────────────────
  // A small expectimax player. The board is four 16-bit rows, one 4-bit tile exponent per cell
  // (0 = empty, 1 = 2, 2 = 4 …). Every row is precomputed once: its slide to the left or right and
  // its score. This function is turned into a Web Worker (from a Blob, so it also works from file://);
  // if workers are not available it runs on the page in short slices.
  function aiEngine(scope) {
    var SLIDE_L = new Uint16Array(65536), SLIDE_R = new Uint16Array(65536), LINE = new Float64Array(65536);
    // weights of the board evaluation
    var W_EMPTY = 180, W_MERGE = 120, W_MONO = 28, W_MASS = 6, BASE = 60000;

    function slideLine(a) {               // a: 4 exponents, slides toward index 0
      var out = [0, 0, 0, 0], n = 0, held = 0;
      for (var i = 0; i < 4; i++) {
        var v = a[i];
        if (!v) continue;
        if (held && held === v) { out[n++] = Math.min(15, v + 1); held = 0; }
        else { if (held) out[n++] = held; held = v; }
      }
      if (held) out[n] = held;
      return out;
    }
    function pack(a) { return a[0] | (a[1] << 4) | (a[2] << 8) | (a[3] << 12); }
    function lineScore(a) {
      var empty = 0, merges = 0, up = 0, down = 0, mass = 0, prev = 0;
      for (var i = 0; i < 4; i++) {
        var v = a[i];
        if (!v) { empty++; continue; }
        mass += v * v * v;
        if (prev && prev === v) merges += 1 + v / 4;   // equal neighbours (gaps ignored)
        prev = v;
      }
      for (var j = 0; j < 3; j++) {         // monotonicity: cost of the worse of the two directions
        var x = a[j] * a[j], y = a[j + 1] * a[j + 1];
        if (x > y) down += x - y; else up += y - x;
      }
      return W_EMPTY * empty + W_MERGE * merges - W_MONO * Math.min(up, down) - W_MASS * mass;
    }
    for (var r = 0; r < 65536; r++) {
      var line = [r & 15, (r >> 4) & 15, (r >> 8) & 15, (r >> 12) & 15];
      SLIDE_L[r] = pack(slideLine(line));
      var back = slideLine([line[3], line[2], line[1], line[0]]);
      SLIDE_R[r] = pack([back[3], back[2], back[1], back[0]]);
      LINE[r] = lineScore(line);
    }

    function flip(b) {                       // rows ↔ columns
      var o = [0, 0, 0, 0];
      for (var y = 0; y < 4; y++) for (var x = 0; x < 4; x++) o[x] |= ((b[y] >> (4 * x)) & 15) << (4 * y);
      return o;
    }
    // dir: 0 up, 1 right, 2 down, 3 left
    function move(b, dir) {
      if (dir === 3) return [SLIDE_L[b[0]], SLIDE_L[b[1]], SLIDE_L[b[2]], SLIDE_L[b[3]]];
      if (dir === 1) return [SLIDE_R[b[0]], SLIDE_R[b[1]], SLIDE_R[b[2]], SLIDE_R[b[3]]];
      var t = flip(b), T = dir === 0 ? SLIDE_L : SLIDE_R;
      return flip([T[t[0]], T[t[1]], T[t[2]], T[t[3]]]);
    }
    function same(a, b) { return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]; }
    function evaluate(b) {
      var t = flip(b);
      return BASE + LINE[b[0]] + LINE[b[1]] + LINE[b[2]] + LINE[b[3]] + LINE[t[0]] + LINE[t[1]] + LINE[t[2]] + LINE[t[3]];
    }

    var cache, nodes, CUT = 0.0002;
    function chance(b, depth, prob) {
      if (depth <= 0 || prob < CUT) return evaluate(b);
      var key = b[0] + ',' + b[1] + ',' + b[2] + ',' + b[3];
      var hit = cache.get(key);
      if (hit && hit.d >= depth) return hit.v;
      var sum = 0, cells = 0;
      for (var y = 0; y < 4; y++) for (var x = 0; x < 4; x++) {
        if ((b[y] >> (4 * x)) & 15) continue;
        cells++;
      }
      var p = prob / cells;
      for (var yy = 0; yy < 4; yy++) for (var xx = 0; xx < 4; xx++) {
        if ((b[yy] >> (4 * xx)) & 15) continue;
        var two = b.slice(), four = b.slice();
        two[yy] |= 1 << (4 * xx); four[yy] |= 2 << (4 * xx);
        sum += 0.9 * best(two, depth, p * 0.9) + 0.1 * best(four, depth, p * 0.1);
      }
      var v = cells ? sum / cells : evaluate(b);
      cache.set(key, { d: depth, v: v });
      return v;
    }
    function best(b, depth, prob) {
      nodes++;
      var top = 0;
      for (var d = 0; d < 4; d++) {
        var nb = move(b, d);
        if (same(nb, b)) continue;
        var v = chance(nb, depth - 1, prob);
        if (v > top) top = v;
      }
      return top;                            // 0 = no move left: the worst outcome
    }
    // how far to look: more when the board is crowded and varied, capped by the caller
    function depthFor(b, cap) {
      var seen = {}, distinct = 0, empty = 0;
      for (var y = 0; y < 4; y++) for (var x = 0; x < 4; x++) {
        var v = (b[y] >> (4 * x)) & 15;
        if (!v) { empty++; continue; }
        if (!seen[v]) { seen[v] = 1; distinct++; }
      }
      var d = distinct - 3;
      if (empty <= 3) d++;
      return Math.max(2, Math.min(cap || 4, d));
    }
    function think(req) {
      var b = req.rows, depth = depthFor(b, req.cap);
      cache = new Map(); nodes = 0;
      var pick = -1, top = -1, values = [null, null, null, null];
      for (var d = 0; d < 4; d++) {
        var nb = move(b, d);
        if (same(nb, b)) continue;
        var v = chance(nb, depth - 1, 1);
        values[d] = v;
        if (v > top) { top = v; pick = d; }
      }
      cache = null;
      return { id: req.id, dir: pick, depth: depth, nodes: nodes, values: values };
    }
    if (scope) scope.onmessage = function (e) { scope.postMessage(think(e.data)); };
    return { think: think, move: move };
  }

  // ── AI on a worker (falls back to the page) ──────────────────────────
  const brain = (function () {
    let worker = null, local = null, seq = 0, waiting = null;
    function useLocal() {
      if (worker) { try { worker.terminate(); } catch (e) { /* ignore */ } }
      worker = null;
      if (!local) local = aiEngine(null);
      if (waiting) { const w = waiting; waiting = null; ask(w.rows, w.cap, w.cb); }
    }
    try {
      const src = '(' + aiEngine.toString() + ')(self);';
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onmessage = e => {
        const r = e.data;
        if (!waiting || r.id !== waiting.id) return;
        const cb = waiting.cb; waiting = null; cb(r);
      };
      worker.onerror = e => { if (e && e.preventDefault) e.preventDefault(); useLocal(); };
    } catch (e) { worker = null; }
    if (!worker) local = aiEngine(null);

    function ask(rows, cap, cb) {
      const id = ++seq;
      waiting = { id: id, rows: rows, cap: cap, cb: cb };
      if (worker) { worker.postMessage({ id: id, rows: rows, cap: cap }); return; }
      // no worker: think in a later task so the page can draw first (each search takes a few ms)
      setTimeout(() => {
        if (!waiting || waiting.id !== id) return;
        const r = local.think({ id: id, rows: rows, cap: Math.min(cap, 4) });
        waiting = null; cb(r);
      }, 16);
    }
    function cancel() { waiting = null; }
    return { ask: ask, cancel: cancel, busy: () => !!waiting };
  })();

  // ── storage ─────────────────────────────────────────────────────────
  const store = {
    get(k, d) { try { const v = localStorage.getItem(GAME_ID + ':' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(GAME_ID + ':' + k, JSON.stringify(v)); } catch (e) { /* blocked */ } },
  };

  // ── DOM ─────────────────────────────────────────────────────────────
  const $ = id => document.getElementById(id);
  const app = $('app'), boardEl = $('board'), cellsEl = $('cells'), tilesEl = $('tiles');
  const scoreEl = $('score'), bestEl = $('best'), gainEl = $('gain'), statusEl = $('status');
  const bigTileEl = $('bigtile'), hudModeName = $('hud-mode-name'), hudModeSub = $('hud-mode-sub');
  const hintEdge = $('hint-edge'), toastEl = $('toast');
  const btnHint = $('btn-hint'), hintLabel = $('hint-label'), btnAuto = $('btn-auto');
  const btnPause = $('btn-pause'), btnSound = $('btn-sound'), btnFs = $('btn-fullscreen');
  const startEl = $('start'), recordEl = $('record');
  const overlay = $('overlay'), ovTitle = $('ov-title'), ovText = $('ov-text');
  const ovPrimary = $('ov-primary'), ovSecondary = $('ov-secondary'), ovThird = $('ov-third');
  const speedBtns = Array.from(document.querySelectorAll('.speed-btn'));
  const srStatus = $('sr-status');
  const announce = msg => { srStatus.textContent = ''; requestAnimationFrame(() => { srStatus.textContent = msg; }); };

  // ── state ───────────────────────────────────────────────────────────
  let grid = [];                 // grid[r][c] = tile | null
  let tileSeq = 0;
  let score = 0, moves = 0, wonShown = false;
  let mode = 'play';             // play | watch
  let state = 'menu';            // menu | playing | paused | over
  let auto = false;
  let speed = store.get('speed', 1);
  if ([0, 1, 2].indexOf(speed) < 0) speed = 1;
  let soundOn = store.get('sound', true) !== false;
  let soundReady = false;
  let finishers = [];            // pending end-of-animation steps
  let autoTimer = 0, toastTimer = 0, hintFor = -1;
  let ovActions = {};
  let cellSize = 70, gap = 10;

  const cleanRecord = r => ({
    score: r && isFinite(r.score) && r.score > 0 ? Math.floor(r.score) : 0,
    tile: r && isFinite(r.tile) && r.tile > 0 ? Math.floor(r.tile) : 0,
  });
  const records = {
    play: cleanRecord(store.get('best', null)),
    watch: cleanRecord(store.get('best-ai', null)),
  };

  // ── sound ───────────────────────────────────────────────────────────
  let actx = null;
  function audio() {
    if (!soundOn) return null;
    if (!actx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try { actx = new AC(); } catch (e) { return null; }
    }
    if (actx.state === 'suspended') actx.resume();
    return actx;
  }
  function tone(f, dur, type, vol, delay) {
    const a = audio(); if (!a) return;
    const t = a.currentTime + (delay || 0);
    const o = a.createOscillator(), g = a.createGain();
    o.type = type || 'sine'; o.frequency.setValueAtTime(f, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol || 0.08, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
  }
  const sfx = {
    slide() { if (!(auto && speed === 2)) tone(300, 0.04, 'sine', 0.03); },
    merge(v) { const k = Math.log2(v); tone(260 * Math.pow(2, k / 6), 0.09, 'triangle', auto && speed === 2 ? 0.03 : 0.07); },
    win() { [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.25, 'triangle', 0.1, i * 0.1)); },
    over() { [392, 330, 262].forEach((f, i) => tone(f, 0.3, 'sine', 0.08, i * 0.13)); },
    click() { tone(660, 0.04, 'sine', 0.04); },
  };

  // ── board helpers ───────────────────────────────────────────────────
  function emptyCells() {
    const out = [];
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (!grid[r][c]) out.push([r, c]);
    return out;
  }
  function rows() {             // board for the AI: exponents packed in 16-bit rows
    const out = [0, 0, 0, 0];
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      const t = grid[r][c];
      if (t) out[r] |= Math.min(15, Math.log2(t.v)) << (4 * c);
    }
    return out;
  }
  function canMove() {
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      const t = grid[r][c];
      if (!t) return true;
      if (c + 1 < N && grid[r][c + 1] && grid[r][c + 1].v === t.v) return true;
      if (r + 1 < N && grid[r + 1][c] && grid[r + 1][c].v === t.v) return true;
    }
    return false;
  }
  function bigTile() {
    let m = 0;
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (grid[r][c]) m = Math.max(m, grid[r][c].v);
    return m;
  }

  // ── tiles on screen ────────────────────────────────────────────────
  function cls(v) { return v <= 8192 ? 'v' + v : 'vbig'; }
  function fontFor(v) {
    const d = String(v).length;
    return Math.round(cellSize * (d <= 2 ? 0.46 : d === 3 ? 0.38 : d === 4 ? 0.3 : 0.24)) + 'px';
  }
  function place(t) {
    const x = gap + t.c * (cellSize + gap), y = gap + t.r * (cellSize + gap);
    t.el.style.transform = 'translate(' + x + 'px,' + y + 'px)';
  }
  function paint(t) {
    t.face.className = 'tile-face ' + cls(t.v);
    t.face.textContent = t.v;
    t.face.style.fontSize = fontFor(t.v);
  }
  function makeTile(r, c, v, fresh) {
    const el = document.createElement('div');
    el.className = 'tile' + (fresh ? ' new' : '');
    const face = document.createElement('div');
    el.appendChild(face);
    const t = { id: ++tileSeq, r: r, c: c, v: v, el: el, face: face };
    paint(t); place(t);
    tilesEl.appendChild(el);
    grid[r][c] = t;
    return t;
  }
  function spawn() {
    const free = emptyCells();
    if (!free.length) return;
    const [r, c] = free[Math.floor(Math.random() * free.length)];
    makeTile(r, c, Math.random() < 0.9 ? 2 : 4, true);
  }
  function flush() {            // end running animations right away (fast play)
    const f = finishers; finishers = [];
    f.forEach(fn => fn());
  }

  // ── a move ──────────────────────────────────────────────────────────
  // dir: 0 up, 1 right, 2 down, 3 left
  function slide(dir) {
    flush();
    const vertical = dir === 0 || dir === 2;
    const toStart = dir === 0 || dir === 3;     // tiles go toward index 0
    let moved = false, gained = 0;
    const merges = [];
    for (let line = 0; line < N; line++) {
      const cells = [];
      for (let i = 0; i < N; i++) {
        const k = toStart ? i : N - 1 - i;
        cells.push(vertical ? [k, line] : [line, k]);
      }
      const list = cells.map(([r, c]) => grid[r][c]).filter(Boolean);
      cells.forEach(([r, c]) => { grid[r][c] = null; });
      let slot = 0;
      for (let i = 0; i < list.length; i++) {
        const t = list[i], next = list[i + 1];
        const [r, c] = cells[slot++];
        if (next && next.v === t.v) {
          if (t.r !== r || t.c !== c || next.r !== r || next.c !== c) moved = true;
          t.r = r; t.c = c; next.r = r; next.c = c;
          place(t); place(next);
          t.v *= 2; gained += t.v;
          merges.push([t, next]);
          grid[r][c] = t;
          i++;
        } else {
          if (t.r !== r || t.c !== c) moved = true;
          t.r = r; t.c = c; place(t);
          grid[r][c] = t;
        }
      }
    }
    if (!moved) return false;
    merges.forEach(([keep, gone]) => {
      let done = false;
      const finish = () => {
        if (done) return; done = true;
        gone.el.remove();
        paint(keep);
        keep.el.classList.remove('new', 'merged');
        void keep.el.offsetWidth;
        keep.el.classList.add('merged');
      };
      finishers.push(finish);
      setTimeout(() => { const i = finishers.indexOf(finish); if (i >= 0) finishers.splice(i, 1); finish(); }, animMs());
    });
    moves++;
    if (gained) {
      score += gained;
      gainEl.textContent = '+' + gained;
      gainEl.classList.remove('show'); void gainEl.offsetWidth; gainEl.classList.add('show');
      sfx.merge(Math.max.apply(null, merges.map(m => m[0].v)));
    } else sfx.slide();
    spawn();
    updateScore();
    return { gained: gained, merged: merges.map(m => m[0].v) };
  }
  function animMs() { return auto ? SPEED_ANIM[speed] : 110; }

  function updateScore() {
    scoreEl.textContent = score;
    const rec = records[mode];
    const tile = bigTile();
    if (score > rec.score || tile > rec.tile) {
      rec.score = Math.max(rec.score, score);
      rec.tile = Math.max(rec.tile, tile);
      store.set(mode === 'play' ? 'best' : 'best-ai', rec);
    }
    bestEl.textContent = rec.score;
    bigTileEl.textContent = tile;
  }

  function updateModePanel(forceAuto) {
    const aiOn = forceAuto !== undefined ? forceAuto : auto;
    if (mode === 'watch') {
      hudModeName.textContent = 'Watch the AI';
      hudModeSub.textContent = aiOn ? 'The computer is playing' : 'The computer plays on its own';
    } else if (aiOn) {
      hudModeName.textContent = 'Auto-play';
      hudModeSub.textContent = 'Move yourself to take over';
    } else {
      hudModeName.textContent = 'Play yourself';
      hudModeSub.textContent = 'Hint and Auto-play at your side';
    }
  }

  // after every move: win / game over / next AI step
  function afterMove(byAI) {
    clearHint();
    if (!byAI) setStatus(auto ? '' : 'Swipe or use the arrow keys.');
    if (!wonShown && bigTile() >= WIN) {
      wonShown = true;
      sfx.win();
      if (mode === 'play') {
        stopAuto();
        state = 'over';
        announce('You made 2048! Score ' + score + '. Keep going for an even bigger tile.');
        showActions('You made 2048!', 'Score ' + score + '. Keep going for an even bigger tile.', 'Keep going', keepGoing, 'Main menu', openMenu, 'New game', newGame);
        return;
      }
      toast('The AI reached 2048!');
      announce('The AI reached 2048! Score ' + score + '.');
    }
    if (!canMove()) {
      gameOver();
      return;
    }
    if (auto) scheduleAuto();
  }
  function keepGoing() { state = 'playing'; hideOverlay(); announce('Keep going. Score ' + score + ', largest tile ' + bigTile() + '.'); if (!canMove()) gameOver(); }

  function gameOver() {
    stopAuto();
    state = 'over';
    sfx.over();
    const rec = records[mode];
    const who = mode === 'watch' ? 'The AI scored ' : 'You scored ';
    const text = who + score + ', best tile ' + bigTile() + '.\nBest score: ' + rec.score;
    announce('Game over. ' + text.replace('\n', ' '));
    showActions('Game over', text, mode === 'watch' ? 'Watch again' : 'Play again', newGame, 'Main menu', openMenu, null, null);
  }

  // ── hint and auto-play ─────────────────────────────────────────────
  function setStatus(html) { statusEl.innerHTML = html; }
  function clearHint() {
    hintFor = -1;
    hintEdge.className = 'hint-edge hidden';
    hintLabel.textContent = 'Hint';
    btnHint.classList.remove('on');
  }
  function showDir(dir) {
    hintEdge.className = 'hint-edge d' + dir;
  }
  function hint() {
    if (state !== 'playing' || auto) return;
    const at = moves;
    hintLabel.textContent = 'Thinking…';
    brain.ask(rows(), 5, r => {
      if (state !== 'playing' || auto || moves !== at) { if (moves === at) clearHint(); return; }
      if (r.dir < 0) { clearHint(); return; }
      hintFor = r.dir;
      showDir(r.dir);
      hintLabel.textContent = ARROWS[r.dir] + ' ' + DIRS[r.dir];
      btnHint.classList.add('on');
      setStatus('The AI suggests <b>' + DIRS[r.dir].toLowerCase() + '</b> ' + ARROWS[r.dir]);
      announce('Hint: the AI suggests sliding ' + DIRS[r.dir].toLowerCase() + '. Score ' + score + ', largest tile ' + bigTile() + '.');
    });
  }
  function setAuto(on) {
    auto = on;
    btnAuto.setAttribute('aria-pressed', String(on));
    btnHint.disabled = on;
    document.documentElement.style.setProperty('--anim', animMs() + 'ms');
    clearTimeout(autoTimer);
    if (on) {
      clearHint();
      setStatus('The AI is playing. Make any move to take over.');
      announce('Auto-play on at ' + SPEEDS[speed].toLowerCase() + ' speed. Make any move to take over.');
      if (state === 'playing') scheduleAuto(0);
    } else {
      brain.cancel();
      setStatus('Swipe or use the arrow keys.');
      announce('Auto-play off. Score ' + score + ', largest tile ' + bigTile() + '.');
    }
    updateModePanel();
  }
  function stopAuto() { if (auto) setAuto(false); clearTimeout(autoTimer); brain.cancel(); }
  function scheduleAuto(delay) {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(autoStep, delay === undefined ? SPEED_DELAY[speed] : delay);
  }
  function autoStep() {
    if (!auto || state !== 'playing') return;
    const at = moves;
    brain.ask(rows(), SPEED_CAP[speed], r => {
      if (!auto || state !== 'playing' || moves !== at) return;
      if (r.dir < 0) { gameOver(); return; }
      if (speed < 2) showDir(r.dir);
      if (slide(r.dir)) afterMove(true);
      if (speed < 2 && auto) showDir(r.dir);
    });
  }
  function setSpeed(s, tell) {
    speed = s; store.set('speed', s);
    speedBtns.forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === s)));
    document.documentElement.style.setProperty('--anim', animMs() + 'ms');
    if (auto && state === 'playing' && !brain.busy()) scheduleAuto();
    if (tell) announce('Auto-play speed ' + SPEEDS[speed].toLowerCase() + '.');
  }

  // player move (keys, swipe)
  function playerMove(dir) {
    if (state !== 'playing') return;
    const wasAuto = auto;
    const res = slide(dir);
    if (!res) {
      announce('No tiles can slide ' + DIRS[dir].toLowerCase() + '.' + (wasAuto ? ' The AI keeps playing.' : ''));
      return;
    }
    if (wasAuto) { stopAuto(); toast('You took over'); }
    announce((wasAuto ? 'You took over. ' : '') + 'Slid ' + DIRS[dir].toLowerCase() +
      (res.merged.length ? ', merged ' + res.merged.join(' and ') + ' for ' + res.gained + ' points' : '') +
      '. Score ' + score + ', largest tile ' + bigTile() + '.');
    afterMove(false);
  }

  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 1300);
  }

  // ── layout ──────────────────────────────────────────────────────────
  function readSafe() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.appendChild(probe);
    const s = getComputedStyle(probe);
    const out = { t: parseFloat(s.paddingTop) || 0, r: parseFloat(s.paddingRight) || 0, b: parseFloat(s.paddingBottom) || 0, l: parseFloat(s.paddingLeft) || 0 };
    probe.remove();
    return out;
  }
  function layout() {
    // riserve per HUD/controlli: devono combaciare con i padding di .stage in style.css
    const W = app.clientWidth, H = app.clientHeight, s = readSafe();
    let size;
    if (W <= 640) size = Math.min(W - 32 - s.l - s.r, H - 302 - s.t - s.b);       // verticale
    else if (H <= 560) size = Math.min(W - 232 - s.l - s.r, H - 100 - s.t - s.b); // telefono orizzontale
    else if (W <= 1100) size = Math.min(W - 268 - s.l - s.r, H - 142 - s.t - s.b);
    else size = Math.min(W - 488 - s.l - s.r, H - 142 - s.t - s.b);               // desktop, due rotaie
    size = Math.max(200, Math.floor(Math.min(size, 620)));
    gap = Math.max(6, Math.round(size * 0.028));
    cellSize = (size - gap * (N + 1)) / N;
    const root = document.documentElement.style;
    root.setProperty('--size', size + 'px');
    root.setProperty('--cell-size', cellSize + 'px');
    if (!cellsEl.children.length) {
      for (let i = 0; i < N * N; i++) cellsEl.appendChild(document.createElement('div')).className = 'cell';
    }
    Array.from(cellsEl.children).forEach((el, i) => {
      el.style.transform = 'translate(' + (gap + (i % N) * (cellSize + gap)) + 'px,' + (gap + Math.floor(i / N) * (cellSize + gap)) + 'px)';
    });
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      const t = grid[r] && grid[r][c];
      if (t) { t.el.style.transition = 'none'; place(t); t.face.style.fontSize = fontFor(t.v); void t.el.offsetWidth; t.el.style.transition = ''; }
    }
  }

  // ── flow & panels ───────────────────────────────────────────────────
  function resetBoard() {
    flush();
    tilesEl.textContent = '';
    grid = [];
    for (let r = 0; r < N; r++) grid.push([null, null, null, null]);
    score = 0; moves = 0; wonShown = false;
    spawn(); spawn();
    clearHint();
    updateScore();
  }
  function newGame() {
    stopAuto();
    resetBoard();
    state = 'playing';
    hideOverlay();
    if (mode === 'watch') { announce('Watch the AI. A new game starts and the computer plays on its own.'); setAuto(true); }
    else { setStatus('Swipe or use the arrow keys.'); updateModePanel(); announce('New game. Two tiles on the board. Slide with the arrow keys, W A S D, or a swipe. Press H for a hint.'); }
  }
  function start(m) {
    mode = m;
    newGame();
  }
  function recordLine() {
    const p = records.play, w = records.watch, out = [];
    if (p.score) out.push('Your best: ' + p.score + ' (tile ' + p.tile + ')');
    if (w.score) out.push('AI best: ' + w.score + ' (tile ' + w.tile + ')');
    return out.join(' · ');
  }
  function openMenu() {
    stopAuto();
    state = 'menu';
    overlay.classList.add('hidden');
    startEl.classList.remove('hidden');
    startEl.scrollTop = 0;
    recordEl.textContent = recordLine();
    announce('Main menu. Play yourself, or watch the AI.' + (recordLine() ? ' ' + recordLine() + '.' : ''));
  }
  function showActions(title, text, primary, onPrimary, secondary, onSecondary, third, onThird) {
    ovTitle.textContent = title;
    ovText.textContent = text;
    ovPrimary.textContent = primary;
    ovSecondary.textContent = secondary || '';
    ovSecondary.classList.toggle('hidden', !secondary);
    ovThird.textContent = third || '';
    ovThird.classList.toggle('hidden', !third);
    ovActions = { primary: onPrimary, secondary: onSecondary, third: onThird };
    overlay.classList.remove('hidden');
    ovPrimary.focus();
  }
  function hideOverlay() { overlay.classList.add('hidden'); startEl.classList.add('hidden'); }
  function pause() {
    if (state !== 'playing') return;
    state = 'paused';
    clearTimeout(autoTimer);
    brain.cancel();
    const who = mode === 'watch' ? 'The AI has ' : 'Score ';
    announce('Paused. Score ' + score + ', largest tile ' + bigTile() + '.');
    showActions('Paused', who + score + (mode === 'watch' ? ' points.' : '') + ' · Best tile ' + bigTile(), 'Resume', resume, 'Main menu', openMenu, 'New game', newGame);
  }
  function resume() {
    if (state !== 'paused') return;
    state = 'playing';
    hideOverlay();
    announce('Resumed. Score ' + score + ', largest tile ' + bigTile() + '.');
    if (auto) scheduleAuto(200);
  }
  function setSound(on) {
    soundOn = on; store.set('sound', on);
    btnSound.setAttribute('aria-pressed', String(on));
    btnSound.setAttribute('aria-label', on ? 'Sound on' : 'Sound off');
    if (soundReady) announce(on ? 'Sound on.' : 'Sound off.');
  }

  // ── input ───────────────────────────────────────────────────────────
  const KEYS = { ArrowUp: 0, KeyW: 0, ArrowRight: 1, KeyD: 1, ArrowDown: 2, KeyS: 2, ArrowLeft: 3, KeyA: 3 };
  document.addEventListener('keydown', e => {
    const onButton = e.target && e.target.tagName === 'BUTTON';
    if ((e.code === 'Escape' || e.code === 'KeyP') && !e.repeat) {
      if (e.code === 'Escape' && fsElement()) return; // Esc esce dal fullscreen, niente pausa
      e.preventDefault();
      if (state === 'playing') pause(); else if (state === 'paused') resume();
      return;
    }
    if (e.code === 'KeyM' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) { setSound(!soundOn); return; }
    if (!startEl.classList.contains('hidden')) return;        // start screen: keys go to its buttons
    if (!overlay.classList.contains('hidden')) {
      if ((e.code === 'Enter' || e.code === 'Space') && !onButton) { e.preventDefault(); ovActions.primary && ovActions.primary(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code in KEYS) {
      e.preventDefault();
      if (onButton) e.target.blur();
      playerMove(KEYS[e.code]);
    } else if (e.code === 'Space') {
      e.preventDefault();
      if (onButton) e.target.blur();
      if (!e.repeat && state === 'playing') setAuto(!auto);
    } else if (e.code === 'KeyH' && !e.repeat) {
      hint();
    } else if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
      setSpeed(Number(e.code.slice(5)) - 1, true);
    } else if (e.code === 'KeyN' && !e.repeat && state === 'playing') {
      newGame();
    }
  });

  // swipe anywhere on the game (not on buttons, menu or panels)
  let swipe = null;
  app.addEventListener('pointerdown', e => {
    audio();
    if (e.target.closest('button, .pp-overlay, .pp-start')) return;
    swipe = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  function endSwipe(e) {
    if (!swipe || swipe.id !== e.pointerId) return;
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    swipe = null;
    const ad = Math.max(Math.abs(dx), Math.abs(dy));
    if (ad < 24) return;
    if (Math.abs(dx) > Math.abs(dy)) playerMove(dx > 0 ? 1 : 3); else playerMove(dy > 0 ? 2 : 0);
  }
  window.addEventListener('pointerup', endSwipe);
  window.addEventListener('pointercancel', () => { swipe = null; });
  app.addEventListener('contextmenu', e => e.preventDefault());

  function press(btn, fn) { btn.addEventListener('click', e => { audio(); sfx.click(); btn.blur(); fn(e); }); }
  speedBtns.forEach(b => press(b, () => setSpeed(Number(b.dataset.speed))));
  press($('btn-play'), () => start('play'));
  press($('btn-watch'), () => start('watch'));
  press(btnHint, hint);
  press(btnAuto, () => { if (state === 'playing') setAuto(!auto); });
  press(ovPrimary, () => ovActions.primary && ovActions.primary());
  press(ovSecondary, () => ovActions.secondary && ovActions.secondary());
  press(ovThird, () => ovActions.third && ovActions.third());
  press(btnPause, () => { if (state === 'playing') pause(); else if (state === 'paused') resume(); });
  press(btnSound, () => setSound(!soundOn));

  // ── fullscreen: pulsante rosso dentro il gioco, anche in menu ──
  // Safari iPhone non ha il fullscreen degli elementi: pulsante nascosto.
  // Se la richiesta viene rifiutata (iframe senza allowfullscreen) si nasconde.
  function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
  function fsSupported() {
    const el = document.documentElement;
    return !!((document.fullscreenEnabled || document.webkitFullscreenEnabled) &&
              (el.requestFullscreen || el.webkitRequestFullscreen));
  }
  function syncFs() { btnFs.setAttribute('aria-label', fsElement() ? 'Exit fullscreen' : 'Enter fullscreen'); }
  if (!fsSupported()) btnFs.classList.add('hidden');
  document.addEventListener('fullscreenchange', syncFs);
  document.addEventListener('webkitfullscreenchange', syncFs);
  press(btnFs, () => {
    try {
      let pr;
      if (fsElement()) pr = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen();
      else {
        const el = document.documentElement;
        pr = el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen();
      }
      if (pr && pr.catch) pr.catch(() => btnFs.classList.add('hidden'));
    } catch (err) { btnFs.classList.add('hidden'); }
  });

  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  window.addEventListener('blur', pause);
  window.addEventListener('resize', layout);
  window.addEventListener('orientationchange', layout);

  // deterministic boards for screenshots and headless checks: records are never written
  const ARRANGE = {
    1: { score: 1240, moves: 64, cells: [2,4,8,2, 4,16,32,4, 2,8,64,16, 0,4,128,256] },
    2: { score: 9860, moves: 212, mode: 'watch', cells: [2,4,8,16, 32,64,128,256, 512,256,128,64, 0,8,4,1024] },
    3: { score: 17420, moves: 301, cells: [1024,1024,4,2, 512,256,128,64, 32,16,8,4, 2,0,4,8] }
  };
  window.__2048WithAI = {
    arrange(n) {
      const a = ARRANGE[n]; if (!a) return false;
      stopAuto(); flush(); tilesEl.textContent = '';
      grid = []; for (let r = 0; r < N; r++) grid.push([null, null, null, null]);
      mode = a.mode || 'play'; score = a.score; moves = a.moves;
      wonShown = a.cells.some(v => v >= WIN);
      a.cells.forEach((v, i) => { if (v) makeTile(Math.floor(i / N), i % N, v, false); });
      state = 'playing'; hideOverlay(); clearHint(); layout();
      scoreEl.textContent = score;
      bestEl.textContent = Math.max(records[mode].score, score);
      bigTileEl.textContent = bigTile();
      if (mode === 'watch') {
        btnAuto.setAttribute('aria-pressed', 'true'); btnHint.disabled = true;
        setStatus('The AI is playing. Make any move to take over.');
        updateModePanel(true);
      } else {
        btnAuto.setAttribute('aria-pressed', 'false'); btnHint.disabled = false;
        setStatus('Swipe or use the arrow keys.');
        updateModePanel(false);
      }
      return true;
    },
    state() {
      const cells = [];
      for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) cells.push(grid[r][c] ? grid[r][c].v : 0);
      return { cells: cells, score: score, moves: moves, state: state, mode: mode,
               auto: auto, speed: speed, soundOn: soundOn, hintFor: hintFor, bigTile: bigTile() };
    }
  };

  // ── start ───────────────────────────────────────────────────────────
  setSound(soundOn); soundReady = true;
  setSpeed(speed);
  resetBoard();
  layout();
  openMenu();
})();
