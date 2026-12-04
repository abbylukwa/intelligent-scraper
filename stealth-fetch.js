/* ═══════════════════════════════════════════════════════════════════
 *  v4.9.0 STEALTH FETCH — JS-challenge bypass for protected sites
 *
 *  Ported from whatsapp-qr-app core/stealth-fetch.js: the stealth
 *  Chrome stack moved OFF the bot (its free-tier disk breach was
 *  caused by shipping @sparticuz/chromium + puppeteer) and onto THIS
 *  service, which owns the media/search workload anyway. Plain
 *  axios/cycletls can NEVER pass yona-yethuu's "One moment, please…"
 *  fingerprint challenge — this renders the page in a real headless
 *  Chrome and hands back the HTML the way a phone would see it.
 *
 *  · ONE shared browser, lazily launched, reused across fetches
 *  · challenge detection → wait for the auto-reload (5s timer) → verify
 *  · RAM interlock refuses to START Chrome near the 512MB ceiling —
 *    the hardened ladder falls back to cycletls/FlareSolverr instead
 *  · exposed at POST /stealth-fetch (same contract the bot used to
 *    serve: {url} → {ok, bytes, html}, x-bb-token ↔ STEALTH_TOKEN)
 * ═══════════════════════════════════════════════════════════════════ */
'use strict';

const ant = require('./anti-detection');
const utils = require('./utils');            /* v4.10.2 rssFullMb — cgroup truth (utils lazily requires THIS module, no top-level cycle) */

let _browser = null;
let _launching = null;
let _lastUse = 0;
const BROWSER_IDLE_MS = 2 * 60 * 1000;      /* close after 2 idle minutes (free-tier RAM) */

/* ═══ v4.10.2 PAGE GATE — Chromium pages were the OOM ═══
 * Every JS-walled slot in a 78-slot MYLINKS harvest used to open its own
 * page the moment the browser was resident (the RAM interlock only guarded
 * the LAUNCH) — 12-slot search concurrency × 50-100MB a page blew straight
 * past Render's 512MB cgroup and the box died mid-harvest (Render's
 * "error 134" emails, again and again). ONE gate for the whole service:
 * at most STEALTH_PAGES (default 2) live pages, everyone else queues,
 * and every caller re-checks cgroup RAM (incl. Chrome's own bytes) right
 * before it starts. A finished page frees its slot for the next caller. */
const _pLimit = require('p-limit');          /* v4 ships an ESM build — CJS gets { default } */
const pLimit = _pLimit.default || _pLimit;
/* v4.10.4: ONE page at a time by default — live proof 2026-12-04: two
 * JS-walled slots rendering back-to-back (xvideos + eporner search pins)
 * reset the box even WITH the page gate at 2 (2 × 50-100MB Chrome pages
 * beside node crossed the soft line). 1 page = slower JS-walled slots,
 * stable box. Set STEALTH_PAGES=2 explicitly if you want the old speed. */
const PAGE_LIMIT = Math.max(1, parseInt(process.env.STEALTH_PAGES || '1', 10));
const pageGate = pLimit(PAGE_LIMIT);

/* v92.9.30 RAM INTERLOCK — Chrome costs 150-300MB; spawning it while the
 * service already sits near Render's 512MB ceiling is exactly how the
 * OOM kill happened. Under pressure this refuses to START a browser and
 * the scraper falls back to its own HTTP ladder (cycletls/FlareSolverr).
 * A browser that is ALREADY resident may still be used — its memory is
 * spent either way, and killing it mid-task breaks sends. */
function ramSoftMb(){
  const limit = parseInt(process.env.RENDER_MEMORY_LIMIT_MB || '512', 10);
  return Math.round(limit * 0.78);            /* ~400MB — same soft line as the watchdog */
}
/* v4.10.4: STARTING a page needs headroom BELOW the soft line — the live
 * proof showed a single render begun near the line still reset the box
 * (Chrome's own allocation lags its spawn). New pages refuse at ~65%
 * (≈330MB); an already-resident browser may finish its current work. */
function ramPageStartMb(){
  const limit = parseInt(process.env.RENDER_MEMORY_LIMIT_MB || '512', 10);
  return Math.round(limit * 0.65);
}

/* v4.10.2: cgroup-aware soft-line check — node RSS alone hid Chrome. */
function overSoftLine(){
  return utils.rssFullMb() >= ramSoftMb();
}

async function getBrowser(){
  if (!_browser){
    /* v4.10.4: a LAUNCH needs headroom — refuse at 65% (≈330MB), not at
     * the soft line: Chrome's own allocation lags its spawn and one render
     * begun near the line still reset the box. Resident-browser reuse
     * (below) keeps the soft line. */
    const rssMb = utils.rssFullMb();          /* v4.10.2: cgroup bytes incl. any running Chrome */
    const startLine = ramPageStartMb();
    if (rssMb >= startLine) throw new Error('RAM pressure (' + rssMb + 'MB >= start ' + startLine + 'MB) — stealth browser refused, callers fall back to plain HTTP');
  }
  if (_browser){
    try { if (_browser.connected !== false && _browser.process && !_browser.process.killed) { _lastUse = Date.now(); return _browser; } }
    catch (e) { /* fall through to relaunch */ }
    try { await _browser.close(); } catch (e) {}
    _browser = null;
  }
  if (_launching) return _launching;
  _launching = (async () => {
    /* v92.9: launchStealthBrowser returns { browser, agent } */
    const launched = await ant.launchStealthBrowser({ headless: true });
    const b = launched && launched.browser ? launched.browser : launched;
    _browser = b;
    _lastUse = Date.now();
    /* idle closer — never hold Render memory for nothing */
    const t = setInterval(() => {
      if (!b.connected || Date.now() - _lastUse > BROWSER_IDLE_MS){
        clearInterval(t);
        b.close().catch(() => {});
        if (_browser === b) _browser = null;
      }
    }, 60 * 1000);
    if (t.unref) t.unref();
    return b;
  })();
  try { return await _launching; } finally { _launching = null; }
}

function looksChallenged(html){
  return !!html && /One moment, please|window\.location\.reload\(\)|challenge-platform|cf-browser-verification/i.test(html.slice(0, 20000));
}

const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));
/* challenge pages reload themselves mid-read — frames detach, reads throw.
 * retry the read instead of dying (v92.9). */
async function safeContent(page){
  let lastErr;
  for (let i = 0; i < 5; i++){
    try { return await page.content(); } catch (e) { lastErr = e; await sleepMs(900); }
  }
  throw (lastErr || new Error('page unreadable'));
}

/* v92.9.3: INTERACTIVE TURNSTILE — playmogo (yona-yethuu's stream host)
 * serves the click-me checkbox class, not the auto-reload class. Real
 * Chrome passes these when something clicks the checkbox inside the
 * challenges.cloudflare.com iframe. Best-effort: hover, wait, click
 * center of the widget; failures are silently ignored (the reload
 * loop keeps trying). */
async function tryClickTurnstile(page){
  try {
    const frames = page.frames();
    for (const f of frames){
      if (!/challenges\.cloudflare\.com/i.test(f.url() || '')) continue;
      const target = await f.$('input[type="checkbox"], label.ctp-checkbox-label, .ctp-checkbox-label, #challenge-stage');
      if (!target) continue;
      const box = await target.boundingBox();
      if (!box || !box.width) continue;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
      await sleepMs(400 + Math.random() * 500);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      return true;
    }
    /* no dedicated frame — sometimes the widget lives in the page itself */
    const inline = await page.$('input[type="checkbox"][name="cf-turnstile-response"], .cf-turnstile');
    if (inline){
      const box = await inline.boundingBox();
      if (box && box.width){
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        return true;
      }
    }
  } catch (e) { /* challenge frames detach mid-click — the loop retries */ }
  return false;
}

/* Render a URL in the stealth browser, solving "wait-and-reload" JS
 * challenges on the way. Returns final HTML (throws on hard failure).
 * v4.10.2: runs under the service-wide PAGE GATE (max 2 concurrent pages)
 * and re-checks cgroup RAM before opening a page — a refusal here is
 * caught by the caller's ladder, which falls back to plain HTTP. */
async function stealthFetchHtml(url, opts = {}){
  const timeoutMs = opts.timeoutMs || 60000;
  if (overSoftLine()) throw new Error('RAM pressure (' + utils.rssFullMb() + 'MB >= soft ' + ramSoftMb() + 'MB) — stealth page refused, caller falls back to plain HTTP');
  return pageGate(async () => {
  const b = await getBrowser();
  _lastUse = Date.now();
  const page = await b.newPage();
  try {
    if (opts.blockHeavy !== false){
      /* media bytes are wasted weight when we only want HTML */
      await page.setRequestInterception(true);
      page.on('request', req => {
        const t = (req.resourceType() || '').toLowerCase();
        if (t === 'media' || t === 'font') req.abort().catch(() => {});
        else req.continue().catch(() => {});
      });
    }
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    /* v92.9.5 SPA SETTLE — app-shell sites (redgifs, beeg, sexgifs…)
     * render their results via XHR AFTER domcontentloaded, so the old
     * immediate snapshot shipped an empty framework shell and the
     * scraper read "0 media". Let the network go quiet (up to 12s) plus
     * a short settle before the first read — challenge pages just fall
     * through to the reload loop below. */
    try { await page.waitForNetworkIdle({ idleTime: 800, timeout: 12000 }); } catch (e) { /* keep what loaded */ }
    await sleepMs(1200);
    /* The challenge reloads itself after ~5s (frame detaches mid-read —
     * reading is unreliable). Re-NAVIGATE instead: the browser now holds
     * the challenge cookie from round 1, so a fresh goto passes it.
     * Interactive Turnstile pages don't reload on their own — click the
     * checkbox before re-navigating (v92.9.3). */
    let html = '';
    for (let round = 0; round < 5; round++){
      try { html = await page.content(); } catch (e) { html = ''; }
      if (html && !looksChallenged(html)) return html;
      await tryClickTurnstile(page);
      await sleepMs(7000);
      try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }); }
      catch (e) { /* navigation raced the challenge reload — keep looping */ }
    }
    if (html && !looksChallenged(html)) return html;
    throw new Error('challenge not solved');
  } finally {
    try { await page.close(); } catch (e) {}
  }
  });                                          /* ← pageGate */
}

function shutdownBrowser(){
  if (_browser){ const b = _browser; _browser = null; b.close().catch(() => {}); }
}

module.exports = { stealthFetchHtml, getBrowser, shutdownBrowser, looksChallenged };
