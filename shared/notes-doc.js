// One notes document, shared by the web player and the extension side panel: AI study-note sections
// (heading, frame screenshot, tagged bullet points) and the learner's own notes, in video order.
// New AI sections are "written" in with a short typing effect, like notes being taken alongside you.
import { fmt } from './format.js';
import { renderMermaid } from './diagram.js';
import { groupPoints } from './export-format.js';

const reduceMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** A point gets its own timestamp only when it is clearly later than its section heading. */
export const showPointTime = (section, point) => Number.isFinite(point.t) && point.t - section.t >= 3;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {HTMLElement} container
 * @param {{ onSeek(t:number): void, frameFor?(section): Promise<string|null>, imageFor?(id: string): Promise<string|null> }} opts
 *   imageFor loads screenshots saved by id ({ img }) — section frames and the learner's own screenshots.
 */
export function createNotesDocView(container, { onSeek, frameFor = null, imageFor = null } = {}) {
  container.classList.add('nd-doc');
  const nodes = new Map();      // key -> element
  const frames = new Map();     // section id -> data URL produced by frameFor
  const typing = new Set();

  const tsButton = (t, className = '') => {
    const b = el('button', `timestamp ${className}`.trim(), fmt(t));
    b.type = 'button';
    b.title = `Jump to ${fmt(t)}`;
    b.dataset.seek = t;
    b.addEventListener('click', () => onSeek(t));
    return b;
  };

  function typeIn(section, spans) {
    if (reduceMotion() || !spans.length) return;
    const full = spans.map((s) => s.textContent);
    spans.forEach((s) => { s.textContent = ''; });
    section.dataset.typing = 'true';
    typing.add(section);
    const total = full.reduce((n, s) => n + s.length, 0);
    const perTick = Math.max(2, Math.ceil(total / 60)); // about one second per section
    let i = 0, pos = 0;
    const tick = () => {
      if (!section.isConnected) return typing.delete(section);
      let budget = perTick;
      while (budget > 0 && i < spans.length) {
        const take = Math.min(budget, full[i].length - pos);
        spans[i].textContent += full[i].slice(pos, pos + take);
        pos += take;
        budget -= take;
        if (pos >= full[i].length) { i++; pos = 0; }
      }
      if (i < spans.length) setTimeout(tick, 16);
      else { delete section.dataset.typing; typing.delete(section); }
    };
    tick();
  }

  function pointList(s, points, spans) {
    const ul = el('ul', 'nd-points');
    for (const p of points) {
      const li = el('li', `nd-point${p.onScreen ? ' nd-on-screen' : ''}`);
      // Meetings: who said it, before the note.
      if (p.speaker) li.append(el('strong', 'nd-speaker', `${p.speaker}: `));
      const text = el('span', 'nd-text', p.text);
      spans.push(text);
      li.append(text);
      if (p.onScreen) li.append(el('span', 'tag', 'On screen'));
      if (showPointTime(s, p)) li.append(tsButton(p.t, 'small'));
      if (p.children?.length) {
        const sub = el('ul');
        for (const c of p.children) {
          const cs = el('span', 'nd-text', c);
          spans.push(cs);
          const cli = el('li');
          cli.append(cs);
          sub.append(cli);
        }
        li.append(sub);
      }
      ul.append(li);
    }
    return ul;
  }

  function sectionNode(s, animate) {
    const node = el('article', 'nd-section');
    node.dataset.sectionId = s.id;
    const h = el('h3', 'nd-heading');
    const title = el('span', 'nd-heading-text', s.heading);
    h.append(title, tsButton(s.t));
    node.append(h);

    // The frame itself jumps to its moment, like the timestamp in the heading.
    const fig = el('figure', 'nd-frame');
    const frameT = s.frame?.t ?? s.t;
    const img = el('img');
    img.alt = `Video frame at ${fmt(frameT)}`;
    const jump = el('button', 'nd-frame-jump');
    jump.type = 'button';
    jump.title = `Jump to ${fmt(frameT)}`;
    jump.addEventListener('click', () => onSeek(frameT));
    jump.append(img);
    fig.append(jump);
    // The AI's line on what the picture shows for this topic.
    if (s.frame?.caption) {
      img.alt = s.frame.caption;
      fig.append(el('figcaption', 'nd-frame-caption', s.frame.caption));
    }
    const src = s.frame?.src ?? frames.get(s.id);
    if (src) img.src = src;
    else fig.hidden = true;
    if (!src && s.frame?.img && imageFor) {
      imageFor(s.frame.img).then((url) => {
        if (!url) return;
        img.src = url;
        fig.hidden = false;
      }).catch(() => {});
    } else if (!src && frameFor) {
      frameFor(s).then((url) => {
        if (!url) return;
        frames.set(s.id, url);
        img.src = url;
        fig.hidden = false;
      }).catch(() => {});
    }
    node.append(fig);

    const spans = [title];
    // One colored heading per run of same-kind points (STEPS, RULES, ...), real bullets below it.
    for (const g of groupPoints(s.points)) {
      if (g.label) {
        const head = el('p', `nd-group nd-group-${g.tag.toLowerCase()}`, g.label);
        head.style.setProperty('--group', `#${g.color}`);
        node.append(head);
      }
      node.append(pointList(s, g.points, spans));
    }
    if (s.diagram) {
      // Drawn from the section's Mermaid source; if it does not parse, the source stays readable instead.
      const box = el('div', 'nd-diagram');
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', `Diagram: ${s.heading}`);
      node.append(box);
      renderMermaid(box, s.diagram).catch(() => {
        box.replaceChildren(el('pre', 'nd-diagram-source', s.diagram));
      });
    }
    if (animate) requestAnimationFrame(() => typeIn(node, spans));
    return node;
  }

  function learnerNode(n) {
    const node = el('div', 'nd-learner note-learner');
    node.dataset.learnerNoteId = n.id;
    const head = el('div', 'nd-learner-head');
    head.append(el('span', 'nd-mine', n.shot && !n.text ? 'My screenshot' : 'My note'), tsButton(n.t, 'learner'));
    node.append(head);
    if (n.text) node.append(el('p', 'learner-text', n.text));
    if (n.shot) {
      // The screenshot jumps to its moment, like a section frame.
      const fig = el('figure', 'nd-frame nd-shot');
      const jump = el('button', 'nd-frame-jump');
      jump.type = 'button';
      jump.title = `Jump to ${fmt(n.t)}`;
      jump.addEventListener('click', () => onSeek(n.t));
      const img = el('img');
      img.alt = `Screenshot at ${fmt(n.t)}`;
      if (n.shot.w && n.shot.h) img.style.aspectRatio = `${n.shot.w} / ${n.shot.h}`;
      jump.append(img);
      fig.append(jump);
      node.append(fig);
      if (n.shot.src) img.src = n.shot.src;
      else imageFor?.(n.shot.img).then((url) => { if (url) img.src = url; }).catch(() => {});
    }
    return node;
  }

  function statusNode(st) {
    const node = el('div', `nd-status nd-status-${st.kind}`);
    node.append(el('span', 'nd-spinner'), el('span', 'nd-status-text', st.text));
    if (st.countdown !== undefined && st.countdown !== null) node.append(el('span', 'nd-countdown', String(st.countdown)));
    return node;
  }

  /**
   * @param {{ sections?: object[], learnerNotes?: object[], filter?: 'all'|'ai'|'mine', status?: object[], activeT?: number, animate?: boolean, empty?: string }} view
   */
  function render({ sections = [], learnerNotes = [], filter = 'all', status = [], activeT = null, animate = true, empty = '', follow = false }) {
    // Keep the newest notes in view while following, unless the reader has scrolled up to read.
    const scroller = container.closest('.notes, main') ?? document.scrollingElement;
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
    let added = false;
    const items = [];
    // sig changes when a section's content changes, so continued sections are redrawn.
    const sectionSig = (s) => JSON.stringify([s.heading, s.points, s.frame?.t ?? null, s.frame?.caption ?? null, s.diagram ?? null]);
    if (filter !== 'mine') for (const s of sections) items.push({ key: `s:${s.id}`, t: s.t, order: 0, sig: sectionSig(s), make: (anim) => sectionNode(s, anim) });
    if (filter !== 'ai') for (const n of learnerNotes) items.push({ key: `l:${n.id}`, t: n.t, order: 1, sig: `${n.text}|${n.shot?.img ?? ''}`, make: () => learnerNode(n) });
    items.sort((a, b) => a.t - b.t || a.order - b.order);

    const keep = new Set(items.map((i) => i.key));
    for (const [key, node] of nodes) if (!keep.has(key)) { node.remove(); nodes.delete(key); }
    let prev = null;
    for (const item of items) {
      let node = nodes.get(item.key);
      if (!node) {
        node = item.make(animate);
        node.dataset.sig = item.sig;
        nodes.set(item.key, node);
        added = true;
      } else if (node.dataset.sig !== item.sig) {
        // A later batch continued this section (new points): redraw it in place.
        const fresh = item.make(false);
        fresh.dataset.sig = item.sig;
        fresh.classList.add('nd-updated');
        node.replaceWith(fresh);
        nodes.set(item.key, fresh);
        node = fresh;
        added = true;
      }
      const expectedNext = prev ? prev.nextSibling : container.firstChild;
      if (node !== expectedNext) container.insertBefore(node, expectedNext);
      prev = node;
    }
    // Status rows and the empty message always follow the notes.
    container.querySelectorAll(':scope > .nd-status, :scope > .nd-empty').forEach((n) => n.remove());
    if (!items.length && empty) container.append(el('p', 'nd-empty small muted', empty));
    for (const st of status) container.append(statusNode(st));

    const active = activeT === null ? null : [...items].reverse().find((i) => i.key.startsWith('s:') && i.t <= activeT + 0.05);
    for (const [key, node] of nodes) node.classList.toggle('active', key === active?.key);
    if (follow && added && nearBottom) container.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
  }

  return {
    render,
    /** Frames generated locally for sections that had none (used to include them in exports). */
    frameFor: (sectionId) => frames.get(sectionId) ?? null,
    isTyping: () => typing.size > 0,
  };
}
