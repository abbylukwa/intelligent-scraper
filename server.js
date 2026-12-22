'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');
const PKG_VERSION = require('./package.json').version;   /* v4.8.5: /status told the world 4.7.7 forever — dynamic now */
void PKG_VERSION;

const album = require('./album');
const temp = require('./temp');
const media = require('./media');

const app = express();
const PORT = process.env.PORT || 10000;

// ═══════════════════════════════════════════════════════════════
// v3.0 MYLINKS-ONLY — ZERO BUILT-IN SOURCES
// Every endpoint is driven EXCLUSIVELY by the slots the owner
// configures. There are NO hardcoded websites, NO fallback
// engines and NO emergency chains anywhere in this codebase.
//   1. my_links.json (HOT-RELOADED — edit the file, the very next
//      search uses it. NO restart needed.)
//   2. MYLINKS env var — "url1, url2" (set on this service OR on
//      the bot — the bot forwards its own MYLINKS with every search)
//   3. per-request: POST /search {"myLinks": ["https://..."]}
// Slot types: 'image' | 'gif' | 'video' | 'music'.
// Empty config = honest "no sources configured" answers.
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
const axios = require('axios');
const utils = require('./utils');
/* v4.10.3: image results now go through the SAME weighted relevance
 * engine music/video already use (relevance.rankResults) — ordering
 * only, nothing dropped. */
const relevance = require('./relevance');
/* v4.8.0: bounded concurrency + global search budget. The old engine
 * Promise.alls ALL slots at once — 70+ simultaneous page fetches
 * spiked RAM past Render's free-tier limit and the response waited
 * for the SLOWEST slot (~120s), so every 45s bot client timed out
 * and the user saw "no pics". Slots now run 12-at-a-time and the
 * whole search returns whatever arrived within the budget. */
const _pLimit = require('p-limit');              /* v4 ships an ESM build — CJS gets { default } */
const pLimit = _pLimit.default || _pLimit;
const SEARCH_CONCURRENCY = Math.max(4, parseInt(process.env.SEARCH_CONCURRENCY || '12', 10));
const SEARCH_BUDGET_MS   = Math.max(10000, parseInt(process.env.SEARCH_BUDGET_MS || '40000', 10));
const MY_LINKS_FILE = path.join(__dirname, 'my_links.json');

/* ═══════════════════════════════════════════════════════════════
 * v4.11 ONE-BY-ONE DOWNLOADS + DISK GUARD — the boss's rules:
 *   "all downloads and all callings are done one by one"
 *     → every BYTE download (deliver-media, verify-links bytes,
 *       album pages) passes through downloadGate — ONE download in
 *       flight at a time. SCRAPE_CONCURRENCY env can widen it.
 *   "before downloading take note of file size available space so
 *     that you know what to do and what to not do"
 *     → diskGuardOrSweep() checks free disk before every byte
 *       download (FREE_DISK_MIN_MB, default 300MB); below it the
 *       temp store is swept first, still below → the download is
 *       REFUSED (507) instead of filling the disk.
 *   "once a download is done everything needs to be cleared — take
 *     note of cache storage everything"
 *     → deliver-media and verify-links call temp.cleanup() right
 *       after every download, so no bytes linger in cache.
 * ═══════════════════════════════════════════════════════════════ */
const downloadGate = pLimit(Math.max(1, parseInt(process.env.SCRAPE_CONCURRENCY || '1', 10)));
const FREE_DISK_MIN_MB = Math.max(50, parseInt(process.env.FREE_DISK_MIN_MB || '300', 10));
function diskFreeMB(dir){
    try { const s = fs.statfsSync(dir || temp.TEMP_DIR); return (s.bavail * s.bsize) / (1024 * 1024); }
    catch (e) { return null; }   /* statfs unsupported → allow (no way to know) */
}
async function diskGuardOrSweep(){
    let free = diskFreeMB();
    if (free === null || free >= FREE_DISK_MIN_MB) return { ok: true, freeMB: free };
    try {
        const c = temp.cleanup();
        console.log('[disk] low (' + Math.round(free) + 'MB) — swept ' + ((c && c.deletedCount) || 0) +
            ' temp item(s), freed ' + ((c && c.freedSpaceMB) || 0) + 'MB');
    } catch (e) {}
    free = diskFreeMB();
    if (free === null || free >= FREE_DISK_MIN_MB) return { ok: true, freeMB: free, swept: true };
    return { ok: false, freeMB: free, error: 'disk low: ' + Math.round(free) + 'MB free < ' + FREE_DISK_MIN_MB + 'MB minimum — download refused' };
}

/* v4.12: FILE SIZE PER SEARCH — the boss: "give me a report on 12 different
 * queries per site with the file size it returned per search." For each
 * query's FIRST result we ask the origin for the real byte size:
 *   1. HEAD — Content-Length (fast, no bytes moved)
 *   2. ranged GET (bytes=0-1023) reading Content-Range total — for CDNs
 *      that hide the length on HEAD
 *   3. if neither speaks: bytes=0 + via:'unknown' (honest, not guessed) */
const TEST_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
async function firstResultBytes(url, referer){
    if (!url || !/^https?:\/\//i.test(String(url))) return { bytes: 0, via: 'no-url' };
    try {
        const h = await axios.head(String(url), { timeout: 8000, maxContentLength: 65536, validateStatus: () => true,
            headers: { 'User-Agent': TEST_UA, Referer: referer || undefined } });
        const cl = parseInt(h.headers['content-length'] || '0', 10);
        if (h.status < 400 && cl > 0) return { bytes: cl, ctype: (h.headers['content-type'] || '').split(';')[0], via: 'head' };
    } catch (e) { /* fall through to ranged GET */ }
    try {
        const r = await axios.get(String(url), { timeout: 10000, responseType: 'arraybuffer',
            maxContentLength: 131072, validateStatus: () => true,
            headers: { 'User-Agent': TEST_UA, Referer: referer || undefined, Range: 'bytes=0-1023' } });
        const cr = r.headers['content-range'];
        if (r.status < 400 && cr){
            const total = parseInt(String(cr).split('/')[1] || '0', 10);
            if (total > 0) return { bytes: total, ctype: (r.headers['content-type'] || '').split(';')[0], via: 'range' };
        }
        if (r.status >= 200 && r.status < 300 && r.data && r.data.byteLength){
            return { bytes: r.data.byteLength, ctype: (r.headers['content-type'] || '').split(';')[0],
                     via: 'partial', note: 'range unsupported — first KB only' };
        }
    } catch (e) { /* unknown */ }
    return { bytes: 0, via: 'unknown' };
}

/* ═══ v4.10.1 MEMGUARD — the exit-134 answer ═══
 * Render emailed "error 134" = V8 SIGABRT "Allocation failed — JavaScript
 * heap out of memory". The box had NO heap flag and NO watchdog: the
 * verify-links job (78 slots × 5 queries, byte-gate downloads riding
 * next to the Chromium stack) could grow the heap until V8 aborted the
 * whole process mid-job — the 23:04:15 "scraper probe unavailable (502)"
 * was this service dying while the job ran. Now the process watches ITSELF
 * and dies CLEANLY (exit 75, Render restarts ~60s) BEFORE V8 can abort:
 *   heap ≥ HEAP_RECYCLE_MB (250MB = 78% of the 320 flag) for 2 ticks
 *   RSS  ≥ RSS_RECYCLE_MB  (465MB = 91% of the 512 box)   for 3 ticks
 * plus a soft tier: heap ≥ 200MB forces global.gc() while the flag allows it.
 * Never inside the first 60s of a boot (let the box settle). */
const HEAP_RECYCLE_MB = Math.max(200, parseInt(process.env.HEAP_RECYCLE_MB || '250', 10));
const HEAP_SOFT_MB    = Math.max(150, HEAP_RECYCLE_MB - 50);
const RSS_RECYCLE_MB  = Math.max(400, parseInt(process.env.RSS_RECYCLE_MB  || '465', 10));
const MEM_BOOT_GRACE_MS = Math.max(1000, parseInt(process.env.MEM_BOOT_GRACE_MS || '60000', 10));   /* env-tunable so smoke tests can run the guard fast */
const MEM_TICK_MS       = Math.max(2000, parseInt(process.env.MEM_TICK_MS       || '5000', 10));
let  memStrikes = { heap: 0, rss: 0 }, memDying = false;
function memGuardTick(){
    if (memDying) return;
    if (process.uptime() * 1000 < MEM_BOOT_GRACE_MS) return;   /* let boot settle */
    const mu = process.memoryUsage();
    const heapMB = Math.round(mu.heapUsed / 1048576);
    /* v4.10.2: RSS now reads the CGROUP counter — node's own rss hid the
     * stealth Chrome child (150-400MB in the same 512MB budget), which is
     * exactly how the box died while memGuard kept reporting 120MB. */
    const rssMB  = utils.rssFullMb();
    if (heapMB >= HEAP_RECYCLE_MB){
        memStrikes.heap++;
        console.error(`[memguard] heap ${heapMB}MB ≥ ${HEAP_RECYCLE_MB}MB (${memStrikes.heap}/2 strikes)`);
        /* fast-panic: 40MB above the strike line is ~40MB below V8's abort line —
         * a spike that fast would outrun the 2-tick wait, so die NOW (first tick). */
        if (memStrikes.heap >= 2 || heapMB >= HEAP_RECYCLE_MB + 40) return gracefulMemExit(`heap ${heapMB}MB held ≥ ${HEAP_RECYCLE_MB}MB`);
    } else { memStrikes.heap = 0; }
    if (rssMB >= RSS_RECYCLE_MB){
        memStrikes.rss++;
        console.error(`[memguard] cgroup rss ${rssMB}MB ≥ ${RSS_RECYCLE_MB}MB (${memStrikes.rss}/3 strikes)`);
        if (memStrikes.rss >= 3) return gracefulMemExit(`cgroup rss ${rssMB}MB held ≥ ${RSS_RECYCLE_MB}MB`);
    } else if (rssMB < RSS_RECYCLE_MB - 20){ memStrikes.rss = 0; }
    if (heapMB >= HEAP_SOFT_MB && typeof global.gc === 'function'){
        try { global.gc(); console.log(`[memguard] heap ${heapMB}MB ≥ ${HEAP_SOFT_MB}MB — gc() forced`); } catch (_e) {}
    }
}
function gracefulMemExit(why){
    if (memDying) return;
    memDying = true;
    console.error(`[memguard] GRACEFUL SELF-RECYCLE — ${why}: exiting CLEANLY (exit 75) so Render restarts a fresh box in ~60s. An OOM abort (exit 134) here would die mid-request instead.`);
    try { fs.writeFileSync(path.join(__dirname, 'data', 'last-recycle.txt'), new Date().toISOString() + ' — ' + why + '\n'); } catch (_e) {}
    setTimeout(function(){ try { process.exit(75); } catch (_e) { process.exit(1); } }, 1200);
}
setInterval(memGuardTick, MEM_TICK_MS);

/* v4.10.1 SELF-KEEPALIVE — free tier spins this box down after 15 idle
 * minutes; every cold start then answered the panel/bot with a 502 and
 * "Unexpected end of JSON input". Ping OUR OWN public /ping every 10 min
 * so the instance never sleeps (same trick the bot runs on itself). */
const SELF_KEEPALIVE_URL = (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '').replace(/\/$/, '');
if (SELF_KEEPALIVE_URL){
    setInterval(async function(){
        try {
            const r = await axios.get(SELF_KEEPALIVE_URL + '/ping', { timeout: 20000, validateStatus: () => true });
            console.log(`[keepalive] self-ping ${SELF_KEEPALIVE_URL}/ping → ${r.status}`);
        } catch (e) { console.warn('[keepalive] self-ping failed: ' + e.message); }
    }, 10 * 60 * 1000);
    console.log('[keepalive] self-keepalive ON → GET ' + SELF_KEEPALIVE_URL + '/ping every 10 min — this box NEVER spins down');
} else {
    console.log('[keepalive] self-keepalive OFF — RENDER_EXTERNAL_URL missing (local run?)');
}

let MY_LINKS = [];
let MY_LINKS_MTIME = -1;
function loadMyLinks(force){
    try {
        const st = fs.existsSync(MY_LINKS_FILE) ? fs.statSync(MY_LINKS_FILE) : null;
        const mtime = st ? st.mtimeMs : 0;
        if (!force && mtime === MY_LINKS_MTIME) return;
        MY_LINKS_MTIME = mtime;
        if (!st){ MY_LINKS = []; return; }
        const raw = JSON.parse(fs.readFileSync(MY_LINKS_FILE, 'utf8'));
        MY_LINKS = Array.isArray(raw.links) ? raw.links.filter(l => l && l.url) : [];
        console.log(`MY LINKS: loaded ${MY_LINKS.length} slot(s) from my_links.json (hot-reload on)`);
    } catch (e) {
        console.error('MY LINKS: could not parse my_links.json —', e.message);
    }
}
loadMyLinks(true);

const MY_LINKS_ENV = String(process.env.MYLINKS || '')
    .split(/[\n,]+/).map(s => s.trim())
    .filter(s => /^https?:\/\//i.test(s))
    .filter((s, i, a) => a.indexOf(s) === i)
    .map((s, i) => ({ slot: 'env-' + (i + 1), name: 'env slot ' + (i + 1), url: s,
                      type: /\.gif(\?|$)/i.test(s) ? 'gif' : 'image', enabled: true, source: 'env' }));
if (MY_LINKS_ENV.length) console.log(`MY LINKS: +${MY_LINKS_ENV.length} slot(s) from MYLINKS env`);

/* per-slot diagnostics — open /my-links to SEE which of your sites
 * really return media and which are JS-walled (0 results) */
const MY_LINK_DIAG = new Map();
function diagRecord(key, count, error){
    MY_LINK_DIAG.set(key, { ts: new Date().toISOString(), count: count || 0, error: error || null });
}

/* v4.6: human name from a URL — request slots used to be listed as
 * "undefined — bot-link-N" garbage in the site picker (135 of them when
 * the bot forwards its whole registry). A hostname tells the owner WHAT
 * the slot actually is. */
function hostnameName(url, fallback){
    try { return new URL(String(url)).hostname.replace(/^www\./, ''); } catch (e) { return fallback; }
}

function getMyLinks(type, extraLinks, extraType){
    loadMyLinks(false);
    const fileSlots = MY_LINKS.map(l => Object.assign({ source: 'file' }, l));
    let slots = fileSlots.concat(MY_LINKS_ENV);
    if (Array.isArray(extraLinks) && extraLinks.length){
        const t = extraType || type;
        const reqSlots = extraLinks.map((l, i) => {
            if (typeof l === 'string')
                return { url: l, type: t, name: hostnameName(l, 'bot-link-' + (i + 1)), source: 'request' };
            return (l && l.url) ? Object.assign({ source: 'request', type: t }, l,
                        { name: l.name || hostnameName(l.url, 'bot-link-' + (i + 1)) }) : null;
        }).filter(Boolean);
        /* v4.6: per-request links still LEAD the search order — but a
         * request slot whose URL is already a file slot is dropped in
         * favour of the file slot (same site, same search, and the real
         * name like "YonaYethuu (SA HD Videos)" survives for the lists). */
        const fileUrls = new Set(fileSlots
            .filter(l => String(l.type || 'image') === t)
            .map(l => String(l.url || '')));
        slots = reqSlots.filter(l => !fileUrls.has(String(l.url || ''))).concat(slots);
    }
    const seenUrls = new Set();
    return slots
        .filter(l => (l.enabled !== false) && String(l.type || 'image') === type)
        .filter(l => { const u = String(l.url || ''); if (seenUrls.has(u)) return false; seenUrls.add(u); return true; });
}

/* v4.10.3 — hosts whose search lives on a PATH: their homepage IGNORES
 * ?s=/&s= params, so a bare-domain slot answered the SAME homepage media
 * for EVERY query (xvideos ?s=blonde ≡ ?s=african ≡ homepage). The boss
 * caught it live: "same website, different real queries — if it returns
 * the same file it needs to be fixed". Bare slots on these hosts now get
 * their NATIVE path search. */
const PATH_SEARCH_HOSTS = {
    'xvideos.com':    q => 'https://www.xvideos.com/search/' + q,
    'xhamster.com':   q => 'https://xhamster.com/search/' + q,
    'xnxx.com':       q => 'https://www.xnxx.com/search/' + q,
    'eporner.com':    q => 'https://www.eporner.com/search/' + q + '/',
    'hdpornpics.xxx': q => 'https://hdpornpics.xxx/search/' + q + '/',
    'pornhub.com':    q => 'https://www.pornhub.com/video/search?search=' + q
};

// Build the real URL to fetch for a custom link + search word.
//   • {query} templates are replaced
//   • v4.10.3 a pinned /search/<slug> page is REWRITTEN with the user's
//     real query — same site + different query must give different
//     results ("SA Pics" still serves south-african when that is what
//     the user asked; but "lingerie" now searches lingerie, it no longer
//     silently re-serves the pinned page). TRUE category pages (/cat/…,
//     /video, /category/…) stay pinned as-is.
//   • v4.10.3 a bare domain on a PATH-SEARCH host gets the site's native
//     /search/<query> (xvideos ignores ?s= → same homepage file every
//     query); other bare domains keep the ?s=<query> append.
function myLinkUrl(link, query) {
    const q = encodeURIComponent(query || '').replace(/%20/g, '+');
    const u = String(link.url || '');
    if (u.includes('{query}')) return u.replace(/\{query\}/g, q);
    try {
        const pu = new URL(u);
        const host = pu.hostname.replace(/^www\./, '').toLowerCase();
        const segs = pu.pathname.split('/').filter(Boolean);
        /* QUERY-INJECT: rewrite the slug after /search/ with the user's
         * real query (slug style matches the owner's own pins: + for
         * spaces). Skipped for an empty query so liveness probes keep
         * probing the pinned page itself. */
        const si = segs.findIndex(s => s.toLowerCase() === 'search');
        if (si !== -1 && si + 1 < segs.length && q){
            const hadTrail = /\/$/.test(pu.pathname);   /* keep the owner's trailing slash — fewer 301 hops */
            segs[si + 1] = q;
            pu.pathname = '/' + segs.join('/') + (hadTrail ? '/' : '');
            pu.search = ''; pu.hash = '';
            return pu.toString();
        }
        /* bare tube domains: ?s= is ignored → native path search */
        if (!segs.length && PATH_SEARCH_HOSTS[host] && q) return PATH_SEARCH_HOSTS[host](q);
        /* pinned category page: keep it as-is (search word already in path) */
        if (segs.length >= 1 && !/[?&]s=$/.test(u)) return u;
    } catch (e) {}
    return u + (u.includes('?') ? '&' : '?') + 's=' + q;
}

const NO_SOURCES_HINT = 'No sources configured. Add your links: my_links.json (hot-reloaded, no restart) / MYLINKS env var ("url1, url2") / per-request myLinks parameter. Slot types: image, gif, video, music.';

/* v3.1: video slots must follow FILE order (owner pins the priority —
 * YonaYethuu first) even when the bot forwards the same URLs as env /
 * per-request slots (those would otherwise lead and break the order).
 * Slots that exist in the file sort by their file position; request-
 * only slots append after them in arrival order. */
function sortSlotsByFileOrder(slots, type){
    loadMyLinks(false);
    const fileOrder = new Map();
    MY_LINKS.forEach((l, i) => { if (String(l.type || 'image') === type) fileOrder.set(String(l.url), i); });
    return slots
        .map((s, i) => ({ s, rank: fileOrder.has(String(s.url)) ? fileOrder.get(String(s.url)) : 1000 + i }))
        .sort((a, b) => a.rank - b.rank)
        .map(x => x.s);
}

/* v3.1: pick one video slot by name piece, slot number or url piece.
 * "yona" / "pornpics" work as substrings; a PURE-NUMBER pick ("2")
 * matches the file slot number OR the /video-sites list position —
 * never a URL substring (IPs/ports would false-match). Returns
 * { slots, available } — available = the enabled choices for errors. */
/* v4.6: word similarity — typos still find the site
 * ("yonalethu" ≈ "yonayethuu", 0.8 similarity → matches). */
function levenshtein(a, b){
    const m = a.length, n = b.length;
    let prev = new Array(n + 1).fill(0).map((_, i) => i);
    for (let i = 1; i <= m; i++){
        const cur = [i];
        for (let j = 1; j <= n; j++){
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[n];
}
function similarity(a, b){
    if (!a || !b) return 0;
    if (a === b) return 1;
    return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

function filterVideoSlots(slots, site){
    /* v4.6: the user-facing list is DEDUPED by URL (the bot forwards its
     * whole registry, so raw slots had 100+ near-duplicates), named after
     * the hostname when unnamed, and numbered by LIST POSITION — the
     * same numbers /video-sites shows, so site:<n> always picks what the
     * user actually saw. */
    const seen = new Set(); const available = [];
    for (const s of slots){
        const key = String(s.url || '');
        if (seen.has(key)) continue;
        seen.add(key);
        available.push({ pick: available.length + 1, slot: s.slot, name: s.name || s.url, url: s.url });
    }
    if (!site) return { slots, available };
    const pick = String(site).trim().toLowerCase();
    if (!pick) return { slots, available };
    if (/^\d+$/.test(pick)) {
        const num = parseInt(pick, 10);
        const byPick = available[num - 1];
        return { slots: slots.filter(s => Number(s.slot) === num || (byPick && String(s.url) === String(byPick.url))), available };
    }
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const p = norm(pick);
    if (!p) return { slots: [], available };
    const matched = slots.filter(s =>
        norm(s.name).includes(p) || String(s.url || '').toLowerCase().includes(pick));
    if (matched.length) return { slots: matched, available };
    /* v4.6 FUZZY FALLBACK: no exact hit → score the pick against every
     * site name and hostname; best ≥ 0.6 wins ("yonalethu" → YonaYethuu).
     * The TLD is stripped first — "yona-yethuu.co.za" must score like
     * "yonayethuu", not drown in "coza" noise. */
    let best = null, bestScore = 0;
    for (const a of available){
        const host = hostnameName(a.url, '').replace(/\.[a-z]{2,7}(\.[a-z]{2,7})?$/i, '');
        for (const cand of [a.name, host]){
            const sim = similarity(p, norm(cand));
            if (sim > bestScore){ bestScore = sim; best = a; }
        }
    }
    if (best && bestScore >= 0.6)
        return { slots: slots.filter(s => String(s.url) === String(best.url)), available,
                 fuzzy: { picked: best.name, score: Math.round(bestScore * 100) / 100 } };
    return { slots: [], available };
}

// Try every enabled custom link of `type`; returns an array of direct
// media URLs found. A dead link NEVER breaks a search — each slot
// fails independently, is skipped and logged.
async function tryMyLinks(query, type, extraLinks, opts = {}) {
    let slots = (opts && opts.slots) || getMyLinks(type, extraLinks);
    /* v4.7.7: generic per-slot targeting (site:<number|name>) — the bot
     * can pin a search to ONE slot for any media kind, and /test-site
     * reports per-slot truth for images/gifs/music too. */
    if (opts && opts.site != null && opts.site !== 'auto'){
        const pick = String(opts.site).trim();
        if (/^\d+$/.test(pick)) slots = slots.filter(s => String(s.slot) === pick);
        else {
            const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const p = norm(pick);
            const hit = slots.filter(s => norm(s.name).includes(p) || String(s.url).toLowerCase().includes(pick.toLowerCase()));
            if (hit.length) slots = hit;
        }
    }
    if (!slots.length) return [];
    /* v4.8.2: FILE order leads for every kind — the owner pins priority
     * (PornPics first for pics, quality by default). Bot-forwarded
     * request slots (registry/env) land AFTER file slots, so a site
     * like YonaYethuu only serves when the user actually picks it. */
    slots = sortSlotsByFileOrder(slots, type);
    const found = [];
    const limit = pLimit(SEARCH_CONCURRENCY);
    await Promise.race([
        Promise.all(slots.map((link) => limit(async () => {
        try {
            const url = myLinkUrl(link, query);
            /* JSON SLOTS: a slot pointing at a .json API endpoint is
             * PARSED as JSON — regex-on-HTML finds nothing because JSON
             * has no <img> tags. Standard search.json result shape. */
            if (/\.json(\?|#|$)/i.test(url)) {
                const r = await axios.get(url, {
                    headers: { 'User-Agent': 'mozilla/5.0 breadbot-scraper/3.0', 'Accept': 'application/json' },
                    timeout: 15000 });
                const children = r.data?.data?.children || [];
                const urls = [];
                for (const c of children){
                    const d = c.data || {};
                    const u = d.url_overridden_by_dest || '';
                    if (/\.(jpe?g|png|gif|webp)(\?|$)/i.test(u)) urls.push(u);
                    const pv = d.preview?.images?.[0]?.source?.url || '';
                    if (pv) urls.push(pv.replace(/&amp;/g, '&'));
                }
                const clean = [...new Set(urls)].filter(u => !utils.isJunkImageUrl(u)).slice(0, 30);
                diagRecord(String(link.url), clean.length, clean.length ? null : '0 media in JSON');
                if (clean.length) console.log(`MY LINKS (json): "${link.name || link.url}" → ${clean.length} ${type}(s)`);
                found.push(...clean);
                return;
            }
            /* v4.7.7: extraction as a closure — the SAME logic runs on
             * the static HTML and again after a render-through. */
            const extractFrom = (html) => {
                let urls = [];
                if (type === 'gif') {
                    /* v3.1: gif slots also extract .mp4/.webm loops — blog
                     * "gif" posts embed mp4 players, not .gif files. The bot
                     * sends both as video, so nothing breaks downstream.
                     * v4.10: the JUNK GATE now covers loops too — the raw
                     * regex used to ship ad banners and icon clips straight
                     * through; and at deliver time the byte gate re-checks
                     * everything anyway (belt + braces). */
                    const matches = String(html).match(/https?:\/\/[^"'\s<>\\]+\.(?:gif|mp4|webm)(?:\?[^\s"'<>\\]*)?/gi) || [];
                    urls = matches.filter(u => !/replace-me|example\.com/i.test(u));
                    urls = urls.filter(u => !utils.isJunkImageUrl(u));
                    /* dedupe + rank on-topic slugs first (generic, no site logic) */
                    urls = utils.relevantGifs(urls, query);
                } else if (type === 'video' || type === 'music') {
                    /* list-only mode (used by /search-video & /search-music):
                     * direct media links straight off the page, no download */
                    const re = type === 'video'
                        ? /https?:\/\/[^\s"'<>\\]+\.(?:mp4|webm)[^\s"'<>\\]*/gi
                        : /https?:\/\/[^\s"'<>\\]+\.(?:mp3|m4a|ogg|wav|aac)(?:\?[^\s"'<>\\]*)?/gi;
                    urls = [...new Set((String(html).match(re) || []).map(u => u.replace(/&amp;/g, '&')))];
                } else {
                    urls = utils.extractImageUrls(String(html), url);
                    /* DAPI XML SLOTS: gelbooru-family dapi endpoints answer
                     * static XML with full-res originals in file_url="…" —
                     * no <img> tags, cheerio finds nothing. */
                    if (!urls.length) urls = utils.extractDapiFileUrls(String(html));
                }
                return urls;
            };
            /* v4.7.4: the 15s race cut the hardened ladder off mid-run
             * (challenge rounds need more) — 60s with the same guard. */
            const html = await Promise.race([
                utils.fetchPage(url),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 120000))
            ]);
            let urls = extractFrom(html);
            /* v4.7.7 APP-SHELL RENDER-THROUGH — JS-walled sites (beeg,
             * RedGIFs, SexGifs…) answer 200 with a framework shell that
             * passes every blocked check — static extraction reads "0
             * media". When the page looks like an SPA shell, re-render
             * the SAME url through the stealth browser (JS executes)
             * and extract once more. */
            if (!urls.length && utils.looksLikeAppShell(html)){
                try {
                    const html2 = await Promise.race([
                        utils.stealthFetchHTML(url),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('render timeout')), 240000))
                    ]);
                    urls = extractFrom(html2);
                    if (urls.length) console.log(`MY LINKS: "${link.name || link.url}" → RENDERED through stealth browser → ${urls.length} ${type}(s)`);
                } catch (e2) {
                    console.log(`MY LINKS: "${link.name || link.url}" render-through failed: ${e2.message}`);
                }
            }
            urls = [...new Set(urls)].slice(0, 30);
            diagRecord(String(link.url), urls.length, urls.length ? null : '0 media in static HTML (JS-walled?)');
            if (urls.length) console.log(`MY LINKS: "${link.name || link.url}" → ${urls.length} ${type}(s)`);
            else console.log(`MY LINKS: "${link.name || link.url}" → no ${type}s found (page may need JS)`);
            found.push(...urls);
        } catch (e) {
            diagRecord(String(link.url), 0, e.message);
            console.log(`MY LINKS: "${link.name || link.url}" skipped (${e.message}) — check /my-links diagnostics`);
        }
        }))),
        new Promise((resolve) => setTimeout(resolve, SEARCH_BUDGET_MS))
            .then(() => console.log(`MY LINKS: ${SEARCH_BUDGET_MS}ms budget reached — returning ${found.length} result(s); slow slots keep loading for the next request`))
    ]);
    return found;
}

// FIX: trust proxy so req.protocol is https behind Render's proxy
// (media URLs returned to the bot must be absolute https links)
app.set('trust proxy', true);

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static files
app.use('/temp', express.static(temp.TEMP_DIR));

// Health check endpoints
app.get('/status', (req, res) => {
    loadMyLinks(false);   /* keep the counts fresh (mtime hot-reload) */
    const stats = temp.getStats();
    res.json({
        status: 'ok',
        service: 'intelligent-scraper',
        version: PKG_VERSION,
        uptime: process.uptime(),
        tempFiles: stats.fileCount,
        tempSizeMB: Number(stats.totalSizeMB) || 0,
        maxDownloadMB: media.MAX_MB,
        builtInSources: 0,
        mem: {
            nodeRssMB: Math.round(process.memoryUsage().rss / 1048576),
            cgroupMB: utils.rssFullMb(),
            softLineMB: Math.round(parseInt(process.env.RENDER_MEMORY_LIMIT_MB || '512', 10) * 0.78),
            stealthPages: Math.max(1, parseInt(process.env.STEALTH_PAGES || '1', 10))
        },
        endpoints: [
            '/search',
            '/search-video',
            '/search-music',
            '/search-lyrics',
            '/album',
            '/gif',
            '/music',
            '/video',
            '/video-ranked',
            '/video-resolve',
            '/video-sites',
            '/download',
            '/cleanup',
            '/my-links'
        ],
        myLinks: {
            loaded: MY_LINKS.length,
            enabled: MY_LINKS.filter(l => l.enabled !== false).length,
            envSlots: MY_LINKS_ENV.length,
            hotReload: true,
            triedFirst: true,
            types: ['image', 'gif', 'video', 'music']
        }
    });
});

// MY LINKS status — live diagnostics for every slot you added
app.get('/my-links', (req, res) => {
    loadMyLinks(false);
    const diag = (url) => MY_LINK_DIAG.get(String(url)) || null;
    res.json({
        success: true,
        version: PKG_VERSION,
        howTo: 'MYLINKS-ONLY (zero built-in sites). THREE ways: (1) edit my_links.json — HOT-reloaded, next search uses it, no restart; (2) set MYLINKS env var "url1, url2" on this service OR on the bot (the bot forwards its own MYLINKS with every search); (3) POST /search {"myLinks":["https://..."]}. Types: image, gif, video, music. {query} template optional, enabled:false switches a slot off. A dead slot never breaks a search.',
        loaded: MY_LINKS.length,
        enabled: MY_LINKS.filter(l => l.enabled !== false).length,
        envSlots: MY_LINKS_ENV.map(l => l.url),
        links: MY_LINKS.map(l => Object.assign({}, l, { lastResult: diag(l.url) })),
        envLinkDiag: MY_LINKS_ENV.map(l => Object.assign({}, l, { lastResult: diag(l.url) }))
    });
});

// ─── GET / and /ping — cron-job.org keep-alive targets ────────
// v4.3.1: cron-job.org pings the ROOT url. There was no / route, so
// every ping got a 404 → "HTTP error" → the keep-alive job got
// DISABLED and Render went to sleep. Root and /ping now answer a tiny
// JSON (also fine for HEAD requests — no big output ever).
app.get('/', (req, res) => {
    res.json({ ok: true, service: 'intelligent-scraper', version: PKG_VERSION, hint: 'POST /search /video /video-ranked /video-resolve /music /download · GET /my-links /video-sites /health' });
});
app.get('/ping', (req, res) => {
    res.json({ ok: true, ts: Date.now() });
});

app.get('/health', (req, res) => {
    res.json({
        ok: true,
        timestamp: new Date().toISOString(),
        service: 'intelligent-scraper'
    });
});

// ─── v82: Toggle site enable/disable ───
app.post('/toggle-site', (req, res) => {
    try {
        const { slot, enabled } = req.body || {};
        if (slot == null) return res.status(400).json({ ok: false, error: 'Missing slot' });
        loadMyLinks(true);
        const link = MY_LINKS.find(l => l.slot === parseInt(slot));
        if (!link) return res.status(404).json({ ok: false, error: 'Slot not found' });
        link.enabled = !!enabled;
        // Write back to my_links.json
        const raw = JSON.parse(fs.readFileSync(MY_LINKS_FILE, 'utf8'));
        const target = (raw.links || []).find(l => l.slot === parseInt(slot));
        if (target) target.enabled = !!enabled;
        fs.writeFileSync(MY_LINKS_FILE, JSON.stringify(raw, null, 2));
        console.log(`TOGGLE: slot #${slot} → ${enabled ? 'ON' : 'OFF'}`);
        res.json({ ok: true, slot: parseInt(slot), enabled: !!enabled });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ─── v82: Per-site test ───
app.post('/test-site', async (req, res) => {
    try {
        const { slot, query = 'test' } = req.body || {};
        if (slot == null) return res.status(400).json({ ok: false, error: 'Missing slot' });
        loadMyLinks(true);
        const link = MY_LINKS.find(l => l.slot === parseInt(slot));
        if (!link) return res.status(404).json({ ok: false, error: 'Slot not found' });
        const t0 = Date.now();
        // Try a quick search on this site
        const kind = link.type || 'image';
        const endpoint = kind === 'video' ? '/video' : kind === 'gif' ? '/gif' : kind === 'music' ? '/music' : '/search';
        /* v4.7.7e: /gif is a GET route (?q=&site=) — the old POST made
         * every gif slot test report 404. */
        const result = kind === 'gif'
            ? await axios.get(`http://localhost:${PORT}${endpoint}?q=${encodeURIComponent(query)}&site=${slot}`, { timeout: 300000 })
            : await axios.post(`http://localhost:${PORT}${endpoint}`, { query, site: String(slot) }, { timeout: 90000 });
        const ms = Date.now() - t0;
        /* v4.7.7: the endpoints do NOT share a body field (/search →
         * images, /video → videos, /gif → gifs) — the old code read
         * only `results` and every kind reported 0. All endpoints carry
         * `count`. */
        const payload = result.data || {};
        const list = payload.results || payload.videos || payload.gifs || payload.images || payload.music || [];
        const n = Number.isFinite(payload.count) ? payload.count : list.length;
        res.json({ ok: true, slot: parseInt(slot), name: link.name, type: kind, results: n, ms });
    } catch (e) {
        res.json({ ok: false, slot: req.body && req.body.slot, error: e.message, ms: 0 });
    }
});

// ─── Optional token auth ──────────────────────────────────────
// If SCRAPER_TOKEN is set here, data endpoints require the same token.
// If not set, everything stays open exactly as before.
const dataApi = express.Router();
dataApi.use((req, res, next) => {
    const token = process.env.SCRAPER_TOKEN;
    if (!token) return next();
    const provided = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (provided === token) return next();
    return res.status(401).json({ error: 'Unauthorized — send Authorization: Bearer <SCRAPER_TOKEN>' });
});

// ─── v92.9.30 HALF-HALF: bulk site probing (the bot's site-health sweep) ───
// The bot used to fetch EVERY registry URL itself (boot + 6h sweeps) on the
// SAME 512MB instance that also runs WhatsApp + Chrome + ffmpeg — that stack
// blew Render's memory cap. Now the scraper does the network sweep on its OWN
// RAM budget (hardened fetch ladder, cycletls fingerprints), the bot only
// stores the verdicts.
//   POST /probe-urls  { urls: ["https://…{query}"], query?, timeout? }
//   → { ok, probed, ms, results: { url: {ok:true,ms} | {ok:false,why} } }
app.post('/probe-urls', dataApi, async (req, res) => {
    try {
        const urls = Array.isArray(req.body && req.body.urls)
            ? req.body.urls.filter(u => typeof u === 'string' && u.length < 500).slice(0, 200)
            : [];
        if (!urls.length) return res.status(400).json({ ok: false, error: 'urls[] required' });
        const query = String((req.body && req.body.query) || 'amateur');
        const limit = pLimit(4);                       // gentle — avoid 429 walls (module-level pLimit, ESM-normalized)
        const results = {};
        const t0 = Date.now();
        await Promise.all(urls.map(u => limit(async () => {
            const s0 = Date.now();
            const target = u.replace(/\{query\}/g, encodeURIComponent(query));
            try {
                const html = await utils.fetchHTMLHardened(target);
                const text = String(html || '');
                const okHtml = /<html|<!doctype/i.test(text);
                const big = text.length >= 20000;
                const links = (text.match(/href="[^"]+"/g) || []).length;
                results[u] = (okHtml && big && links >= 10)
                    ? { ok: true, ms: Date.now() - s0 }
                    : { ok: false, why: !okHtml ? 'not-html'
                          : (!big ? 'shell(' + Math.round(text.length / 1024) + 'KB)'
                                 : 'no-links(' + links + ')') };
            } catch (e) {
                results[u] = { ok: false, why: String(e.message || 'error').slice(0, 80) };
            }
        })));
        res.json({ ok: true, probed: urls.length, ms: Date.now() - t0, results });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ─── v4.11: TEST-ALL-SITES — every slot × N queries, ONE BY ONE ───
// The boss: "test if every aspect of the app works … test all sites on
// 12 different queries and on each site to see if they work efficiently
// or not." Loops EVERY enabled slot against the query roster (default:
// the 12 VERIFY_QUERIES) STRICTLY SEQUENTIALLY (one HTTP call in flight
// at a time — same rule the production downloads follow) and reports
// per-site efficiency: hits, misses, avg latency, success rate.
//   POST /test-all-sites { queries?: [...], type?: 'image'|'gif'|'video'|'music' }
//   → { ok, slots, queriesPerSlot, alive, ms, report: [...] }
app.post('/test-all-sites', dataApi, async (req, res) => {
    try {
        loadMyLinks(true);
        const queries = (Array.isArray(req.body && req.body.queries) && req.body.queries.length
            ? req.body.queries : VERIFY_QUERIES_DEFAULT).map(s => String(s).trim()).filter(Boolean).slice(0, 24);
        const onlyType = String((req.body && req.body.type) || '').toLowerCase();
        const slots = MY_LINKS.filter(l => l.enabled !== false &&
            (!onlyType || String(l.type || 'image') === onlyType));
        if (!slots.length) return res.status(404).json({ ok: false, error: 'no enabled slots' + (onlyType ? ' of type ' + onlyType : '') });
        const started = Date.now();
        const report = [];
        for (const link of slots) {                     /* strictly one site at a time */
            const perSite = { slot: link.slot, name: link.name, type: String(link.type || 'image'), url: link.url,
                              queries: [], ok: 0, fail: 0, totalResults: 0, avgMs: 0, successRate: 0,
                              avgBytes: 0, minBytes: 0, maxBytes: 0, sizeVia: {} };
            /* v4.13: per-kind roster — pics/gif/video/music tested with DIFFERENT queries */
            const slotQueries = (Array.isArray(req.body && req.body.queries) && req.body.queries.length)
                ? queries : kindQueries(link.type);
            for (const q of slotQueries) {                  /* strictly one query at a time */
                const t0 = Date.now();
                try {
                    const kind = link.type || 'image';
                    const endpoint = kind === 'video' ? '/video' : kind === 'gif' ? '/gif' : kind === 'music' ? '/music' : '/search';
                    const result = kind === 'gif'
                        ? await axios.get(`http://localhost:${PORT}${endpoint}?q=${encodeURIComponent(q)}&site=${link.slot}`, { timeout: 45000 })
                        : await axios.post(`http://localhost:${PORT}${endpoint}`, { query: q, site: String(link.slot) }, { timeout: 45000 });
                    const payload = result.data || {};
                    const list = payload.results || payload.videos || payload.gifs || payload.images || payload.music || [];
                    const n = Number.isFinite(payload.count) ? payload.count : list.length;
                    /* v4.12: the file size this search RETURNED — first result's real byte size */
                    const entry = { q, ok: n > 0, results: n, ms: Date.now() - t0 };
                    if (n > 0){
                        const first = list[0];
                        const firstUrl = (first && typeof first === 'object') ? (first.url || first.image || first.video || first.gif || first.music || first.link) : first;
                        const sz = await firstResultBytes(firstUrl, link.url);
                        entry.bytes = sz.bytes; entry.sizeVia = sz.via; entry.ctype = sz.ctype || '';
                        if (sz.note) entry.note = sz.note;
                        perSite.sizeVia[sz.via] = (perSite.sizeVia[sz.via] || 0) + 1;
                    }
                    perSite.queries.push(entry);
                    if (n > 0) { perSite.ok++; perSite.totalResults += n; } else perSite.fail++;
                } catch (e) {
                    perSite.queries.push({ q, ok: false, results: 0, ms: Date.now() - t0, error: String(e.message || 'error').slice(0, 80) });
                    perSite.fail++;
                }
            }
            const okQ = perSite.queries.filter(x => x.ok);
            perSite.avgMs = okQ.length ? Math.round(okQ.reduce((a, x) => a + x.ms, 0) / okQ.length) : 0;
            perSite.successRate = Math.round((perSite.ok / slotQueries.length) * 100);
            perSite.queriesUsed = slotQueries;            /* v4.13: which roster this kind was tested with */
            /* v4.12: per-slot size summary across the queries that returned media */
            const sized = okQ.filter(x => x.bytes > 0);
            if (sized.length){
                const bs = sized.map(x => x.bytes);
                perSite.avgBytes = Math.round(bs.reduce((a, b) => a + b, 0) / bs.length);
                perSite.minBytes = Math.min(...bs);
                perSite.maxBytes = Math.max(...bs);
            }
            report.push(perSite);
            console.log('[test-all-sites] slot ' + link.slot + ' "' + link.name + '" → ' +
                perSite.ok + '/' + slotQueries.length + ' queries alive, avg ' + perSite.avgMs + 'ms, avg ' +
                (perSite.avgBytes / 1048576).toFixed(2) + 'MB/query');
        }
        const alive = report.filter(r => r.ok > 0).length;
        console.log('[test-all-sites] done — ' + alive + '/' + report.length + ' slots returned media on ≥1 query in ' + ((Date.now() - started) / 1000).toFixed(0) + 's');
        res.json({ ok: true, slots: report.length, queriesPerSlot: queries.length, alive, ms: Date.now() - started, report });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Search images — v3.0: EXCLUSIVELY from your MyLinks slots
app.post('/search', dataApi, async (req, res) => {
    try {
        const { query, q, site = 'auto' } = req.body;
        const searchQuery = query || q;

        if (!searchQuery || searchQuery.trim() === '') {
            return res.status(400).json({
                error: 'Query parameter is required',
                example: { "query": "nature" }
            });
        }

        console.log(`Searching images for: "${searchQuery}" (site=${site})`);

        // MY LINKS: your sites (file + env + request) are the ONLY source
        const myUrls = await tryMyLinks(searchQuery, 'image', req.body?.myLinks,
            { site: (site && site !== 'auto') ? site : null });
        if (myUrls.length) console.log(`[search] ${myUrls.length} image(s) from MY LINKS — placed FIRST`);

        const allUrls = [...new Set(myUrls)];
        /* v4.10.3 RELEVANCE-RANKED images — the one kind still served in
         * raw slot order (gifs/music/video already rank). ORDERING ONLY:
         * topicGate 0 drops nothing, ties keep discovery order — slugs
         * matching the query lead, homepage noise sinks. The boss:
         * "test if it downloads accurate things". */
        let rankedUrls = allUrls;
        if (allUrls.length > 1 && searchQuery && searchQuery.trim()){
            try { rankedUrls = relevance.rankResults(allUrls, searchQuery, { topicGate: 0 }); }
            catch (re) { console.log('[search] rank skipped: ' + re.message); }
        }
        /* LEAD-RESULT VERIFIER: probe the first candidates and lead with
         * a VERIFIED alive one (adds ~1-2s, only when the leader is dead). */
        const verified = rankedUrls.length ? await utils.verifyLeadingImages(rankedUrls, 4) : rankedUrls;
        if (verified[0] !== allUrls[0]) console.log(`[search] lead result was DEAD — promoted verified image to front`);

        res.json({
            success: true,
            query: searchQuery,
            images: verified,
            count: verified.length,
            source: site,
            myLinks: myUrls.length,
            myLinksFirst: myUrls.length > 0,
            hint: myUrls.length ? undefined : NO_SOURCES_HINT,
            version: PKG_VERSION
        });
    } catch (e) {
        console.error('Image search error:', e);
        res.status(500).json({
            error: 'Failed to search images',
            message: e.message
        });
    }
});
// v4.8.0 marker — search engine: bounded + budgeted

// Search videos — v3.1: direct video links scraped from YOUR slots.
// Optional "site" picks ONE video site (name piece / slot number).
app.post('/search-video', dataApi, async (req, res) => {
    try {
        const { query, q, site } = req.body;
        const searchQuery = query || q;

        if (!searchQuery || searchQuery.trim() === '') {
            return res.status(400).json({
                error: 'Query parameter is required',
                example: { "query": "music video" }
            });
        }

        console.log(`Searching videos for: "${searchQuery}"${site ? ' (site=' + site + ')' : ''}`);
        const extraLinks = Array.isArray(req.body?.myLinks) ? req.body.myLinks
            : (req.body?.myLinks ? [req.body.myLinks] : []);
        let slots = sortSlotsByFileOrder(getMyLinks('video', extraLinks, 'video'), 'video');
        const picked = filterVideoSlots(slots, site);
        if (site && !picked.slots.length) {
            return res.status(404).json({
                error: 'site "' + site + '" not found',
                available: picked.available,
                hint: 'Send one of the available names, or a slot number.',
                version: PKG_VERSION
            });
        }
        /* v4.7.7: ONE slot engine — this route carried its own inline copy
         * with a 15s static race and NO app-shell render-through, so
         * JS-walled slots (beeg…) always read 0 here even after the main
         * engine was fixed. tryMyLinks runs the hardened ladder + stealth
         * render-through for every caller. */
        const found = await tryMyLinks(searchQuery, 'video', extraLinks, { slots: picked.slots });
        const videos = [...new Set(found)].slice(0, 30);

        res.json({
            success: true,
            query: searchQuery,
            videos: videos,
            count: videos.length,
            myLinks: videos.length,
            site: site || undefined,
            hint: videos.length ? undefined : NO_SOURCES_HINT,
            version: PKG_VERSION
        });
    } catch (e) {
        console.error('Video search error:', e);
        res.status(500).json({
            error: 'Failed to search videos',
            message: e.message
        });
    }
});

// Search music — v3.0: direct audio links scraped from YOUR slots
app.post('/search-music', dataApi, async (req, res) => {
    try {
        const { query, q } = req.body;
        const searchQuery = query || q;

        if (!searchQuery || searchQuery.trim() === '') {
            return res.status(400).json({
                error: 'Query parameter is required',
                example: { "query": "pop song" }
            });
        }

        console.log(`Searching music for: "${searchQuery}"`);
        const extraLinks = Array.isArray(req.body?.myLinks) ? req.body.myLinks
            : (req.body?.myLinks ? [req.body.myLinks] : []);
        const music = await tryMyLinks(searchQuery, 'music', extraLinks);

        res.json({
            success: true,
            query: searchQuery,
            music: music,
            count: music.length,
            myLinks: music.length,
            hint: music.length ? undefined : NO_SOURCES_HINT,
            version: PKG_VERSION
        });
    } catch (e) {
        console.error('Music search error:', e);
        res.status(500).json({
            error: 'Failed to search music',
            message: e.message
        });
    }
});

// Search lyrics — v3.0: no built-in sources; kept for compatibility
app.post('/search-lyrics', dataApi, async (req, res) => {
    try {
        const { query, q } = req.body;
        const searchQuery = query || q;

        if (!searchQuery || searchQuery.trim() === '') {
            return res.status(400).json({
                error: 'Query parameter is required',
                example: { "query": "Bohemian Rhapsody" }
            });
        }

        console.log(`Searching lyrics for: "${searchQuery}"`);
        res.json({
            success: true,
            query: searchQuery,
            lyrics: [],
            count: 0,
            hint: NO_SOURCES_HINT,
            version: PKG_VERSION
        });
    } catch (e) {
        console.error('Lyrics search error:', e);
        res.status(500).json({
            error: 'Failed to search lyrics',
            message: e.message
        });
    }
});

// Album download
app.post('/album', dataApi, async (req, res) => {
    try {
        const { url } = req.body;

        if (!url || url.trim() === '') {
            return res.status(400).json({
                error: 'URL parameter is required',
                example: { "url": "https://example.com/album" }
            });
        }

        console.log(`Downloading album from: ${url}`);
        const albumId = await album.downloadAlbum(url);

        res.json({
            success: true,
            albumId: albumId,
            message: 'Album downloaded successfully',
            nextImageEndpoint: `/album/${albumId}/next`
        });
    } catch (e) {
        console.error('Album download error:', e);
        res.status(500).json({
            error: 'Failed to download album',
            message: e.message
        });
    }
});

// Get next image from album
app.get('/album/:albumId/next', async (req, res) => {
    try {
        const { albumId } = req.params;
        const image = temp.getNextImage(albumId);

        if (!image) {
            return res.status(404).json({
                error: 'No more images or album not found',
                albumId: albumId
            });
        }

        // Use actual hostname for URL generation
        const host = req.get('host') || 'localhost:10000';
        const imageUrl = `http://${host}/temp/${path.basename(image.path)}`;

        res.json({
            success: true,
            albumId: albumId,
            imageId: image.id,
            url: imageUrl,
            index: image.index,
            total: image.total,
            filename: path.basename(image.path)
        });
    } catch (e) {
        console.error('Get next image error:', e);
        res.status(500).json({
            error: 'Failed to get next image',
            message: e.message
        });
    }
});

// GIF search — v3.0: EXCLUSIVELY from your gif-type MyLinks slots
app.get('/gif', dataApi, async (req, res) => {
    try {
        const { q, site: gifSite } = req.query;

        if (!q || q.trim() === '') {
            return res.status(400).json({
                error: 'Query parameter q is required',
                example: '/gif?q=funny+cat'
            });
        }

        console.log(`Searching GIFs for: "${q}"`);

        // MY LINKS: your GIF sites (hot-reloaded file + env + request)
        const extraGifLinks = String(req.query.myLinks || '')
            .split(/[\n,]+/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s));
        const myGifs = await tryMyLinks(q, 'gif', extraGifLinks,
            { site: (gifSite && gifSite !== 'auto') ? gifSite : null });

        let allGifs = [...new Set(myGifs)];
        /* FINAL RELEVANCE PASS: floats on-topic slugs to the very front */
        const relevant = utils.relevantGifs(allGifs, q);
        if (relevant.length && relevant[0] !== allGifs[0]) {
            console.log(`[gif] relevance pass reordered — on-topic gif promoted to front`);
            allGifs = relevant;
        }

        res.json({
            success: true,
            query: q,
            gifs: allGifs,
            count: allGifs.length,
            myLinks: myGifs.length,
            myLinksFirst: myGifs.length > 0,
            hint: myGifs.length ? undefined : NO_SOURCES_HINT,
            version: PKG_VERSION
        });
    } catch (e) {
        console.error('GIF search error:', e);
        res.status(500).json({
            error: 'Failed to search GIFs',
            message: e.message
        });
    }
});

// ─── POST /music — BreadBot integration ─────────────────────
// Bot: POST /music {query} -> expects { mediaUrl, title, mimetype, sizeBytes }
// v3.0: driven EXCLUSIVELY by your music-type slots (my_links.json /
// MYLINKS env / per-request myLinks). No slots = honest 404 + hint.
app.post('/music', dataApi, async (req, res) => {
    try {
        const { query, q } = req.body || {};
        const searchQuery = query || q;
        if (!searchQuery || String(searchQuery).trim() === '') {
            return res.status(400).json({ error: 'Query parameter is required', example: { "query": "Winky D" } });
        }
        const slots = getMyLinks('music', Array.isArray(req.body?.myLinks) ? req.body.myLinks
            : (req.body?.myLinks ? [req.body.myLinks] : []), 'music')
            .map(l => ({ name: l.name || l.url, url: myLinkUrl(l, searchQuery) }));
        if (!slots.length) {
            return res.status(404).json({ error: 'No sources', message: NO_SOURCES_HINT, hint: NO_SOURCES_HINT, version: PKG_VERSION });
        }
        console.log(`[music] ${slots.length} music slot(s) for: "${searchQuery}"`);
        const baseUrl = req.protocol + '://' + req.get('host');
        const out = await media.myLinksMusic(slots, searchQuery, baseUrl, {
            exclude: req.body?.exclude
        });
        console.log(`[music] OK: ${out.title} (${(out.sizeBytes / 1048576).toFixed(1)}MB)`);
        return res.json({ success: true, mediaUrl: out.mediaUrl, title: out.title, mimetype: out.mimetype, kind: 'audio', sizeBytes: out.sizeBytes,
            expiresInSeconds: 3600, linkLifetime: 'temp copy — swept after 1h, 100 items, or service restart. Download it or copy it into your own storage.' });
    } catch (e) {
        console.error('Music error:', e);
        res.status(404).json({ error: 'No results', message: e.message, hint: NO_SOURCES_HINT, version: PKG_VERSION });
    }
});

// ─── POST /video — BreadBot integration ──────────────────────
// Bot: POST /video {query} -> expects { mediaUrl, title, mimetype, sizeBytes }
// v3.1: driven EXCLUSIVELY by your video-type slots, tried in FILE
// order (YonaYethuu first). A slot's search page is scraped for direct
// .mp4/.webm links and for video-page links (each page opened, its mp4
// candidates pulled, quality-ranked). The winner is downloaded under
// the SCRAPER_MAX_MB cap (default 40MB — 34MB videos download fine)
// and served from /temp. The bot's exclude list (already-sent TITLES)
// is honoured. Optional "site" (name piece / slot number) forces ONE
// site — unknown picks return 404 + the available list.
app.post('/video', dataApi, async (req, res) => {
    try {
        const { query, q, exclude, site } = req.body || {};
        const searchQuery = query || q;
        if (!searchQuery || String(searchQuery).trim() === '') {
            return res.status(400).json({ error: 'Query parameter is required', example: { "query": "funny video" } });
        }
        const excl = (Array.isArray(exclude) ? exclude : []).map(x => String(x).toLowerCase().trim()).filter(Boolean);
        if (excl.length) console.log(`[video] exclude list: ${excl.length} already-sent title(s)`);
        let slots = sortSlotsByFileOrder(getMyLinks('video', Array.isArray(req.body?.myLinks) ? req.body.myLinks
            : (req.body?.myLinks ? [req.body.myLinks] : []), 'video'), 'video');
        const picked = filterVideoSlots(slots, site);
        if (site && picked.fuzzy) console.log(`[video] site "${site}" → fuzzy match "${picked.fuzzy.picked}" (${picked.fuzzy.score})`);
        if (site && !picked.slots.length) {
            console.log(`[video] site "${site}" not found — ${picked.available.length} available`);
            return res.status(404).json({
                error: 'site "' + site + '" not found',
                available: picked.available.slice(0, 25),
                availableTotal: picked.available.length,
                hint: 'Send one of the available names, or a slot number. !vidsites lists them.',
                version: PKG_VERSION
            });
        }
        slots = picked.slots.map(l => ({ slot: l.slot, name: l.name || l.url, url: myLinkUrl(l, searchQuery) }));
        if (!slots.length) {
            return res.status(404).json({ error: 'No sources', message: NO_SOURCES_HINT, hint: NO_SOURCES_HINT, version: PKG_VERSION });
        }
        console.log(`[video] ${slots.length} video slot(s) for: "${searchQuery}"${site ? ' (site=' + site + ')' : ''} — order: ${slots.map(s => s.name).join(' → ')}`);
        const baseUrl = req.protocol + '://' + req.get('host');
        const out = await media.myLinksVideo(slots, searchQuery, baseUrl, { exclude: excl });
        console.log(`[video] OK: ${out.title} (${(out.sizeBytes / 1048576).toFixed(1)}MB)`);
        return res.json({ success: true, mediaUrl: out.mediaUrl, title: out.title, source: out.source, site: site || undefined, mimetype: out.mimetype, kind: 'video', sizeBytes: out.sizeBytes,
            expiresInSeconds: 3600, linkLifetime: 'temp copy — swept after 1h, 100 items, or service restart. Download it or copy it into your own storage.' });
    } catch (e) {
        console.error('Video error:', e);
        res.status(404).json({ error: 'No results', message: e.message, hint: NO_SOURCES_HINT, version: PKG_VERSION });
    }
});

// ─── POST /video-ranked — v4.3 the "5 most relevant" engine ────
// Bot: POST /video-ranked {query, site?, myLinks?, exclude?} →
// { success, results: [{ title, url, site, kind, score }], count }
// Every video slot's search page is scraped for watch-page links +
// direct mp4s, then the WHOLE list is scored against the full query
// with the weighted engine and returned best-first. The bot shows/
// resolves the top picks and walks down the list on "next".
app.post('/video-ranked', dataApi, async (req, res) => {
    try {
        const { query, q, site } = req.body || {};
        const searchQuery = query || q;
        if (!searchQuery || String(searchQuery).trim() === '') {
            return res.status(400).json({ error: 'Query parameter is required', example: { "query": "iranian teen" } });
        }
        let slots = sortSlotsByFileOrder(getMyLinks('video', Array.isArray(req.body?.myLinks) ? req.body.myLinks
            : (req.body?.myLinks ? [req.body.myLinks] : []), 'video'), 'video');
        const picked = filterVideoSlots(slots, site);
        if (site && !picked.slots.length) {
            return res.status(404).json({ error: 'site "' + site + '" not found', available: picked.available, version: PKG_VERSION });
        }
        slots = picked.slots.map(l => ({ slot: l.slot, name: l.name || l.url, url: myLinkUrl(l, relevance.searchTerms(searchQuery)) }));
        if (!slots.length) {
            return res.status(404).json({ error: 'No sources', message: NO_SOURCES_HINT, hint: NO_SOURCES_HINT, version: '4.4.0' });
        }
        console.log(`[video-ranked] ${slots.length} slot(s) for "${searchQuery}"`);
        const out = await media.myLinksVideoRanked(slots, searchQuery, {});
        console.log(`[video-ranked] ${out.results.length} ranked result(s) for "${searchQuery}"`);
        return res.json({
            success: true, query: searchQuery,
            results: out.results, count: out.results.length,
            errors: out.errors, version: '4.4.0'
        });
    } catch (e) {
        console.error('video-ranked error:', e.message);
        res.status(404).json({ error: 'No results', message: e.message, hint: NO_SOURCES_HINT, version: PKG_VERSION });
    }
});

// ─── POST /video-resolve — one watch page → one real file ─────
// Bot: POST /video-resolve {url} → same shape as /video. Fetches the
// page, pulls player-config + direct mp4s, downloads the first that
// works under the cap, serves from /temp. This is how the bot sends
// the video the user actually picked from a ranked list.
app.post('/video-resolve', dataApi, async (req, res) => {
    try {
        const url = String((req.body || {}).url || '').trim();
        if (!/^https?:\/\//i.test(url)) {
            return res.status(400).json({ error: 'Body must be {"url": "https://…video page…"}', version: PKG_VERSION });
        }
        const baseUrl = req.protocol + '://' + req.get('host');
        const out = await media.resolveVideoPage(url, baseUrl, {});
        console.log(`[video-resolve] OK: ${out.title} (${(out.sizeBytes / 1048576).toFixed(1)}MB)`);
        return res.json({ success: true, mediaUrl: out.mediaUrl, title: out.title, source: out.source, mimetype: out.mimetype, kind: 'video', sizeBytes: out.sizeBytes,
            expiresInSeconds: 3600, version: PKG_VERSION });
    } catch (e) {
        console.error('video-resolve error:', e.message);
        res.status(404).json({ error: 'Not downloadable', message: e.message, version: PKG_VERSION });
    }
});

// ─── GET /video-sites — the list users can pick from ───────────
// Powers the bot's !vidsites command: numbered, enabled-first.
app.get('/video-sites', dataApi, (req, res) => {
    loadMyLinks(false);
    const slots = sortSlotsByFileOrder(getMyLinks('video', [], 'video'), 'video');
    res.json({
        success: true,
        defaultFirst: slots.length ? slots[0].name : null,
        sites: slots.map((s, i) => ({ pick: i + 1, slot: s.slot, name: s.name || s.url, url: s.url })),
        version: PKG_VERSION
    });


});

// ─── v4.8.2 PER-KIND SITE LISTS — the boss: "the sites for videos,
// leaks, GIFs are DIFFERENT". Each kind gets its own numbered picker:
//   GET /image-sites · /gif-sites · /music-sites  (video already has /video-sites)
// Picks work per-command: pic <q> site:<#> · gif <q> site:<#> · play <q> site:<#>
function mySitesHandler(type){
    return (req, res) => {
        loadMyLinks(false);
        const slots = sortSlotsByFileOrder(getMyLinks(type, [], type), type);
        const seen = new Set(); const sites = [];
        for (const s of slots){
            const key = String(s.url || '');
            if (seen.has(key)) continue; seen.add(key);
            sites.push({ pick: sites.length + 1, slot: s.slot, name: s.name || hostnameName(s.url, 'slot'), url: s.url });
        }
        res.json({ success: true, kind: type, defaultFirst: sites.length ? sites[0].name : null, sites, version: '4.8.2' });
    };
}
app.get('/image-sites', dataApi, mySitesHandler('image'));
app.get('/gif-sites', dataApi, mySitesHandler('gif'));
app.get('/music-sites', dataApi, mySitesHandler('music'));

// ─── POST /download — BreadBot integration ───────────────────
// Bot: POST /download {url, kind} -> expects { mediaUrl, title, mimetype, kind, sizeBytes }
// v3.0: generic direct-URL download only (no site-specific resolvers).
app.post('/download', dataApi, async (req, res) => {
    try {
        const { url, kind = 'auto' } = req.body || {};
        if (!url || String(url).trim() === '') {
            return res.status(400).json({ error: 'URL parameter is required', example: { "url": "https://..." } });
        }
        try { utils.safeUrl(url); }              // v4.1 SSRF guard — reject before any fetch
        catch (se) { return res.status(400).json({ error: 'URL rejected: ' + se.message }); }
        const baseUrl = req.protocol + '://' + req.get('host');
        console.log(`[download] Direct ${kind}: ${String(url).slice(0, 120)}`);
        const out = await media.genericDownload(url, kind, baseUrl);
        return res.json({ success: true, mediaUrl: out.mediaUrl, title: out.title, mimetype: out.mimetype, kind: out.kind, sizeBytes: out.sizeBytes,
            expiresInSeconds: 3600, linkLifetime: 'temp copy — swept after 1h, 100 items, or service restart. Download it or copy it into your own storage.' });
    } catch (e) {
        console.error('Download error:', e);
        res.status(500).json({ error: 'Failed to download media', message: e.message });
    }
});

// ─── v4.10.0: DELIVER-MEDIA — ALL downloads happen HERE ────────
// The boss: "all the downloads to be done in the intelligent
// scraper — it's sending the web logos and it's really broken."
// The old split kept the byte-download on the BOT (Baileys fetched
// the URLs itself), so junk (logos, spacers, hotlink walls) only
// died after the bot had already burned its own RAM + bandwidth.
// New wire, the one the boss asked for:
//   bot → POST /deliver-media {url, kind, requestId?, jid?, caption?}
//   scraper DOWNLOADS the bytes, BYTE-VERIFIES them (magic bytes +
//   real dimensions + minimum weight — logos die HERE), then PUSHES
//   the file to the bot  POST {BOT_INTERNAL_URL}/internal/media
//   (raw bytes + x-bb-* metadata headers, 3 retries).
// The response is the verdict: the bot may await it; on ok:false it
// falls back to its own (old) path, so nothing hard-breaks.
const mediaVerify = require('./media-verify');
const BOT_INTERNAL_URL = (process.env.BOT_INTERNAL_URL || 'https://whatsapp-qr-app-1.onrender.com').replace(/\/+$/, '');
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || process.env.SCRAPER_TOKEN || '';
async function pushFileToBot(buf, kind, meta){
    const headers = {
        'Content-Type': meta.mime || 'application/octet-stream',
        'x-bb-kind': kind,
        'x-bb-mime': meta.mime || '',
        'x-bb-source': String(meta.url || '').slice(0, 300),
        'x-bb-query': String(meta.query || '').slice(0, 200),
        'x-bb-request-id': String(meta.requestId || ''),
        'x-bb-jid': String(meta.jid || ''),
        'x-bb-caption': String(meta.caption || '').slice(0, 400),
        'x-bb-nsfw': meta.nsfw ? '1' : '0'
    };
    if (INTERNAL_TOKEN) headers['x-bb-token'] = INTERNAL_TOKEN;
    const delays = [0, 2000, 6000];
    let lastErr = '';
    for (const d of delays){
        if (d) await new Promise(r2 => setTimeout(r2, d));
        try {
            const r = await axios.post(BOT_INTERNAL_URL + '/internal/media', buf,
                { headers, timeout: 30000, maxBodyLength: 64 * 1024 * 1024, maxContentLength: 64 * 1024 * 1024, validateStatus: () => true });
            if (r.status >= 200 && r.status < 300) return { pushed: true, mode: (r.data && r.data.mode) || 'ok' };
            lastErr = 'http ' + r.status;
        } catch (e) { lastErr = e.message; }
    }
    return { pushed: false, error: lastErr };
}
app.post('/deliver-media', dataApi, async (req, res) => {
    const { url, kind = 'image', requestId = '', jid = '', caption = '', query = '', nsfw } = req.body || {};
    if (!url || !/^https?:\/\//i.test(String(url))) return res.status(400).json({ ok: false, error: 'url required' });
    if (!['image', 'gif', 'video', 'music'].includes(kind)) return res.status(400).json({ ok: false, error: 'kind must be image|gif|video|music' });
    try { utils.safeUrl(url); } catch (se) { return res.status(400).json({ ok: false, error: 'URL rejected: ' + se.message }); }
    const t0 = Date.now();
    /* v4.11: free-disk check BEFORE the download (boss rule — know what
     * to do and what NOT to do), then the byte download rides the
     * one-by-one gate, and the temp cache is swept right after. */
    const disk = await diskGuardOrSweep();
    if (!disk.ok) {
        console.log('[deliver-media] REFUSED (disk) ← ' + String(url).slice(0, 80) + ' — ' + disk.error);
        return res.status(507).json({ ok: false, error: disk.error, kind });
    }
    try {
        const v = await downloadGate(() => mediaVerify.downloadVerified(url, kind, { timeout: 60000 }));
        const buf = v.buffer; delete v.buffer;
        v.bytes = buf.length;
        const meta = { url, query, requestId, jid, caption, mime: v.mime, nsfw: nsfw === true };
        const push = jid || requestId ? await pushFileToBot(buf, kind, meta) : { pushed: false, skipped: 'no-destination' };
        console.log(`[deliver-media] ${kind} ${(v.bytes / 1024).toFixed(0)}KB ${v.width || '?'}x${v.height || '?'} ` +
            `${v.mime} ← ${String(url).slice(0, 80)} — verify ${Date.now() - t0}ms, push: ${push.pushed ? push.mode || 'ok' : (push.skipped || push.error)}`);
        return res.json(Object.assign({ ok: true, kind, bytes: v.bytes, mime: v.mime, width: v.width, height: v.height, ms: Date.now() - t0, push }, v));
    } catch (e) {
        console.log(`[deliver-media] REJECT ${kind} ← ${String(url).slice(0, 80)} — ${e.message}`);
        diagRecord(String(url), 0, 'deliver-media: ' + e.message);
        return res.status(422).json({ ok: false, error: e.message, kind });
    } finally {
        /* v4.11: "once a download is done everything needs to be cleared" */
        try { temp.cleanup(); } catch (e) {}
    }
});

// ─── v4.10.0: VERIFY-LINKS — every slot × N queries, the boss's ─
// "on the message sent in the group after deployment i want all
// links verified if they are working with 5 different queries each
// to be sure". The bot's deploy selftest now asks THIS service to
// search EVERY enabled slot with the generic queries and report which
// slots actually return media. Image slots go one deeper: the first
// candidate's BYTES are downloaded + verified (a slot that only
// serves logos scores 0). Result is PUSHED to the bot, which gates
// the deploy-check group message on it.
// v4.11: default roster is now TWELVE queries (the boss: "test all
// sites on 12 different queries and on each site to see if they work
// efficiently or not"); byte downloads ride the one-by-one gate and
// the temp cache is swept after the job. */
const VERIFY_QUERIES_DEFAULT = (process.env.VERIFY_QUERIES ||
    'amateur,hot,new,african,big,blonde,fitness,party,summer,dance,model,couple'
).split(',').map(s => s.trim()).filter(Boolean);

/* v4.13: THE BOSS — "make sure the test is different from vid, gif and pics."
 * Every kind now gets its OWN query roster: an image test, a gif test and a
 * video test NEVER share a search term. Per-kind env overrides:
 * VERIFY_QUERIES_IMAGE / VERIFY_QUERIES_GIF / VERIFY_QUERIES_VIDEO /
 * VERIFY_QUERIES_MUSIC (VERIFY_QUERIES still overrides everything at once). */
const VERIFY_QUERIES_KIND = {
    image: ['amateur', 'hot', 'new', 'african', 'big', 'blonde', 'fitness', 'party', 'summer', 'dance', 'model', 'couple'],
    gif:   ['dance', 'party', 'funny', 'animated', 'loop', 'summer', 'music', 'sport', 'city', 'love', 'smile', 'crazy'],
    video: ['new', 'hd', 'full', 'clip', 'popular', 'latest', 'trending', 'classic', 'exclusive', 'new release', 'top', '4k'],
    music: ['new', 'trending', 'top', 'latest', 'hit', 'remix', 'live', 'cover', 'acoustic', 'chart', 'classic', 'radio']
};
function kindQueries(kind){
    const k = String(kind || 'image').toLowerCase();
    const env = process.env['VERIFY_QUERIES_' + k.toUpperCase()];
    if (env){
        const fromEnv = env.split(',').map(s => s.trim()).filter(Boolean);
        if (fromEnv.length) return fromEnv;
    }
    return (VERIFY_QUERIES_KIND[k] || VERIFY_QUERIES_DEFAULT.slice());
}
let verifyJob = null;   /* { id, startedAt, queries, total, done, results, running } */
function extractProbeUrls(html, url, type){
    if (type === 'gif'){
        const m = String(html).match(/https?:\/\/[^"'\s<>\\]+\.(?:gif|mp4|webm)(?:\?[^\s"'<>\\]*)?/gi) || [];
        return [...new Set(m.filter(u => !utils.isJunkImageUrl(u)))];
    }
    if (type === 'video' || type === 'music'){
        const re = type === 'video' ? /https?:\/\/[^\s"'<>\\]+\.(?:mp4|webm)[^\s"'<>\\]*/gi
                                    : /https?:\/\/[^\s"'<>\\]+\.(?:mp3|m4a|ogg|wav|aac)(?:\?[^\s"'<>\\]*)?/gi;
        return [...new Set((String(html).match(re) || []).map(u => u.replace(/&amp;/g, '&')))];
    }
    return utils.extractImageUrls(String(html), url);
}
app.post('/verify-links', dataApi, (req, res) => {
    if (verifyJob && verifyJob.running) return res.status(202).json({ ok: true, jobId: verifyJob.id, alreadyRunning: true, done: verifyJob.done, total: verifyJob.total });
    loadMyLinks(false);
    const queries = (Array.isArray(req.body && req.body.queries) && req.body.queries.length && req.body.queries.length <= 16)
        ? req.body.queries.map(q => String(q).slice(0, 60)) : VERIFY_QUERIES_DEFAULT.slice();
    const kinds = (Array.isArray(req.body && req.body.kinds) && req.body.kinds.length)
        ? req.body.kinds.filter(k => ['image', 'gif', 'video', 'music'].includes(k)) : ['image', 'gif', 'video', 'music'];
    const slots = [];
    for (const k of kinds){
        for (const l of getMyLinks(k, null)){
            if (l && l.enabled !== false && String(l.type || 'image') === k) slots.push(l);
        }
    }
    if (!slots.length) return res.status(404).json({ ok: false, error: 'no enabled slots for kinds ' + kinds.join(',') });
    const job = { id: 'vj' + Date.now().toString(36), startedAt: Date.now(), queries, total: slots.length * queries.length, done: 0, running: true, results: [] };
    verifyJob = job;
    res.json({ ok: true, jobId: job.id, slots: slots.length, queries: queries.length, total: job.total });
    /* background: slots × queries at gentle concurrency; the result is
     * pushed when every probe is done or MAX_VERIFY_MS elapsed. */
    const MAX_VERIFY_MS = 13 * 60 * 1000;
    const limit = pLimit(4);
    /* v4.10.1: byte-verify downloads got their own tighter limiter — 2 at
     * a time (Render's "error 134" killer). v4.11 boss rule: ALL downloads
     * run ONE BY ONE — the bytes now share the same global downloadGate
     * as deliver-media (SCRAPE_CONCURRENCY=1). */
    const dlLimit = downloadGate;
    (async () => {
        const deadline = Date.now() + MAX_VERIFY_MS;
        await Promise.all(slots.map(link => limit(async () => {
            const entry = { slot: link.slot, name: link.name || link.url, type: String(link.type || 'image'), url: link.url, perQuery: [], score: 0 };
            job.results.push(entry);
            /* v4.13: per-kind query roster — a gif slot is tested with gif
             * queries, a video slot with video queries (never shared terms) */
            const slotQueries = kindQueries(entry.type);
            for (const q of slotQueries){
                if (Date.now() > deadline) { entry.perQuery.push({ q, ok: null, why: 'budget' }); continue; }
                const s0 = Date.now();
                try {
                    const target = myLinkUrl(link, q);
                    const html = await Promise.race([
                        utils.fetchPage(target),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 45000))
                    ]);
                    const urls = extractProbeUrls(html, target, entry.type);
                    if (!urls.length) { entry.perQuery.push({ q, ok: false, found: 0, why: 'no-media', ms: Date.now() - s0 }); job.done++; continue; }
                    /* image slots: bytes must download + pass the byte gate */
                    if (entry.type === 'image'){
                        try {
                            const dg = await diskGuardOrSweep();
                            if (!dg.ok) throw new Error(dg.error);
                            const v = await dlLimit(() => mediaVerify.downloadVerified(urls[0], 'image', { timeout: 45000 }));
                            entry.perQuery.push({ q, ok: true, found: urls.length, dims: v.width + 'x' + v.height, ms: Date.now() - s0 });
                            entry.score++;
                        } catch (ve) {
                            entry.perQuery.push({ q, ok: false, found: urls.length, why: 'bytes: ' + ve.message.slice(0, 60), ms: Date.now() - s0 });
                        }
                    } else {
                        entry.perQuery.push({ q, ok: true, found: urls.length, ms: Date.now() - s0 });
                        entry.score++;
                    }
                    job.done++;
                } catch (e) {
                    entry.perQuery.push({ q, ok: false, why: String(e.message || 'error').slice(0, 80), ms: Date.now() - s0 });
                    job.done++;
                }
            }
        })));
        job.running = false;
        job.finishedAt = Date.now();
        job.ms = job.finishedAt - job.startedAt;
        try { temp.cleanup(); } catch (e) {}   /* v4.11: cache cleared after the download wave */
        console.log(`[verify-links] job ${job.id} done in ${(job.ms / 1000).toFixed(0)}s — ${job.results.filter(r2 => r2.score > 0).length}/${job.results.length} slots returned media on ≥1 query`);
        try {
            const headers = INTERNAL_TOKEN ? { 'x-bb-token': INTERNAL_TOKEN, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
            await axios.post(BOT_INTERNAL_URL + '/internal/verify-result', {
                jobId: job.id, startedAt: job.startedAt, ms: job.ms, queries: job.queries,
                results: job.results.map(r2 => ({ slot: r2.slot, name: r2.name, type: r2.type, url: r2.url, score: r2.score, total: (r2.perQuery || []).length, perQuery: r2.perQuery }))
            }, { headers, timeout: 30000, maxBodyLength: 32 * 1024 * 1024 });
            console.log('[verify-links] result pushed to bot');
        } catch (e) {
            console.error('[verify-links] push to bot failed:', e.message, '— GET /verify-links/' + job.id + ' still serves it');
        }
    })().catch(() => { job.running = false; });
});
app.get('/verify-links/:id', (req, res) => {
    if (!verifyJob || verifyJob.id !== req.params.id) return res.status(404).json({ ok: false, error: 'unknown job' });
    res.json({ ok: true, jobId: verifyJob.id, running: verifyJob.running, done: verifyJob.done, total: verifyJob.total, queries: verifyJob.queries, results: verifyJob.results });
});

// Cleanup endpoint
app.post('/cleanup', dataApi, (req, res) => {
    try {
        const result = temp.cleanup();
        res.json({
            success: true,
            message: 'Cleanup triggered successfully',
            deletedFiles: result.deletedCount || 0,
            freedSpaceMB: result.freedSpaceMB || 0
        });
    } catch (e) {
        console.error('Cleanup error:', e);
        res.status(500).json({
            error: 'Cleanup failed',
            message: e.message
        });
    }
});

// ─── v4.9.0: STEALTH-FETCH — the bot's old browser endpoint, moved here ───
// The Chrome stack (@sparticuz/chromium + puppeteer-core/stealth) used to
// live on whatsapp-qr-app; shipping it breached the bot's free-tier disk at
// deploy. It lives on THIS service now (see stealth-fetch.js). Same wire
// contract the bot served, so old callers keep working:
//   POST /stealth-fetch  {"url":"https://…"}  →  {ok, bytes, html}
//   optional shared secret: x-bb-token ↔ STEALTH_TOKEN (mirror of the old
//   bot setup; STEALTH_FETCH_TOKEN on a remote caller).
// NOT behind dataApi (same trust model as /health): the token above is the
// gate when the owner wants one. SSRF-guarded like every fetch here.
const stealthFetchMod = require('./stealth-fetch');
app.post('/stealth-fetch', async (req, res) => {
    const url = String((req.body || {}).url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
        return res.status(400).json({ ok: false, error: 'body must be {"url":"https://…"}' });
    }
    try { utils.safeUrl(url); }                  // SSRF guard — reject before any fetch
    catch (se) { return res.status(400).json({ ok: false, error: 'URL rejected: ' + se.message }); }
    const tok = process.env.STEALTH_TOKEN;
    if (tok && (req.get('x-bb-token') || '') !== tok) {
        return res.status(403).json({ ok: false, error: 'bad token' });
    }
    try {
        const html = await stealthFetchMod.stealthFetchHtml(url, { timeoutMs: 60000 });
        res.json({ ok: true, bytes: html.length, html: html });
    } catch (e) {
        console.error('[stealth-fetch] ' + url.slice(0, 100) + ': ' + e.message);
        res.status(502).json({ ok: false, error: e.message });
    }
});

// ─── PERIODIC TEMP SWEEP — disk stays clean even on idle days ───
setInterval(() => {
    try {
        const r = temp.cleanup();
        if (r && r.deletedCount) console.log(`[temp] sweep: ${r.deletedCount} file(s), ${(r.freedSpaceMB || 0).toFixed(1)}MB freed`);
    } catch (e) {}
}, 5 * 60 * 1000).unref?.();   // v4.7.6: sweep every 5min (was 15)

// 404 handler
app.use((req, res) => {
    res.status(404).json({
        error: 'Endpoint not found',
        availableEndpoints: [
            'POST /search',
            'POST /search-video',
            'POST /search-music',
            'POST /search-lyrics',
            'POST /album',
            'GET /album/:id/next',
            'GET /gif',
            'POST /music',
            'POST /video',
            'POST /download',
            'POST /cleanup',
            'GET /status',
            'GET /health'
        ]
    });
});

// Error handler
app.use((err, req, res, next) => {
    console.error('Server error:', err);
    res.status(500).json({
        error: 'Internal server error',
        message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong'
    });
});

// Start server
app.listen(PORT, () => {
    console.log(`🚀 Intelligent Scraper running on port ${PORT}`);
    console.log(`📁 Temp directory: ${temp.TEMP_DIR}`);
    console.log(`🔗 MYLINKS-ONLY mode: media comes ONLY from your slots (my_links.json / MYLINKS env / per-request)`);
    console.log(`🌐 Health check: http://localhost:${PORT}/health`);
});
