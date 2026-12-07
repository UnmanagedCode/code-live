// Pins: the PCM conversions feeding Gemini (16 kHz PCM16 in) keep length and
// clamp; the player plays the live socket's binary frames (PCM16 LE at 24 kHz)
// back to back and flush() stops what it queued.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downsample, floatToPcm16, pcm16ToFloat, createChunker } from '../frontend/src/lib/audio.js';
import { createPlayer } from '../frontend/src/lib/player.js';

test('downsample keeps the rate ratio and interpolates', () => {
  const input = Float32Array.from({ length: 480 }, (_, i) => i / 480);
  const out = downsample(input, 48000, 16000);
  assert.equal(out.length, 160);
  assert.ok(Math.abs(out[1] - input[3]) < 1e-6);
  assert.equal(downsample(input, 16000, 16000).length, 480);
});

test('floatToPcm16 clamps at ±1', () => {
  assert.deepEqual([...floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))], [0, 32767, -32768, 32767, -32768, 16384]);
  assert.deepEqual([...pcm16ToFloat(Int16Array.from([-32768, 0, 16384]))], [-1, 0, 0.5]);
});

test('the player schedules each PCM16 LE frame at 24 kHz right after the previous one; flush stops them', () => {
  const sources = [];
  const ctx = {
    currentTime: 1,
    destination: {},
    createBuffer: (channels, length, rate) => { const data = new Float32Array(length); return { channels, length, rate, duration: length / rate, getChannelData: () => data }; },
    createBufferSource: () => { const src = { stopped: false, connect() {}, start(at) { this.at = at; }, stop() { this.stopped = true; } }; sources.push(src); return src; },
  };
  const player = createPlayer(ctx);
  const frame = (samples) => { const buf = new ArrayBuffer(samples.length * 2); const view = new DataView(buf); samples.forEach((v, i) => view.setInt16(i * 2, v, true)); return buf; };
  player.enqueue(frame([16384, -32768, 0]));
  player.enqueue(frame(Array(2400).fill(0)));
  player.enqueue(new ArrayBuffer(0));
  assert.equal(sources.length, 2, 'an empty frame plays nothing');
  assert.deepEqual([...sources[0].buffer.getChannelData(0)], [0.5, -1, 0]);
  assert.equal(sources[0].buffer.rate, 24000);
  assert.equal(sources[0].at, 1);
  assert.equal(sources[1].at, 1 + 3 / 24000, 'gapless');
  player.flush();
  assert.ok(sources.every((x) => x.stopped));
});

test('createChunker emits size-sample chunks and clear drops a partial one', () => {
  // Pins: chunks are size-sample concatenations in push order, and clear() discards
  // a partly filled chunk. (That the page calls clear() while paused is pinned by
  // frontend-micCapture.test.mjs.)
  const chunks = [];
  const c = createChunker(8, (all) => chunks.push([...all]));
  c.push(Float32Array.from([1, 2, 3]));
  c.push(Float32Array.from([4, 5, 6]));
  assert.deepEqual(chunks, []);
  c.push(Float32Array.from([7, 8, 9, 10]));
  assert.deepEqual(chunks, [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]);
  c.push(Float32Array.from([-1, -2, -3]));
  c.clear();
  c.push(Float32Array.from([1, 1, 1, 1, 1, 1, 1, 1]));
  assert.deepEqual(chunks[1], [1, 1, 1, 1, 1, 1, 1, 1]);
  assert.equal(chunks.length, 2);
});
