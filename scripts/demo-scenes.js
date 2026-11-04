// Runs inside headless Chrome. Draws the original demo lesson on a canvas and records it.
// Defines globals: drawLesson(ctx, lesson, t), recordLesson(lesson, audioBase64[], lead), posterFrame(lesson).
(() => {
  const W = 1280, H = 720;
  const C = {
    bg: '#0f1b2d', panel: '#ffffff', ink: '#1b2430', muted: '#5b6675', accent: '#2563eb',
    accentSoft: '#dbe7ff', ok: '#15803d', okSoft: '#dcfce7', warn: '#92400e', warnSoft: '#fef3c7', line: '#d5dbe3',
  };
  const ease = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);

  function roundRect(ctx, x, y, w, h, r, fill, stroke) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke(); }
  }
  function text(ctx, s, x, y, { size = 24, weight = 400, color = C.ink, align = 'left' } = {}) {
    ctx.font = `${weight} ${size}px "Segoe UI", Arial, sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillText(s, x, y);
  }
  function cursor(ctx, x, y) {
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.moveTo(0, 0); ctx.lineTo(0, 26); ctx.lineTo(7, 20); ctx.lineTo(12, 31); ctx.lineTo(17, 29); ctx.lineTo(12, 18); ctx.lineTo(20, 18);
    ctx.closePath();
    ctx.fillStyle = '#fff'; ctx.fill();
    ctx.strokeStyle = '#111'; ctx.lineWidth = 2; ctx.stroke();
    ctx.restore();
  }
  function frameChrome(ctx, lesson, scene) {
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
    // Step tracker
    const steps = ['Open the Service Hub', 'Complete the form', 'Submit and collect'];
    steps.forEach((label, i) => {
      const active = scene.step === i + 1;
      const done = scene.step > i + 1 || scene.id === 'recap';
      const x = 60 + i * 400;
      roundRect(ctx, x, 28, 370, 52, 26, active ? C.accent : done ? '#1e3a5f' : '#17263b');
      text(ctx, `${i + 1}  ${label}`, x + 185, 54, { size: 21, weight: active ? 700 : 500, color: active ? '#fff' : '#9fb3cc', align: 'center' });
    });
    text(ctx, scene.heading, 60, 125, { size: 34, weight: 700, color: '#fff' });
    text(ctx, 'DEMO LESSON · original content for local testing', W - 60, H - 26, { size: 16, color: '#7f93ad', align: 'right' });
  }
  function windowBox(ctx, title) {
    roundRect(ctx, 60, 165, W - 120, 500, 14, C.panel);
    roundRect(ctx, 60, 165, W - 120, 46, 14, '#e8edf3');
    ctx.fillStyle = '#e8edf3'; ctx.fillRect(60, 190, W - 120, 21);
    ['#ef4444', '#f59e0b', '#22c55e'].forEach((c, i) => { ctx.beginPath(); ctx.arc(88 + i * 22, 188, 7, 0, 7); ctx.fillStyle = c; ctx.fill(); });
    text(ctx, title, W / 2, 188, { size: 18, weight: 600, color: C.muted, align: 'center' });
  }

  function drawIntro(ctx, t) {
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#0f1b2d'); g.addColorStop(1, '#1d3b66');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    const a = ease(t / 1.2);
    ctx.globalAlpha = a;
    roundRect(ctx, W / 2 - 110, 200, 220, 40, 20, '#f59e0b');
    text(ctx, 'DEMO CONTENT', W / 2, 220, { size: 18, weight: 700, color: '#1b2430', align: 'center' });
    text(ctx, 'Requesting a Loaner Laptop', W / 2, 320, { size: 64, weight: 700, color: '#fff', align: 'center' });
    text(ctx, 'Three steps · about 45 seconds · fictional Service Hub', W / 2, 395, { size: 26, color: '#b9c8dc', align: 'center' });
    ctx.globalAlpha = 1;
  }

  function drawStep1(ctx, t) {
    windowBox(ctx, 'Service Hub');
    text(ctx, 'What do you need today?', 110, 260, { size: 30, weight: 700 });
    const tiles = [['Password reset', 'Unlock or reset your account'], ['Loaner devices', 'Borrow a laptop or tablet'], ['Software request', 'Install approved software']];
    const pick = t > 5.2;
    tiles.forEach(([title, sub], i) => {
      const x = 110 + i * 360, y = 310;
      const hl = i === 1 && t > 4.2;
      roundRect(ctx, x, y, 330, 200, 14, hl ? C.accentSoft : '#f6f8fb', hl ? C.accent : C.line);
      roundRect(ctx, x + 24, y + 26, 56, 56, 12, hl ? C.accent : '#c9d3df');
      text(ctx, title, x + 24, y + 120, { size: 26, weight: 700 });
      text(ctx, sub, x + 24, y + 158, { size: 19, color: C.muted });
    });
    if (pick) {
      roundRect(ctx, 470, 540, 340, 56, 10, C.accent);
      text(ctx, 'Opening Loaner devices…', 640, 568, { size: 22, weight: 600, color: '#fff', align: 'center' });
    }
    const p = ease((t - 1.5) / 2.6);
    cursor(ctx, 900 - p * 290, 620 - p * 200);
  }

  function field(ctx, label, value, x, y, w, typed) {
    text(ctx, label, x, y, { size: 20, weight: 600, color: C.muted });
    roundRect(ctx, x, y + 18, w, 54, 10, '#fff', C.line);
    text(ctx, value.slice(0, Math.max(0, Math.floor(typed))), x + 18, y + 45, { size: 22 });
  }
  function drawStep2(ctx, t, lesson, scene) {
    windowBox(ctx, 'Service Hub › Loaner devices › New request');
    field(ctx, 'Pickup date', '12 Nov 2026', 110, 250, 330, (t - 1) * 8);
    field(ctx, 'Return date', '19 Nov 2026', 480, 250, 330, (t - 2.5) * 8);
    field(ctx, 'Device', 'Standard laptop', 850, 250, 330, (t - 3.5) * 10);
    field(ctx, 'Reason for the loan', 'Client workshop off-site', 110, 370, 1070, (t - 4.5) * 9);
    // The on-screen-only detail (never spoken in the narration).
    const showAt = scene.onScreenOnly.appearsAt - scene.start;
    if (t >= showAt) {
      ctx.globalAlpha = ease((t - showAt) / 0.5);
      roundRect(ctx, 110, 490, 1070, 76, 12, C.warnSoft, '#f59e0b');
      text(ctx, 'ⓘ', 140, 528, { size: 30, weight: 700, color: C.warn });
      text(ctx, scene.onScreenOnly.text, 180, 528, { size: 26, weight: 700, color: C.warn });
      ctx.globalAlpha = 1;
    }
    roundRect(ctx, 960, 590, 220, 52, 10, '#c9d3df');
    text(ctx, 'Submit request', 1070, 616, { size: 22, weight: 600, color: '#fff', align: 'center' });
  }

  function drawStep3(ctx, t) {
    windowBox(ctx, 'Service Hub › Loaner devices › New request');
    const pressed = t > 2.2;
    text(ctx, 'Review and submit', 110, 260, { size: 30, weight: 700 });
    text(ctx, 'Pickup 12 Nov 2026 · Return 19 Nov 2026 · Standard laptop', 110, 305, { size: 22, color: C.muted });
    roundRect(ctx, 110, 340, 260, 60, 10, pressed ? '#1d4ed8' : C.accent);
    text(ctx, pressed ? 'Submitted' : 'Submit request', 240, 370, { size: 24, weight: 700, color: '#fff', align: 'center' });
    if (t > 3) {
      ctx.globalAlpha = ease((t - 3) / 0.6);
      roundRect(ctx, 110, 430, 1070, 90, 12, C.okSoft, C.ok);
      text(ctx, '✓  Request submitted — confirmation email sent', 140, 475, { size: 28, weight: 700, color: C.ok });
      ctx.globalAlpha = 1;
    }
    if (t > 5.5) {
      ctx.globalAlpha = ease((t - 5.5) / 0.6);
      text(ctx, 'Next: collect your laptop from the IT desk.', 110, 570, { size: 26, weight: 600 });
      ctx.globalAlpha = 1;
    }
    const p = ease((t - 0.5) / 1.6);
    cursor(ctx, 700 - p * 460, 600 - p * 230);
  }

  function drawRecap(ctx, t) {
    const boxes = ['Open the Service Hub', 'Complete the form', 'Submit and collect'];
    boxes.forEach((b, i) => {
      const a = ease((t - i * 0.7) / 0.6);
      ctx.globalAlpha = a;
      const x = 90 + i * 400;
      roundRect(ctx, x, 290, 320, 140, 16, '#fff');
      text(ctx, `Step ${i + 1}`, x + 160, 335, { size: 22, weight: 600, color: C.accent, align: 'center' });
      text(ctx, b, x + 160, 380, { size: 26, weight: 700, align: 'center' });
      if (i < 2) {
        ctx.strokeStyle = '#9fb3cc'; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.moveTo(x + 330, 360); ctx.lineTo(x + 390, 360); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(x + 390, 360); ctx.lineTo(x + 378, 350); ctx.lineTo(x + 378, 370); ctx.fillStyle = '#9fb3cc'; ctx.fill();
      }
      ctx.globalAlpha = 1;
    });
  }

  window.drawLesson = (ctx, lesson, now) => {
    const scene = lesson.scenes.find((s) => now >= s.start && now < s.end) ?? lesson.scenes.at(-1);
    const t = now - scene.start;
    if (scene.id === 'intro') return drawIntro(ctx, t);
    frameChrome(ctx, lesson, scene);
    ({ step1: drawStep1, step2: drawStep2, step3: drawStep3, recap: drawRecap })[scene.id](ctx, t, lesson, scene);
  };

  window.posterFrame = (lesson) => {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    window.drawLesson(c.getContext('2d'), lesson, 2);
    return c.toDataURL('image/png').split(',')[1];
  };

  window.recordLesson = async (lesson, audioBase64, lead) => {
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('2d');
    const ac = new AudioContext();
    await ac.resume();
    const dest = ac.createMediaStreamDestination();
    const buffers = await Promise.all(audioBase64.map((b) => ac.decodeAudioData(Uint8Array.from(atob(b), (ch) => ch.charCodeAt(0)).buffer)));
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()]);
    const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 96_000 });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => { rec.onstop = r; });
    window.drawLesson(ctx, lesson, 0);
    rec.start(1000);
    const t0 = ac.currentTime + 0.15;
    lesson.scenes.forEach((s, i) => {
      const src = ac.createBufferSource();
      src.buffer = buffers[i];
      src.connect(dest);
      src.start(t0 + s.start + lead);
    });
    await new Promise((done) => {
      const tick = () => {
        const now = ac.currentTime - t0;
        window.drawLesson(ctx, lesson, Math.max(0, Math.min(now, lesson.durationSec - 0.01)));
        if (now >= lesson.durationSec + 0.2) return done();
        setTimeout(tick, 1000 / 30);
      };
      tick();
    });
    rec.stop();
    await stopped;
    const bytes = new Uint8Array(await new Blob(chunks, { type: mimeType }).arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { base64: btoa(bin), mimeType };
  };
})();
