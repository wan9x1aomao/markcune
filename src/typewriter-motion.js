import { createReels } from './typewriter-reels.js';
import { createRibbon } from './typewriter-ribbon.js';

// All the bars converge on one point, but each rotates about its own
// pin on the curved basket. Work in the 1840 × 1140 casting coordinates.
export const contactMs = 54;
const strokeTime = 204;
function swing(bar, position, line) {
  const side = Math.max(-1, Math.min(1, (position - 53.8) / 32));
  const dx = side * 145;
  const pin = 390 - 33 * side ** 2;
  const dy = pin - line;
  const yaw = Math.atan2(-dx, dy) * 180 / Math.PI;
  const length = Math.hypot(dx, dy);
  bar.style.left = (990 + dx) / 1840 * 100 + '%';
  bar.style.top = (pin - length) / 1140 * 100 + '%';
  bar.style.height = length / 1140 * 100 + '%';
  bar.style.setProperty('--face-angle', -yaw + 'deg');
  function pose(ms, tilt, opacity = 1, compression = 0) {
    return {
      offset: ms / strokeTime, opacity,
      transform: 'rotateZ(' + yaw + 'deg) rotateX(' + tilt + 'deg) scaleY(' + (1 - compression / length) + ')',
    };
  }
  bar.getAnimations().forEach((a) => a.cancel());
  // Take up the slack, accelerate, stop hard against the platen, unload the
  // spring, then bounce once against the felt rest. Keep the pin stationary.
  bar.animate([
    pose(0, -103, 0), pose(9, -102), pose(19, -95), pose(33, -71),
    pose(44, -39), pose(contactMs, 0), pose(60, 0, 1, 2.7),
    pose(74, 0), pose(84, -15), pose(97, -32), pose(113, -63),
    pose(142, -100), pose(150, -104), pose(165, -98, .83),
    pose(188, -103, .46), pose(strokeTime, -103, 0),
  ], strokeTime);
}

export function createMovement(machine) {
  const ribbon = createRibbon(machine);
  const pressure = machine.querySelector('.tw-pressure');
  const lever = machine.querySelector('.tw-lever');
  const bell = lever.querySelector('.tw-bell');
  const roll = machine.querySelector('.tw-wrap');
  const bars = [...machine.querySelectorAll('.tw-hammer')];
  const reels = createReels(machine);
  let index = 0;

  function carriageReturn() {
    // The shaft is fixed. Only the handle pivots above it. Never animate a
    // parent that also contains the rail, paper, platen or roller knobs.
    const angle = getComputedStyle(lever).transform;
    lever.getAnimations().forEach((a) => a.cancel());
    lever.animate([
      { transform: angle === 'none' ? 'rotate(0deg)' : angle, easing: 'cubic-bezier(.38,0,.3,1)' },
      { transform: 'rotate(-13deg)', offset: .31, easing: 'ease-out' },
      { transform: 'rotate(-12deg)', offset: .49, easing: 'cubic-bezier(.4,0,.67,.3)' },
      { transform: 'rotate(1.1deg)', offset: .78, easing: 'ease-out' },
      { transform: 'rotate(-.38deg)', offset: .9 },
      { transform: 'rotate(0deg)' },
    ], 280);

    if (bell) {
      // The loop lags the lever, then settles under gravity after it stops.
      const initial = getComputedStyle(bell).transform;
      bell.getAnimations().forEach(a => a.cancel());
      bell.animate([initial, 'rotate(39deg)', 'rotate(-4deg)', 'rotate(23deg)',
        'rotate(7deg)', 'rotate(16deg)', 'rotate(12deg)', 'rotate(13deg)']
        .map(transform => ({ transform, easing: 'ease-in-out' })), 790);
    }

    // The paper texture feeds in one direction. Start a repeated return at
    // the current offset and wrap only by whole 128 px fibre tiles.
    const start = parseFloat(getComputedStyle(roll).backgroundPositionY) % 128;
    const end = start - 24;
    roll.getAnimations().forEach((a) => a.cancel());
    roll.style.backgroundPositionY = end + 'px, 0px';
    roll.animate({ backgroundPositionY: [start + 'px, 0px', end + 'px, 0px'] },
      { duration: 142, delay: 38, fill: 'backwards', easing: 'cubic-bezier(.34,0,.36,1)' });
  }

  function play(code, position, line) {
    if (code === 'Enter') return carriageReturn();
    if (code === 'Space' || code === 'Backspace' || code === 'Delete') return;

    swing(bars[index], position, line);
    pressure.style.top = line / 1140 * 100 + '%';
    pressure.getAnimations().forEach(a => a.cancel());
    pressure.animate([
      { opacity: 0, transform: 'scale(1.28)' },
      { opacity: 1, transform: 'scale(.74)', offset: .27 },
      { opacity: .46, transform: 'scale(1.04)', offset: .52 },
      { opacity: 0, transform: 'scale(1.14)' },
    ], { delay: contactMs - 24, duration: 90 });
    index = (index + 1) % bars.length;
    ribbon.strike(document.body.dataset.twInk === 'vermilion', line, contactMs);
    reels.advance(contactMs);
  }

  function reset() {
    for (const part of [pressure, roll, lever, bell, ...bars]) {
      part?.getAnimations().forEach((a) => a.cancel());
    }
    ribbon.reset();
    reels.reset();
  }

  return { play, reset, destroy: ribbon.destroy };
}
