// Local stand-ins for outside services, used by checks and screenshots so nothing leaves this machine:
// self-signed certificates, a YouTube-shaped watch page, a fake Gemini, and a fake company sign-in service.
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { join } from 'node:path';
import { decodeImage } from '../export/images.mjs';

const OPENSSL = ['C:/Program Files/Git/usr/bin/openssl.exe', '/usr/bin/openssl'].find((p) => existsSync(p)) ?? 'openssl';
const listen = (server, port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port)));

/** Self-signed certificate for the given host names (Chrome is started with --ignore-certificate-errors). */
export function makeCert(dir, hosts) {
  mkdirSync(dir, { recursive: true });
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${hosts[0]}`,
    '-addext', `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(',')}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { keyFile: key, certFile: cert, key: readFileSync(key), cert: readFileSync(cert) };
}

/**
 * A YouTube-shaped watch page (served as https://www.youtube.com via Chrome's host resolver) playing `video`
 * (a file path, or a function of the video ID). `csp` adds a Content-Security-Policy header (its inline script
 * carries the nonce 'cuenote-test'). Like YouTube, __navigate(id, title, titleLagMs) switches videos in place
 * (the title can follow the URL a moment later) and Back/Forward restore the earlier video.
 */
export async function startFakeYouTube({ tls, video, title = (id) => `Fake training video ${id}`, csp = null }) {
  const videoFor = typeof video === 'function' ? video : () => video;
  const hits = [];
  const page = (id) => `<!doctype html><html><head><meta charset="utf-8"><title>${title(id)} - YouTube</title></head>
<body style="margin:0;font-family:sans-serif">
  <p style="background:#fde68a;margin:0;padding:6px">LOCAL FAKE YOUTUBE PAGE (automated test) — not youtube.com</p>
  <div id="movie_player" class="html5-video-player" style="width:960px;position:relative">
    <video class="html5-main-video" src="/media/lesson.webm?v=${id}" style="width:960px;height:540px;display:block" preload="auto"></video>
    <div class="ytp-chrome-top" style="position:absolute;top:8px;left:12px"><a class="ytp-title-link" style="color:#fff">${title(id)}</a></div>
  </div>
  <div id="title"><h1>${title(id)}</h1></div>
  <script nonce="cuenote-test">
    const titles = { ${JSON.stringify(id)}: ${JSON.stringify(title(id))} };
    const show = (id, t, lagMs) => {
      document.querySelector('video').src = '/media/lesson.webm?v=' + id;
      const apply = () => {
        document.querySelector('#title h1').textContent = t;
        document.querySelector('.ytp-title-link').textContent = t;
        document.title = t + ' - YouTube';
        document.dispatchEvent(new Event('yt-navigate-finish'));
      };
      if (lagMs) setTimeout(apply, lagMs); else apply();
    };
    window.__titleLagMs = 0;
    window.__navigate = (id, t, lagMs = window.__titleLagMs) => {
      titles[id] = t;
      history.pushState({ id }, '', '/watch?v=' + id);
      show(id, t, lagMs);
    };
    addEventListener('popstate', () => {
      const id = new URLSearchParams(location.search).get('v');
      show(id, titles[id] ?? id, window.__titleLagMs);
    });
    // Like YouTube, the player's title bar (earlier in the page than the heading) shows the ad's name during an ad.
    window.__ad = (on, name = 'Fake advert') => {
      document.getElementById('movie_player').classList.toggle('ad-showing', on);
      document.querySelector('.ytp-title-link').textContent = on ? name : document.querySelector('#title h1').textContent;
    };
  </script>
</body></html>`;
  // The embedded player (www.youtube.com/embed/<id>) as an H5P interactive video drives it: YouTube's own
  // controls hidden, commands and state exchanged with the page around it over postMessage (like the IFrame API).
  const embedPage = (id) => `<!doctype html><html><head><meta charset="utf-8"><title>${title(id)} - YouTube</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden} #movie_player,video{width:100%;height:100%;display:block}
.ytp-chrome-top{position:absolute;top:8px;left:12px;font:600 15px sans-serif} .ytp-title-link{color:#fff;text-decoration:none}</style></head>
<body><div id="movie_player" class="html5-video-player">
  <video class="video-stream html5-main-video" src="/media/lesson.webm?v=${id}" preload="auto"></video>
  <div class="ytp-chrome-top"><a class="ytp-title-link" href="https://www.youtube.com/watch?v=${id}">${title(id)}</a></div>
</div>
<script nonce="cuenote-test">
  const v = document.querySelector('video');
  addEventListener('message', (e) => {
    let d; try { d = JSON.parse(e.data); } catch { return; }
    if (d.event !== 'command') return;
    if (d.func === 'playVideo') v.play();
    if (d.func === 'pauseVideo') v.pause();
    if (d.func === 'seekTo') v.currentTime = d.args[0];
  });
  setInterval(() => parent.postMessage(JSON.stringify({ event: 'infoDelivery',
    info: { currentTime: v.currentTime, duration: v.duration, playerState: v.ended ? 0 : v.paused ? 2 : 1 } }), '*'), 200);
</script></body></html>`;
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const url = new URL(req.url, 'https://www.youtube.com');
    hits.push(url.pathname);
    if (url.pathname === '/watch') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(csp ? { 'Content-Security-Policy': csp } : {}) });
      return res.end(page(url.searchParams.get('v') ?? 'none'));
    }
    if (url.pathname.startsWith('/embed/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(embedPage(url.pathname.split('/')[2]));
    }
    if (url.pathname === '/media/lesson.webm') {
      const video = videoFor(url.searchParams.get('v'));
      const size = statSync(video).size;
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      if (m) {
        const start = Number(m[1] || 0);
        const end = m[2] ? Number(m[2]) : size - 1;
        res.writeHead(206, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
        return createReadStream(video, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': size });
      return createReadStream(video).pipe(res);
    }
    res.writeHead(404);
    res.end();
  });
  return { port: await listen(server), hits, close: () => server.close() };
}

/**
 * A Moodle-shaped lesson site (served as https://lms.example.test via Chrome's host resolver, so the real
 * LMS is never contacted). Each activity (`/moodle/mod/hvp/view.php?id=<id>`) shows a course index, a heading and
 * an H5P interactive video: an about:blank frame (written by script, as mod_hvp does) holding H5P's own controls,
 * an overlay above the video and the nested YouTube embed player. Like H5P, it pauses the video at checkpoints
 * reached during playback and shows a question until Continue. State is exposed as window.__h5p in that frame.
 * `others` adds pages on other hosts that embed the same player (CueNote must stay inactive there).
 */
export async function startFakeMoodle({ tls, activities, checkpoints = [10] }) {
  const hits = [];
  const index = Object.entries(activities).map(([id, a]) => ({ id, ...a }));
  const page = (id) => {
    const a = activities[id];
    return `<!doctype html><html><head><meta charset="utf-8"><title>${a.title} | AI Tools for Work | Demo LMS</title>
<style>body{margin:0;font-family:sans-serif} nav{padding:12px 20px;border-bottom:1px solid #ddd} .wrap{display:flex}
#courseindex{width:300px;padding:10px} .courseindex-item{padding:8px 12px;border-radius:6px} .pageitem{background:#0f6cbf} .pageitem a{color:#fff}
#region-main{flex:1;padding:10px 20px} .h5p-iframe{width:960px;height:600px;border:0}</style></head>
<body><nav>LOCAL FAKE MOODLE (automated test) — not lms.example.test · Home · Dashboard · My courses</nav>
<div class="wrap"><div id="courseindex">${index.map((i) => `<div class="courseindex-item${i.id === id ? ' pageitem' : ''}" data-for="cm">
  <a class="courseindex-link" href="/moodle/mod/hvp/view.php?id=${i.id}">${i.title}</a></div>`).join('')}</div>
<div id="region-main"><h2>${a.title}</h2><div class="h5p-content"><iframe class="h5p-iframe" src="about:blank"></iframe></div></div></div>
<script>
  const doc = document.querySelector('.h5p-iframe').contentDocument;
  doc.open();
  doc.write(${JSON.stringify(h5p(a)).replace(/<\//g, '<\\/')});
  doc.close();
</script></body></html>`;
  };
  const h5p = (a) => `<!doctype html><html><head><style>body{margin:0;font-family:sans-serif}
.h5p-video{position:relative;width:960px;height:540px} .h5p-video iframe{width:100%;height:100%;border:0}
.h5p-overlay{position:absolute;left:24px;bottom:24px;width:200px;height:60px;background:#ff00ff;color:#fff;font-weight:700;display:grid;place-items:center}
.h5p-controls{height:50px;background:#1b2430;color:#fff;display:flex;gap:12px;align-items:center;padding:0 12px}
.h5p-checkpoint{position:absolute;inset:80px 200px;background:#fff;border:3px solid #0f6cbf;padding:16px}</style></head><body>
<div class="h5p-video"><iframe id="yt" allow="autoplay" src="https://www.youtube.com/embed/${a.videoId}?enablejsapi=1&controls=0&origin=https://lms.example.test"></iframe>
  <div class="h5p-overlay">H5P overlay</div>
  <div class="h5p-checkpoint" hidden><p>Checkpoint question</p><button id="h5p-continue">Continue</button></div></div>
<div class="h5p-controls"><button id="h5p-play">Play</button><span id="h5p-time">0:00</span>
  ${checkpoints.map((c) => `<span class="h5p-dot" title="${c}s">o</span>`).join('')}</div>
<script>
  const yt = document.getElementById('yt');
  const cmd = (func, args = []) => yt.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
  const CHECKPOINTS = ${JSON.stringify(checkpoints)};
  window.__h5p = { state: 'unstarted', time: 0, shown: [], log: [] };
  let last = 0;
  // Like H5P after the video starts over: checkpoints ask again.
  __h5p.rearm = () => { __h5p.shown = []; last = 0; };
  addEventListener('message', (e) => {
    if (e.source !== yt.contentWindow) return;
    let d; try { d = JSON.parse(e.data); } catch { return; }
    if (d.event !== 'infoDelivery') return;
    const t = d.info.currentTime;
    // Reached by playing through (not by a jump): pause and ask, as an H5P interaction with "pause video" does.
    for (const cp of CHECKPOINTS) {
      if (last < cp && t >= cp && t - cp < 1.5 && !__h5p.shown.includes(cp)) {
        cmd('pauseVideo');
        __h5p.shown.push(cp);
        __h5p.log.push('checkpoint ' + cp);
        document.querySelector('.h5p-checkpoint').hidden = false;
      }
    }
    last = t;
    __h5p.time = t;
    __h5p.duration = d.info.duration;
    __h5p.state = d.info.playerState === 1 ? 'playing' : d.info.playerState === 0 ? 'ended' : 'paused';
    document.getElementById('h5p-play').textContent = __h5p.state === 'playing' ? 'Pause' : 'Play';
    document.getElementById('h5p-time').textContent = Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
  });
  document.getElementById('h5p-play').onclick = () => cmd(__h5p.state === 'playing' ? 'pauseVideo' : 'playVideo');
  document.getElementById('h5p-continue').onclick = () => { document.querySelector('.h5p-checkpoint').hidden = true; __h5p.log.push('continue'); cmd('playVideo'); };
</script></body></html>`;
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const url = new URL(req.url, `https://${req.headers.host}`);
    hits.push(`${req.headers.host}${url.pathname}${url.search}`);
    const id = url.searchParams.get('id');
    if (req.headers.host?.startsWith('lms.example.test') && url.pathname === '/moodle/mod/hvp/view.php' && activities[id]) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(page(id));
    }
    if (url.pathname === '/partner-page') {
      // Another site embedding the same player: CueNote must not act there.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><title>Partner page</title><h1>Partner page</h1><iframe width="960" height="540" src="https://www.youtube.com/embed/${index[0].videoId}"></iframe>`);
    }
    res.writeHead(404);
    res.end();
  });
  return { port: await listen(server), hits, close: () => server.close() };
}

/**
 * A Google Meet-shaped meeting page (served as https://meet.google.com via Chrome's host resolver; Google is never
 * contacted). Like Meet, other participants' voices play through <audio> elements fed by MediaStreams; the voices
 * are the given WAV files, looped. A second participant joins `joinAfterMs` after the page loads.
 */
export async function startFakeMeet({ tls, code = 'abc-defg-hij', title = 'Client sync (fake)', voices, joinAfterMs = 6000 }) {
  const hits = [];
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>Meet – ${code}</title></head>
<body style="margin:0;font-family:sans-serif;background:#202124;color:#fff">
  <p style="background:#fde68a;color:#000;margin:0;padding:6px">LOCAL FAKE GOOGLE MEET (automated test) — not meet.google.com</p>
  <div data-meeting-title="${title}" style="padding:16px;font-size:20px">${title}</div>
  <div id="tiles" style="display:flex;gap:8px;padding:16px"><video muted autoplay style="width:320px;height:180px;background:#333"></video></div>
<script>
  const ac = new AudioContext();
  window.__voices = [];
  const join = (src) => {
    const el = new Audio(src); el.loop = true;
    const dest = ac.createMediaStreamDestination();
    ac.createMediaElementSource(el).connect(dest);
    const out = document.createElement('audio'); out.autoplay = true; out.srcObject = dest.stream; document.body.append(out);
    el.play(); out.play(); ac.resume(); window.__voices.push(src);
  };
  join('/voice/0');
  setTimeout(() => join('/voice/1'), ${joinAfterMs});
</script></body></html>`;
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const url = new URL(req.url, 'https://meet.google.com');
    hits.push(url.pathname);
    if (url.pathname === `/${code}`) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(page); }
    const v = /^\/voice\/(\d)$/.exec(url.pathname);
    if (v && voices[v[1]]) { res.writeHead(200, { 'Content-Type': 'audio/wav' }); return res.end(readFileSync(voices[v[1]])); }
    res.writeHead(404); res.end();
  });
  return { port: await listen(server), hits, url: `https://meet.google.com/${code}`, close: () => server.close() };
}

/**
 * A fake Gemini generateContent endpoint that answers every batch with one labeled test-double section.
 * Set `.delay = (request) => ms` on the returned object to hold back chosen answers, and `.fail = (request) =>
 * status` to answer chosen requests with that HTTP error the way Gemini does (503: the model is overloaded).
 * `.pickFrame = (request) => ({ t, caption })` chooses each section's picture from request.frameTimes (t = -1 for
 * none); by default the frame nearest the section's start, without a caption.
 */
export async function startFakeGemini() {
  const requests = [];
  const nearestStart = (r) => ({ t: [...r.frameTimes].sort((a, b) => Math.abs(a - r.start) - Math.abs(b - r.start))[0] ?? -1, caption: '' });
  const fake = { requests, delay: () => 0, fail: () => 0, pickFrame: nearestStart };
  const server = createHttpServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const parts = JSON.parse(body).contents[0].parts;
    const [, start, end] = /covers (?:video|meeting) time ([\d.]+)s to ([\d.]+)s/.exec(parts[0].text) ?? [0, 0, 0];
    const meetingNotes = /covers meeting time/.test(parts[0].text);
    const summary = /^Summarize the meeting/.test(parts[0].text);
    const entry = { start: Number(start), end: Number(end), kind: summary ? 'summary' : parts.some((p) => p.inlineData) ? 'segment' : 'diagram',
      audio: parts.find((p) => p.inlineData?.mimeType?.startsWith('audio/'))?.inlineData.data ?? null, answered: false, prompt: parts[0].text,
      frames: parts.filter((p) => p.inlineData?.mimeType?.startsWith('image/'))
        .map((p) => decodeImage(`data:${p.inlineData.mimeType};base64,${p.inlineData.data}`)).map((d) => d && { w: d.widthPx, h: d.heightPx }),
      frameTimes: parts.map((p) => /^Frame at video time ([\d.]+)s/.exec(p.text ?? '')?.[1]).filter(Boolean).map(Number),
      // Meetings: the times of the meeting-window pictures, and what the prompt says about who spoke.
      cueTimes: parts.map((p) => /^Meeting window at meeting time ([\d.]+)s/.exec(p.text ?? '')?.[1]).filter(Boolean).map(Number),
      model: /\/models\/([^:]+):/.exec(req.url)?.[1] ?? null };
    requests.push(entry);
    const failWith = fake.fail(entry);
    if (failWith) {
      entry.failed = failWith;
      res.writeHead(failWith, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: failWith, status: failWith === 503 ? 'UNAVAILABLE' : 'INTERNAL',
        message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' } }));
    }
    const ms = fake.delay(entry);
    if (ms) await new Promise((r) => setTimeout(r, ms));
    entry.answered = true;
    res.setHeader('Content-Type', 'application/json');
    // Meetings: like Gemini, name who said each point (from the meeting-window pictures when there are some, else
    // by voice), list who spoke, and give the summary's "who said what" from the speakers in the notes.
    const named = entry.cueTimes.length > 0;
    const [first, second] = named ? ['Taha Tariq', 'Zainab Ali'] : ['Speaker 1', 'Speaker 2'];
    const speakersInNotes = [...new Set([...parts[0].text.matchAll(/^- \{([^}]+)\}/gm)].map((m) => m[1]))];
    const payload = summary
      ? { overview: 'TEST DOUBLE summary: the team agreed to start the pilot.', decisions: ['Start the pilot (test double)'],
        actionItems: [{ task: 'Send the proposal (test double)', owner: 'not stated', due: 'Friday' }], openQuestions: ['Budget for phase 2? (test double)'],
        byPerson: speakersInNotes.map((name) => ({ name, summary: `${name} spoke about the pilot (test double).`, points: [`A point from ${name} (test double)`] })) }
      : meetingNotes
      ? { turns: [{ from: Number(start), to: Number(start) + 0.9, speaker: first, how: named ? 'screen' : 'voice', said: 'Agreed to start the pilot.' },
          { from: Number(start) + 1, to: Number(end), speaker: second, how: named ? 'screen' : 'voice', said: 'Will send the proposal by Friday.' }],
        onScreenNotices: [], sections: [{ t: Number(start), heading: `[TEST DOUBLE] Meeting ${start}-${end}s`, diagram: '', frame: -1, frameCaption: '', points: [
        { text: 'Agreed to start the pilot (test double).', tag: 'Decision', onScreen: false, t: Number(start), children: [], speaker: first },
        { text: 'Send the proposal by Friday (test double).', tag: 'Action', onScreen: false, t: Number(start) + 1, children: [], speaker: second }] }],
        participants: [{ name: first, how: named ? 'screen' : 'voice' }, { name: second, how: named ? 'screen' : 'voice' }] }
      : parts.some((p) => p.inlineData)
      ? { onScreenNotices: [], sections: [{ t: Number(start), heading: `[TEST DOUBLE] ${start}-${end}s`, diagram: '',
        ...(({ t, caption }) => ({ frame: t, frameCaption: caption ?? '' }))(fake.pickFrame(entry)),
        points: [{ text: 'Placeholder note from the test double.', tag: 'Tip', onScreen: false, t: Number(start), children: ['First sub-point', 'Second sub-point'] }] }] }
      : { title: 'Test double diagram', mermaid: 'flowchart TD\n  A["Start"] --> B["Finish"]' };
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }));
  });
  const port = await listen(server);
  return Object.assign(fake, { base: `http://127.0.0.1:${port}`, close: () => server.close() });
}

/**
 * A fake company identity provider (OpenID Connect) over HTTPS: discovery, an authorize page that signs in
 * `email` straight away, a token endpoint issuing RS256 ID tokens, and its public keys.
 */
export async function startFakeIdp({ tls, issuer, clientId, email = () => 'test.employee@example.com', port = 0 }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const codes = new Map();
  const log = [];
  const jwt = (claims) => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc({ alg: 'RS256', typ: 'JWT', kid })}.${enc(claims)}`;
    return `${data}.${sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`;
  };
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    const url = new URL(req.url, issuer);
    log.push(url.pathname);
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
    if (url.pathname === '/authorize') {
      const code = randomUUID();
      codes.set(code, { nonce: url.searchParams.get('nonce'), challenge: url.searchParams.get('code_challenge'), redirect: url.searchParams.get('redirect_uri') });
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(302, { Location: back.href });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const form = new URLSearchParams(body);
      const entry = codes.get(form.get('code'));
      codes.delete(form.get('code'));
      const { createHash } = await import('node:crypto');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge || entry.redirect !== form.get('redirect_uri') || form.get('client_id') !== clientId) {
        return json(400, { error: 'invalid_grant' });
      }
      const now = Math.floor(Date.now() / 1000);
      return json(200, { token_type: 'Bearer', id_token: jwt({ iss: issuer, aud: clientId, sub: 'employee-1', email: email(), email_verified: true, nonce: entry.nonce, iat: now, exp: now + 3600 }) });
    }
    res.writeHead(404);
    res.end();
  });
  return { port: await listen(server, port), log, jwt, close: () => server.close() };
}
