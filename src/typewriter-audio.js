import { contactMs } from './typewriter-motion.js';

// Render short, mono samples on first use. A bank of related strikes keeps repeated
// letters from sounding like a single click played in a loop.
function renderStroke(context, kind, register = 1) {
  const rate = 24000;
  const returning = kind === 'Enter';
  const buffer = context.createBuffer(1, rate * (returning ? 1 : .22), rate);
  const samples = buffer.getChannelData(0);
  const jitter = (spread) => (Math.random() * 2 - 1) * spread;

  // Short, irregular contact noise plus the ringing of the part that was struck.
  // Time constants are in milliseconds; the frequencies are deliberately inharmonic.
  function knock(ms, strength, pitch, decay, brightness, modes) {
    const start = Math.round(ms * rate / 1000);
    const length = Math.min(samples.length - start, Math.ceil(6 * decay * rate / 1000));
    let low = 0;
    for (let i = 0; i < length; i++) {
      const t = i * 1000 / rate;
      const white = jitter(1);
      low += brightness * (white - low);
      samples[start + i] += strength * Math.min(1, t * 6) * low * Math.exp(-2.2 * t / decay);
    }
    for (const [hz, level, sustain] of modes) {
      const omega = 2 * Math.PI * hz * pitch * (1 + jitter(.015)) / rate;
      const falloff = Math.exp(-1000 / (rate * decay * sustain));
      const feedback = 2 * Math.cos(omega) * falloff;
      const damping = falloff * falloff;
      // A damped second-order resonator needs no trigonometry in the sample loop.
      let x = 0, y = -Math.sin(omega) * level * strength;
      for (let i = 0; i < length; i++) {
        const next = x * feedback - y * damping;
        y = x;
        x = next;
        samples[start + i] += x;
      }
    }
  }

  const frame = [[162, .19, 1], [297, .27, .82], [468, .16, .63], [817, .14, .67], [1271, .07, .48]];
  const steel = [[654, .14, .45], [1147, .13, .81], [1853, .19, 1], [2537, .055, 1.52], [3114, .12, .56], [4739, .08, .51]];
  const tap = (ms, strength, pitch = 1) => knock(ms, strength, pitch, 11, .66, steel);
  const thud = (ms, strength, pitch = 1) => knock(ms, strength, pitch, 21, .31, frame);

  if (returning) {
    // Trip the bell, then pull the carriage through a ratchet to the end stop.
    tap(0, .56, .77);
    thud(16, .47, .82);
    for (let i = 0; i < 12; i++) tap(32 + 9 * i + .52 * i * i, .112 + jitter(.035), .62 + jitter(.11));
    thud(218, .75, .75);
    tap(223, .36, .98);
    tap(254, .18, .74);
    const wave = (hz, t) => Math.sin(2 * Math.PI * hz * t);
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate;
      const ring = (.08 * wave(1561, t) + .032 * wave(1566, t)) * Math.exp(-6.5 * t);
      const overtones = (.035 * wave(3712, t) + .011 * wave(5583, t)) * Math.exp(-22 * t);
      samples[i] += Math.min(1, t * 500) * (ring + overtones);
    }
  } else if (kind === 'Space') {
    thud(0, .38, .88);
    thud(18, .7, .72);
    tap(22, .29, .56);
    tap(59, .31, .68);
    thud(65, .29, .86);
  } else if (kind === 'Backspace') {
    tap(0, .48, 1.08);
    tap(12, .33, .9);
    thud(29, .52, .87);
    tap(34, .56, .77);
    tap(63, .17, 1.12);
  } else {
    // The key and linkage move first. Keep them quieter than the blow.
    const pitch = register + jitter(.036);
    tap(0, .23, .81 * pitch);
    thud(7 + jitter(1), .21, 1.16);
    tap(contactMs * .55 + jitter(2), .13, 1.06 * pitch);

    // The ribbon damps the blow against the common platen. The typebar
    // length colours the shorter steel transient at the same contact.
    const platen = [[173, .21, 1], [287, .38, .79], [421, .24, .68], [764, .14, .53], [1291, .075, .4]];
    knock(contactMs, .87 + jitter(.035), 1, 24, .22, platen);
    knock(contactMs + .95, .61, pitch, 7, .83, steel);
    tap(contactMs + 5 + jitter(.7), .21, .73 * pitch);

    // The pawl catches one tooth, then the bar drops into its felt stop.
    tap(contactMs + 21 + jitter(2), .22, .96 * pitch);
    const release = contactMs + 61 + jitter(6);
    thud(release, .29, 1.17);
    tap(release + 1.8, .24, .74 * pitch);
    tap(release + 10 + jitter(1.5), .08, .87 * pitch);
  }

  // A few quiet, damped reflections from the case and desk soften the release.
  for (let i = 0; i < samples.length; i++) {
    if (i >= 89) samples[i] += samples[i - 89] * .18;
    if (i >= 223) samples[i] -= samples[i - 223] * .134;
    if (i >= 359) samples[i] += samples[i - 359] * .125;
  }

  // Preserve headroom for overlapping returns and fast rolls.
  const peak = samples.reduce((max, x) => Math.max(max, Math.abs(x)), .75);
  const gain = (.48 + jitter(.024)) / peak;
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  return buffer;
}

function keyRow(code) {
  if (/^(Digit|Minus|Equal)/.test(code)) return 0;
  if (/^(Key[QWERTYUIOP]|Bracket)/.test(code)) return 1;
  if (/^(Key[ZXCVBNM]|Comma|Period|Slash)/.test(code)) return 3;
  return 2;
}

export function createTypewriterAudio() {
  let context, output;
  let volume = 0.5;
  let lastStroke = -Infinity;
  let lastReturn = -Infinity;
  const buffers = new Map();
  let variation = 0;

  function stop() {
    if (!context) return;
    output?.disconnect();
    context.close().catch(() => {});
    context = output = null;
    buffers.clear();
    lastStroke = lastReturn = -Infinity;
  }

  function setVolume(value) {
    if (!Number.isFinite(value)) return;
    volume = Math.max(0, Math.min(1, value));
    if (!volume) stop();
    else if (output) output.gain.value = volume;
  }

  function play(code) {
    const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Audio || !volume) return;
    try {
      if (!context) {
        context = new Audio();
        output = context.createGain();
        output.gain.value = volume;
        output.connect(context.destination);
      }
      if (context.state !== 'running') context.resume().catch(() => {});
      const now = context.currentTime;
      const kind = code === 'NumpadEnter' ? 'Enter' : code === 'Delete' ? 'Backspace' : code;
      const returning = kind === 'Enter';
      // Bound overlapping tails even under auto-repeat and IME event bursts.
      if (returning ? now - lastReturn < 0.23 : now - lastStroke < 0.022) return;
      if (returning) lastReturn = now;
      lastStroke = now;
      const sound = returning || kind === 'Space' || kind === 'Backspace' ? kind : 'letter';
      // Different typebar lengths color the strike. Repeated keys select a different take.
      let key = sound, pitch = 1;
      if (sound === 'letter') {
        const row = keyRow(code);
        variation = (variation + 1 + Math.floor(Math.random() * 2)) % 3;
        key = row * 3 + variation;
        pitch = .87 + row * .085;
      }
      if (!buffers.has(key)) buffers.set(key, renderStroke(context, sound, pitch));
      const source = context.createBufferSource();
      source.buffer = buffers.get(key);
      if (!returning) source.playbackRate.value = .98 + Math.random() * .04;
      source.connect(output);
      source.start();
    } catch {
      // Device access is optional. A blocked audio context must never interrupt typing.
      stop();
    }
  }

  return { play, setVolume, stop };
}
