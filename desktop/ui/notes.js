// NOTIQ desktop: the home and notes window, which also does the recording (it stays open, hidden, while notes are taken).
// A recording takes what the PC plays (system sound) and, if chosen, the microphone, plus frames of the chosen window
// ("video or screen" notes), cut into batches on the recording's own clock. Batches go to the built-in CueNote server
// (same AI notes as the extension), and the notes, screenshots, diagram or meeting summary are saved on this PC.
import { createNotesApi, downloadBlob } from '/shared/notes-api.js';
import { createNotesDocView } from '/shared/notes-doc.js';
import { renderMermaid } from '/shared/diagram.js';
import { fmt } from '/shared/format.js';

const api = createNotesApi('', { appName: 'NOTIQ' });
const $ = (id) => document.getElementById(id);
const PAGE = 'cuenote-desktop://recording';
const TARGET_RATE = 16000;
const FRAME_CHANGE_THRESHOLD = 6;
const RETRY_WAITS_SEC = [30, 90];
const RETRYABLE = ['busy', 'unreachable', 'provider_error', 'bad_response'];
const cleanError = (err) => String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const state = {
  doc: null,            // the notes being shown (the live recording, or one opened from the list)
  live: null,           // the recording being taken: { id, doc, session, mode, ... } (null when none)
  capture: null,        // media of the live recording
  queue: [],
  processing: false,
  retryWaiting: 0,
  finishing: false,
  settings: null,
};

// ---- Saving --------------------------------------------------------------------------------------
let saving = Promise.resolve();
const save = (doc) => (saving = saving.then(() => window.cuenote.saveRecording(doc.id, doc)).catch((err) => showError(`Notes could not be saved (${cleanError(err)}).`)));
const showError = (m) => { $('error').textContent = m; };
const showInfo = (m) => { $('info').textContent = m; };

// ---- The notes view ---------------------------------------------------------------------------------
const docView = createNotesDocView($('notes-doc'), {
  onSeek: () => {},   // a recording has no video to jump into
  imageFor: (img) => (state.doc ? window.cuenote.loadImage(state.doc.id, img) : Promise.resolve(null)),
});

// Window titles as shown: without a browser's unread count "(12) " or its own name at the end.
const cleanTitle = (t) => String(t ?? '').replace(/^\(\d+\)\s*/, '').replace(/\s+[-–—]\s+(Google Chrome|Microsoft​?\s?Edge|Mozilla Firefox|Brave|Opera)$/i, '').trim() || 'Untitled session';
const KIND_LABEL = { meeting: 'Meeting', recording: 'Video or screen', video: 'Video' };
const durationText = (sec) => {
  const s = Math.max(0, Math.round(sec ?? 0));
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
};
const dateText = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const ICONS = {
  meeting: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M16 5.2a3 3 0 0 1 0 5.6M18 14.2a5 5 0 0 1 2.5 4.8"/></svg>',
  video: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M10 9l4 2-4 2z" fill="currentColor"/></svg>',
};

function render() {
  const doc = state.doc;
  const live = state.live && doc && state.live.id === doc.id;
  const c = state.capture;
  const busy = !!c || state.finishing;
  // Home (nothing open) or a session (the live recording, or saved notes); both stay hidden while the Activity view
  // (activity.js, body[data-view="activity"]) is open.
  const activityOpen = document.body.dataset.view === 'activity';
  $('home').hidden = activityOpen || !!doc;
  $('session').hidden = activityOpen || !doc;
  $('nav-home').setAttribute('aria-current', !activityOpen && !doc ? 'page' : 'false');
  $('nav-session').setAttribute('aria-current', !activityOpen && doc ? 'page' : 'false');
  $('nav-home').disabled = busy;
  $('nav-session').disabled = !doc && !lastDoc;
  $('title').textContent = doc ? cleanTitle(doc.title) : 'NOTIQ';
  $('title').title = doc?.recordedFrom ?? '';

  // The status chip in the top bar.
  const st = $('state');
  st.className = '';
  if (live && c) {
    st.className = c.paused ? 'paused' : 'on';
    st.innerHTML = '';
    if (!c.paused) st.append(Object.assign(document.createElement('span'), { className: 'rec-dot' }));
    st.append(`${c.paused ? 'Paused' : 'Taking notes'} · ${doc.kind === 'meeting' ? 'Meeting' : 'Video or screen'}`);
  } else if (state.finishing) {
    st.className = 'busy';
    st.textContent = doc?.kind === 'meeting' ? 'Finishing: the last notes, then the meeting summary…' : 'Finishing: the last notes, then the diagram…';
  } else if (doc?.finishedAt) {
    st.className = 'saved';
    st.textContent = 'Notes finished and saved on this PC';
  } else if (doc) {
    st.className = 'saved';
    st.textContent = 'Saved on this PC';
  } else {
    st.textContent = 'Not taking notes';
  }

  // The live recording panel: time, what is recorded, Pause/Resume and Stop.
  $('live').hidden = !(live && c);
  if (live && c) {
    $('rec-time').textContent = fmt(elapsed());
    $('live-badge').className = `live-badge${c.paused ? ' paused' : ''}`;
    $('live-label').textContent = c.paused ? 'Paused' : 'Recording';
    $('live-what').textContent = `${doc.kind === 'meeting' ? 'Meeting' : 'Video or screen'} · ${doc.recordedFrom ?? ''}`;
    $('pause-label').textContent = c.paused ? 'Resume' : 'Pause';
    $('pause').title = c.paused ? 'Resume notes' : 'Pause notes';
    $('pause-svg').innerHTML = c.paused ? '<path d="M7 5l12 7-12 7z"/>' : '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>';
    const chip = (id, on, text) => { const el = $(id); el.className = `chip ${on ? 'on' : 'off'}`; el.lastChild.textContent = text; };
    chip('chip-sound', c.soundOk, c.soundOk ? 'PC sound' : 'PC sound off');
    chip('chip-mic', !!c.mic, c.mic ? 'Microphone' : 'Microphone off');
    const pics = doc.kind === 'meeting' ? 'Speaker view' : (c.finder ? 'Video screenshots' : 'Window screenshots');
    chip('chip-pics', !!c.video, c.video ? pics : `${pics} off`);
    const making = state.processing || state.queue.length > 0;
    const left = Math.max(0, Math.ceil(c.batchSec - (elapsed() - (c.seg?.start ?? elapsed()))));
    $('gen-chip').className = `chip${making ? ' on' : ''}`;
    $('gen-text').textContent = making ? 'Writing notes…' : c.paused ? 'Notes paused' : `Next notes in ${fmt(left)}`;
  }
  $('pause').hidden = !c;
  $('stop').hidden = !c;
  $('start').disabled = busy;
  $('hero-start').disabled = busy;
  for (const b of document.querySelectorAll('.session')) b.disabled = busy;

  // An open session: when, how long, what kind, from where.
  const meta = $('doc-meta');
  meta.replaceChildren();
  if (doc) {
    const add = (text) => { if (text) meta.append(Object.assign(document.createElement('span'), { textContent: text })); };
    add(dateText(doc.createdAt));
    add(live ? durationText(elapsed()) : doc.durationSec ? durationText(doc.durationSec) : '');
    add(KIND_LABEL[doc.kind] ?? '');
    add(doc.recordedFrom ? `From ${doc.recordedFrom}` : '');
    add(doc.sections.length ? `${doc.sections.length} ${doc.sections.length === 1 ? 'section' : 'sections'}` : '');
  }
  for (const b of document.querySelectorAll('[data-export]')) b.disabled = !doc || (!doc.sections.length && !doc.learnerNotes.length);
  $('folder').disabled = !doc;
  $('add-note').hidden = !doc;
  for (const b of document.querySelectorAll('.session')) b.setAttribute('aria-current', String(!!doc && b.dataset.id === doc.id));

  const status = [];
  if (live && (state.processing || state.queue.length)) status.push({ kind: 'making', text: 'Making your notes…' });
  if (live && c && !c.paused) {
    const left = Math.max(0, Math.ceil(c.batchSec - (elapsed() - (c.seg?.start ?? elapsed()))));
    status.push({ kind: 'listening', text: doc.sections.length ? (doc.kind === 'meeting' ? 'Listening to the meeting' : 'Watching the window') : 'Listening for the first notes…', countdown: left });
  }
  docView.render({
    sections: doc?.sections ?? [], learnerNotes: doc?.learnerNotes ?? [], filter: 'all', status, activeT: null,
    follow: !!live, animate: !!live && !!state.processing, empty: doc ? 'No notes yet.' : '',
  });
  renderSummary(doc?.summary, doc?.kind === 'meeting');
  renderDiagram(doc?.diagram);
}

function renderSummary(s, meeting) {
  $('summary-card').hidden = !s || !meeting;
  if (!s) return;
  const box = $('summary-body');
  box.replaceChildren();
  const add = (tag, text, cls) => { const n = document.createElement(tag); if (cls) n.className = cls; n.textContent = text; box.append(n); return n; };
  if (s.overview) add('p', s.overview, 'small');
  const list = (title, items) => {
    if (!items?.length) return;
    add('h4', title);
    const ul = add('ul', '');
    for (const i of items) { const li = document.createElement('li'); li.textContent = i; ul.append(li); }
  };
  list('Decisions', s.decisions);
  list('Action items', (s.actionItems ?? []).map((a) => `${a.task} (owner: ${a.owner}; due: ${a.due})`));
  list('Open questions', s.openQuestions);
  // Who said what: each person's contribution and main points.
  if (s.byPerson?.length) {
    add('h4', 'Who said what');
    for (const p of s.byPerson) {
      const who = add('p', '', 'small who');
      who.append(Object.assign(document.createElement('strong'), { textContent: `${p.name}: ` }), document.createTextNode(p.summary));
      if (p.points?.length) {
        const ul = add('ul', '', 'small');
        for (const t of p.points) ul.append(Object.assign(document.createElement('li'), { textContent: t }));
      }
    }
  }
}

let shownDiagram = null;
function renderDiagram(d) {
  $('diagram-card').hidden = !d;
  if (!d || d.source === shownDiagram) return;
  shownDiagram = d.source;
  $('diagram-title').textContent = d.title;
  renderMermaid($('diagram'), d.source).catch((err) => { $('diagram').textContent = `Diagram could not be shown: ${err.message}`; });
}

// Recent sessions: one card per saved recording (title, when, how long, what kind).
let lastDoc = null;
async function refreshHistory() {
  const list = await window.cuenote.recordings();
  const box = $('history');
  box.replaceChildren();
  $('history-count').textContent = list.length ? String(list.length) : '';
  if (!list.length) {
    box.innerHTML = '<div class="rail-empty"><b>No sessions yet</b>Meetings and videos you capture appear here, saved on this PC.</div>';
    return;
  }
  for (const r of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'session';
    b.dataset.id = r.id;
    b.setAttribute('role', 'listitem');
    const meeting = r.kind === 'meeting';
    const kind = Object.assign(document.createElement('span'), { className: `kind ${meeting ? 'meeting' : 'video'}`, innerHTML: meeting ? ICONS.meeting : ICONS.video });
    const text = document.createElement('span');
    const parts = [new Date(r.createdAt).toLocaleDateString([], { day: 'numeric', month: 'short' }), r.durationSec ? durationText(r.durationSec) : null, KIND_LABEL[r.kind] ?? null];
    text.append(Object.assign(document.createElement('span'), { className: 't', textContent: cleanTitle(r.title) }),
      Object.assign(document.createElement('span'), { className: 'm', textContent: parts.filter(Boolean).join(' · ') }));
    b.title = r.recordedFrom ? `${r.title} (from ${r.recordedFrom})` : r.title;
    b.append(kind, text);
    b.addEventListener('click', () => openSession(r.id));
    box.append(b);
  }
  render();
}
async function openSession(id) {
  if (state.capture || state.finishing) return;
  const doc = await window.cuenote.loadRecording(id);
  if (!doc) return;
  state.doc = lastDoc = doc;
  shownDiagram = null;
  showError('');
  showInfo('');
  $('scroll').scrollTop = 0;
  render();
}
$('nav-home').addEventListener('click', () => { if (state.capture || state.finishing) return; state.doc = null; showError(''); showInfo(''); render(); });
$('nav-session').addEventListener('click', () => { if (!state.doc && lastDoc) { state.doc = lastDoc; shownDiagram = null; render(); } });

// ---- Recording ---------------------------------------------------------------------------------------
function elapsed() {
  const c = state.capture;
  if (!c) return state.live?.lastT ?? 0;
  return c.base + (c.paused ? 0 : (performance.now() - c.since) / 1000);
}

/** Mono chunks at inRate as 16 kHz samples (simple averaging). */
function to16k(chunks, inRate) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const ratio = inRate / TARGET_RATE;
  const out = new Float32Array(Math.floor(total / ratio));
  let ci = 0, offset = 0;
  const sampleAt = (i) => {
    while (ci < chunks.length && i - offset >= chunks[ci].length) { offset += chunks[ci].length; ci++; }
    return ci < chunks.length ? chunks[ci][i - offset] : 0;
  };
  for (let o = 0; o < out.length; o++) {
    const from = Math.floor(o * ratio), to = Math.min(total, Math.floor((o + 1) * ratio));
    let sum = 0;
    for (let i = from; i < to; i++) sum += sampleAt(i);
    out[o] = sum / Math.max(1, to - from);
  }
  return out;
}

/** The PC's sound and the microphone (each at its own rate) mixed into one 16 kHz track. */
function mix16k(parts) {
  const tracks = parts.filter((p) => p.chunks.length).map((p) => to16k(p.chunks, p.rate));
  const out = new Float32Array(Math.max(0, ...tracks.map((t) => t.length)));
  for (const t of tracks) for (let i = 0; i < t.length; i++) out[i] += t[i];
  return out;
}

function encodeWav(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + pcm.byteLength);
  const dv = new DataView(buf);
  const str = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); dv.setUint32(4, 36 + pcm.byteLength, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, TARGET_RATE, true); dv.setUint32(28, TARGET_RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, pcm.byteLength, true);
  new Int16Array(buf, 44).set(pcm);
  return buf;
}
const toBase64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// Frames of the chosen window: a light copy for the AI (at most 960 px wide) and the full one for the notes.
function thumbnail(video, canvas, crop = null) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (crop) ctx.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);
  else ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const g = new Uint8Array(canvas.width * canvas.height);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
  return g;
}
// crop: { x, y, w, h } in window pixels (just the video), or null for the whole window.
function grab(video, maxWidth, quality, crop = null) {
  const src = crop ?? { x: 0, y: 0, w: video.videoWidth, h: video.videoHeight };
  const w = Math.min(maxWidth, src.w), h = Math.round(w * src.h / src.w);
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  c.getContext('2d').drawImage(video, src.x, src.y, src.w, src.h, 0, 0, w, h);
  return { mime: 'image/jpeg', data: c.toDataURL('image/jpeg', quality).split(',')[1], w, h };
}
const meanDiff = (a, b) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]); return sum / a.length; };

// ---- Just the video: screenshots cropped to the part of the window that keeps changing ----------------------
// Works on any site or app, with no AI. Once a second the window is shrunk to a 256-wide grid and compared with the
// second before; each cell remembers how recently it changed (for a few minutes). The playing video is the biggest
// area that has been changing; the browser bars, the page, comments and sidebars stay still. Its sides are moved out to
// the video's visible border, since parts of a video can stay still (a slide's plain margin).
// To be safe, the crop is used only when the area has stayed the same for 3 seconds and everything around it on all
// four sides has stayed still (or is the window's edge). Anything else (full screen, another tab, an area still
// growing) keeps the whole window, as before. Scrolling moves the area with the page.
const FINDER_W = 256;
const FINDER_MEMORY = 0.995; // per second: a change counts as recent for about 2 minutes (1 fades below 0.5)
function newVideoFinder() {
  return { gw: 0, gh: 0, canvas: document.createElement('canvas'), last: null, heat: null, box: null, confirmed: null, steady: 0, ready: false, lostAt: performance.now(), second: 0, unsettledUntil: 0 };
}
/** The page scrolled by s rows (content moved up by s) if that explains this second's change far better than none. */
function scrollShift(g, last, gw, gh) {
  const cost = (s) => {
    let sum = 0, count = 0;
    for (let y = Math.max(0, -s); y < Math.min(gh, gh - s); y += 2) for (let x = 0; x < gw; x += 2) {
      sum += Math.abs(g[y * gw + x] - last[(y + s) * gw + x]);
      count++;
    }
    return count > gw * gh * 0.05 ? sum / count : Infinity;
  };
  const still = cost(0);
  let best = 0, bestCost = still;
  for (let s = -Math.floor(gh * 0.7); s <= Math.floor(gh * 0.7); s++) {
    if (!s) continue;
    const c = cost(s);
    if (c < bestCost) { best = s; bestCost = c; }
  }
  return best && bestCost < still * 0.5 ? best : 0;
}
function updateVideoFinder(f, video) {
  const gw = FINDER_W, gh = Math.max(16, Math.min(256, Math.round(FINDER_W * video.videoHeight / video.videoWidth)));
  if (gw !== f.gw || gh !== f.gh) {
    Object.assign(f, { gw, gh, last: null, heat: new Float32Array(gw * gh), box: null, steady: 0, ready: false, lostAt: performance.now() });
  }
  f.canvas.width = gw;
  f.canvas.height = gh;
  const g = thumbnail(video, f.canvas);
  const last = f.last;
  f.last = g;
  if (!last) return;
  f.second++;
  const n = gw * gh;
  const heat = f.heat;
  const changed = new Uint8Array(n);
  let all = 0;
  for (let i = 0; i < n; i++) all += changed[i] = Math.abs(g[i] - last[i]) > 10 ? 1 : 0;
  // Much of the window changed at once. The page scrolling: move what was learnt with it, and leave this second out.
  // Much of the page around the video changing (another tab or site, full screen on or off, a cut in a full-screen
  // video): no crop for the next 2 minutes, until the old changes have faded; the whole window is used meanwhile.
  if (all > n * 0.2) {
    const s = scrollShift(g, last, gw, gh);
    if (s) {
      const moved = new Float32Array(n);
      for (let y = 0; y < gh; y++) if (y + s >= 0 && y + s < gh) moved.set(heat.subarray((y + s) * gw, (y + s + 1) * gw), y * gw);
      heat.set(moved);
      if (f.box) {
        const y0 = f.box.y0 - s, y1 = f.box.y1 - s;
        f.box = y1 < 0 || y0 >= gh ? null : { ...f.box, y0: Math.max(0, y0), y1: Math.min(gh - 1, y1) };
        if (f.confirmed) f.confirmed = f.box;
        if (!f.box) Object.assign(f, { steady: 0, ready: false, lostAt: performance.now() });
      }
      return;
    }
    // (Only for a confirmed area: around a first guess, such as an advert, the video itself is "the page".)
    const b = f.confirmed;
    if (b) {
      let outside = 0, outsideCells = 0;
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        if (x >= b.x0 - 2 && x <= b.x1 + 2 && y >= b.y0 - 2 && y <= b.y1 + 2) continue;
        outsideCells++;
        outside += changed[y * gw + x];
      }
      if (outsideCells > n * 0.05 && outside > outsideCells * 0.15) f.unsettledUntil = f.second + 140;
    }
  }
  for (let i = 0; i < n; i++) heat[i] = changed[i] ? 1 : heat[i] * FINDER_MEMORY;
  // Areas that changed recently, widened by 2 cells so the parts of one video join up; then the biggest one.
  const active = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (heat[i] >= 0.5) active[i] = 1;
  const grown = new Uint8Array(n);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (!active[y * gw + x]) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) grown[yy * gw + xx] = 1;
    }
  }
  const seen = new Uint8Array(n);
  let best = null;
  for (let start = 0; start < n; start++) {
    if (!grown[start] || seen[start]) continue;
    const comp = { x0: gw, y0: gh, x1: -1, y1: -1, cells: 0 };
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      const x = i % gw, y = (i / gw) | 0;
      if (active[i]) {
        comp.cells++;
        comp.x0 = Math.min(comp.x0, x); comp.x1 = Math.max(comp.x1, x);
        comp.y0 = Math.min(comp.y0, y); comp.y1 = Math.max(comp.y1, y);
      }
      for (const j of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, i - gw, i + gw]) {
        if (j >= 0 && j < n && grown[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    if (comp.cells && (!best || comp.cells > best.cells)) best = comp;
  }
  // Nothing big enough is changing (a cursor, a clock, a spinner; or a paused video): keep what was found, as long as
  // something in it changed in the last 2 minutes (after that, the whole window).
  if (!best || best.cells < n * 0.004) {
    if (f.box) {
      let alive = false;
      for (let y = f.box.y0; y <= f.box.y1 && !alive; y++) for (let x = f.box.x0; x <= f.box.x1; x++) if (active[y * gw + x]) { alive = true; break; }
      f.ready = alive && f.steady >= 3 && f.second >= f.unsettledUntil && stillAround(f.box, heat, gw, gh);
    }
    return;
  }
  let box = extendToEdges(best, g, gw, gh);
  const b = f.box;
  const area = (r) => (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
  // A little smaller inside the area already found (a still part of the video at its edge this time): keep the area.
  if (b && box.x0 >= b.x0 - 1 && box.y0 >= b.y0 - 1 && box.x1 <= b.x1 + 1 && box.y1 <= b.y1 + 1 && area(box) >= area(b) * 0.8) box = b;
  const same = b && box.x0 === b.x0 && box.y0 === b.y0 && box.x1 === b.x1 && box.y1 === b.y1;
  f.steady = same ? f.steady + 1 : 0;
  f.box = box;
  const big = (box.x1 - box.x0 + 1) * (box.y1 - box.y0 + 1) >= n * 0.04;
  f.ready = big && f.steady >= 3 && f.second >= f.unsettledUntil && stillAround(box, heat, gw, gh);
  if (f.ready) f.confirmed = box;
}
// Each side moves out to the nearest straight line where the picture differs from what is beyond it along most of that
// side: the video's border with the page.
function extendToEdges(start, g, gw, gh) {
  const b = { x0: start.x0, y0: start.y0, x1: start.x1, y1: start.y1 };
  const strong = (i, j) => Math.abs(g[i] - g[j]) > 18;
  const lineV = (x, dir) => { let k = 0; for (let y = b.y0; y <= b.y1; y++) if (strong(y * gw + x, y * gw + x + dir)) k++; return k / (b.y1 - b.y0 + 1) > 0.6; };
  const lineH = (y, dir) => { let k = 0; for (let x = b.x0; x <= b.x1; x++) if (strong(y * gw + x, (y + dir) * gw + x)) k++; return k / (b.x1 - b.x0 + 1) > 0.6; };
  for (let x = b.x0; x > 0; x--) if (lineV(x, -1)) { b.x0 = x; break; }
  for (let x = b.x1; x < gw - 1; x++) if (lineV(x, 1)) { b.x1 = x; break; }
  for (let y = b.y0; y > 0; y--) if (lineH(y, -1)) { b.y0 = y; break; }
  for (let y = b.y1; y < gh - 1; y++) if (lineH(y, 1)) { b.y1 = y; break; }
  return b;
}
// Every side is the window's edge or has a 3-cell band beyond it that has not changed for minutes: the page around a
// video. (Part of a full-screen video has the rest of the video around it, which changes sooner or later.)
function stillAround(b, heat, gw, gh) {
  const band = (x0, y0, x1, y1) => {
    let warm = 0, cells = 0;
    for (let y = Math.max(0, y0); y <= Math.min(gh - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(gw - 1, x1); x++) {
      cells++;
      if (heat[y * gw + x] >= 0.25) warm++;
    }
    return !cells || warm <= cells * 0.03;
  };
  return band(b.x0 - 3, b.y0, b.x0 - 1, b.y1) && band(b.x1 + 1, b.y0, b.x1 + 3, b.y1)
    && band(b.x0, b.y0 - 3, b.x1, b.y0 - 1) && band(b.x0, b.y1 + 1, b.x1, b.y1 + 3);
}
/** The video's area in window pixels, or null (not found yet: use the whole window). */
function videoCrop(f, video) {
  if (!f?.ready || !f.box || !video.videoWidth) return null;
  const sx = video.videoWidth / f.gw, sy = video.videoHeight / f.gh;
  const x = Math.round(f.box.x0 * sx), y = Math.round(f.box.y0 * sy);
  const w = Math.min(video.videoWidth - x, Math.round((f.box.x1 - f.box.x0 + 1) * sx));
  const h = Math.min(video.videoHeight - y, Math.round((f.box.y1 - f.box.y0 + 1) * sy));
  // Nearly the whole window (a video in full screen): keep the whole window.
  if (w * h > video.videoWidth * video.videoHeight * 0.92) return null;
  return { x, y, w, h };
}

function checkFrame() {
  const c = state.capture;
  const seg = c?.seg;
  if (!seg || c.paused || c.mode !== 'screen' || !c.video?.videoWidth) return;
  const t = elapsed();
  if (c.finder) updateVideoFinder(c.finder, c.video);
  const crop = c.finder ? videoCrop(c.finder, c.video) : null;
  // Just the video: wait up to 8 s for it to be found (at the start, or after the page moved) before a picture.
  if (c.finder && !c.finder.ready && performance.now() - c.finder.lostAt < 8000) return;
  // Changes inside the video only (scrolling the page around it is not a new slide).
  const thumb = thumbnail(c.video, c.thumbCanvas, crop);
  const diff = seg.lastThumb ? meanDiff(thumb, seg.lastThumb) : Infinity;
  const moving = !!seg.prevThumb && meanDiff(thumb, seg.prevThumb) >= FRAME_CHANGE_THRESHOLD / 2;
  seg.prevThumb = thumb;
  // Longer batches keep more pictures (up to 12 for 5 minutes), so slides are not missed.
  const maxFrames = c.batchSec <= 20 ? 4 : c.batchSec <= 60 ? 6 : c.batchSec <= 180 ? 10 : 12;
  const due = diff >= FRAME_CHANGE_THRESHOLD || t - seg.lastFrameT >= Math.max(4, c.batchSec / maxFrames);
  if (!due) return;
  // Take the picture once it has settled (a fade, a slide coming in), at most 2 checks later.
  if (moving && seg.settleWaits < 2) { seg.settleWaits++; return; }
  seg.settleWaits = 0;
  seg.frames.push({ t, ...grab(c.video, 960, 0.75, crop), full: grab(c.video, 3840, 0.92, crop), score: diff });
  if (seg.frames.length > maxFrames) {
    const weakest = seg.frames.reduce((min, f, i) => (f.score < seg.frames[min].score ? i : min), 0);
    seg.frames.splice(weakest, 1);
  }
  seg.lastThumb = thumb;
  seg.lastFrameT = t;
}

// audio: the microphone (through the audio worklet); sys: the PC's own sound (NotiqAudio.exe, 48 kHz).
// cues: small pictures of the meeting window (names on tiles, who is speaking), for meetings.
const newSegment = () => ({ start: elapsed(), audio: [], sys: [], frames: [], cues: [], lastCueT: -Infinity, lastThumb: null, prevThumb: null, settleWaits: 0, lastFrameT: -Infinity });

// Meetings: a small picture of the meeting window every few seconds (at most 60 a batch), so the AI can read the names
// on the tiles and see whose tile is highlighted as they speak.
function checkCue() {
  const c = state.capture;
  const seg = c?.seg;
  if (!seg || c.paused || c.mode !== 'meeting' || !c.video?.videoWidth) return;
  const t = elapsed();
  if (t - seg.lastCueT < Math.max(3, c.batchSec / 60) || seg.cues.length >= 60) return;
  seg.cues.push({ t, ...grab(c.video, 640, 0.6) });
  seg.lastCueT = t;
}

/**
 * When the note-taker spoke in this batch, from their own microphone: quarter-second windows where the microphone is
 * clearly louder than the meeting's own sound (so other people heard through the speakers do not count as them).
 * Returned as [[from, to], ...] in meeting time; null without a microphone.
 */
function whenYouSpoke(seg, c) {
  if (!c.mic || !seg.audio.length) return null;
  const rmsWindows = (chunks, rate) => {
    const size = Math.round(rate / 4), out = [];
    let sum = 0, n = 0;
    for (const ch of chunks) for (let i = 0; i < ch.length; i++) { sum += ch[i] * ch[i]; if (++n === size) { out.push(Math.sqrt(sum / n)); sum = 0; n = 0; } }
    return out;
  };
  const mic = rmsWindows(seg.audio, c.ac.sampleRate);
  const sys = rmsWindows(seg.sys, c.sysRate);
  const spans = [];
  mic.forEach((m, i) => {
    const s = sys[i] ?? 0;
    if (!(m > 0.015 && (s < 0.01 || m > 0.6 * s))) return;
    const from = seg.start + i * 0.25, to = from + 0.25;
    const last = spans.at(-1);
    if (last && from - last[1] <= 0.6) last[1] = to; else spans.push([from, to]);
  });
  return spans.filter(([a, b]) => b - a >= 0.5).map(([a, b]) => [Math.round(a * 10) / 10, Math.round(b * 10) / 10]);
}

async function flush(reason) {
  const c = state.capture;
  const seg = c?.seg;
  if (!seg) return;
  c.seg = null;
  const end = elapsed();
  if (end - seg.start < 1.5) return;
  const mixed = mix16k([{ chunks: seg.sys, rate: c.sysRate }, { chunks: seg.audio, rate: c.ac.sampleRate }]);
  // Near silence and nothing on screen: send nothing (a quiet stretch of a meeting).
  let sum = 0;
  for (let i = 0; i < mixed.length; i += 4) sum += mixed[i] * mixed[i];
  const quiet = Math.sqrt(sum / Math.max(1, mixed.length / 4)) < 0.003;
  if (quiet && !seg.frames.length) return;
  const segment = {
    start: seg.start, end,
    audio: mixed.length && !quiet ? { mime: 'audio/wav', data: toBase64(encodeWav(mixed)) } : null,
    frames: seg.frames.sort((a, b) => a.t - b.t),
    // Meetings: pictures of the meeting window and when the note-taker spoke, for who said what.
    ...(c.mode === 'meeting' ? { mode: 'meeting', cues: seg.cues, ...(whenYouSpoke(seg, c) ? { youSpoke: whenYouSpoke(seg, c) } : {}) } : {}),
    reason,
  };
  if (!segment.audio && !segment.frames.length) return;
  state.queue.push({ segment, live: state.live, session: state.live.session });
  processQueue();
}

async function startRecording(opts) {
  if (state.capture || state.finishing) return;
  showError('');
  showInfo('');
  const status = await api.aiStatus().catch((err) => ({ ready: false, problems: [err.message] }));
  if (!status.ready) {
    showError(`AI notes are not ready: ${status.problems?.join(' ') ?? 'add your Gemini key in Settings.'}`);
    return;
  }
  const mode = opts.mode === 'meeting' ? 'meeting' : 'screen';
  const createdAt = new Date().toISOString();
  const id = `${createdAt.slice(0, 19).replace(/[:T]/g, '-')}-${crypto.randomUUID().slice(0, 6)}`;
  const doc = {
    id, title: opts.sourceKind === 'screen' ? (mode === 'meeting' ? 'Meeting' : 'Screen recording') : opts.sourceName,
    recordedFrom: opts.sourceKind === 'screen' ? 'the whole screen' : opts.sourceName,
    kind: mode === 'meeting' ? 'meeting' : 'recording', createdAt, sections: [], learnerNotes: [], summary: null, diagram: null,
    generatedBy: null, finishedAt: null,
  };
  // Meetings: the note-taker's name, and the people identified so far (names carried from batch to batch).
  if (mode === 'meeting') Object.assign(doc, { you: String(opts.you ?? '').trim().slice(0, 80), participants: [] });
  const live = { id, doc, session: crypto.randomUUID(), mode, lastT: 0 };
  const notices = [];

  // Pictures of the chosen window: screenshots for video notes; for meetings (if chosen) small pictures to see the
  // names and who is speaking. The sound never needs them, so if Windows refuses screen recording (some PCs: graphics
  // drivers, remote sessions), notes carry on from the sound.
  let display = null;
  if (mode === 'screen' || opts.speakerView) {
    for (let attempt = 1; attempt <= 2 && !display; attempt++) {
      try {
        display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
      } catch (err) {
        window.cuenote.diag('capture', `attempt ${attempt}, ${mode}, ${opts.sourceKind}: ${err.name}: ${err.message}`).catch(() => {});
        if (attempt === 1) await new Promise((r) => setTimeout(r, 600));
        else notices.push(mode === 'meeting'
          ? `Windows would not let NOTIQ see the meeting window (${err.message}), so who said what comes from voices and names said aloud only.`
          : `Windows would not let NOTIQ take pictures of that window (${err.message}), so these notes come from the sound only, without screenshots.`);
      }
    }
  }
  const ac = new AudioContext();
  let processor;
  try {
    await ac.audioWorklet.addModule('/desktop/capture-worklet.js');
    processor = new AudioWorkletNode(ac, 'cuenote-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  } catch (err) {
    display?.getTracks().forEach((t) => t.stop());
    ac.close().catch(() => {});
    showError(`Audio capture could not start (${err.message}).`);
    return;
  }
  const silent = ac.createGain();
  silent.gain.value = 0;
  processor.connect(silent).connect(ac.destination);
  let mic = null;
  if (opts.mic) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      ac.createMediaStreamSource(mic).connect(processor);
    } catch (err) {
      window.cuenote.diag('mic', `${err.name}: ${err.message}`).catch(() => {});
      notices.push('The microphone could not be used: notes cover what the PC plays.');
    }
  }
  // What the PC plays (everyone in a meeting, the video's sound): CueNote's own recorder, no screen recording needed.
  const sound = await window.cuenote.startSystemAudio().catch((err) => ({ ok: false, error: cleanError(err) }));
  if (!sound.ok) {
    window.cuenote.diag('sound', sound.error).catch(() => {});
    if (!mic) {
      display?.getTracks().forEach((t) => t.stop());
      ac.close().catch(() => {});
      showError(`NOTIQ could not record this PC's sound (${sound.error}).`);
      return;
    }
    notices.push(`This PC's sound could not be recorded (${sound.error}): notes come from your microphone only.`);
  }

  let video = null;
  if (display) {
    video = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
    video.srcObject = new MediaStream(display.getVideoTracks());
    await video.play().catch(() => {});
  }

  state.live = live;
  state.doc = lastDoc = doc;
  shownDiagram = null;
  state.capture = {
    display, mic, ac, processor, video, mode, soundOk: !!sound.ok, sysRate: sound.rate ?? 48000, batchSec: Math.min(300, Math.max(15, Number(opts.batchSec) || 60)),
    base: 0, since: performance.now(), paused: false, seg: null, thumbCanvas: Object.assign(document.createElement('canvas'), { width: 32, height: 18 }),
    finder: mode === 'screen' && opts.videoOnly !== false && video ? newVideoFinder() : null,
  };
  state.capture.seg = newSegment();
  processor.port.onmessage = (e) => {
    state.capture?.drained?.();
    const c = state.capture;
    if (c && !c.paused && c.seg) c.seg.audio.push(e.data);
  };
  // The recorded window was closed, or Windows stopped the sharing: carry on from the sound.
  display?.getVideoTracks()[0]?.addEventListener('ended', () => {
    const c = state.capture;
    if (c?.display !== display) return;
    c.video = null;
    showInfo('The window being recorded was closed: notes carry on from the sound. Stop notes when you are done.');
  });
  if (notices.length) showInfo(notices.join(' '));
  state.capture.timer = setInterval(tick, 1000);
  await ac.resume().catch(() => {});
  await save(doc);
  await refreshHistory();
  render();
  sendStatus();
}

function tick() {
  const c = state.capture;
  if (!c) return;
  if (!c.paused) {
    checkFrame();
    checkCue();
    if (c.seg && elapsed() - c.seg.start >= c.batchSec) {
      flush('segment');
      if (state.capture === c && !c.paused) c.seg = newSegment();
    }
  }
  render();
  sendStatus();
}

function sendStatus() {
  window.cuenote.status({
    recording: !!state.capture, paused: !!state.capture?.paused, elapsed: elapsed(),
    title: state.live?.doc.title ?? '', finishing: state.finishing,
  }).catch(() => {});
}

async function drainWorklet(c) {
  await new Promise((res) => { c.drained = res; c.processor.port.postMessage('flush'); setTimeout(res, 200); });
}

async function pause() {
  const c = state.capture;
  if (!c || c.paused) return;
  await drainWorklet(c);
  await flush('pause');
  c.base = elapsed();
  c.paused = true;
  render();
  sendStatus();
}

function resume() {
  const c = state.capture;
  if (!c || !c.paused) return;
  c.since = performance.now();
  c.paused = false;
  c.seg = newSegment();
  render();
  sendStatus();
}

function stopMedia(c) {
  clearInterval(c.timer);
  c.processor.port.onmessage = null;
  c.processor.disconnect();
  window.cuenote.stopSystemAudio().catch(() => {});
  c.display?.getTracks().forEach((t) => t.stop());
  c.mic?.getTracks().forEach((t) => t.stop());
  c.ac.close().catch(() => {});
}

/** Stop notes: the last part is sent, every batch is written (retries included), then the summary or diagram. */
async function finish() {
  const c = state.capture;
  const live = state.live;
  if (!live || state.finishing) return;
  state.finishing = true;
  if (c) {
    if (!c.paused) { await drainWorklet(c); await flush('stop'); }
    live.lastT = elapsed();
    state.capture = null;
    stopMedia(c);
  }
  render();
  sendStatus();
  await new Promise((resolve) => { const check = () => (state.processing || state.queue.length || state.retryWaiting ? setTimeout(check, 200) : resolve()); check(); });
  const doc = live.doc;
  try {
    if (doc.kind === 'meeting' && doc.sections.length) {
      const res = await api.aiSummary({ pageUrl: PAGE, title: doc.title, language: $('language').value, quality: $('meeting-quality').value, sections: doc.sections.map(({ t, heading, points }) => ({ t, heading, points })) });
      doc.summary = res.summary;
    } else if (doc.kind !== 'meeting' && doc.sections.length >= 2) {
      const res = await api.aiDiagram({ pageUrl: PAGE, title: doc.title, sections: doc.sections.map(({ t, heading, points }) => ({ t, heading, points })) });
      doc.diagram = res.diagram;
    }
  } catch (err) {
    showError(`The ${doc.kind === 'meeting' ? 'summary' : 'diagram'} could not be written (${err.message}). Your notes are saved.`);
  }
  doc.finishedAt = new Date().toISOString();
  doc.durationSec = Math.round(live.lastT);
  await save(doc);
  state.finishing = false;
  state.live = null;
  await refreshHistory();
  render();
  sendStatus();
}

// ---- AI batches ----------------------------------------------------------------------------------------
async function keepFrame(item, shot, frames, section) {
  if (shot === null) return undefined;     // the AI found no frame that shows this topic
  // No choice at all (an on-screen notice the safeguard restored): the frame closest to the section's moment.
  const frame = shot ? frames.find((f) => Math.abs(f.t - shot.t) < 0.05)
    : [...frames].sort((a, b) => Math.abs(a.t - section.t) - Math.abs(b.t - section.t))[0];
  if (!frame?.full) return undefined;
  const img = await window.cuenote.saveImage(item.live.id, `data:image/jpeg;base64,${frame.full.data}`).catch(() => null);
  return img ? { t: frame.t, img, w: frame.full.w, h: frame.full.h, ...(shot?.caption ? { caption: shot.caption } : {}) } : undefined;
}

async function processQueue() {
  if (state.processing) return;
  while (state.queue.length) {
    const item = state.queue.shift();
    const { segment, live, session } = item;
    if (live.session !== session) continue;
    state.processing = true;
    render();
    try {
      const res = await api.aiSegment({
        pageUrl: PAGE,
        segment: { ...segment, frames: segment.frames.map(({ full, score, ...light }) => light) },
        previousHeadings: live.doc.sections.map((s) => s.heading),
        language: $('language').value,
        detail: $('detail').value,
        ...(live.doc.kind === 'meeting' ? { you: live.doc.you, participants: live.doc.participants.map((p) => p.name), quality: $('meeting-quality').value } : {}),
      });
      const doc = live.doc;
      doc.generatedBy = res.generatedBy;
      // Who spoke: keep each person's name (and how it was known) for the rest of the meeting.
      for (const p of res.participants ?? []) {
        const known = doc.participants?.find((q) => q.name.toLowerCase() === p.name.toLowerCase());
        if (!known && doc.participants) doc.participants.push(p);
        else if (known && p.how === 'screen') known.how = 'screen';
      }
      const norm = (s) => s.toLowerCase().replace(/\W+/g, ' ').trim();
      for (const { shot, ...s } of res.sections) {
        const same = doc.sections.find((m) => norm(m.heading) === norm(s.heading) && Math.abs(m.t - s.t) < 60);
        if (same) {
          const known = new Set(same.points.map((p) => norm(p.text)));
          same.points.push(...s.points.filter((p) => !known.has(norm(p.text))));
          if (s.diagram) same.diagram = s.diagram;
          if (!same.frame && shot) same.frame = await keepFrame(item, shot, segment.frames, s);
          continue;
        }
        doc.sections.push({ id: crypto.randomUUID(), ...s, frame: await keepFrame(item, shot, segment.frames, s) });
      }
      doc.sections.sort((a, b) => a.t - b.t);
      await save(doc);
      showError('');
    } catch (err) {
      const code = err.body?.error;
      const tries = item.tries ?? 0;
      const span = `${fmt(segment.start)}–${fmt(segment.end)}`;
      if (RETRYABLE.includes(code) && tries < RETRY_WAITS_SEC.length) {
        const wait = Number(new URLSearchParams(location.search).get('retryWaitSec')) || RETRY_WAITS_SEC[tries];
        state.retryWaiting++;
        showError(`${code === 'busy' ? 'Gemini is busy right now' : 'Gemini could not take a batch'}: the notes for ${span} will be tried again in ${wait} s. Notes so far are kept.`);
        setTimeout(() => { state.retryWaiting--; state.queue.unshift({ ...item, tries: tries + 1 }); processQueue(); }, wait * 1000);
      } else if (code === 'quota_exhausted') {
        showError(`${err.message} Notes so far are kept; notes stop until the quota resets.`);
        state.queue = [];
        if (state.capture) finish();
      } else if (['auth', 'not_configured', 'page_not_allowed'].includes(code) || err.offline) {
        showError(`${err.message} Notes so far are kept.`);
        state.queue = [];
        if (state.capture) finish();
      } else {
        showError(`A batch (${span}) could not be processed: ${err.message}`);
      }
    }
  }
  state.processing = false;
  render();
}

// The PC's own sound arrives from CueNote's recorder in small pieces (48 kHz mono); it joins the current batch.
window.cuenote.onSystemAudio((samples) => {
  const c = state.capture;
  if (c && !c.paused && c.seg) c.seg.sys.push(samples);
});
window.cuenote.onSystemAudioError((message) => {
  if (state.capture) showInfo(`This PC's sound: ${message}. Notes carry on with what can be heard.`);
});

// ---- Commands from the floating button, the tray and the picker --------------------------------------------
window.cuenote.onControl(({ action, ...opts }) => {
  if (action === 'start') startRecording(opts);
  if (action === 'pause') pause();
  if (action === 'resume') resume();
  if (action === 'stop') finish();
});
$('start').addEventListener('click', () => window.cuenote.control('picker'));
$('hero-start').addEventListener('click', () => window.cuenote.control('picker'));
$('pause').addEventListener('click', () => (state.capture?.paused ? resume() : pause()));
$('stop').addEventListener('click', finish);

// My own notes, stamped with the recording time.
$('add-note').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('note-text').value.trim();
  const doc = state.doc;
  if (!text || !doc) return;
  doc.learnerNotes.push({ id: crypto.randomUUID(), t: state.live?.id === doc.id ? Math.round(elapsed() * 10) / 10 : 0, text });
  $('note-text').value = '';
  await save(doc);
  render();
});

// ---- Exports (Word, PDF, Markdown) by the built-in server ------------------------------------------------
document.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', async () => {
  const doc = state.doc;
  if (!doc) return;
  showError('');
  showInfo(`Preparing ${b.textContent}…`);
  try {
    const sections = await Promise.all(doc.sections.map(async (s) => {
      const src = s.frame?.img ? await window.cuenote.loadImage(doc.id, s.frame.img) : null;
      return { ...s, frame: src ? { ...s.frame, src } : undefined };
    }));
    const exportDoc = {
      title: doc.title, lessonId: `${doc.title} ${doc.createdAt.slice(0, 10)}`, kind: doc.kind, recordedFrom: doc.recordedFrom,
      sections, learnerNotes: doc.learnerNotes, summary: doc.summary ?? undefined, diagram: doc.diagram ?? undefined,
      generatedBy: doc.generatedBy ?? undefined,
    };
    const { blob, filename } = await api.exportNotes(exportDoc, b.dataset.export);
    downloadBlob(blob, filename);
    showInfo(`${b.textContent} file ready: ${filename}`);
  } catch (err) {
    showError(`Export failed: ${err.message}`);
    showInfo('');
  }
}));
$('folder').addEventListener('click', () => window.cuenote.openFolder(state.doc?.id));
// The diagnostics log (Windows version, graphics, recording problems; never notes or sound), to send if something fails.
$('open-log').addEventListener('click', () => window.cuenote.openLog());

// ---- Settings (a sheet from the right) -------------------------------------------------------------------------
function openSettings(open) {
  $('settings').hidden = !open;
  $('scrim').hidden = !open;
  requestAnimationFrame(() => $('scrim').classList.toggle('show', open));
  $('settings-toggle').setAttribute('aria-expanded', String(open));
  if (open) loadSettings();
}
$('settings-toggle').addEventListener('click', () => openSettings($('settings').hidden));
$('settings-close').addEventListener('click', () => openSettings(false));
$('scrim').addEventListener('click', () => openSettings(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('settings').hidden) openSettings(false); });
$('language').addEventListener('change', () => window.cuenote.saveSettings({ language: $('language').value }));
$('detail').addEventListener('change', () => window.cuenote.saveSettings({ detail: $('detail').value }));
$('meeting-quality').addEventListener('change', () => window.cuenote.saveSettings({ meetingQuality: $('meeting-quality').value }));
// Recording and meeting preferences: the same ones the recording setup remembers (it opens with these).
$('pref-batch').addEventListener('change', () => window.cuenote.saveSettings({ batchSec: Number($('pref-batch').value) }));
$('pref-video-only').addEventListener('change', () => window.cuenote.saveSettings({ videoOnly: $('pref-video-only').checked }));
$('pref-speakers').addEventListener('change', () => window.cuenote.saveSettings({ speakerView: $('pref-speakers').checked }));
$('pref-you').addEventListener('change', () => window.cuenote.saveSettings({ yourName: $('pref-you').value }));
// Dark, light or Windows' own mode: every NOTIQ window (home, recording setup, floating button) follows at once.
const themeChoice = () => document.querySelector('input[name="theme"]:checked')?.value ?? 'system';
const setThemeChoice = (theme) => { for (const r of document.querySelectorAll('input[name="theme"]')) r.checked = r.value === theme; };
for (const r of document.querySelectorAll('input[name="theme"]')) r.addEventListener('change', () => window.cuenote.saveSettings({ theme: themeChoice() }));
// The switch in the top bar: one click to the other mode (and Settings follows).
const darkNow = window.matchMedia('(prefers-color-scheme: dark)');
function renderThemeSwitch() {
  const label = darkNow.matches ? 'Switch to light mode' : 'Switch to dark mode';
  $('theme-switch').title = label;
  $('theme-switch').setAttribute('aria-label', label);
}
darkNow.addEventListener('change', () => { renderThemeSwitch(); loadSettings(); });
$('theme-switch').addEventListener('click', async () => {
  const theme = darkNow.matches ? 'light' : 'dark';
  setThemeChoice(theme);
  await window.cuenote.saveSettings({ theme });
});
renderThemeSwitch();
$('key-save').addEventListener('click', async () => {
  try {
    await window.cuenote.saveSettings({ key: $('key').value });
    $('key').value = '';
    await loadSettings();
  } catch (err) {
    $('key-state').textContent = cleanError(err);
  }
});
$('open-folder-all').addEventListener('click', () => window.cuenote.openFolder(null));
async function loadSettings() {
  state.settings = await window.cuenote.settings();
  const s = state.settings;
  $('language').value = s.language;
  $('detail').value = s.detail;
  setThemeChoice(s.theme ?? 'system');
  $('meeting-quality').value = s.meetingQuality ?? 'standard';
  $('pref-batch').value = String([30, 60, 120, 180, 300].includes(s.batchSec) ? s.batchSec : 60);
  $('pref-video-only').checked = s.videoOnly !== false;
  $('pref-speakers').checked = s.speakerView !== false;
  $('pref-you').value = s.yourName ?? '';
  $('key-state').textContent = s.hasKey ? `A key ending in …${s.keyEnd} is saved.` : 'No key saved: AI notes need a Gemini API key (free from aistudio.google.com/apikey).';
  $('hero-key').textContent = s.hasKey ? '' : 'Add your Gemini key in Settings first.';
  $('version').textContent = `NOTIQ ${s.version} · notes are kept on this PC`;
}

(async () => {
  await loadSettings();
  await refreshHistory();
  render();
  sendStatus();
  document.body.dataset.ready = 'true';
})();
