// Runs on YouTube, the local demo page and the Demo Moodle pilot (see manifest matches). Gives the side panel
// control of the page's main <video>, and — only between the learner's Start and Stop — cuts batches of audio
// (WAV) plus selected frames (JPEG) while the video plays and hands them to the side panel.
// In a Moodle lesson the video plays in a YouTube player embedded in the lesson's H5P frame: this script then
// also runs in that player's frame (it is the frame the panel controls) and in the lesson page (which names the
// activity the notes belong to).
(() => {
  // Runs once per frame. A copy left behind in an open tab when CueNote was updated or reloaded is no longer
  // connected to CueNote (chrome.runtime.id is gone): it does not count, and this copy takes over.
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  if (typeof window.__tnaContent === 'function' && window.__tnaContent()) return;
  // The one-time setup page of the local CueNote server (plain http, only the developer build runs there) shows
  // whether CueNote is in this Chrome.
  if (location.protocol === 'http:' && location.pathname === '/setup') {
    document.documentElement.dataset.cuenoteInstalled = chrome.runtime.getManifest().version;
  }

  // LMS origins CueNote works in, and how they are named in the panel (keep in step with the manifest's LMS match).
  const LMS_SITES = { 'https://lms.example.test': 'Demo Moodle' };
  const isYouTube = /(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname);
  const isEmbed = isYouTube && location.pathname.startsWith('/embed/');
  // A YouTube player embedded anywhere other than the LMS is left alone.
  if (isEmbed && ![...(location.ancestorOrigins ?? [])].some((origin) => LMS_SITES[origin])) return;
  window.__tnaContent = alive;
  // H5P frames written into about:blank share the lesson page's origin.
  const lmsSite = LMS_SITES[location.origin] ?? null;
  // Google Meet: meeting notes from audio only (see "Meeting notes" below).
  const isMeet = location.hostname === 'meet.google.com';
  const meetCode = () => (isMeet ? /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?#])/.exec(location.pathname + '/')?.[1] ?? null : null);

  const DEFAULT_SEGMENT_SEC = 60;
  const FRAME_CHECK_MS = 1000;
  const FRAME_CHANGE_THRESHOLD = 6;     // mean absolute difference (0-255) on a 32x18 thumbnail
  const TARGET_RATE = 16000;
  let segmentSec = DEFAULT_SEGMENT_SEC;
  // Longer batches keep more frames (up to 12 for 5 minutes), so slides are not missed.
  const maxFrames = () => (segmentSec <= 20 ? 4 : segmentSec <= 60 ? 6 : segmentSec <= 180 ? 10 : 12);
  // Keep at least one frame every few seconds even if nothing changed.
  const frameMaxGap = () => Math.max(4, segmentSec / maxFrames());

  const youTubeId = () => (!isYouTube ? null
    : isEmbed ? (location.pathname.split('/')[2] || null) : new URLSearchParams(location.search).get('v'));
  // YouTube plays ads in the same <video> element with their own timeline: never capture them.
  const isAd = () => isYouTube && !!document.querySelector('.html5-video-player.ad-showing');

  function findVideo() {
    if (isMeet) return null;   // participant tiles are not a video to take notes on; see meeting notes
    if (isYouTube) {
      const main = document.querySelector('#movie_player video.html5-main-video, #movie_player video');
      return main && youTubeId() ? main : null;
    }
    const videos = [...document.querySelectorAll('video')].filter((v) => v.offsetWidth > 0);
    return videos.sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0] ?? null;
  }

  /** Identifies the video: the YouTube ID, else the page and media path. Notes, batches and screenshots are kept per key. */
  function videoKeyOf(video) {
    const id = youTubeId();
    if (id) return `youtube:${id}`;
    const src = video.currentSrc || video.src || '';
    let srcPath = src;
    try { srcPath = new URL(src, location.href).pathname; } catch { /* keep raw */ }
    return `${location.origin}${location.pathname}|${srcPath}`;
  }

  // On a watch page the heading under the player names the video. The player's own title bar comes earlier in the
  // page and shows the ad's name while an ad plays, so it is only used in an embedded player, and never during an ad.
  const pageTitle = () => {
    if (!isYouTube) return document.querySelector('h1')?.textContent?.trim() || document.title;
    const heading = isEmbed ? (isAd() ? null : document.querySelector('.ytp-title-link'))
      : (document.querySelector('ytd-watch-metadata h1') ?? document.querySelector('#title h1'));
    return heading?.textContent?.trim() || document.title.replace(/ - YouTube$/, '');
  };

  /**
   * The Moodle activity shown by this page (LMS top frame only): its address without other parameters, a stable
   * key, and its name — the current item of the course index, else the main heading, else the document title.
   */
  function lmsActivity() {
    if (!lmsSite || window.top !== window) return null;
    const id = new URLSearchParams(location.search).get('id');
    const path = `${location.pathname}${id ? `?id=${encodeURIComponent(id)}` : ''}`;
    const title = document.querySelector('.courseindex-item.pageitem .courseindex-link, #region-main h2, .page-header-headings h1')?.textContent?.trim()
      || document.title.split(/\s[|:]\s|:\s/).find(Boolean)?.trim() || document.title;
    return { url: `${location.origin}${path}`, key: `${location.host}${path}`, title, site: lmsSite };
  }

  // The panel asks every frame of the tab (chrome.scripting) which one holds the video and what lesson it is in.
  window.__cuenoteFrame = () => {
    if (isMeet) return { video: meetCode() ? { videoKey: `meet:${meetCode()}`, area: 1, playing: true } : null, lms: null };
    const v = findVideo();
    return {
      video: v ? { videoKey: videoKeyOf(v), area: v.offsetWidth * v.offsetHeight, playing: !v.paused && !v.ended } : null,
      lms: lmsActivity(),
    };
  };

  function describe(video) {
    const id = youTubeId();
    const title = pageTitle();
    return {
      pageUrl: location.href,
      pageTitle: document.title,
      lessonTitle: title,
      site: isYouTube ? 'YouTube' : location.host,
      videoKey: videoKeyOf(video),
      // Where exported timestamps link back to.
      sourceUrl: id ? `https://www.youtube.com/watch?v=${id}` : `${location.origin}${location.pathname}`,
      // An ad plays in the same <video>, so its length is the ad's: unknown until the ad ends (the panel is told then).
      duration: isAd() ? null : video.duration,
      currentTime: video.currentTime,
      paused: video.paused,
      ad: isAd(),
      capturing: !!capture,
    };
  }

  // ---- On-page indicator ----------------------------------------------------
  let badge = null;
  function showBadge(on, text = 'AI note capture on — audio and frames from this video are being processed') {
    if (on && !badge) {
      badge = document.createElement('div');
      badge.setAttribute('data-tna-badge', '');
      const shadow = badge.attachShadow({ mode: 'open' });
      shadow.innerHTML = `<style>
        div { position: fixed; top: 12px; right: 12px; z-index: 2147483647; display: flex; gap: 8px; align-items: center;
          font: 600 13px/1.2 "Segoe UI", system-ui, sans-serif; color: #fff; background: #b91c1c; padding: 8px 12px;
          border-radius: 999px; box-shadow: 0 2px 8px rgba(0,0,0,.3); pointer-events: none; }
        i { width: 9px; height: 9px; border-radius: 50%; background: #fff; animation: p 1.2s infinite; }
        @keyframes p { 50% { opacity: .3; } }
      </style><div role="status"><i></i></div>`;
      shadow.querySelector('div').append(text);
      document.documentElement.append(badge);
    } else if (!on && badge) {
      badge.remove();
      badge = null;
    }
  }

  // ---- Capture ---------------------------------------------------------------
  let capture = null;
  let starting = null;   // a Start in progress (loading the audio worklet)

  function encodeWav(chunks, inRate) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const ratio = inRate / TARGET_RATE;
    const outLen = Math.floor(total / ratio);
    const pcm = new Int16Array(outLen);
    // Simple averaging downsample to 16 kHz mono.
    let ci = 0, offset = 0;
    const sampleAt = (i) => {
      while (ci < chunks.length && i - offset >= chunks[ci].length) { offset += chunks[ci].length; ci++; }
      return ci < chunks.length ? chunks[ci][i - offset] : 0;
    };
    for (let o = 0; o < outLen; o++) {
      const from = Math.floor(o * ratio), to = Math.min(total, Math.floor((o + 1) * ratio));
      let sum = 0;
      for (let i = from; i < to; i++) sum += sampleAt(i);
      const v = Math.max(-1, Math.min(1, sum / Math.max(1, to - from)));
      pcm[o] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    const buf = new ArrayBuffer(44 + pcm.byteLength);
    const dv = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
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

  function thumbnail(video) {
    const c = capture.thumbCanvas;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, c.width, c.height);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const g = new Uint8Array(c.width * c.height);
    for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
    return g;
  }

  /** Lightweight frame (at most 960 px wide) for the AI. */
  function grabFrame(video) {
    const c = document.createElement('canvas');
    const w = Math.min(960, video.videoWidth || 960);
    c.width = w;
    c.height = Math.round(w * (video.videoHeight || 540) / (video.videoWidth || 960));
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    return { mime: 'image/jpeg', data: c.toDataURL('image/jpeg', 0.75).split(',')[1], w: c.width, h: c.height };
  }

  // Screenshots kept with the notes: the frame at the video's own resolution (never upscaled), as JPEG at a
  // quality that keeps small slide text sharp. Encoded at once with toDataURL: toBlob waits for the page to be
  // idle, which a playing video page rarely is, and then only gives up after several seconds.
  const SHOT_QUALITY = 0.92;
  function grabFull(video) {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w || !h) return Promise.resolve(null);
    try {
      const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
      canvas.getContext('2d').drawImage(video, 0, 0, w, h);
      return Promise.resolve({ mime: 'image/jpeg', data: canvas.toDataURL('image/jpeg', SHOT_QUALITY).split(',')[1], w, h });
    } catch {
      return Promise.resolve(null);
    }
  }

  function newSegment(video) {
    return { start: video.currentTime, lastT: video.currentTime, audio: [], frames: [], lastThumb: null, prevThumb: null, settleWaits: 0, lastFrameT: -Infinity };
  }

  /** True while the element still plays the video this capture started on (YouTube reuses it for the next video). */
  const owns = (video) => !!capture && videoKeyOf(video) === capture.frameKey;

  function checkFrame(video) {
    const seg = capture.segment;
    if (!seg || video.paused || video.seeking || video.readyState < 2 || !owns(video)) return;
    const t = video.currentTime;
    seg.lastT = t;
    const thumb = thumbnail(video);
    const meanDiff = (a, b) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]); return sum / a.length; };
    const diff = seg.lastThumb ? meanDiff(thumb, seg.lastThumb) : Infinity;
    // Still moving since the last check (a fade, a slide sliding in, a camera pan)?
    const moving = !!seg.prevThumb && meanDiff(thumb, seg.prevThumb) >= FRAME_CHANGE_THRESHOLD / 2;
    seg.prevThumb = thumb;
    const due = diff >= FRAME_CHANGE_THRESHOLD || t - seg.lastFrameT >= frameMaxGap();
    if (!due) return;
    // Take the picture once it has settled, so the frame is sharp and complete; wait at most 2 checks for it.
    if (moving && seg.settleWaits < 2) {
      seg.settleWaits++;
      return;
    }
    seg.settleWaits = 0;
    // Keep the frames with the biggest visual changes across the whole batch (a callout appearing
    // mid-batch must not be pushed out by later frames).
    seg.frames.push({ t, ...grabFrame(video), full: grabFull(video), score: diff });
    if (seg.frames.length > maxFrames()) {
      const weakest = seg.frames.reduce((min, f, i) => (f.score < seg.frames[min].score ? i : min), 0);
      seg.frames.splice(weakest, 1);
    }
    seg.lastThumb = thumb;
    seg.lastFrameT = t;
  }

  async function flush(video, reason) {
    const seg = capture?.segment;
    if (!seg) return;
    capture.segment = null;
    // On "seeking", currentTime is already the seek target, so use the last time seen during playback.
    // After the element moved on to another video, its currentTime belongs to that video.
    const end = video.seeking || isAd() || !owns(video) ? seg.lastT : video.currentTime;
    if (end - seg.start < 1.5 || end <= seg.start) return;
    const audio = seg.audio.length ? { mime: 'audio/wav', data: toBase64(encodeWav(seg.audio, capture.ac.sampleRate)) } : null;
    // Each frame travels with its full-resolution copy; the panel sends only the light one to the AI.
    const frames = await Promise.all(seg.frames.sort((a, b) => a.t - b.t)
      .map(async ({ t, mime, data, w, h, full }) => ({ t, mime, data, w, h, full: await full })));
    const payload = { start: seg.start, end, audio, frames, reason };
    try {
      // Each batch names the video it was captured from, so its notes are saved there whatever plays next.
      await chrome.runtime.sendMessage({ type: 'tna:segment', segment: payload, video: capture.owner });
    } catch {
      // No side panel listening: never keep capturing without someone receiving it.
      stopCapture('panel-closed');
    }
  }

  function startCapture(opts) {
    starting ??= beginCapture(opts).finally(() => { starting = null; });
    return starting;
  }

  async function beginCapture({ segmentSec: requested, owner = null } = {}) {
    if (capture) return { ok: true, already: true };
    const video = findVideo();
    if (!video) return { ok: false, error: 'No video found on this page.' };
    segmentSec = Math.min(300, Math.max(10, Number(requested) || DEFAULT_SEGMENT_SEC));
    let stream;
    try {
      stream = video.captureStream();
    } catch (err) {
      return { ok: false, error: `This video cannot be captured (${err.message}).` };
    }
    // captureStream() leaves the element's own sound playing; this graph only listens (it ends in a muted gain).
    const ac = new AudioContext();
    let processor;
    try {
      await ac.audioWorklet.addModule(chrome.runtime.getURL('capture-worklet.js'));
      processor = new AudioWorkletNode(ac, 'cuenote-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    } catch (err) {
      ac.close().catch(() => {});
      stream.getTracks().forEach((t) => t.stop());
      return { ok: false, error: `Audio capture could not start (${err.message}).` };
    }
    const silent = ac.createGain();
    silent.gain.value = 0;
    processor.connect(silent).connect(ac.destination);
    // The panel names the owner when the video sits in a lesson (the activity plus this video); batches carry it.
    const { pageUrl, lessonTitle, site, videoKey, sourceUrl, duration } = describe(video);
    const ownerOk = owner && typeof owner.videoKey === 'string' && typeof owner.pageUrl === 'string';
    capture = { owner: ownerOk ? owner : { pageUrl, lessonTitle, site, videoKey, sourceUrl, duration }, frameKey: videoKey, video, stream, ac, processor, source: null, segment: null, thumbCanvas: Object.assign(document.createElement('canvas'), { width: 32, height: 18 }) };

    const connectAudio = () => {
      const track = stream.getAudioTracks()[0];
      if (!capture || !track || capture.source) return;
      capture.source = ac.createMediaStreamSource(new MediaStream([track]));
      capture.source.connect(processor);
    };
    stream.addEventListener('addtrack', connectAudio);
    capture.connectAudio = connectAudio;
    connectAudio();

    // Mono chunks from the worklet; only audio heard while the video plays (no ads) joins the batch.
    processor.port.onmessage = (e) => {
      capture?.drained?.();
      const seg = capture?.segment;
      if (!seg || video.paused || video.seeking || isAd() || !owns(video)) return;
      seg.lastT = video.currentTime;
      seg.audio.push(e.data);
    };

    const onPlay = () => { ac.resume().catch(() => {}); if (!capture.segment && !isAd() && owns(video)) capture.segment = newSegment(video); };
    const onPauseOrSeek = (e) => flush(video, e.type);
    const onSeeked = () => { if (!video.paused && !isAd() && owns(video)) capture.segment = newSegment(video); };
    capture.listeners = { play: onPlay, pause: onPauseOrSeek, seeking: onPauseOrSeek, ended: onPauseOrSeek, seeked: onSeeked };
    for (const [ev, fn] of Object.entries(capture.listeners)) video.addEventListener(ev, fn);

    capture.timer = setInterval(() => {
      if (!capture) return;
      // Ads: close the batch before the ad and start a fresh one when the video resumes.
      if (isAd()) {
        if (capture.segment) flush(video, 'ad');
        return;
      }
      if (!capture.segment && !video.paused && !video.seeking && owns(video)) capture.segment = newSegment(video);
      checkFrame(video);
      if (capture.segment && video.currentTime - capture.segment.start >= segmentSec) {
        flush(video, 'segment').then(() => { if (capture && !video.paused && !isAd() && owns(video)) capture.segment = newSegment(video); });
      }
    }, FRAME_CHECK_MS);

    if (!video.paused) onPlay();
    await ac.resume().catch(() => {});
    showBadge(true);
    return { ok: true, audioState: ac.state };
  }

  async function stopCapture(reason = 'stopped') {
    if (!capture) return { ok: true };
    const c = capture;
    // Stop and a switch to another video both send the last partial batch (it belongs to the video it came from).
    if ((reason === 'stopped' || reason === 'video-changed') && c.segment) {
      // Collect the audio still buffered in the worklet so the final partial batch ends at Stop.
      await new Promise((res) => { c.drained = res; c.processor.port.postMessage('flush'); setTimeout(res, 200); });
      await flush(c.video, reason === 'stopped' ? 'stop' : reason);
    }
    clearInterval(c.timer);
    for (const [ev, fn] of Object.entries(c.listeners ?? {})) c.video.removeEventListener(ev, fn);
    c.stream.removeEventListener('addtrack', c.connectAudio);
    c.processor.port.onmessage = null;
    c.processor.port.close();
    c.processor.disconnect();
    c.source?.disconnect();
    c.stream.getTracks().forEach((t) => t.stop());
    c.ac.close().catch(() => {});
    capture = null;
    showBadge(false);
    if (reason !== 'stopped') chrome.runtime.sendMessage({ type: 'tna:capture-stopped', reason }).catch(() => {});
    return { ok: true, t: c.video.currentTime };
  }

  // ---- Meeting notes (Google Meet): audio only ---------------------------------
  // Everyone else's voices come from Meet's own <audio> elements; the note-taker's voice from the microphone,
  // with the permission Meet already has. Both are mixed and cut into batches on a meeting clock (seconds since
  // this meeting page opened), so notes and timestamps carry on across Pause and Resume.
  const meetClock0 = performance.now();
  const meetNow = () => (performance.now() - meetClock0) / 1000;
  let meeting = null;
  const meetTitle = () => document.querySelector('[data-meeting-title]')?.getAttribute('data-meeting-title')?.trim()
    || document.title.replace(/^Meet\s*[-–]\s*/i, '').trim() || meetCode();

  function describeMeeting() {
    const url = `${location.origin}/${meetCode()}`;
    return { pageUrl: url, pageTitle: document.title, lessonTitle: meetTitle(), site: 'Google Meet', videoKey: `meet:${meetCode()}`,
      sourceUrl: url, duration: null, meeting: true, capturing: !!meeting };
  }

  // New participants bring new audio elements: connect any stream not mixed in yet.
  function connectMeetingAudio() {
    if (!meeting) return;
    for (const el of document.querySelectorAll('audio, video')) {
      const stream = el.srcObject;
      if (!(stream instanceof MediaStream) || !stream.getAudioTracks().length || meeting.streams.has(stream)) continue;
      meeting.streams.add(stream);
      meeting.ac.createMediaStreamSource(stream).connect(meeting.processor);
      meeting.voices++;
    }
  }

  async function flushMeeting(reason) {
    const seg = meeting?.segment;
    if (!seg) return;
    const end = meetNow();
    meeting.segment = reason === 'stop' ? null : { start: end, audio: [] };
    if (end - seg.start < 1.5 || !seg.audio.length) return;
    // Nobody spoke (near silence): send nothing.
    let sum = 0, n = 0;
    for (const c of seg.audio) for (let i = 0; i < c.length; i += 8) { sum += c[i] * c[i]; n++; }
    if (Math.sqrt(sum / Math.max(1, n)) < 0.003) return;
    const payload = { start: seg.start, end, audio: { mime: 'audio/wav', data: toBase64(encodeWav(seg.audio, meeting.ac.sampleRate)) }, frames: [], mode: 'meeting', reason };
    try {
      await chrome.runtime.sendMessage({ type: 'tna:segment', segment: payload, video: meeting.owner });
    } catch {
      stopMeeting('panel-closed');
    }
  }

  async function startMeeting({ segmentSec: requested, owner = null } = {}) {
    if (meeting) return { ok: true, already: true };
    if (!meetCode()) return { ok: false, error: 'Join a meeting first: no meeting is open on this page.' };
    segmentSec = Math.min(300, Math.max(10, Number(requested) || DEFAULT_SEGMENT_SEC));
    const ac = new AudioContext();
    let processor;
    try {
      await ac.audioWorklet.addModule(chrome.runtime.getURL('capture-worklet.js'));
      processor = new AudioWorkletNode(ac, 'cuenote-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    } catch (err) {
      ac.close().catch(() => {});
      return { ok: false, error: `Audio capture could not start (${err.message}).` };
    }
    const silent = ac.createGain();
    silent.gain.value = 0;
    processor.connect(silent).connect(ac.destination);
    const d = describeMeeting();
    meeting = { ac, processor, streams: new WeakSet(), voices: 0, mic: null, segment: { start: meetNow(), audio: [] },
      owner: owner?.videoKey ? owner : { pageUrl: d.pageUrl, lessonTitle: d.lessonTitle, site: d.site, videoKey: d.videoKey, sourceUrl: d.sourceUrl, duration: null } };
    processor.port.onmessage = (e) => { meeting?.drained?.(); if (meeting?.segment) meeting.segment.audio.push(e.data); };
    let micOk = true;
    try {
      meeting.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      ac.createMediaStreamSource(meeting.mic).connect(processor);
    } catch {
      micOk = false;   // notes still cover everyone else
    }
    connectMeetingAudio();
    meeting.timer = setInterval(() => {
      connectMeetingAudio();
      if (meeting?.segment && meetNow() - meeting.segment.start >= segmentSec) flushMeeting('segment');
    }, 1000);
    await ac.resume().catch(() => {});
    showBadge(true, 'CueNote is taking meeting notes — this meeting’s audio is being processed');
    return { ok: true, audioState: ac.state, micOk, voices: meeting.voices };
  }

  async function stopMeeting(reason = 'stopped') {
    if (!meeting) return { ok: true, t: meetNow() };
    const m = meeting;
    if (reason === 'stopped' || reason === 'video-changed') {
      await new Promise((res) => { m.drained = res; m.processor.port.postMessage('flush'); setTimeout(res, 200); });
      await flushMeeting('stop');
      if (meeting !== m) return { ok: true, t: meetNow() };
    }
    clearInterval(m.timer);
    m.processor.port.onmessage = null;
    m.processor.port.close();
    m.processor.disconnect();
    m.mic?.getTracks().forEach((t) => t.stop());
    m.ac.close().catch(() => {});
    meeting = null;
    showBadge(false);
    if (reason !== 'stopped') chrome.runtime.sendMessage({ type: 'tna:capture-stopped', reason }).catch(() => {});
    return { ok: true, t: meetNow() };
  }

  if (isMeet) {
    // Joining or leaving a meeting changes the URL in place: let the panel connect, or stop at the last batch.
    let lastCode = null;
    setInterval(() => {
      const code = meetCode();
      if (code === lastCode) return;
      const had = lastCode;
      lastCode = code;
      (async () => {
        if (had && meeting) await stopMeeting('video-changed');
        if (!had && code) chrome.runtime.sendMessage({ type: 'tna:video-present' }).catch(() => {});
        else chrome.runtime.sendMessage({ type: 'tna:video-changed', video: code ? describeMeeting() : null }).catch(() => {});
      })();
    }, 1000);
    window.addEventListener('pagehide', () => { if (meeting) stopMeeting('page-closed'); });
  }

  // ---- Commands from the side panel ------------------------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const video = findVideo();
    const reply = (fn) => { Promise.resolve().then(fn).then(sendResponse, (err) => sendResponse({ ok: false, error: err.message })); return true; };
    if (isMeet) {
      // A meeting has no video to control: notes are stamped with meeting time and nothing is paused.
      switch (msg?.type) {
        case 'tna:hello':
          return reply(() => (meetCode() ? { ok: true, ...describeMeeting() } : { ok: false, error: 'Join a meeting to take meeting notes.' }));
        case 'tna:state':
          return reply(() => ({ ok: true, currentTime: meetNow(), duration: NaN, paused: false, rate: 1, volume: 1, muted: false, ad: false,
            capturing: !!meeting, segmentStart: meeting?.segment?.start ?? null, segmentSec, meeting: true }));
        case 'tna:captureAndPause':
          return reply(() => ({ ok: true, t: meetNow(), wasPlaying: false }));
        case 'tna:resume': case 'tna:seek': case 'tna:control':
          return reply(() => ({ ok: true }));
        case 'tna:startCapture':
          return reply(() => startMeeting(msg));
        case 'tna:stopCapture':
          return reply(() => stopMeeting('stopped'));
        default:
          return reply(() => ({ ok: false, error: 'Not available in a meeting.' }));
      }
    }
    switch (msg?.type) {
      case 'tna:hello':
        // A video switch in progress finishes first, so the panel gets the new video's own title.
        return reply(async () => {
          await checkVideoChange();
          const v = findVideo();
          return v ? { ok: true, ...describe(v) } : { ok: false, error: 'No video on this page.' };
        });
      case 'tna:captureAndPause':
        return reply(() => {
          if (!video) throw new Error('No video on this page.');
          const snapshot = { ok: true, t: video.currentTime, wasPlaying: !video.paused && !video.ended };
          video.pause();
          return snapshot;
        });
      case 'tna:resume':
        return reply(async () => { await video?.play().catch(() => {}); return { ok: true }; });
      case 'tna:seek':
        return reply(async () => {
          if (!video) throw new Error('No video on this page.');
          video.currentTime = msg.t;
          if (msg.play) await video.play().catch(() => {});
          return { ok: true };
        });
      case 'tna:state':
        return reply(() => {
          if (!video) throw new Error('No video on this page.');
          return {
            ok: true,
            currentTime: video.currentTime,
            duration: video.duration,
            paused: video.paused || video.ended,
            rate: video.playbackRate,
            volume: video.volume,
            muted: video.muted,
            capturing: !!capture,
            segmentStart: capture?.segment?.start ?? null,
            segmentSec,
            ad: isAd(),
          };
        });
      case 'tna:control':
        return reply(async () => {
          if (!video) throw new Error('No video on this page.');
          const { action, value } = msg;
          if (action === 'toggle') {
            if (video.paused || video.ended) await video.play().catch(() => {});
            else video.pause();
          } else if (action === 'skip') {
            video.currentTime = Math.min(Math.max(0, video.currentTime + Number(value)), video.duration || Infinity);
          } else if (action === 'rate' && Number(value) >= 0.25 && Number(value) <= 4) {
            video.playbackRate = Number(value);
          } else if (action === 'volume') {
            video.volume = Math.min(1, Math.max(0, Number(value)));
            video.muted = video.volume === 0;
          } else if (action === 'mute') {
            video.muted = !!value;
          }
          return { ok: true };
        });
      case 'tna:screenshot':
        // One frame at the current moment, without pausing or otherwise touching playback.
        return reply(async () => {
          if (!video) throw new Error('No video on this page.');
          if (video.readyState < 2 || !video.videoWidth) throw new Error('The video has no picture yet.');
          if (isAd()) throw new Error('An ad is playing: take the screenshot after it.');
          const t = video.currentTime;
          const light = grabFrame(video);
          const full = await grabFull(video);
          const { pageUrl, lessonTitle, site, videoKey, sourceUrl, duration } = describe(video);
          return { ok: true, t, owner: { pageUrl, lessonTitle, site, videoKey, sourceUrl, duration }, full, light };
        });
      case 'tna:startCapture':
        return reply(() => startCapture(msg));
      case 'tna:stopCapture':
        return reply(() => stopCapture('stopped'));
      default:
        return false;
    }
  });

  window.addEventListener('pagehide', () => { if (capture) stopCapture('page-closed'); });

  // YouTube changes videos without reloading the page (autoplay, a click, Back): stop capture, sending the last
  // partial batch under the previous video, wait for the new title, then tell the panel.
  let lastKey = null;
  let lastTitle = null;
  let lastAd = false;
  let settling = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const checkVideoChange = () => {
    if (!alive()) return Promise.resolve();    // a copy CueNote has replaced (after an update) stays quiet
    if (settling) return settling;
    const video = findVideo();
    const key = video ? videoKeyOf(video) : null;
    const ad = !!key && isAd();
    const adEnded = lastAd && !ad;
    lastAd = ad;
    if (key === lastKey) {
      if (key) lastTitle = pageTitle();
      // The panel connected during an ad without the video's length: give it the real details now.
      if (adEnded) chrome.runtime.sendMessage({ type: 'tna:ad-ended', video: { ok: true, ...describe(video) } }).catch(() => {});
      return Promise.resolve();
    }
    const changed = lastKey !== null;
    const previousTitle = lastTitle;
    lastKey = key;
    // A video showing up late (a player embedded in a lesson loads after the page): let an open panel connect.
    if (!changed && key) chrome.runtime.sendMessage({ type: 'tna:video-present' }).catch(() => {});
    settling = (async () => {
      if (changed && capture) await stopCapture('video-changed');
      // YouTube updates the URL first and the title a moment later; don't report the old title for the new video.
      for (let i = 0; i < 40 && changed && key && pageTitle() === previousTitle; i++) await sleep(100);
      lastTitle = key ? pageTitle() : null;
      if (changed) await chrome.runtime.sendMessage({ type: 'tna:video-changed', video: video ? describe(video) : null }).catch(() => {});
    })().finally(() => { settling = null; });
    return settling;
  };
  document.addEventListener('yt-navigate-finish', () => setTimeout(checkVideoChange, 300));
  const watcher = setInterval(() => (alive() ? checkVideoChange() : clearInterval(watcher)), 1000);
  checkVideoChange();
})();
