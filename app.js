'use strict';

// ── Evidence-based program presets ───────────────────────────────────────────
// Protocol: Dorey RCT (BJGP 2004, BJU 2005)
// Pelvic floor: ~80% slow-twitch + ~20% fast-twitch
// Each session = slow holds block + fast flicks block (trains both fibre types)
// Target: 3 sessions/day, 12 weeks, 1:1 hold-to-rest ratio

const PROGRAMS = [
  {
    id: 'w1',
    icon: '🛏️',
    name: 'Week 1–2 · Beginner',
    desc: '3s hold · lying down · learn the movement',
    holdSecs: 3, slowReps: 8, fastReps: 8,
    defaultPos: 'lying',
  },
  {
    id: 'w3',
    icon: '🪑',
    name: 'Week 3–4 · Building',
    desc: '5s hold · sitting · build endurance',
    holdSecs: 5, slowReps: 10, fastReps: 10,
    defaultPos: 'sitting',
  },
  {
    id: 'w5',
    icon: '🧍',
    name: 'Week 5–8 · Standard',
    desc: '7s hold · standing · functional strength',
    holdSecs: 7, slowReps: 10, fastReps: 10,
    defaultPos: 'standing',
  },
  {
    id: 'w9',
    icon: '💪',
    name: 'Week 9–12 · Advanced',
    desc: '10s hold · standing · maximum hold',
    holdSecs: 10, slowReps: 10, fastReps: 10,
    defaultPos: 'standing',
  },
  {
    id: 'maint',
    icon: '✅',
    name: 'Maintenance',
    desc: '10s hold · any position · 2–3×/week',
    holdSecs: 10, slowReps: 10, fastReps: 10,
    defaultPos: 'standing',
  },
  {
    id: 'custom',
    icon: '⚙️',
    name: 'Custom',
    desc: 'Set your own durations',
    holdSecs: 5, slowReps: 10, fastReps: 10,
    defaultPos: 'lying',
  },
];

// Form cues spoken during the relax phase at specific reps
const FORM_CUES = {
  3: 'Keep breathing normally',
  6: 'Fully relax between squeezes',
  8: 'Almost done with slow holds',
};

// ── Storage ──────────────────────────────────────────────────────────────────

const store = {
  CFG_KEY: 'pft.config',
  LOG_KEY: 'pft.sessions',

  loadConfig() {
    try { return JSON.parse(localStorage.getItem(this.CFG_KEY)) || {}; } catch { return {}; }
  },
  saveConfig(cfg) {
    localStorage.setItem(this.CFG_KEY, JSON.stringify(cfg));
  },
  loadSessions() {
    try { return JSON.parse(localStorage.getItem(this.LOG_KEY)) || []; } catch { return []; }
  },
  appendSession(s) {
    const all = this.loadSessions();
    all.push(s);
    // cap at 500 entries to keep storage lean
    if (all.length > 500) all.splice(0, all.length - 500);
    localStorage.setItem(this.LOG_KEY, JSON.stringify(all));
  },
  clearAll() {
    localStorage.removeItem(this.CFG_KEY);
    localStorage.removeItem(this.LOG_KEY);
  },
};

// ── Audio ────────────────────────────────────────────────────────────────────

let _audioCtx = null;

function getAudioCtx() {
  if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (_audioCtx.state === 'suspended') _audioCtx.resume();
  return _audioCtx;
}

function playTone(freq, dur, when) {
  const ctx = getAudioCtx();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.4, when);
  gain.gain.exponentialRampToValueAtTime(0.001, when + dur);
  osc.start(when);
  osc.stop(when + dur + 0.05);
}

function softBeep()   { const c = getAudioCtx(); playTone(660, 0.18, c.currentTime); }
function squeezeBeep(){ const c = getAudioCtx(); playTone(880, 0.22, c.currentTime); }
function relaxBeep()  { const c = getAudioCtx(); playTone(550, 0.22, c.currentTime); }
function doneChime()  {
  const c = getAudioCtx(), t = c.currentTime;
  playTone(880, 0.2, t);
  playTone(1100, 0.2, t + 0.25);
  playTone(1320, 0.4, t + 0.5);
}

function say(text, delay = 0) {
  if (!('speechSynthesis' in window)) return;
  setTimeout(() => {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.0;
    u.pitch = 1.0;
    u.volume = 1.0;
    speechSynthesis.speak(u);
  }, delay);
}

// ── Wake Lock ────────────────────────────────────────────────────────────────

let _wakeLock = null;
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try { _wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
}
function releaseWakeLock() {
  if (_wakeLock) { _wakeLock.release(); _wakeLock = null; }
}

// ── Timer Engine ─────────────────────────────────────────────────────────────
// Session structure (Dorey protocol):
//   READY(5s) → SLOW BLOCK: [squeeze(hold) → relax(hold)] × slowReps
//             → BLOCK BREAK(30s)
//             → FAST BLOCK: [squeeze(1s) → relax(1s)] × fastReps
//             → DONE (show rating)

const engine = {
  // current session config (copied from UI at start)
  cfg: { holdSecs: 5, slowReps: 10, fastReps: 10, position: 'lying', programId: 'w3' },

  // state machine
  // phases: ready | slow_sq | slow_rx | block_break | fast_sq | fast_rx | done | paused
  phase: 'idle',
  savedPhase: null,   // for pause/resume
  rep: 1,             // current rep within block
  block: 'slow',      // 'slow' or 'fast'

  // wall-clock timing (robust against JS timer throttling)
  phaseStart: 0,
  phaseDurMs: 0,
  _interval: null,
  sessionStart: 0,

  get msLeft()       { return Math.max(0, this.phaseDurMs - (Date.now() - this.phaseStart)); },
  get secondsLeft()  { return Math.max(0, Math.ceil(this.msLeft / 1000)); },
  get progress()     { return this.phaseDurMs ? Math.min(1, (Date.now() - this.phaseStart) / this.phaseDurMs) : 1; },

  _begin(phase, secs) {
    this.phase = phase;
    this.phaseStart = Date.now();
    this.phaseDurMs = secs * 1000;
  },

  start(cfg) {
    this.cfg = { ...cfg };
    this.rep = 1;
    this.block = 'slow';
    this.sessionStart = Date.now();
    this._begin('ready', 5);
    this._interval = setInterval(() => this._tick(), 200);
    acquireWakeLock();
    ui.showView('timer-view');
    ui.updateTimer();
    say('Get ready to begin.');
  },

  _tick() {
    if (Date.now() - this.phaseStart >= this.phaseDurMs) {
      this._next();
    } else {
      ui.updateTimer();
    }
  },

  _next() {
    const { holdSecs, slowReps, fastReps } = this.cfg;

    switch (this.phase) {

      case 'ready':
        this.rep = 1;
        this._begin('slow_sq', holdSecs);
        squeezeBeep();
        say('Slow holds. Squeeze now.');
        break;

      case 'slow_sq':
        this._begin('slow_rx', holdSecs);
        relaxBeep();
        say('Relax.');
        // form cue during the relax breath
        if (FORM_CUES[this.rep]) say(FORM_CUES[this.rep], 1200);
        break;

      case 'slow_rx':
        if (this.rep < slowReps) {
          this.rep++;
          this._begin('slow_sq', holdSecs);
          squeezeBeep();
          if (this.rep > 1) say('Squeeze.');
        } else {
          // slow block done → break
          this._begin('block_break', 30);
          softBeep();
          say('Slow holds done. Thirty second rest before quick contractions.');
        }
        break;

      case 'block_break':
        this.rep = 1;
        this.block = 'fast';
        this._begin('fast_sq', 1);
        squeezeBeep();
        say('Quick contractions. Squeeze.');
        break;

      case 'fast_sq':
        // fast phase: just beeps, 1s each — no TTS (too short)
        this._begin('fast_rx', 1);
        relaxBeep();
        break;

      case 'fast_rx':
        if (this.rep < fastReps) {
          this.rep++;
          this._begin('fast_sq', 1);
          squeezeBeep();
        } else {
          this._finish();
        }
        break;
    }

    ui.updateTimer();
  },

  _finish() {
    clearInterval(this._interval);
    this._interval = null;
    this.phase = 'done';
    releaseWakeLock();
    doneChime();
    say('Session complete! Well done.', 800);
    ui.updateTimer();
    // short delay then show rating screen
    setTimeout(() => ui.showView('rating-view'), 1400);
  },

  pause() {
    if (this.phase === 'paused') {
      // resume: offset phaseStart by pause duration
      const pauseDur = Date.now() - this._pausedAt;
      this.phaseStart += pauseDur;
      this.phase = this.savedPhase;
      this._interval = setInterval(() => this._tick(), 200);
      acquireWakeLock();
    } else {
      this._pausedAt = Date.now();
      this.savedPhase = this.phase;
      this.phase = 'paused';
      clearInterval(this._interval);
      this._interval = null;
      releaseWakeLock();
    }
    ui.updateTimer();
  },

  stop() {
    clearInterval(this._interval);
    this._interval = null;
    this.phase = 'idle';
    releaseWakeLock();
    ui.showView('config-view');
  },

  saveSession(rating) {
    const durationSec = Math.round((Date.now() - this.sessionStart) / 1000);
    store.appendSession({
      ts:          Date.now(),
      programId:   this.cfg.programId,
      position:    this.cfg.position,
      holdSecs:    this.cfg.holdSecs,
      slowReps:    this.cfg.slowReps,
      fastReps:    this.cfg.fastReps,
      durationSec,
      rating,      // 1–4
    });
  },
};

// ── History ───────────────────────────────────────────────────────────────────

const history = {
  dateStr(ts) { return new Date(ts).toISOString().slice(0, 10); },
  today()     { return this.dateStr(Date.now()); },

  getStreak() {
    const sessions = store.loadSessions();
    if (!sessions.length) return 0;
    // collect unique days with ≥1 session
    const days = new Set(sessions.map(s => this.dateStr(s.ts)));
    let streak = 0;
    const d = new Date();
    // allow today or yesterday as current day (so waking up doesn't break streak)
    while (true) {
      const key = d.toISOString().slice(0, 10);
      if (days.has(key)) {
        streak++;
        d.setDate(d.getDate() - 1);
      } else {
        // give one grace day
        d.setDate(d.getDate() - 1);
        const prevKey = d.toISOString().slice(0, 10);
        if (streak === 0 && days.has(prevKey)) {
          // haven't done anything today yet, but yesterday was done — don't break streak
          d.setDate(d.getDate() - 1);
          while (true) {
            const k2 = d.toISOString().slice(0, 10);
            if (days.has(k2)) { streak++; d.setDate(d.getDate() - 1); }
            else break;
          }
        }
        break;
      }
    }
    return streak;
  },

  getTodayCount() {
    return store.loadSessions().filter(s => this.dateStr(s.ts) === this.today()).length;
  },

  getWeekData() {
    // returns array of 7 {label, count} objects, oldest first
    const sessions = store.loadSessions();
    const result = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      const label = i === 0 ? 'Today' : ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getDay()];
      const count = sessions.filter(s => this.dateStr(s.ts) === key).length;
      result.push({ label, count, isToday: i === 0 });
    }
    return result;
  },

  getWeekCompliance() {
    const data = this.getWeekData();
    const achieved = data.filter(d => d.count >= 3).length;
    return Math.round((achieved / 7) * 100);
  },

  exportCSV() {
    const sessions = store.loadSessions();
    if (!sessions.length) { alert('No sessions to export yet.'); return; }
    const header = 'date,time,program,position,hold_secs,slow_reps,fast_reps,duration_sec,rating';
    const rows = sessions.map(s => {
      const dt = new Date(s.ts);
      return [
        dt.toISOString().slice(0, 10),
        dt.toTimeString().slice(0, 8),
        s.programId || '',
        s.position  || '',
        s.holdSecs  || '',
        s.slowReps  || '',
        s.fastReps  || '',
        s.durationSec || '',
        s.rating    || '',
      ].join(',');
    });
    const csv = [header, ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pelvic-sessions-${this.today()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  },

  renderStats() {
    const streak = this.getStreak();
    const todayN = this.getTodayCount();
    const total  = store.loadSessions().length;
    document.getElementById('stat-streak').textContent = streak;
    document.getElementById('stat-today').textContent  = `${Math.min(todayN, 3)}/3`;
    document.getElementById('stat-total').textContent  = total;
    document.getElementById('week-pct').textContent    = `${this.getWeekCompliance()}% compliance`;
  },

  renderChart() {
    const canvas = document.getElementById('week-chart');
    const dpr    = window.devicePixelRatio || 1;
    const W = canvas.offsetWidth;
    const H = 90;
    canvas.width  = W * dpr;
    canvas.height = H * dpr;
    canvas.style.height = H + 'px';

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);

    const data    = this.getWeekData();
    const pad     = { top: 10, bottom: 24, left: 8, right: 8 };
    const barW    = (W - pad.left - pad.right) / data.length;
    const maxBars = 3; // target sessions per day
    const chartH  = H - pad.top - pad.bottom;

    // draw target line at 3 sessions
    const targetY = pad.top + 0; // top = 3 sessions
    ctx.strokeStyle = '#333';
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, targetY);
    ctx.lineTo(W - pad.right, targetY);
    ctx.stroke();
    ctx.setLineDash([]);

    data.forEach((day, i) => {
      const x = pad.left + i * barW;
      const fillH = Math.min(day.count, maxBars) / maxBars * chartH;
      const y = pad.top + (chartH - fillH);
      const bw = barW - 6;
      const bx = x + 3;
      const br = 4;

      // bar
      ctx.fillStyle = day.isToday ? '#ff6b35' : (day.count >= 3 ? '#4caf50' : '#2a2a2a');
      if (day.count > 0) {
        roundRect(ctx, bx, y, bw, fillH, br);
        ctx.fill();
      } else {
        ctx.fillStyle = '#222';
        roundRect(ctx, bx, pad.top + chartH - 4, bw, 4, 2);
        ctx.fill();
      }

      // label
      ctx.fillStyle = day.isToday ? '#ff6b35' : '#555';
      ctx.font = `${dpr > 1 ? 10 : 9}px -apple-system, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(day.label, bx + bw / 2, H - 6);
    });
  },

  renderSessions() {
    const el = document.getElementById('session-list');
    const sessions = store.loadSessions().slice().reverse().slice(0, 20);
    if (!sessions.length) {
      el.innerHTML = '<p class="empty-msg">No sessions yet. Start training!</p>';
      return;
    }
    const RATINGS = ['', '😣', '😐', '🙂', '💪'];
    const POS_LABELS = { lying: '🛏️', sitting: '🪑', standing: '🧍' };

    el.innerHTML = sessions.map(s => {
      const dt = new Date(s.ts);
      const dateStr = dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const timeStr = dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const prog = PROGRAMS.find(p => p.id === s.programId);
      const posIcon = POS_LABELS[s.position] || '';
      return `<div class="session-item">
        <div class="s-date">${dateStr}<br>${timeStr}</div>
        <div class="s-info">${posIcon} ${s.holdSecs}s hold · ${s.slowReps}+${s.fastReps} reps</div>
        <div class="s-tag">${prog ? prog.icon : ''}${prog ? ' ' + prog.id.toUpperCase() : ''}</div>
        <div class="s-rating">${RATINGS[s.rating] || ''}</div>
      </div>`;
    }).join('');
  },

  render() {
    this.renderStats();
    this.renderChart();
    this.renderSessions();
  },
};

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

// ── UI ────────────────────────────────────────────────────────────────────────

const ui = {
  // show a view within #tab-train
  showView(id) {
    document.querySelectorAll('#tab-train .view').forEach(v => v.classList.remove('active'));
    document.getElementById(id).classList.add('active');
  },

  // switch top-level tabs
  showTab(id) {
    document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === id));
    document.getElementById(`tab-${id}`).classList.add('active');
    if (id === 'history') history.render();
  },

  updateTimer() {
    const { phase, rep, cfg, secondsLeft, progress, block } = engine;

    const BLOCK_LABEL  = document.getElementById('block-label');
    const PHASE_LABEL  = document.getElementById('phase-label');
    const COUNTDOWN    = document.getElementById('countdown');
    const PROG_LABEL   = document.getElementById('progress-label');
    const PROG_BAR     = document.getElementById('progress-bar');
    const REMINDER     = document.getElementById('form-reminder');
    const PAUSE_BTN    = document.getElementById('pause-btn');

    const isSlow  = ['slow_sq','slow_rx'].includes(phase) || phase === 'ready';
    const isFast  = ['fast_sq','fast_rx'].includes(phase);
    const isBreak = phase === 'block_break';
    const isPaused= phase === 'paused';
    const isSqueeze = phase === 'slow_sq' || phase === 'fast_sq';
    const isRelax   = phase === 'slow_rx' || phase === 'fast_rx';

    // block label
    if (isBreak)  { BLOCK_LABEL.textContent = 'REST BETWEEN BLOCKS'; BLOCK_LABEL.className = 'break'; }
    else if (isFast) { BLOCK_LABEL.textContent = 'QUICK CONTRACTIONS';  BLOCK_LABEL.className = 'fast'; }
    else          { BLOCK_LABEL.textContent = 'SLOW HOLDS';           BLOCK_LABEL.className = 'slow'; }

    // phase label
    if (phase === 'ready')  { PHASE_LABEL.textContent = 'GET READY'; PHASE_LABEL.className = 'rest'; }
    else if (isSqueeze)     { PHASE_LABEL.textContent = 'SQUEEZE';   PHASE_LABEL.className = 'squeeze'; }
    else if (isRelax)       { PHASE_LABEL.textContent = 'RELAX';     PHASE_LABEL.className = 'relax'; }
    else if (isBreak)       { PHASE_LABEL.textContent = 'REST';      PHASE_LABEL.className = 'rest'; }
    else if (isPaused)      { PHASE_LABEL.textContent = 'PAUSED';    PHASE_LABEL.className = 'paused'; }
    else if (phase === 'done') { PHASE_LABEL.textContent = 'DONE';   PHASE_LABEL.className = 'squeeze'; }

    // countdown
    COUNTDOWN.textContent = phase === 'done' ? '✓' : secondsLeft;

    // progress sub-label
    if (phase === 'ready')    PROG_LABEL.textContent = 'Starting in…';
    else if (isBreak)         PROG_LABEL.textContent = `Rest · ${secondsLeft}s until quick contractions`;
    else if (isSlow)          PROG_LABEL.textContent = `Slow hold · Rep ${rep} of ${cfg.slowReps}`;
    else if (isFast)          PROG_LABEL.textContent = `Quick · Rep ${rep} of ${cfg.fastReps}`;
    else if (phase === 'done') PROG_LABEL.textContent = 'Session complete!';
    else PROG_LABEL.textContent = '';

    // progress bar
    const pct = (1 - progress) * 100;
    PROG_BAR.style.width = pct + '%';
    PROG_BAR.className = isRelax ? 'relax' : isBreak ? 'rest' : isFast ? 'fast' : '';

    // form reminder (only show during slow relax)
    REMINDER.textContent = (phase === 'slow_rx' && FORM_CUES[rep]) ? FORM_CUES[rep] : '';

    // pause button
    PAUSE_BTN.textContent = isPaused ? 'Resume' : 'Pause';
  },

  updateTodayStatus() {
    const n = history.getTodayCount();
    const dots = document.getElementById('today-dots');
    const txt  = document.getElementById('today-text');
    dots.innerHTML = [1,2,3].map(i => `<div class="dot${i <= n ? ' done' : ''}"></div>`).join('');
    txt.textContent = `${n} / 3 sessions today`;
    // also update stat-today if visible
    document.getElementById('stat-today').textContent = `${Math.min(n,3)}/3`;
  },
};

// ── Config UI ──────────────────────────────────────────────────────────────────

let activeProgramId = 'w3';
let activePosition  = 'lying';
let customCfg = { holdSecs: 5, slowReps: 10, fastReps: 10 };

function buildProgramList() {
  const saved = store.loadConfig();
  activeProgramId = saved.programId || 'w3';
  activePosition  = saved.position  || 'lying';
  if (saved.custom) customCfg = { ...customCfg, ...saved.custom };

  const container = document.getElementById('program-list');
  container.innerHTML = PROGRAMS.map(p => `
    <button class="prog-btn${p.id === activeProgramId ? ' active' : ''}" data-pid="${p.id}">
      <span class="prog-icon">${p.icon}</span>
      <span class="prog-info">
        <div class="prog-name">${p.name}</div>
        <div class="prog-desc">${p.desc}</div>
      </span>
      <span class="prog-check">✓</span>
    </button>
  `).join('');

  // set position picker
  document.querySelectorAll('.pos-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.pos === activePosition);
  });

  syncCustomVisibility();
  syncCustomSliders();
}

function syncCustomVisibility() {
  const cs = document.getElementById('custom-settings');
  cs.classList.toggle('hidden', activeProgramId !== 'custom');
}

function syncCustomSliders() {
  document.getElementById('hold').value         = customCfg.holdSecs;
  document.getElementById('hold-val').textContent = customCfg.holdSecs + 's';
  document.getElementById('slow-reps').value    = customCfg.slowReps;
  document.getElementById('slow-reps-val').textContent = customCfg.slowReps;
  document.getElementById('fast-reps').value    = customCfg.fastReps;
  document.getElementById('fast-reps-val').textContent = customCfg.fastReps;
}

function getSessionConfig() {
  const prog = PROGRAMS.find(p => p.id === activeProgramId) || PROGRAMS[1];
  const cfg = {
    programId: activeProgramId,
    position:  activePosition,
    holdSecs:  activeProgramId === 'custom' ? customCfg.holdSecs : prog.holdSecs,
    slowReps:  activeProgramId === 'custom' ? customCfg.slowReps : prog.slowReps,
    fastReps:  activeProgramId === 'custom' ? customCfg.fastReps : prog.fastReps,
  };
  return cfg;
}

// ── Event Listeners ────────────────────────────────────────────────────────────

function initEvents() {
  // Tab switching
  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => ui.showTab(btn.dataset.tab));
  });

  // Program selection
  document.getElementById('program-list').addEventListener('click', e => {
    const btn = e.target.closest('.prog-btn');
    if (!btn) return;
    activeProgramId = btn.dataset.pid;
    document.querySelectorAll('.prog-btn').forEach(b => b.classList.toggle('active', b.dataset.pid === activeProgramId));
    syncCustomVisibility();
    // auto-set position for non-custom
    const prog = PROGRAMS.find(p => p.id === activeProgramId);
    if (prog && activeProgramId !== 'custom') {
      activePosition = prog.defaultPos;
      document.querySelectorAll('.pos-btn').forEach(b => b.classList.toggle('active', b.dataset.pos === activePosition));
    }
    store.saveConfig({ programId: activeProgramId, position: activePosition, custom: customCfg });
  });

  // Position picker
  document.getElementById('position-picker').addEventListener('click', e => {
    const btn = e.target.closest('.pos-btn');
    if (!btn) return;
    activePosition = btn.dataset.pos;
    document.querySelectorAll('.pos-btn').forEach(b => b.classList.toggle('active', b.dataset.pos === activePosition));
    store.saveConfig({ programId: activeProgramId, position: activePosition, custom: customCfg });
  });

  // Custom sliders
  function bindSlider(id, valId, key, suffix) {
    document.getElementById(id).addEventListener('input', e => {
      const v = parseInt(e.target.value, 10);
      document.getElementById(valId).textContent = v + (suffix || '');
      customCfg[key] = v;
      store.saveConfig({ programId: activeProgramId, position: activePosition, custom: customCfg });
    });
  }
  bindSlider('hold',      'hold-val',      'holdSecs', 's');
  bindSlider('slow-reps', 'slow-reps-val', 'slowReps', '');
  bindSlider('fast-reps', 'fast-reps-val', 'fastReps', '');

  // Start session
  document.getElementById('start-btn').addEventListener('click', () => {
    getAudioCtx(); // unlock audio on first gesture
    engine.start(getSessionConfig());
  });

  // Pause / Stop
  document.getElementById('pause-btn').addEventListener('click', () => engine.pause());
  document.getElementById('stop-btn').addEventListener('click', () => engine.stop());

  // Rating buttons
  document.querySelectorAll('.rating-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const rating = parseInt(btn.dataset.rating, 10);
      engine.saveSession(rating);
      ui.showView('config-view');
      ui.updateTodayStatus();
    });
  });

  // History: export & clear
  document.getElementById('export-btn').addEventListener('click', () => history.exportCSV());
  document.getElementById('clear-btn').addEventListener('click', () => {
    if (confirm('Delete all session history? This cannot be undone.')) {
      store.clearAll();
      buildProgramList();
      ui.updateTodayStatus();
      history.render();
    }
  });

  // Re-render chart on resize (canvas needs pixel recalculation)
  window.addEventListener('resize', () => {
    if (document.getElementById('tab-history').classList.contains('active')) {
      history.renderChart();
    }
  });
}

// ── Init ───────────────────────────────────────────────────────────────────────

function init() {
  buildProgramList();
  initEvents();
  ui.updateTodayStatus();
}

init();

// ── Service Worker ─────────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
