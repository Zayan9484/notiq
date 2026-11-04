// AudioWorklet processor for AI note capture (loaded by content.js from the extension package).
// Mixes the video's audio to mono and posts it to the content script in ~4096-frame chunks,
// which decides what belongs to the current batch. It never outputs sound.
class CueNoteCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(4096);
    this.filled = 0;
    this.port.onmessage = (e) => { if (e.data === 'flush') this.flush(); };
  }

  flush() {
    if (!this.filled) return;
    const out = this.chunk.slice(0, this.filled);
    this.port.postMessage(out, [out.buffer]);
    this.filled = 0;
  }

  process(inputs) {
    const [l, r = l] = inputs[0] ?? [];
    if (l) {
      for (let i = 0; i < l.length; i++) {
        this.chunk[this.filled++] = (l[i] + r[i]) / 2;
        if (this.filled === this.chunk.length) this.flush();
      }
    }
    return true;
  }
}

registerProcessor('cuenote-capture', CueNoteCapture);
