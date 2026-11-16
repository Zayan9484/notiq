// CueNote side panel: one notes document beside the video. AI study notes (only between Start and Stop) and
// the learner's own notes (the video pauses while they write) share the page, with playback controls on top.
// The backend address is fixed at build time (config.js); hosted backends need employee sign-in (auth.js).
import { CONFIG } from './config.js';
import { getSession, signIn, signOut } from './auth.js';
import { createNotesApi, downloadBlob } from './shared/notes-api.js';
import { bindManualNotesUI, createManualNotes } from './shared/manual-notes.js';
import { createNotesDocView } from './shared/notes-doc.js';
import { createPlaybackBar } from './shared/playback-bar.js';
import { renderMermaid } from './shared/diagram.js';
import { buildMarkdown } from './shared/export-format.js';
import { fmt } from './shared/format.js';
import { zip } from './shared/zip.js';
import { forgetImages, imageUrl, saveImage } from './images.js';
import { addToTab } from './inject.js';

const api = createNotesApi(CONFIG.backend, { getToken: async () => (await getSession())?.token ?? null });
const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const isDeveloper = CONFIG.profile === 'developer';

const state = {
  tabId: null,
  video: null,            // description from the content script
  playback: null,         // latest tna:state from the page
  aiStatus: null,         // from the backend; { offline: true } when it cannot be reached
  authMode: 'none',       // 'oidc' when the backend requires employee sign-in
  ai: { sections: [], diagram: null, generatedBy: null },
  filter: 'all',
  capturing: false,
  stopping: false,
  queue: [],              // batches waiting for the AI, each with the video it came from ({ segment, owner })
  processing: null,       // video key of the batch being processed
  processed: 0,           // batches written since this Start
  captureOwner: null,     // the video the current (or last) capture belongs to
  captureSession: null,   // that video's AI-notes session when the capture started
  captureEndedAt: 0,
  pendingFresh: false,    // "New notes from start" confirmed, waiting for the share prompt
};

// ---- Talking to the page ------------------------------------------------------

// Commands go to the frame that holds the video: the page itself on YouTube, the embedded player in a lesson.
async function send(msg) {
  if (state.tabId == null) throw new Error('No supported video tab.');
  const res = await chrome.tabs.sendMessage(state.tabId, msg, { frameId: state.frameId ?? 0 });
  if (!res?.ok) throw new Error(res?.error ?? 'The page did not respond.');
  return res;
}

const player = {
  async captureAndPause() {
    const { t, wasPlaying } = await send({ type: 'tna:captureAndPause' });
    return { t, wasPlaying };
  },
  async resume() { await send({ type: 'tna:resume' }); },
  async seek(t, { play }) { await send({ type: 'tna:seek', t, play }); },
};

// A poll that was already in flight must not overwrite a speed the learner just picked.
let rateChangedAt = 0;
const control = (action, value) => {
  if (action === 'rate') rateChangedAt = Date.now();
  return send({ type: 'tna:control', action, value }).then(pollState).catch(() => {});
};
const bar = createPlaybackBar($('playback-bar'), {
  toggle: () => control('toggle'),
  skip: (sec) => control('skip', sec),
  setRate: (r) => control('rate', r),
  setVolume: (v) => control('volume', v),
  setMuted: (m) => control('mute', m),
});

// ---- Per-video storage ---------------------------------------------------------------
// Notes are kept per video key. Every write for a video goes through that video's own queue, so a late AI
// result, a diagram, a screenshot and the learner's notes are saved to the video they came from, never to
// whatever video the panel shows by then, and never on top of each other.
const storageKey = (kind, videoKey = state.video?.videoKey) => `${kind}:${videoKey}`;
const locks = new Map();
function withVideo(videoKey, fn) {
  const run = (locks.get(videoKey) ?? Promise.resolve()).then(fn);
  locks.set(videoKey, run.catch(() => {}));
  return run;
}
const readKey = async (key) => (await chrome.storage.local.get(key))[key];
const videoMeta = ({ videoKey, lessonTitle, sourceUrl, site, pageUrl }) => ({ videoKey, lessonTitle, sourceUrl, site, pageUrl });

// My notes live in this browser only, so they work with or without the server. The store is bound to the
// video it loaded, so a note saved just as the video changes still goes to its own video.
const store = {
  key: null,
  async load() {
    this.key = state.video ? storageKey('learner') : null;
    return this.key ? (await readKey(this.key)) ?? [] : [];
  },
  async save(notes) {
    const key = this.key;
    if (!key) return false;
    return withVideo(key.slice('learner:'.length), async () => {
      try {
        await chrome.storage.local.set({ [key]: notes });
        return true;
      } catch {
        return false;
      }
    });
  },
};

// ---- Notes document ---------------------------------------------------------------

const docView = createNotesDocView($('notes-doc'), { onSeek: (t) => manual.seek(t), imageFor: imageUrl });
const manual = createManualNotes({ player, store, onChange: () => manualUI.render() });
const manualUI = bindManualNotesUI(manual, { onRender: () => renderDoc() });

function renderDoc() {
  const status = [];
  const shown = state.video?.videoKey;
  if (shown && (state.processing === shown || state.queue.some((q) => q.owner.videoKey === shown))) status.push({ kind: 'making', text: 'Making your notes…' });
  if (state.finishing) {
    status.push({ kind: 'making', text: state.video?.meeting ? 'Finishing: the last notes, then the meeting summary…' : 'Finishing: the last notes, then the diagram…' });
  } else if (!state.capturing && state.ai.finishedAt && state.ai.sections.length) {
    status.push({ kind: 'idle', text: 'Notes finished and saved here. Export them below, or find them here when you open this '
      + `${state.video?.meeting ? 'meeting' : 'video'} again.` });
  } else if (!state.capturing && state.ai.pausedAt != null) {
    status.push({ kind: 'idle', text: `Notes paused at ${fmt(state.ai.pausedAt)}` });
  } else if (state.capturing) {
    // While the video is paused, capture waits for it; otherwise a countdown to the next batch of notes.
    const p = state.playback;
    const left = p?.segmentStart !== null && p?.segmentStart !== undefined
      ? Math.max(0, Math.ceil((p.segmentSec - (p.currentTime - p.segmentStart)) / (p.rate || 1)))
      : null;
    if (p?.paused) status.push({ kind: 'watching', text: 'Paused — notes resume when you play' });
    else if (!state.processed) status.push({ kind: 'listening', text: 'Listening for your first note…', countdown: left });
    else status.push({ kind: 'watching', text: state.video?.meeting ? 'Listening to the meeting' : 'Watching your video', countdown: left });
  }
  docView.render({
    sections: state.ai.sections,
    learnerNotes: manual.state.notes,
    filter: state.filter,
    status,
    activeT: state.playback?.currentTime ?? null,
    follow: state.capturing || !!state.processing,
    // Only notes arriving live are typed in; saved notes appear at once when the panel opens.
    animate: state.capturing || state.processing === shown,
    empty: state.video && !state.capturing
      ? 'No notes yet. Start AI notes, or write your own below.'
      : '',
  });
  updateExportSummary();
}

// ---- Connection to the active tab ----------------------------------------------

async function findTargetTab() {
  const tabUrl = params.get('tabUrl');   // used by automated checks, where the panel runs in its own tab
  if (tabUrl) return (await chrome.tabs.query({ url: `${tabUrl}*` }))[0];
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}

function showTitle(text, full = text) {
  $('target-status').textContent = text;
  $('target-status').title = full;
}

/**
 * Finds the frame of the tab that holds the video (a playing one first, else the largest) and, on the LMS, the
 * activity named by the lesson page. Frames without CueNote (other sites) are skipped by Chrome.
 */
async function findVideoFrame(tabId, { add = true } = {}) {
  let frames = [];
  try {
    frames = (await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      // Only a live CueNote counts (a copy left behind by an update can no longer take commands).
      func: () => (typeof window.__tnaContent === 'function' && window.__tnaContent() && typeof window.__cuenoteFrame === 'function'
        ? window.__cuenoteFrame() : null),
    })).filter((r) => r.result).map((r) => ({ frameId: r.frameId, ...r.result }));
  } catch {
    return null;    // a page CueNote does not run on
  }
  // A tab opened before CueNote was installed, updated or switched on: add CueNote to it, then look again (no reload).
  if (!frames.length && add && await addToTab(tabId)) return findVideoFrame(tabId, { add: false });
  const withVideo = frames.filter((f) => f.video).sort((a, b) => (b.video.playing - a.video.playing) || (b.video.area - a.video.area));
  if (!withVideo.length) return null;
  return { frameId: withVideo[0].frameId, lms: frames.find((f) => f.frameId === 0)?.lms ?? null };
}

/**
 * In a lesson, notes belong to the activity and the video together: the key names both, the title is the
 * activity's (the video's own title is kept too), and exported links lead back to the activity.
 */
function inLesson(hello, lms) {
  if (!lms) return hello;
  return {
    ...hello,
    frameVideoKey: hello.videoKey,
    videoKey: `lms:${lms.key}|${hello.videoKey}`,
    videoTitle: hello.lessonTitle,
    lessonTitle: lms.title || hello.lessonTitle,
    pageUrl: lms.url,
    sourceUrl: lms.url,
    site: lms.site,
    lms: true,
  };
}

/** Shows the connected video's title and details (site, length), and remembers them for exports. */
function showTarget(hello) {
  state.video = hello;
  state.lastShown = { videoKey: hello.videoKey, lessonTitle: hello.lessonTitle };
  chrome.storage.local.set({ [storageKey('meta', hello.videoKey)]: videoMeta(hello) }).catch(() => {});
  showTitle(hello.lessonTitle);
  $('target-meta').textContent = hello.meeting ? 'Google Meet · meeting notes from audio'
    : [isDemoPage(hello.pageUrl) ? 'Local demo' : hello.site, hello.lms ? 'YouTube video' : '', hello.duration ? fmt(hello.duration) : ''].filter(Boolean).join(' · ');
  $('target-meta').title = hello.videoTitle ? `Video: ${hello.videoTitle}` : '';
  $('target-meta').hidden = false;
}

// Connections run one at a time (page loads, video changes and a late embedded player can all ask for one).
let connecting = Promise.resolve();
const connect = () => (connecting = connecting.then(connectNow, connectNow));

async function connectNow() {
  if (manual.state.draft) await manual.cancel().catch(() => {});
  if (state.capturing) await stopCapture('tab-changed');
  state.tabId = null;
  state.frameId = null;
  state.video = null;
  state.playback = null;
  $('consent').hidden = true;
  $('restart-confirm').hidden = true;
  const tab = await findTargetTab();
  state.targetTabId = tab?.id ?? null;
  const target = tab?.id != null ? await findVideoFrame(tab.id) : null;
  let hello = null;
  if (target) {
    try {
      hello = await chrome.tabs.sendMessage(tab.id, { type: 'tna:hello' }, { frameId: target.frameId });
    } catch {
      hello = null;
    }
  }
  if (hello?.ok) hello = inLesson(hello, target.lms);
  if (!hello?.ok) {
    showTitle(isDeveloper ? 'Open a YouTube video (or the local demo lesson) to take notes.' : 'Open a YouTube video or a Demo Moodle lesson to take notes.');
    $('target-meta').hidden = true;
    renderSiteNote();
    $('add-note').disabled = true;
    $('shot').disabled = true;
    $('ai-start').disabled = true;
    $('playback-bar').hidden = true;
    await manual.load();
    loadAi({});
    return;
  }
  // If the page still shows the previous video's title for a different video, use the title saved for this one.
  const previous = state.lastShown;
  const meta = await readKey(storageKey('meta', hello.videoKey));
  if (meta?.lessonTitle && previous && previous.videoKey !== hello.videoKey && hello.lessonTitle === previous.lessonTitle) {
    hello.lessonTitle = meta.lessonTitle;
  }
  state.tabId = tab.id;
  state.frameId = target.frameId;
  state.lms = target.lms;
  // Another video (YouTube autoplay, a click): the batch count and any message were about the previous one.
  if (state.lastShown && state.lastShown.videoKey !== hello.videoKey) {
    state.processed = 0;
    showAiError('');
  }
  showTarget(hello);
  renderSiteNote();
  $('add-note').disabled = false;
  $('shot').disabled = false;
  // A meeting has no video to control or screenshot: notes are stamped with meeting time.
  $('playback-bar').hidden = !!hello.meeting;
  $('shot').hidden = !!hello.meeting;
  await manual.load();
  loadAi(await readKey(storageKey('ai')));
  await pollState();
  // Whatever started this connection (the tab's address changing, a video-changed message), show its state.
  renderCapture();
}

async function pollState() {
  if (state.tabId == null) return;
  try {
    state.playback = await send({ type: 'tna:state' });
    const { rate, ...rest } = state.playback;
    bar.update(Date.now() - rateChangedAt < 1000 ? rest : state.playback);
    // The length was not known yet when the panel connected (a player still loading, or an ad): show it now.
    const d = state.playback.duration;
    if (state.video && !state.video.meeting && !state.video.duration && !state.playback.ad && Number.isFinite(d) && d > 0) {
      showTarget({ ...state.video, duration: d });
    }
  } catch {
    state.playback = null;
  }
  renderDoc();
}

// ---- Server, sign-in and settings ----------------------------------------------

async function refreshAiStatus() {
  try {
    state.aiStatus = await api.aiStatus();
    state.authMode = (await api.authConfig()).mode;
  } catch (err) {
    state.aiStatus = { ready: false, offline: !!err.offline, problems: [err.message] };
  }
  renderServerState();
}

async function renderServerState() {
  const s = state.aiStatus;
  $('offline-note').hidden = !s?.offline;
  $('offline-note').textContent = 'Can\'t reach the CueNote server. Your own notes and Markdown export still work; AI notes, Word and PDF need the server.';
  $('ai-provider').textContent = s?.offline ? 'Server unreachable'
    : s?.ready ? `${providerName()} · ${s.model}${s.generatedBy?.simulated ? ' · test double' : ''}`
    : `Not available: ${(s?.problems ?? []).join(' ')}`;
  $('server-origin').textContent = CONFIG.backend;
  const session = state.authMode === 'oidc' ? await getSession() : null;
  $('account-status').textContent = state.authMode !== 'oidc' ? 'No sign-in needed (local server)' : session ? session.email : 'Not signed in';
  $('sign-in').hidden = state.authMode !== 'oidc' || !!session;
  $('sign-out').hidden = state.authMode !== 'oidc' || !session;
  renderSiteNote();
  updateStartButton();
}

const providerName = () => (state.aiStatus?.provider === 'gemini' ? 'Google Gemini' : 'the AI service');

/** Makes sure a hosted backend has a signed-in employee; opens the company sign-in page if needed. */
async function ensureSignedIn() {
  if (state.authMode !== 'oidc' || await getSession()) return true;
  try {
    await signIn(api);
    await renderServerState();
    return true;
  } catch (err) {
    showAiError(err.message);
    return false;
  }
}

const isDemoPage = (pageUrl) => (state.aiStatus?.demoPages ?? []).some((p) => pageUrl?.startsWith(p));

/** Mirrors the backend allowlist so the panel can explain why Start is unavailable on a site. */
function siteAllowed(pageUrl) {
  try {
    if (isDemoPage(pageUrl)) return true;
    const u = new URL(pageUrl);
    return u.protocol === 'https:' && (state.aiStatus?.allowedSites ?? []).some((site) => u.hostname === site || u.hostname.endsWith(`.${site}`));
  } catch {
    return false;
  }
}

function renderSiteNote() {
  const blocked = state.video && state.aiStatus?.ready && !siteAllowed(state.video.pageUrl);
  $('site-note').hidden = !blocked;
  if (blocked && state.video.lms) {
    $('site-note').textContent = `AI notes are off in ${state.video.site} lessons until they are approved. Your own notes and screenshots work.`
      + (isDeveloper ? ` (To approve: add ${new URL(state.video.pageUrl).hostname} to ALLOWED_SITES in the backend .env.)` : '');
  } else if (blocked) {
    $('site-note').textContent = `AI notes aren't available on ${new URL(state.video.pageUrl).hostname}; you can still write your own notes.`
      + (isDeveloper ? ` (Allowed: ${state.aiStatus.allowedSites.join(', ') || 'none'} — ALLOWED_SITES in the backend .env.)` : '');
  }
}

function updateStartButton() {
  $('ai-start').disabled = !state.video || !state.aiStatus?.ready || state.capturing || !siteAllowed(state.video.pageUrl);
}

function showAiError(message) {
  $('ai-error').textContent = message;
  $('ai-error').hidden = !message;
}

// ---- AI notes -------------------------------------------------------------------

function normalizeAi(saved = {}) {
  // Notes saved by the earlier one-line format become one section each.
  const sections = saved.sections ?? (saved.notes ?? []).map((n) => ({
    id: n.id, t: n.t, heading: n.title || 'Note', points: [{ text: n.text, ...(n.source === 'on-screen' ? { onScreen: true } : {}) }],
  }));
  return {
    sections, diagram: saved.diagram ?? null, generatedBy: saved.generatedBy ?? null,
    // A new session starts with "New notes from start"; answers that belong to an older one are dropped.
    session: saved.session ?? '',
    pausedAt: Number.isFinite(saved.pausedAt) ? saved.pausedAt : null,
    // Set by "Stop notes": the last part was written and the notes are complete (until notes are continued).
    finishedAt: typeof saved.finishedAt === 'string' ? saved.finishedAt : null,
    summary: saved.summary ?? null,
    ...(saved.video ? { video: saved.video } : {}),
  };
}

function loadAi(saved) {
  state.ai = normalizeAi(saved ?? {});
  renderAi();
}

/**
 * Reads a video's AI notes from storage, applies change(doc) and saves them back, in that video's queue.
 * With { session }, a change from a session that has since been replaced is dropped (returns null).
 */
function updateAi(owner, change, { session } = {}) {
  return withVideo(owner.videoKey, async () => {
    const doc = normalizeAi(await readKey(storageKey('ai', owner.videoKey)));
    if (session !== undefined && doc.session !== session) return null;
    await change(doc);
    doc.video = videoMeta(owner);
    try {
      await chrome.storage.local.set({ [storageKey('ai', owner.videoKey)]: doc });
    } catch (err) {
      showAiError(`Notes could not be saved in this browser (${err.message}).`);
    }
    if (state.video?.videoKey === owner.videoKey) {
      state.ai = doc;
      renderAi();
    }
    return doc;
  });
}

function renderAi() {
  const { diagram, generatedBy } = state.ai;
  // Only demo/test notes are labeled; real AI notes need no banner.
  $('ai-label').hidden = !generatedBy?.simulated || !state.ai.sections.length;
  if (generatedBy?.simulated) $('ai-label').textContent = generatedBy.label;
  $('diagram-card').hidden = !diagram;
  if (!diagram) renderAi.lastSource = null;
  if (diagram && diagram.source !== renderAi.lastSource) {
    renderAi.lastSource = diagram.source;
    $('diagram-title').textContent = diagram.title;
    $('diagram-source').textContent = diagram.source;
    renderMermaid($('diagram'), diagram.source).catch((err) => { $('diagram').textContent = `Diagram could not be rendered: ${err.message}`; });
  }
  renderAiButtons();
  renderDoc();
}

/**
 * "Pause notes" takes a break and "Resume notes" carries on; "Stop notes" finishes (the last part is written, then
 * the diagram or meeting summary) and "Continue notes" adds to finished notes; "New notes from start" replaces them.
 */
function renderAiButtons() {
  const resumable = state.ai.sections.length > 0 || state.ai.pausedAt != null;
  const meetingMode = !!state.video?.meeting;
  const finished = !!state.ai.finishedAt;
  $('ai-start').textContent = !resumable ? (meetingMode ? 'Start meeting notes' : 'Start AI notes') : finished ? 'Continue notes' : 'Resume notes';
  // Stop is offered while taking notes and while paused, until the notes are finished.
  $('ai-finish').hidden = !state.video || (!state.capturing && !(state.ai.pausedAt != null && !finished)) || state.finishing;
  $('ai-finish').disabled = state.stopping;
  $('ai-restart').hidden = state.capturing || state.finishing || !resumable || !state.video;
  $('ai-summarize').hidden = !meetingMode || state.capturing || !state.ai.sections.length || !!state.ai.summary;
  renderSummary();
}

/** The meeting summary card, above the notes. */
function renderSummary() {
  const s = state.ai.summary;
  $('summary-card').hidden = !s || !state.video?.meeting;
  if (!s) return;
  const box = $('summary-body');
  box.replaceChildren();
  const add = (tag, text, cls) => { const n = document.createElement(tag); if (cls) n.className = cls; n.textContent = text; box.append(n); return n; };
  if (s.overview) add('p', s.overview, 'small');
  const list = (title, items) => {
    if (!items?.length) return;
    add('h4', title);
    const ul = add('ul', '', 'small');
    for (const i of items) { const li = document.createElement('li'); li.textContent = i; ul.append(li); }
  };
  list('Decisions', s.decisions);
  list('Action items', (s.actionItems ?? []).map((a) => `${a.task} (owner: ${a.owner}; due: ${a.due})`));
  list('Open questions', s.openQuestions);
  // Who said what (when the notes know who spoke).
  list('Who said what', (s.byPerson ?? []).map((p) => `${p.name}: ${p.summary}${p.points?.length ? ` (${p.points.join('; ')})` : ''}`));
}

function renderCapture() {
  renderAiButtons();
  $('ai-start').hidden = state.capturing || state.finishing;
  $('ai-stop').hidden = !state.capturing || state.finishing;
  $('ai-stop').disabled = state.stopping;
  $('capture-indicator').hidden = !state.capturing;
  $('capture-progress').textContent = state.processed ? `${state.processed} batch${state.processed === 1 ? '' : 'es'} written` : '';
  updateStartButton();
  renderAi();
}

const consentKey = () => `consent:${state.video?.videoKey}`;

async function startCapture({ fresh = false } = {}) {
  showAiError('');
  state.pendingFresh = fresh;
  $('quota-banner').hidden = true;
  await refreshAiStatus();
  if (!state.aiStatus.ready || !siteAllowed(state.video?.pageUrl)) return;
  if (!await ensureSignedIn()) return;
  // Before the first capture of each video, say in plain words what is shared and with whom.
  if (!isDemoPage(state.video.pageUrl) && !(await chrome.storage.local.get(consentKey()))[consentKey()]) {
    $('consent-provider').textContent = providerName();
    $('consent-thing').textContent = state.video.meeting ? 'meeting' : 'video';
    $('consent-what').textContent = state.video.meeting
      ? 'this meeting’s audio (everyone’s voices, including yours)' : 'this video’s audio and a few still frames';
    // The prompt offers the two common intervals; a 15 or 45 s choice from Settings leaves both unticked and is kept.
    for (const r of document.querySelectorAll('input[name="consent-batch"]')) r.checked = r.value === $('ai-batch').value;
    $('consent').hidden = false;
    $('consent-yes').focus();
    return;
  }
  await beginCapture({ fresh });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * "New notes from start": seeks the video to 00:00 and, only if the player really went there, replaces this
 * video's AI notes (sections, their frame screenshots and the diagram) with a new, empty session. My own notes,
 * my screenshots and other videos are untouched; answers still on their way from the old session are dropped.
 */
async function restartFromZero(owner) {
  if (state.video?.meeting) return replaceAiNotes(owner);
  try {
    await send({ type: 'tna:seek', t: 0, play: false });
    let t = Infinity;
    for (let i = 0; i < 25 && !(t < 1); i++) {
      await sleep(100);
      t = (await send({ type: 'tna:state' })).currentTime;
    }
    if (!(t < 1)) throw new Error(`the player stayed at ${fmt(t)}`);
  } catch (err) {
    showAiError(`Couldn't restart this video at 00:00 (${err.message}). Your existing AI notes are kept.`);
    return false;
  }
  return replaceAiNotes(owner);
}

async function replaceAiNotes(owner) {
  state.queue = state.queue.filter((q) => q.owner.videoKey !== owner.videoKey);
  let frames = [];
  await updateAi(owner, (doc) => {
    frames = doc.sections.map((s) => s.frame?.img).filter(Boolean);
    Object.assign(doc, { sections: [], diagram: null, summary: null, pausedAt: null, finishedAt: null, session: crypto.randomUUID() });
  });
  await forgetImages(frames);
  return true;
}

async function beginCapture({ fresh = false } = {}) {
  const owner = videoMeta(state.video);
  if (fresh && !await restartFromZero(owner)) return renderCapture();
  try {
    const { session } = normalizeAi(await readKey(storageKey('ai', owner.videoKey)));
    // If the video is paused, capture waits for it to play; the notes carry on from wherever it plays.
    const res = await send({ type: 'tna:startCapture', segmentSec: Number($('ai-batch').value), owner });
    state.captureOwner = owner;
    state.captureSession = session;
    state.capturing = true;
    state.processed = 0;
    await updateAi(owner, (doc) => { doc.pausedAt = null; doc.finishedAt = null; }, { session });
    if (res.audioState === 'suspended') showAiError('Audio capture is waiting for the page: click the video once so its sound can be captured.');
  } catch (err) {
    showAiError(`Could not start: ${err.message}`);
  }
  renderCapture();
}

/**
 * Ends capture: leaves the video alone and sends the partial batch once (the content script flushes it before
 * acknowledging). "Pause notes" (reason 'stopped') also remembers where, for Resume. Batches already queued are
 * still written, to their own video and session, even when the panel moves on to another video or tab.
 */
async function stopCapture(reason = 'stopped') {
  if (!state.capturing) return;
  const owner = state.captureOwner;
  const session = state.captureSession;
  state.stopping = true;
  renderCapture();
  const res = await send({ type: 'tna:stopCapture' }).catch(() => null);
  state.capturing = false;
  state.stopping = false;
  state.captureEndedAt = Date.now();
  if (reason === 'stopped') {
    const at = res?.t ?? state.playback?.currentTime;
    if (Number.isFinite(at)) await updateAi(owner, (doc) => { doc.pausedAt = Math.round(at * 100) / 100; }, { session });
  }
  renderCapture();
}

/**
 * "Stop notes": ends capture (if on), waits until every batch is written (including ones waiting for a retry),
 * then writes the process diagram (videos) or the meeting summary, and marks the notes finished. The notes are
 * saved in this browser all along; Stop makes them complete. "Continue notes" can still add to them later.
 */
async function finishNotes() {
  if (state.finishing || !state.video) return;
  const owner = state.capturing ? state.captureOwner : videoMeta(state.video);
  const session = state.capturing ? state.captureSession : state.ai.session;
  state.finishing = true;
  renderCapture();
  try {
    if (state.capturing) await stopCapture('finished');
    await drained(owner.videoKey);
    await updateAi(owner, (doc) => { doc.pausedAt = null; doc.finishedAt = new Date().toISOString(); }, { session });
    // autoDiagram=0 keeps a run to audio/frame requests only (used by the approved live test).
    if (params.get('autoDiagram') !== '0') {
      if (owner.videoKey.startsWith('meet:')) await buildSummary(owner, session);
      else await buildDiagram(owner, session);
    }
  } finally {
    state.finishing = false;
    renderCapture();
  }
}

/** Resolves when no batch of this video is waiting or being processed. */
const drained = (videoKey) => new Promise((resolve) => {
  const check = () => (state.processing === videoKey || state.queue.some((q) => q.owner.videoKey === videoKey) || retryWaiting.get(videoKey)
    ? setTimeout(check, 200) : resolve());
  check();
});

/**
 * A section's screenshot (already on this machine): the frame the AI chose as showing the topic, or none when it
 * found no such frame (a face, a meme, a transition...). Sections without a choice (an on-screen notice the
 * safeguard restored) take the frame closest to their moment, where the notice is on screen.
 */
function frameForSection(section, frames) {
  if (section.shot === null) return undefined;
  if (section.shot) return frames.find((f) => Math.abs(f.t - section.shot.t) < 0.05);
  const target = Math.max(section.t, ...section.points.map((p) => p.t).filter(Number.isFinite));
  return [...frames].sort((a, b) => Math.abs(a.t - target) - Math.abs(b.t - target))[0];
}

/**
 * Keeps a section's frame at the video's own resolution (the AI only saw the light copy), with the AI's line on
 * what it shows. If browser storage is full it keeps the light copy instead, or no frame; notes already saved are
 * never touched.
 */
async function keepFrame(frame, caption) {
  if (!frame) return undefined;
  const saved = await saveImage([frame.full, frame]);
  if (!saved) showStorageNote('Browser storage is full: a frame screenshot could not be kept. Your notes are safe.');
  else if (saved.downgraded) showStorageNote('Browser storage is nearly full: a smaller frame screenshot was kept.');
  return saved ? { t: frame.t, img: saved.img, w: saved.w, h: saved.h, ...(caption ? { caption } : {}) } : undefined;
}

function showStorageNote(message) {
  $('image-storage-note').textContent = message;
  $('image-storage-note').hidden = false;
}

async function mergeSections(doc, incoming, frames) {
  const norm = (s) => s.toLowerCase().replace(/\W+/g, ' ').trim();
  for (const incomingSection of incoming) {
    const { shot, ...s } = incomingSection;
    const same = doc.sections.find((m) => norm(m.heading) === norm(s.heading) && Math.abs(m.t - s.t) < 60);
    if (same) {
      // A topic that carries on from the previous batch: add only the new points.
      const known = new Set(same.points.map((p) => norm(p.text)));
      same.points.push(...s.points.filter((p) => !known.has(norm(p.text))));
      // A later batch sees more of the process, so its diagram replaces the earlier one.
      if (s.diagram) same.diagram = s.diagram;
      // A topic that had no fitting picture yet gets the one this batch found.
      if (!same.frame && shot) same.frame = await keepFrame(frameForSection(incomingSection, frames), shot.caption);
      continue;
    }
    doc.sections.push({ id: crypto.randomUUID(), ...s, frame: await keepFrame(frameForSection(incomingSection, frames), shot?.caption) });
  }
  doc.sections.sort((a, b) => a.t - b.t);
}

// A batch Gemini could not take (busy, or a passing fault) is kept and tried again after these waits; the backend
// has already retried it for about 20 s by then. ?retryWaitSec= shortens them in the automated tests.
const BATCH_RETRY_WAITS_SEC = params.get('retryWaitSec') ? [Number(params.get('retryWaitSec')), Number(params.get('retryWaitSec'))] : [30, 90];
const RETRYABLE = ['busy', 'unreachable', 'provider_error', 'bad_response'];
const retryWaiting = new Map();    // videoKey -> batches waiting for a retry

function retryLater(item, err) {
  const tries = item.tries ?? 0;
  const wait = BATCH_RETRY_WAITS_SEC[tries];
  const span = `${fmt(item.segment.start)}–${fmt(item.segment.end)}`;
  const ofVideo = item.owner.videoKey === state.video?.videoKey ? '' : ` of “${item.owner.lessonTitle}”`;
  if (!RETRYABLE.includes(err.body?.error) || wait === undefined) return false;
  retryWaiting.set(item.owner.videoKey, (retryWaiting.get(item.owner.videoKey) ?? 0) + 1);
  showAiError(`${err.body?.error === 'busy' ? 'Gemini is busy right now' : 'Gemini could not take a batch'}: the notes for ${span}${ofVideo} `
    + `will be tried again in ${wait} s. Notes so far are kept.`);
  setTimeout(() => {
    retryWaiting.set(item.owner.videoKey, retryWaiting.get(item.owner.videoKey) - 1);
    state.queue.unshift({ ...item, tries: tries + 1 });
    processQueue();
  }, wait * 1000);
  return true;
}

async function processQueue() {
  if (state.processing) return;
  while (state.queue.length) {
    const item = state.queue.shift();
    const { segment: captured, owner, session } = item;
    // Only the light frames go to the AI; the full-resolution copies stay here for the notes.
    const frames = captured.frames;
    const segment = { ...captured, frames: frames.map(({ full, ...light }) => light) };
    state.processing = owner.videoKey;
    renderCapture();
    try {
      const known = normalizeAi(await readKey(storageKey('ai', owner.videoKey)));
      if (known.session !== session) continue;    // replaced by "New notes from start" before it was sent
      const res = await api.aiSegment({
        pageUrl: owner.pageUrl,
        segment,
        previousHeadings: (known?.sections ?? []).map((s) => s.heading),
        language: $('ai-language').value,
        detail: $('ai-detail').value,
      });
      // Saved under the video the batch came from, even if another video plays by now.
      // Saved only if this video's notes are still the same session (a restart meanwhile drops the answer).
      await updateAi(owner, async (doc) => {
        doc.generatedBy = res.generatedBy;
        await mergeSections(doc, res.sections, frames);
      }, { session });
      // The count belongs to the video on screen (YouTube may have autoplayed the next one meanwhile).
      if (owner.videoKey === state.captureOwner?.videoKey && owner.videoKey === state.video?.videoKey) state.processed++;
      showAiError('');
    } catch (err) {
      if (!retryLater(item, err)) {
        const span = `${fmt(captured.start)}–${fmt(captured.end)}`;
        const ofVideo = owner.videoKey === state.video?.videoKey ? '' : ` of “${owner.lessonTitle}”`;
        handleAiError(err, `batch (${span}${ofVideo})`);
      }
    }
  }
  state.processing = null;
  renderCapture();
}

/** Errors that end capture stay visible; notes already taken are always kept. */
function handleAiError(err, what) {
  const code = err.body?.error;
  const stopWith = (message, banner = false) => {
    if (banner) {
      $('quota-banner').textContent = message;
      $('quota-banner').hidden = false;
    } else {
      showAiError(message);
    }
    state.queue = [];
    if (state.capturing) stopCapture('error');
  };
  if (code === 'quota_exhausted') {
    stopWith(`${err.message} AI notes have stopped and your notes are kept. You can start again once the quota resets.`, true);
  } else if (code === 'usage_limit') {
    stopWith(`${err.message} AI notes have stopped and your notes are kept.`, true);
  } else if (err.offline) {
    stopWith('Lost connection to the CueNote server. AI notes have stopped; your notes are kept.', true);
    refreshAiStatus();
  } else if (code === 'auth_required') {
    signOut().then(renderServerState);
    stopWith('Your sign-in has expired. Sign in again (Settings) and press Start AI notes.');
  } else if (['not_configured', 'page_not_allowed', 'forbidden', 'auth'].includes(code)) {
    stopWith(err.message);
  } else {
    showAiError(`A ${what} could not be processed: ${err.message}`);
  }
}

/** The meeting summary (overview, decisions, action items, open questions), from the notes text only. */
async function buildSummary(owner, session) {
  const known = normalizeAi(await readKey(storageKey('ai', owner.videoKey)));
  if (known.session !== session || !known.sections.length || !state.aiStatus?.ready) return;
  $('capture-progress').textContent = 'Writing the meeting summary…';
  try {
    const res = await api.aiSummary({
      pageUrl: owner.pageUrl,
      title: owner.lessonTitle,
      language: $('ai-language').value,
      sections: known.sections.map(({ t, heading, points }) => ({ t, heading, points })),
    });
    await updateAi(owner, (doc) => { doc.summary = res.summary; }, { session });
  } catch (err) {
    handleAiError(err, 'summary');
  }
  renderCapture();
}

async function buildDiagram(owner, session) {
  const known = normalizeAi(await readKey(storageKey('ai', owner.videoKey)));
  const { sections } = known;
  if (known.session !== session || sections.length < 2 || !state.aiStatus?.ready) return;
  $('capture-progress').textContent = 'Building the process diagram…';
  try {
    const res = await api.aiDiagram({
      pageUrl: owner.pageUrl,
      title: owner.lessonTitle,
      sections: sections.map(({ t, heading, points }) => ({ t, heading, points })),
    });
    await updateAi(owner, (doc) => { doc.diagram = res.diagram; }, { session });
  } catch (err) {
    handleAiError(err, 'diagram');
  }
  renderCapture();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'tna:segment') {
    // Accept batches only from the capture this panel started (its final batch may arrive just after it ends).
    const fromOurCapture = sender.tab?.id === state.tabId && sender.frameId === state.frameId && msg.video?.videoKey === state.captureOwner?.videoKey
      && (state.capturing || state.stopping || Date.now() - state.captureEndedAt < 10000);
    if (!fromOurCapture) {
      // A page is capturing without this panel asking for it: tell it to stop.
      if (sender.tab?.id != null) chrome.tabs.sendMessage(sender.tab.id, { type: 'tna:stopCapture' }, { frameId: sender.frameId ?? 0 }).catch(() => {});
      sendResponse({ ok: false });
      return false;
    }
    state.queue.push({ segment: msg.segment, owner: videoMeta(msg.video), session: state.captureSession });
    sendResponse({ ok: true });
    processQueue();
    return false;
  }
  if (msg?.type === 'tna:video-present' && sender.tab?.id === state.targetTabId && !state.video) {
    // A player embedded in a lesson finished loading after the panel looked: connect to it now.
    connect().then(renderCapture);
    return false;
  }
  if (msg?.type === 'tna:video-changed' && sender.tab?.id === state.tabId && sender.frameId === state.frameId) {
    // YouTube switched videos in the same tab (autoplay, a click, Back): capture already stopped there and its
    // last batch is queued under the previous video. Show the new video's own notes.
    if (state.capturing) state.captureEndedAt = Date.now();
    state.capturing = false;
    connect().then(renderCapture);
    return false;
  }
  if (msg?.type === 'tna:ad-ended' && sender.tab?.id === state.tabId && sender.frameId === state.frameId && msg.video?.ok) {
    // The panel connected during a YouTube ad: now show the video's real length (capture carries on as it was).
    const hello = inLesson(msg.video, state.lms);
    if (hello.videoKey === state.video?.videoKey) showTarget({ ...state.video, ...hello });
    return false;
  }
  if (msg?.type === 'tna:capture-stopped' && sender.tab?.id === state.tabId && sender.frameId === state.frameId) {
    if (state.capturing) state.captureEndedAt = Date.now();
    state.capturing = false;
    renderCapture();
  }
  return false;
});

// ---- Screenshots ------------------------------------------------------------------------
// The camera saves the current frame of the video at its own resolution, with its timestamp, as one of my
// notes. No confirmation, no pause, no AI: it works with AI notes off or the server unreachable, and the image
// stays in this browser until I export my notes.

let feedbackTimer = null;
function shotFeedback(text, kind = 'ok') {
  const box = $('shot-feedback');
  box.textContent = text;
  box.classList.toggle('error', kind === 'error');
  box.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { box.hidden = true; }, kind === 'error' ? 5000 : 1600);
}

/** Adds an entry to a video's own notes: through the editor's store if it is the video on screen, else directly. */
async function addLearnerEntry(owner, entry) {
  if (store.key === storageKey('learner', owner.videoKey)) return manual.addEntry(entry);
  return withVideo(owner.videoKey, async () => {
    const key = storageKey('learner', owner.videoKey);
    try {
      await chrome.storage.local.set({ [key]: [...((await readKey(key)) ?? []), { id: crypto.randomUUID(), text: '', createdAt: new Date().toISOString(), ...entry }] });
      return true;
    } catch {
      return false;
    }
  });
}

// Quick clicks each save their own frame; saves for one video are queued, so none is lost.
async function takeScreenshot() {
  if (state.tabId == null) return;
  try {
    const shot = await send({ type: 'tna:screenshot' });
    const saved = await saveImage([shot.full, shot.light]);
    if (!saved) {
      shotFeedback('Not saved: browser storage is full. Your notes are safe.', 'error');
      return;
    }
    const owner = shot.owner.videoKey === (state.video?.frameVideoKey ?? state.video?.videoKey) ? state.video : shot.owner;
    const ok = await addLearnerEntry(owner, { t: Math.round(shot.t * 100) / 100, shot: { img: saved.img, w: saved.w, h: saved.h } });
    if (!ok) shotFeedback('Not saved: browser storage is full. Your notes are safe.', 'error');
    else shotFeedback(saved.downgraded ? 'Screenshot saved (smaller — storage is nearly full)' : 'Screenshot saved');
  } catch (err) {
    shotFeedback(`Screenshot failed: ${err.message}`, 'error');
  }
}

// "Capture on hover": resting on the camera for a moment saves one screenshot; the next needs the pointer to
// leave and come back. A click during that same hover does not save a second one.
const HOVER_MS = 450;
const hover = { timer: null, saved: false };
$('shot').addEventListener('pointerenter', () => {
  hover.saved = false;
  if (!$('shot-hover').checked || $('shot').disabled) return;
  hover.timer = setTimeout(() => {
    hover.saved = true;
    takeScreenshot();
  }, HOVER_MS);
});
$('shot').addEventListener('pointerleave', () => {
  clearTimeout(hover.timer);
  hover.saved = false;
});
$('shot').addEventListener('click', () => {
  if ($('shot-hover').checked) {
    clearTimeout(hover.timer);
    if (hover.saved) return shotFeedback('Already saved');
    hover.saved = true;
  }
  takeScreenshot();
});

// ---- Exports, filter and settings ------------------------------------------------------

/** The notes of the video on screen, with saved screenshots read back as images. */
async function buildExportDoc() {
  const v = state.video;
  const hasAi = state.ai.sections.length > 0 || !!state.ai.diagram;
  const withSrc = async (ref) => {
    if (!ref?.img) return ref;
    const src = await imageUrl(ref.img);
    return src ? { ...ref, src } : undefined;
  };
  return {
    lessonId: (v?.lessonTitle ?? 'lesson').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    title: v?.lessonTitle ?? 'Training video',
    generatedBy: hasAi ? state.ai.generatedBy : null,
    sections: await Promise.all(state.ai.sections.map(async (s) => ({ ...s, frame: await withSrc(s.frame) }))),
    diagram: state.ai.diagram,
    // A screenshot whose image is gone (cleared storage) is left out rather than exported empty.
    learnerNotes: (await Promise.all(manual.state.notes.map(async (n) => ({ ...n, shot: await withSrc(n.shot) }))))
      .filter((n) => n.text?.trim() || n.shot),
    // Timestamps in exports link back to the video itself (e.g. YouTube &t=).
    source: v ? { url: v.sourceUrl, site: v.site } : null,
    ...(v?.meeting ? { kind: 'meeting', summary: state.ai.summary ?? undefined } : {}),
  };
}

function updateExportSummary() {
  const parts = [];
  const shots = manual.state.notes.filter((x) => x.shot).length;
  const n = manual.state.notes.length - shots;
  const s = state.ai.sections.length;
  if (n) parts.push(`${n} note${n === 1 ? '' : 's'} by you`);
  if (shots) parts.push(`${shots} screenshot${shots === 1 ? '' : 's'}`);
  if (s) parts.push(`${s} AI section${s === 1 ? '' : 's'}${state.ai.diagram ? ' + diagram' : ''}`);
  $('export-summary').textContent = parts.length ? `Export ${parts.join(' and ')}:` : 'Add a note to export.';
  document.querySelectorAll('[data-export]').forEach((b) => { b.disabled = !parts.length; });
}

const exportSlug = (doc) => doc.lessonId.slice(0, 60) || 'lesson';

async function onExport(format, button) {
  button.disabled = true;
  $('export-status').textContent = `Preparing ${button.textContent} export…`;
  try {
    const doc = await buildExportDoc();
    if (format === 'md') {
      // Markdown is built here, so it works offline and without signing in. With screenshots, the .md file and
      // its images are downloaded together as a .zip.
      const images = [];
      const imageRef = (ref, name) => {
        const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(ref?.src ?? '');
        if (!m) return null;
        const path = `images/${String(images.length + 1).padStart(2, '0')}-${name.replace(/[^\w-]+/g, '-')}.${m[1] === 'png' ? 'png' : 'jpg'}`;
        images.push({ name: path, data: Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)) });
        return path;
      };
      const md = buildMarkdown(doc, { appUrl: `${CONFIG.backend}/`, exportedAt: new Date().toISOString().slice(0, 10), imageRef });
      const base = `${exportSlug(doc)}-notes`;
      if (!images.length) {
        downloadBlob(new Blob([md], { type: 'text/markdown' }), `${base}.md`);
        $('export-status').textContent = `Downloaded ${base}.md`;
      } else {
        downloadBlob(new Blob([zip([{ name: `${base}.md`, data: md }, ...images])], { type: 'application/zip' }), `${base}.zip`);
        $('export-status').textContent = `Downloaded ${base}.zip (Markdown with ${images.length} image${images.length === 1 ? '' : 's'})`;
      }
      return;
    }
    if (state.aiStatus?.offline) throw Object.assign(new Error('offline'), { offline: true });
    if (!await ensureSignedIn()) throw new Error('Sign in (Settings) to export Word or PDF.');
    const { blob, filename } = await api.exportNotes(doc, format);
    downloadBlob(blob, filename);
    $('export-status').textContent = `Downloaded ${filename}`;
  } catch (err) {
    $('export-status').textContent = err.offline
      ? 'Word and PDF need the CueNote server, which can\'t be reached. Markdown works offline.'
      : err.body?.error === 'usage_limit' ? err.message
      : `Export failed: ${err.message}`;
  } finally {
    button.disabled = false;
  }
}

function setFilter(filter) {
  state.filter = filter;
  document.querySelectorAll('#doc-filter [data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  renderDoc();
}

async function loadSettings() {
  const { settings = {} } = await chrome.storage.local.get('settings');
  if (settings.language) $('ai-language').value = settings.language;
  if (settings.detail) $('ai-detail').value = settings.detail;
  if (settings.batch) $('ai-batch').value = String(settings.batch);
  $('shot-hover').checked = !!settings.shotOnHover;
}
const saveSettings = () => chrome.storage.local.set({ settings: {
  language: $('ai-language').value, detail: $('ai-detail').value, batch: Number($('ai-batch').value), shotOnHover: $('shot-hover').checked,
} });

$('open-settings').addEventListener('click', () => {
  const open = $('settings').hidden;
  $('settings').hidden = !open;
  $('open-settings').setAttribute('aria-expanded', String(open));
});
$('sign-in').addEventListener('click', async () => {
  showAiError('');
  await ensureSignedIn();
});
$('sign-out').addEventListener('click', async () => {
  await signOut();
  await renderServerState();
});
$('ai-start').addEventListener('click', startCapture);
$('ai-stop').addEventListener('click', () => stopCapture('stopped'));
$('ai-finish').addEventListener('click', finishNotes);
const summarizeNow = async () => {
  if (!state.video?.meeting) return;
  const owner = videoMeta(state.video);
  await buildSummary(owner, normalizeAi(await readKey(storageKey('ai', owner.videoKey))).session);
};
$('ai-summarize').addEventListener('click', summarizeNow);
$('ai-summary').addEventListener('click', summarizeNow);
$('ai-restart').addEventListener('click', () => {
  $('restart-text').textContent = state.video?.meeting
    ? 'Replace this meeting’s AI notes and summary and start again? Your own notes will be kept.'
    : 'Replace this video’s AI notes and start again at 00:00? Your own notes and screenshots will be kept.';
  $('consent').hidden = true;
  $('restart-confirm').hidden = false;
  $('restart-no').focus();
});
$('restart-no').addEventListener('click', () => { $('restart-confirm').hidden = true; });
$('restart-yes').addEventListener('click', async () => {
  $('restart-confirm').hidden = true;
  await startCapture({ fresh: true });
});
$('consent-yes').addEventListener('click', async () => {
  $('consent').hidden = true;
  const chosen = document.querySelector('input[name="consent-batch"]:checked');
  if (chosen && chosen.value !== $('ai-batch').value) {
    $('ai-batch').value = chosen.value;
    await saveSettings();
  }
  await chrome.storage.local.set({ [consentKey()]: new Date().toISOString() });
  await beginCapture({ fresh: state.pendingFresh });
});
$('consent-no').addEventListener('click', () => { $('consent').hidden = true; });
$('ai-language').addEventListener('change', saveSettings);
$('ai-detail').addEventListener('change', saveSettings);
$('ai-batch').addEventListener('change', saveSettings);
$('shot-hover').addEventListener('change', saveSettings);
document.querySelectorAll('#doc-filter [data-filter]').forEach((b) => b.addEventListener('click', () => setFilter(b.dataset.filter)));
document.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', () => onExport(b.dataset.export, b)));
// "N" starts a note from anywhere in the panel (except while typing).
document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'n' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  e.preventDefault();
  $('add-note').click();
});

if (!params.get('tabUrl')) chrome.tabs.onActivated.addListener(() => connect());
// A page load in the video's tab (a new lesson, Back) reconnects; so does a load in a tab still waiting for its video.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if ((tabId === state.tabId || tabId === state.targetTabId) && (info.status === 'complete' || info.url)) connect();
});
window.addEventListener('pagehide', () => { if (state.capturing) chrome.tabs.sendMessage(state.tabId, { type: 'tna:stopCapture' }, { frameId: state.frameId ?? 0 }).catch(() => {}); });
setInterval(pollState, 500);
// Notice when the server comes back (or goes away) without a reload.
setInterval(() => { if (!state.capturing) refreshAiStatus(); }, 15000);

await loadSettings();
await refreshAiStatus();
await connect();
renderCapture();
document.body.dataset.ready = 'true';
