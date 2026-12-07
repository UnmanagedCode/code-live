// Gapless playback of Gemini's 24 kHz PCM16 LE audio chunks, as the live socket's binary frames carry them.
import { pcm16ToFloat } from './audio.js';

const RATE = 24000;

export function createPlayer(ctx) {
  let nextStart = 0;
  const sources = new Set();
  return {
    /** @param {ArrayBuffer} pcm */
    enqueue(pcm) {
      // Int16Array views are platform-endian; the PCM is little-endian, which every browser platform is.
      const samples = pcm16ToFloat(new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2)));
      if (samples.length === 0) return;
      const buf = ctx.createBuffer(1, samples.length, RATE);
      buf.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      const at = Math.max(ctx.currentTime, nextStart);
      src.start(at);
      nextStart = at + buf.duration;
      sources.add(src);
      src.onended = () => sources.delete(src);
    },
    // Stops everything queued: Gemini was interrupted, or this page stopped controlling the session.
    flush() {
      for (const src of sources) { try { src.stop(); } catch { /* not started */ } }
      sources.clear();
      nextStart = 0;
    },
  };
}
