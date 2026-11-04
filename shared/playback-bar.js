// Playback controls shown next to the notes: slower/faster, back/forward 10 s, play/pause, volume.
// Works with a page-local <video> or, in the extension, with the page's video through messages.
export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
export const SKIP_SEC = 10;

const ICONS = {
  slower: '<path d="M11 6 5 12l6 6M18 6l-6 6 6 6"/>',
  faster: '<path d="m13 6 6 6-6 6M6 6l6 6-6 6"/>',
  back: '<path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4"/>',
  forward: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4"/>',
  play: '<path d="M8 5v14l11-7z" fill="currentColor"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>',
  volume: '<path d="M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6"/>',
  muted: '<path d="M4 9v6h4l5 4V5L8 9zM17 9l4 6M21 9l-4 6"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

/**
 * @param {HTMLElement} container
 * @param {{ toggle(): Promise<void>, skip(sec:number): Promise<void>, setRate(r:number): Promise<void>, setVolume(v:number): Promise<void>, setMuted(m:boolean): Promise<void> }} player
 */
export function createPlaybackBar(container, player) {
  container.classList.add('pb-bar');
  container.setAttribute('role', 'toolbar');
  container.setAttribute('aria-label', 'Playback');
  container.innerHTML = `
    <div class="pb-group">
      <button type="button" class="pb-btn" data-pb="slower" title="Slower" aria-label="Slower">${icon('slower')}</button>
      <span class="pb-rate" data-pb="rate" aria-live="polite">1x</span>
      <button type="button" class="pb-btn" data-pb="faster" title="Faster" aria-label="Faster">${icon('faster')}</button>
    </div>
    <div class="pb-group">
      <button type="button" class="pb-btn" data-pb="back" title="Back ${SKIP_SEC} seconds" aria-label="Back ${SKIP_SEC} seconds">${icon('back')}<small>${SKIP_SEC}</small></button>
      <button type="button" class="pb-btn pb-play" data-pb="toggle" title="Play" aria-label="Play">${icon('play')}</button>
      <button type="button" class="pb-btn" data-pb="forward" title="Forward ${SKIP_SEC} seconds" aria-label="Forward ${SKIP_SEC} seconds">${icon('forward')}<small>${SKIP_SEC}</small></button>
    </div>
    <div class="pb-group">
      <button type="button" class="pb-btn" data-pb="mute" title="Mute" aria-label="Mute">${icon('volume')}</button>
      <input type="range" class="pb-volume" data-pb="volume" min="0" max="1" step="0.05" value="1" aria-label="Volume">
    </div>`;
  const $ = (name) => container.querySelector(`[data-pb="${name}"]`);
  let state = { paused: true, rate: 1, volume: 1, muted: false };

  const nextRate = (dir) => {
    const i = RATES.findIndex((r) => r >= state.rate - 0.001);
    const idx = Math.min(RATES.length - 1, Math.max(0, (i < 0 ? RATES.length - 1 : i) + dir));
    return RATES[idx];
  };

  // Update the shown rate right away so quick repeated clicks keep stepping.
  const stepRate = (dir) => {
    const r = nextRate(dir);
    update({ rate: r });
    return player.setRate(r);
  };
  $('slower').addEventListener('click', () => stepRate(-1));
  $('faster').addEventListener('click', () => stepRate(+1));
  $('back').addEventListener('click', () => player.skip(-SKIP_SEC));
  $('forward').addEventListener('click', () => player.skip(SKIP_SEC));
  $('toggle').addEventListener('click', () => player.toggle());
  $('mute').addEventListener('click', () => player.setMuted(!state.muted));
  $('volume').addEventListener('input', (e) => player.setVolume(Number(e.target.value)));

  function update(next) {
    state = { ...state, ...next };
    $('rate').textContent = `${Number(state.rate.toFixed(2))}x`;
    $('slower').disabled = state.rate <= RATES[0];
    $('faster').disabled = state.rate >= RATES.at(-1);
    $('toggle').innerHTML = icon(state.paused ? 'play' : 'pause');
    $('toggle').title = $('toggle').ariaLabel = state.paused ? 'Play' : 'Pause';
    $('mute').innerHTML = icon(state.muted || state.volume === 0 ? 'muted' : 'volume');
    $('mute').title = $('mute').ariaLabel = state.muted ? 'Unmute' : 'Mute';
    if (document.activeElement !== $('volume')) $('volume').value = String(state.muted ? 0 : state.volume);
  }
  update(state);
  return { update };
}

/** Adapter for a page-local <video>; calls onChange with the current state after every change. */
export function videoElementControls(video) {
  return {
    async toggle() { if (video.paused || video.ended) await video.play().catch(() => {}); else video.pause(); },
    async skip(sec) { video.currentTime = Math.min(Math.max(0, video.currentTime + sec), video.duration || Infinity); },
    async setRate(r) { video.playbackRate = r; },
    async setVolume(v) { video.volume = v; video.muted = v === 0; },
    async setMuted(m) { video.muted = m; },
    state: () => ({ paused: video.paused, rate: video.playbackRate, volume: video.volume, muted: video.muted }),
  };
}
