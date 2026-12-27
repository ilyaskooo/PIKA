// 3-second card-suit slot intro animation revealing PIK♠.CRM
// Runs once per page load; click/tap or press Esc/Enter/Space to skip immediately.

const SUITS = [
  {
    key: 'heart',
    color: '#FB7185',
    svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>',
  },
  {
    key: 'diamond',
    color: '#F472B6',
    svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2L4.2 12 12 22l7.8-10L12 2z"/></svg>',
  },
  {
    key: 'club',
    color: '#C4B5FD',
    svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.5a4.2 4.2 0 0 0-3.4 6.67 4.2 4.2 0 1 0 1.4 7.7L8.5 21.5h7l-1.5-4.63a4.2 4.2 0 1 0 1.4-7.7A4.2 4.2 0 0 0 12 2.5z"/></svg>',
  },
  {
    key: 'spade',
    color: '#A855F7',
    svg: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.2C9.1 6.7 3.5 9.8 3.5 14c0 2.7 2.1 4.6 4.6 4.6 1.3 0 2.4-.5 3.1-1.3L9.8 21.8h4.4l-1.4-4.5c.7.8 1.8 1.3 3.1 1.3 2.5 0 4.6-1.9 4.6-4.6 0-4.2-5.6-7.3-8.5-11.8z"/></svg>',
  },
];

const SPADE_HTML = `<span class="splash-suit splash-spade-final" style="color:#A855F7">${SUITS[3].svg}<span class="splash-ring" aria-hidden="true"></span></span>`;

function runSplash() {
  const root = document.getElementById('pika-splash');
  if (!root) return;

  const slots = Array.from(root.querySelectorAll('[data-splash-slot]'));
  const suffix = root.querySelector('#splash-suffix');
  const stage = root.querySelector('.splash-wordmark');
  if (slots.length !== 4 || !suffix || !stage) {
    root.remove();
    return;
  }

  let finished = false;
  const timers = [];
  const intervals = [];

  const cleanupAndExit = (immediate = false) => {
    if (finished) return;
    finished = true;
    timers.forEach((id) => clearTimeout(id));
    intervals.forEach((id) => clearInterval(id));
    document.removeEventListener('keydown', onKey);
    if (immediate) {
      root.remove();
      return;
    }
    root.classList.add('is-leaving');
    setTimeout(() => root.remove(), 420);
  };

  const onKey = (ev) => {
    if (ev.key === 'Escape' || ev.key === 'Enter' || ev.key === ' ') {
      cleanupAndExit(false);
    }
  };
  root.addEventListener('click', () => cleanupAndExit(false));
  document.addEventListener('keydown', onKey);

  // Reduced-motion users get a calm quick fade showing the final logo.
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    slots[0].innerHTML = 'P';
    slots[1].innerHTML = 'I';
    slots[2].innerHTML = 'K';
    slots[3].innerHTML = SPADE_HTML;
    slots.forEach((el) => el.classList.add('is-locked'));
    suffix.classList.add('is-visible');
    timers.push(setTimeout(() => cleanupAndExit(false), 600));
    return;
  }

  // Track cycling state per slot (staggered so all 4 display distinct suits immediately).
  const locked = [false, false, false, false];
  const cursor = [0, 1, 2, 3];

  const renderSuit = (slotEl, idx) => {
    const suit = SUITS[idx % SUITS.length];
    slotEl.innerHTML = `<span class="splash-suit" style="color:${suit.color}">${suit.svg}</span>`;
    slotEl.classList.remove('is-tick');
    // Force quick reflow to restart flip tick animation cleanly.
    void slotEl.offsetWidth;
    slotEl.classList.add('is-tick');
  };

  slots.forEach((el, i) => renderSuit(el, cursor[i]));

  // Fast suit cycling across all unlocked slots.
  const fastTimer = setInterval(() => {
    for (let i = 0; i < 3; i += 1) {
      if (locked[i]) continue;
      cursor[i] = (cursor[i] + 1) % SUITS.length;
      renderSuit(slots[i], cursor[i]);
    }
  }, 78);
  intervals.push(fastTimer);

  // Independent speed ramp for the final spade slot (fast -> dramatic slow -> lock on ♠).
  const runSpadeSlot = (step = 0) => {
    if (finished || locked[3]) return;
    cursor[3] = (cursor[3] + 1) % SUITS.length;
    renderSuit(slots[3], cursor[3]);
    let delay = 72;
    if (step > 12) delay = 98;
    if (step > 15) delay = 135;
    if (step > 17) delay = 185;
    timers.push(setTimeout(() => runSpadeSlot(step + 1), delay));
  };
  runSpadeSlot(0);

  // Lock letters sequentially: P -> I -> K -> ♠ (total runtime: 3000 ms).
  const lockLetter = (idx, char) => {
    timers.push(setTimeout(() => {
      if (finished) return;
      locked[idx] = true;
      slots[idx].innerHTML = `<span class="splash-letter">${char}</span>`;
      slots[idx].classList.remove('is-tick');
      slots[idx].classList.add('is-locked');
    }, idx === 0 ? 750 : idx === 1 ? 1150 : 1550));
  };

  lockLetter(0, 'P');
  lockLetter(1, 'I');
  lockLetter(2, 'K');

  // Lock final Spade with glowing ring flare at 2.10s.
  timers.push(setTimeout(() => {
    if (finished) return;
    locked[3] = true;
    clearInterval(fastTimer);
    slots[3].innerHTML = SPADE_HTML;
    slots[3].classList.remove('is-tick');
    slots[3].classList.add('is-locked', 'is-spade-lock');
    root.classList.add('is-complete');
  }, 2100));

  // Reveal .CRM and shimmer sweep right after the spade slams in.
  timers.push(setTimeout(() => {
    if (finished) return;
    suffix.classList.add('is-visible');
    stage.classList.add('is-shimmer');
  }, 2200));

  // Fade out smoothly starting at 2.58s -> fully removed at 3.00s.
  timers.push(setTimeout(() => cleanupAndExit(false), 2580));
}

runSplash();
