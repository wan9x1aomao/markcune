// The camera sees a different ellipse on either side of the 1840 × 1140 casting.
// [centre X, centre Y, horizontal and vertical radii, camera tilt in degrees]
const mounts = {
  green:   [[388, 322, 129, 73, -4.9], [1589, 322, 130, 73, 5.3]],
  crimson: [[374, 320, 133, 74, -4.7], [1607, 320, 134, 74, 5.2]],
};
const width = 280, height = 184, scale = window.devicePixelRatio > 1 ? 2 : 1;
const tau = Math.PI * 2;
const supplyDelay = 32, takeUpDelay = 23, travel = 106;

function material(ctx, x, y, colors) {
  const gradient = ctx.createLinearGradient(-x, -y, x, y);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}

function circle(ctx, radius, fill, x = 0, y = 0) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, tau);
  ctx.fillStyle = fill;
  ctx.fill();
}

function ring(ctx, radius, color, weight = 1) {
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, tau);
  ctx.lineWidth = weight;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function patina(ctx) {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 96;
  const t = tile.getContext('2d');
  const image = t.createImageData(96, 96);
  let seed = 42;
  for (let i = 0; i < image.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    image.data[i] = image.data[i + 1] = image.data[i + 2] = seed >>> 24;
    image.data[i + 3] = 21;
  }
  t.putImageData(image, 0, 0);
  ctx.save();
  ctx.beginPath();
  ctx.arc(0, 0, 127.5, 0, tau);
  ctx.clip();
  ctx.fillStyle = ctx.createPattern(tile, 'repeat');
  ctx.fillRect(-128, -128, 256, 256);
  ctx.restore();
}

// One stationary sheet of brushed metal. A punched opening moves across the
// sheet, so reflections stay on the lamp side even during a long run of keys.
function plate(ctx, brass) {
  const edge = material(ctx, 115, 58, ['#ffffe9','#a9a18f','#645e54','#423d37','#221f1c']);
  const lip = material(ctx, 74, 90, ['#39352e','#827b69','#a49c8b','#c3bdae']);
  const body = material(ctx, 126, 0, ['#514e42','#171614','#4b453a','#12100d','#0f0e0d','#484134','#211e1a']);
  const face = material(ctx, 100, 93, brass
    ? ['#58432f','#a07a51','#76543a','#966d42','#674b32','#785333','#513b29']
    : ['#484740','#807f76','#55544d','#737168','#4e4d47','#605f56','#34352f']);
  circle(ctx, 126, '#171510d9', 0, 12);
  circle(ctx, 127.6, body, 0, 8);
  circle(ctx, 128, lip, 0, 2);
  circle(ctx, 128, edge);
  circle(ctx, 125.8, face);
  const sheen = ctx.createConicGradient(.23, 0, 0);
  const glints = ['#120f0a0a','#18171442','#c5ae8121','#f4eccc50','#e5d3ab18','#00000023','#120f0a0a'];
  for (let i = 0; i < 2; i++) glints.forEach((tint, j) => sheen.addColorStop((i + j / 6) / 2, tint));
  circle(ctx, 125.8, sheen);
  ring(ctx, 123.2, lip, 1.25);
  ring(ctx, 121.6, '#211e1a91', 1.6);
  ring(ctx, 120.2, edge, 1.3);
  ring(ctx, 116.5, '#261f1862', 1.35);
  ring(ctx, 115.2, lip, 1.4);
  ring(ctx, 45.5, lip, 2.7);
  ring(ctx, 43.7, '#1b1815a6', 1.1);
  circle(ctx, 42.9, edge);
  circle(ctx, 40.6, face);
  circle(ctx, 40.6, sheen);
  for (const r of [38,36,34,29,24]) ring(ctx, r, '#302c242e', .7);

  // Three recessed holes around the fixed, knurled spindle.
  for (const a of [0, Math.PI / 2, Math.PI]) {
    const x = Math.cos(a) * 30, y = Math.sin(a) * 30;
    circle(ctx, 6.8, lip, x, y);
    circle(ctx, 5.6, '#171612', x, y);
    circle(ctx, 4.3, '#080806', x, y + 1.3);
  }
  circle(ctx, 20, '#1c19166f', 3.8, 5.3);
  circle(ctx, 18, lip);
  circle(ctx, 16.5, '#191715');
  circle(ctx, 14, '#191713', 0, -2);
  ctx.fillStyle = material(ctx, 14, 0, ['#473d31','#b29f81','#71614f','#42382e','#211e1b','#544b40']);
  ctx.fillRect(-14, -15, 28, 13);
  circle(ctx, 14, ctx.fillStyle, 0, -4);
  for (let i = 1; i < 20; i++) {
    const a = Math.PI * i / 20;
    ctx.fillStyle = '#1a130cb0';
    ctx.fillRect(13.6 * Math.cos(a), 13.6 * Math.sin(a) - 15, .95, 12);
  }
  circle(ctx, 14.3, '#29251d', 0, -16);
  circle(ctx, 14.1, lip, 0, -17.5);
  ctx.save();
  ctx.translate(0, -17.5);
  circle(ctx, 12.4, material(ctx, 9, 5, ['#ffefd3','#e6d3ae','#a29987','#786e5b']));
  ring(ctx, 11.2, '#f5e2bd89', 1.25);
  ctx.restore();
  patina(ctx);
}

// Prepare the cloth once. Its concentric layers sit below the flange.
function winding(ctx) {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 240 * scale;
  const t = tile.getContext('2d');
  t.scale(scale, scale);
  t.translate(120, 120);
  t.fillStyle = material(t, 80, 56, ['#0e0d0c','#2e2a25','#100f0e','#26231f','#090807']);
  t.fillRect(-120, -120, 240, 240);
  for (let r = 30; r < 118; r += 4.8) {
    ring(t, r, '#000000bb', 2.1);
    ring(t, r + 1.7, '#f7ead729', 1.1);
  }
  const cloth = ctx.createPattern(tile, 'no-repeat');
  cloth.setTransform(new DOMMatrix().translate(-120, -113).scale(1 / scale));
  return cloth;
}

function openings() {
  const hole = new Path2D('M -15 -51 Q 0 -47 15 -51 Q 20 -52 23 -57 L 41 -90 Q 44 -97 37 -100 A 107 107 0 0 0 -37 -100 Q -44 -97 -41 -90 L -23 -57 Q -20 -52 -15 -51 Z');
  const holes = new Path2D();
  for (let i = 0; i < 6; i++) holes.addPath(hole, new DOMMatrix().rotate(i * 60));
  return holes;
}

function makeReel(canvas, [x, y, rx, ry, tilt], brass) {
  canvas.width = width * scale;
  canvas.height = height * scale;
  Object.assign(canvas.style, {
    left: x / 1840 * 100 + '%', top: y / 1140 * 100 + '%',
    width: width / 1840 * 100 + '%', height: height / 1140 * 100 + '%',
  });
  const ctx = canvas.getContext('2d');
  const base = document.createElement('canvas');
  base.width = canvas.width;
  base.height = canvas.height;
  const metal = base.getContext('2d');
  metal.scale(scale, scale);
  metal.translate(width / 2, height / 2);
  metal.rotate(tilt * tau / 360);
  metal.scale(rx / 128, ry / 128);
  plate(metal, brass);
  const plane = metal.getTransform();
  const cloth = winding(ctx);
  const holes = openings();
  const bevel = material(ctx, -52, -92, ['#b7af9e','#756e65','#665f55','#4d4a42','#2d2a25']);

  let previous = -Infinity;
  return function paint(degrees) {
    if (Math.abs(previous - degrees) < .000001) return;
    previous = degrees;
    const windows = new Path2D();
    windows.addPath(holes, new DOMMatrix().rotate(degrees));
    ctx.resetTransform();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(base, 0, 0);
    ctx.setTransform(plane);
    ctx.strokeStyle = bevel;
    ctx.lineWidth = 9;
    ctx.stroke(windows);
    ctx.save();
    ctx.translate(.6, 2);
    ctx.strokeStyle = '#fff5ce85';
    ctx.lineWidth = 5;
    ctx.stroke(windows);
    ctx.restore();
    ctx.strokeStyle = '#1a1613b0';
    ctx.lineWidth = 4;
    ctx.stroke(windows);
    ctx.fillStyle = '#171512';
    ctx.fill(windows);
    ctx.save();
    ctx.clip(windows);
    ctx.translate(0, 6.3);
    ctx.fillStyle = cloth;
    ctx.fill(windows);
    ctx.strokeStyle = '#0a080786';
    ctx.lineWidth = 8;
    ctx.stroke(windows);
    ctx.restore();
    canvas.dataset.angle = (degrees + 360) % 360;
  };
}

// A second strike can engage the ratchet before the previous one has settled.
// Accumulate their remaining travel. No animation loop runs while idle.
function remaining(ms) {
  if (ms <= 0) return 1;
  if (ms < 76) return 1.05 * (1 - ms / 76) ** 2 - .05;
  if (ms < 96) return -.05 + .06 * (ms - 76) / 20;
  return Math.max(0, (travel - ms) / 1000);
}

export function createReels(machine) {
  const { finish, casting } = machine.dataset;
  const wheels = [...machine.querySelectorAll('.tw-reel')].map((canvas, i) => {
    const paint = makeReel(canvas, mounts[casting][i], finish !== 'green');
    paint(0);
    return { paint, end: 0, delay: i ? takeUpDelay : supplyDelay };
  });
  let steps = 0, frame;
  const pending = [];
  function tick(now) {
    frame = null;
    while (pending.length && now - pending[0].start >= supplyDelay + travel) pending.shift();
    for (const [i, wheel] of wheels.entries()) {
      let angle = wheel.end;
      for (const step of pending) angle -= step.turn[i] * remaining(now - step.start - wheel.delay);
      wheel.paint(angle);
    }
    if (pending.length) frame = requestAnimationFrame(tick);
  }

  function advance(contactMs) {
    // Both ends feed equal lengths of ribbon from different winding radii.
    const fill = 4300 * (1 - Math.exp(-steps++ / 900));
    const turn = [99 ** 2 - fill, 54 ** 2 + fill].map(r2 => 16 / Math.sqrt(r2) * 360 / tau);
    wheels.forEach((wheel, i) => { wheel.end = (wheel.end + turn[i]) % 360; });
    pending.push({ start: performance.now() + contactMs, turn });
    if (frame == null) frame = requestAnimationFrame(tick);
  }

  function reset() {
    if (!pending.length) return;
    pending.length = 0;
    cancelAnimationFrame(frame);
    frame = null;
    for (const wheel of wheels) wheel.paint(wheel.end);
  }
  return { advance, reset };
}
