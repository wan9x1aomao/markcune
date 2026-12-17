// Work in the native coordinates of the carriage. Only the area between the
// stationary guide posts needs to be repainted, and only while a key is moving.
const tileWidth = 160;
const half = 24;

function cloth(ctx, photo, redBody) {
  // Straighten a strip of actual woven ribbon from the right-hand run.
  // Mirror it to join the ends, keeping travel continuous even on a long line.
  const tile = document.createElement('canvas');
  tile.width = tileWidth * 2;
  tile.height = half * 2;
  const t = tile.getContext('2d');
  t.setTransform(1, -.076, 0, 1, 0, half - (redBody ? 268 : 270));
  t.drawImage(photo, 1130, 0, tileWidth, photo.naturalHeight, 0, 0, tileWidth, photo.naturalHeight);
  t.setTransform(-1, 0, 0, 1, tile.width, 0);
  t.drawImage(tile, 0, 0, tileWidth, tile.height, 0, 0, tileWidth, tile.height);
  return ctx.createPattern(tile, 'repeat-x');
}

// The green enamel filter would also turn the red ribbon ochre. Keep these
// short runs, from the guide posts down to the spools, in their original ink.
function showRibbonEnds(machine, photo) {
  const ends = new Path2D(`
    M512 294 L550 291 V317 L516 319 Q515 307 512 294 Z
    M1426 290 L1466 293 Q1462 304 1461 319 L1426 316 Z
    M287 376 C306 405 340 415 383 415 Q431 415 464 397 Q452 409 446 424
      C414 442 339 446.5 304 418 Q287 402 286 381 Z
    M491 363 L497 358 L497 370 L488 376 Z
    M1480 357 C1488 373 1498 382 1513 394 C1535 408 1559 415 1595 415
      C1640 415 1673 400 1691 374 Q1697.5 397 1674 415
      C1640 443 1564 444 1528 424 Q1518 403 1511 396 L1480 374 Z`);
  for (const x of [280, 1420]) {
    const canvas = document.createElement('canvas');
    canvas.width = 280;
    canvas.height = 170;
    Object.assign(canvas.style, {
      position: 'absolute', left: x / 1840 * 100 + '%', top: 280 / 1140 * 100 + '%',
      width: canvas.width / 1840 * 100 + '%', height: canvas.height / 1140 * 100 + '%',
    });
    canvas.setAttribute('aria-hidden', 'true');
    const ctx = canvas.getContext('2d');
    ctx.translate(-x, -280);
    ctx.clip(ends);
    ctx.drawImage(photo, 0, 0);
    machine.querySelector('.tw-bed').append(canvas);
  }
}

export function createRibbon(machine) {
  const photo = machine.querySelector('.tw-chassis');
  const redBody = machine.dataset.finish === 'crimson';
  const canvas = document.createElement('canvas');
  const x = 500, y = -120;
  canvas.width = 980;
  canvas.height = 325 - y;
  Object.assign(canvas.style, {
    position: 'absolute', pointerEvents: 'none',
    left: x / 1840 * 100 + '%', top: y / 1140 * 100 + '%',
    width: canvas.width / 1840 * 100 + '%', height: canvas.height / 1140 * 100 + '%',
  });
  canvas.setAttribute('aria-hidden', 'true');
  machine.querySelector('.tw-ribbon').append(canvas);
  const ctx = canvas.getContext('2d');
  ctx.translate(-x, -y);
  const left = redBody ? 550 : 560;
  const right = redBody ? 1429 : 1416;
  const edge = redBody ? 289 : 291;
  const rest = redBody ? 260 : 262;
  const steel = ctx.createLinearGradient(0, 231, 0, 304);
  steel.addColorStop(0, '#292826');
  steel.addColorStop(.25, '#34322c');
  steel.addColorStop(.31, '#161512');
  steel.addColorStop(.61, '#1f1d19');
  steel.addColorStop(.69, '#0c0b0a');
  steel.addColorStop(.74, '#484337');
  steel.addColorStop(.77, '#181612');
  steel.addColorStop(.88, '#090807');
  steel.addColorStop(1, '#191711');
  const shade = ctx.createLinearGradient(left, 0, right, 0);
  for (const [point, alpha] of [[0,.61],[.05,.24],[.3,.03],[.43,.18],[.5,.04],[.57,.12],[.72,0],[.95,.16],[1,.5]]) {
    shade.addColorStop(point, `rgba(15,7,4,${alpha})`);
  }

  // Polished guides stay captive in the two sockets. Only their sliding
  // stems are exposed as the fork lifts, behind the cloth and the fingers.
  const guides = [938, 1038].map(cx => {
    const metal = ctx.createLinearGradient(cx - 5, 0, cx + 5, 0);
    for (const [v, color] of [[0,'#353129'],[.17,'#68625a'],[.31,'#e4dccb'],[.48,'#aba296'],[.83,'#645d54'],[1,'#302c28']]) {
      metal.addColorStop(v, color);
    }
    return { cx, metal };
  });

  let fabric, frame, lift = 0, feed = 0, target = 0;

  // A skew keeps the two outside ends threaded through the same fixed
  // posts. The centre passes flat between the vibrating forks.
  function run(a, ay, b, by) {
    ctx.save();
    ctx.translate(a, ay - half);
    ctx.transform(1, (by - ay) / (b - a), 0, 1, 0, 0);
    ctx.translate(feed - a, 0);
    ctx.fillStyle = fabric;
    ctx.fillRect(a - feed, 0, b - a + .5, half * 2);
    ctx.restore();
  }

  function paint() {
    if (!fabric) return;
    ctx.clearRect(x, y, canvas.width, canvas.height);
    const center = rest - lift;
    // Cover the printed-in band with the dark recess below the scale so it
    // cannot show through a raised ribbon. Keep all the outer posts intact.
    ctx.beginPath();
    ctx.moveTo(left, edge - 23);
    ctx.lineTo(917, rest - 23);
    ctx.quadraticCurveTo(918, 224, 926, 224);
    ctx.lineTo(1052, 224);
    ctx.quadraticCurveTo(1060, 224, 1061, rest - 23);
    ctx.lineTo(right, edge - 23);
    ctx.lineTo(right, edge + 26);
    ctx.lineTo(1061, rest + 29);
    ctx.lineTo(1061, 294);
    ctx.lineTo(917, 294);
    ctx.lineTo(917, rest + 29);
    ctx.lineTo(left, edge + 26);
    ctx.closePath();
    ctx.fillStyle = steel;
    ctx.fill();
    if (lift > 1) {
      // The exposed scale continues under the ribbon, behind the guides.
      ctx.save();
      ctx.clip();
      ctx.fillStyle = '#d3bf9578';
      for (let i = -17; i <= 17; i++) {
        if (Math.abs(i) < 6) continue;
        ctx.fillRect(990 + i * 12, 242, 1.7, i % 5 ? 6 : 12);
      }
      ctx.restore();
      for (const { cx, metal } of guides) {
        const start = center - 23;
        ctx.fillStyle = '#1b161440';
        ctx.fillRect(cx - 3, start + 4, 11, 275 - start);
        ctx.fillStyle = metal;
        ctx.fillRect(cx - 5, start, 10, 277 - start);
        ctx.fillStyle = '#4d473d';
        ctx.fillRect(cx - 9, 253, 18, 23);
        ctx.fillStyle = '#bfb6a1';
        ctx.fillRect(cx - 9, 253, 18, 2);
        ctx.fillStyle = metal;
        ctx.fillRect(cx - 5, 255, 10, 21);
      }
    }

    ctx.beginPath();
    ctx.moveTo(left, edge - half);
    ctx.lineTo(930, center - half);
    ctx.lineTo(1048, center - half);
    ctx.lineTo(right, edge - half);
    ctx.lineTo(right, edge + half);
    ctx.lineTo(1048, center + half);
    ctx.lineTo(930, center + half);
    ctx.lineTo(left, edge + half);
    ctx.closePath();
    ctx.save();
    ctx.shadowColor = '#130d09a8';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 4;
    ctx.fillStyle = '#171614';
    ctx.fill();
    ctx.restore();
    run(left, edge, 930, center);
    run(930, center, 1048, center);
    run(1048, center, right, edge);
    ctx.fillStyle = shade;
    ctx.fill();
    // Finish the selvage after sampling the skewed tile. WebKit otherwise
    // leaves intermittent bright pixels along its transparent boundary.
    ctx.lineWidth = 1.65;
    ctx.strokeStyle = '#160f0df2';
    ctx.stroke();

    // The two pairs of stamped metal fingers travel with the fabric.
    const dy = redBody ? -2 : 0;
    ctx.save();
    ctx.translate(0, -lift);
    ctx.beginPath();
    ctx.roundRect(922, 225 + dy, 21, 12, 4);
    ctx.roundRect(934, 226 + dy, 10, 29, 4);
    ctx.roundRect(1033, 225 + dy, 21, 12, 4);
    ctx.roundRect(1033, 226 + dy, 10, 29, 4);
    ctx.roundRect(917, 268 + dy, 12, 26, 3);
    ctx.roundRect(1049, 268 + dy, 12, 26, 3);
    ctx.clip();
    ctx.drawImage(photo, 915, 220, 150, 80, 915, 220, 150, 80);
    ctx.restore();
    // The central type guide is fixed in front, with an open strike notch.
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(953, 224);
    ctx.lineTo(965, 224);
    ctx.lineTo(965, 239);
    ctx.lineTo(981, 239);
    ctx.lineTo(981, 261);
    ctx.quadraticCurveTo(990, 279, 998, 261);
    ctx.lineTo(998, 239);
    ctx.lineTo(1015, 239);
    ctx.lineTo(1015, 224);
    ctx.lineTo(1025, 224);
    ctx.lineTo(1025, 296);
    ctx.lineTo(953, 296);
    ctx.clip();
    ctx.clearRect(953, 224, 72, 72);
    ctx.restore();
  }

  function ready() {
    if (destroyed || !photo.naturalWidth) return;
    if (!redBody) showRibbonEnds(machine, photo);
    fabric = cloth(ctx, photo, redBody);
    paint();
  }
  // WebKit may fire load before a WebP can be sampled into a canvas.
  let destroyed = false;
  photo.decode().then(ready, () => {
    if (photo.complete) ready();
    else if (!destroyed) photo.addEventListener('load', ready, { once: true });
  });

  function strike(redInk, line, contactMs) {
    cancelAnimationFrame(frame);
    const start = performance.now();
    const previous = lift, from = feed, carried = target - from;
    const top = rest - line + (redInk ? 12 : -12);
    target += 16;
    function tick(now) {
      const t = Math.max(0, now - start);
      // The ribbon arrives before the type, dwells across the strike,
      // then drops under spring tension. The guide catches a small bounce.
      const up = Math.min(1, t / (contactMs - 10));
      const age = t - contactMs;
      const down = Math.max(0, Math.min(1, (age - 18) / 69));
      const advance = Math.max(0, Math.min(1, (age - 23) / 82));
      const bounce = age > 87 && age < 127 ? 4 * Math.sin((age - 87) * Math.PI / 40) : 0;
      const raised = previous + (top - previous) * up * up * (3 - 2 * up);
      lift = raised * (1 - down * down * (3 - 2 * down)) + bounce;
      // Finish the previous ratchet step during the next upstroke. Otherwise
      // fast repeated keys can pin the transport and then release it in a jump.
      feed = from + carried * Math.min(1, t / 48) + 16 * (1 - (1 - advance) ** 2);
      paint();
      if (age < 127) frame = requestAnimationFrame(tick);
      else feed = target = target % (tileWidth * 2);
    }
    frame = requestAnimationFrame(tick);
  }

  function reset() {
    cancelAnimationFrame(frame);
    lift = 0;
    feed = target = target % (tileWidth * 2);
    paint();
  }
  function destroy() {
    destroyed = true;
    cancelAnimationFrame(frame);
    photo.removeEventListener('load', ready);
    canvas.remove();
  }
  return { strike, reset, destroy };
}
