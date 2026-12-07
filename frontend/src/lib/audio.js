// PCM helpers. Gemini Live takes 16 kHz 16-bit little-endian mono PCM and
// returns 24 kHz of the same.

// Linear-interpolating resampler from `fromRate` down to `toRate`.
export function downsample(input, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(input);
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

export function floatToPcm16(input) {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

export function pcm16ToFloat(input) {
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = input[i] / 0x8000;
  return out;
}

// Collects Float32Array frames and calls onChunk with one concatenated array
// once at least `size` samples are held. clear() drops a partly filled chunk.
export function createChunker(size, onChunk) {
  let buf = [];
  let len = 0;
  return {
    push(frame) {
      buf.push(frame);
      len += frame.length;
      if (len < size) return;
      const all = new Float32Array(len);
      let off = 0;
      for (const b of buf) { all.set(b, off); off += b.length; }
      buf = [];
      len = 0;
      onChunk(all);
    },
    clear() {
      buf = [];
      len = 0;
    },
  };
}
