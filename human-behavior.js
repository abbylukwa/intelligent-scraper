'use strict';
/* ══════════════════════════════════════════════════════════════
 *  human-behavior.js — MINIMAL STUB (v4.9.0)
 *
 *  anti-detection.js was ported from whatsapp-qr-app, where this
 *  module powers the full human-simulation stack (typing, mouse
 *  curves, session warming for social-media posting). The scraper
 *  only renders pages to HTML — it never posts, types or clicks —
 *  so only the three primitives anti-detection.js imports live
 *  here. Keeping this a stub avoids shipping the whole behaviour
 *  engine (and its uuid dependency) to a service that cannot use
 *  it. warmSession() therefore degrades to "skip warming" — the
 *  stealth-fetch ladder never calls it.
 * ══════════════════════════════════════════════════════════════ */

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function humanDelay(minMs = 2000, maxMs = 6000) {
  const base = minMs + Math.random() * (maxMs - minMs);
  const jitter = base * (Math.random() * 0.2 - 0.1);
  const delay = Math.max(minMs, base + jitter);
  await sleep(delay);
  return delay;
}

/* No social browsing on the scraper — return immediately so any
 * caller (only warmSession today) proceeds without page spins. */
async function browseRandomly(_page, _opts = {}) {
  return 0;
}

module.exports = { sleep, humanDelay, browseRandomly, randomDelay: humanDelay };
