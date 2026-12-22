/* ══════════════════════════════════════════════════════════════
 *  media-verify.js — v4.10.0 BYTE-LEVEL MEDIA VERIFICATION
 * ══════════════════════════════════════════════════════════════
 *  The boss: "all the downloads to be done in the intelligent
 *  scraper … it's sending the web logos and it's really broken."
 *
 *  URL filters (isJunkImageUrl) can never catch a logo that hides
 *  behind a clean-looking path (/wp-content/uploads/header.jpg).
 *  The only gate that ALWAYS works is on the BYTES: decode the real
 *  dimensions + magic bytes + minimum weight, and reject anything
 *  that is not what it claims to be. Every file this service pushes
 *  to the bot has passed HERE first — junk dies on the scraper, the
 *  bot never even sees it.
 *
 *  Dimension parsing is hand-rolled header math (PNG IHDR / GIF
 *  logical screen / JPEG SOF scan / WEBP VP8 variants) — no native
 *  image library on the free tier, and none needed for "is this a
 *  real picture".                                                  */
'use strict';
const axios = require('axios');
const utils = require('./utils');

/* Floors — env-tunable so the owner can tighten/loosen without a redeploy.
 * Images: real gallery content is ≥300px on a side and ≥25KB; logos,
 * banners, spacers and icons die at one or both.
 * v4.13.1 ALIGN WITH THE BOT — the sim found real photos dying here:
 * a 739x415 photo at 20KB ("too-small 20KB<25") and a 320x180 landscape
 * ("tiny-dims" vs the 300px floor). The BOT's own junk gate (imageTooSmall)
 * uses a 120px floor and no KB floor — the scraper was killing real
 * content the bot accepts, shorting every picked count. New floors:
 * ≥10KB (icons die, web-optimized real photos pass) and ≥120px on a side
 * (exactly the bot's MEDIA_MIN_DIM), ratio gate unchanged. */
const MIN_IMG_KB   = parseInt(process.env.MEDIA_MIN_IMG_KB  || '10', 10);
const MIN_IMG_DIM  = parseInt(process.env.MEDIA_MIN_IMG_DIM || '120', 10);
const MIN_GIF_MB   = parseFloat(process.env.MEDIA_MIN_GIF_MB  || '0.08');   /* 80KB mp4/gif loops */
const MIN_AUDIO_KB = parseInt(process.env.MEDIA_MIN_AUDIO_KB || '100', 10);
const MIN_VIDEO_MB = parseFloat(process.env.MEDIA_MIN_VIDEO_MB || '0.15');  /* 150KB — intro stings die */

const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* ── magic bytes ─────────────────────────────────────────────── */
function sniffMime(buf){
    if (!buf || buf.length < 12) return null;
    const b = buf;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'video/mp4';   /* ftyp */
    if ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) return 'audio/mpeg';
    if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return 'video/webm';  /* EBML */
    if (b[0] === 0x4F && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'audio/ogg';
    return null;
}

/* ── dimensions ──────────────────────────────────────────────── */
function pngDims(b){ return b.length >= 24 ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : null; }
function gifDims(b){ return b.length >= 10 ? { w: b.readUInt16LE(6),  h: b.readUInt16LE(8)  } : null; }
function jpegDims(b){
    let off = 2;
    while (off + 9 < b.length){
        if (b[off] !== 0xFF) { off++; continue; }
        const marker = b[off + 1];
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC){
            return { h: b.readUInt16BE(off + 5), w: b.readUInt16BE(off + 7) };
        }
        off += 2 + b.readUInt16BE(off + 2);
    }
    return null;
}
function webpDims(b){
    const fourcc = b.toString('ascii', 12, 16);
    try {
        if (fourcc === 'VP8 ' && b[23] === 0x9D && b[24] === 0x01 && b[25] === 0x2A)
            return { w: b.readUInt16LE(26) & 0x3FFF, h: b.readUInt16LE(28) & 0x3FFF };
        if (fourcc === 'VP8L'){
            const n = b.readUInt32LE(21);
            return { w: (n & 0x3FFF) + 1, h: ((n >> 14) & 0x3FFF) + 1 };
        }
        if (fourcc === 'VP8X') return { w: (b.readUIntLE(24, 3)) + 1, h: (b.readUIntLE(27, 3)) + 1 };
    } catch (_e) {}
    return null;
}
function mediaDims(buf, mime){
    try {
        if (mime === 'image/png')  return pngDims(buf);
        if (mime === 'image/gif')  return gifDims(buf);
        if (mime === 'image/jpeg') return jpegDims(buf);
        if (mime === 'image/webp') return webpDims(buf);
    } catch (_e) {}
    return null;
}

/* ── THE VERDICT ───────────────────────────────────────────────
 * kind: 'image' | 'gif' | 'video' | 'music'
 * Returns { ok, why?, mime, width, height, bytes } */
function verifyMediaBuffer(buf, kind){
    const bytes = buf ? buf.length : 0;
    const out = { ok: false, mime: null, width: 0, height: 0, bytes };
    if (!buf || bytes < 1024) { out.why = 'tiny(' + bytes + 'B)'; return out; }
    const mime = sniffMime(buf);
    out.mime = mime;
    if (!mime) { out.why = 'not-media(magic)'; return out; }
    const kb = bytes / 1024;
    if (mime.startsWith('image/')){
        const d = mediaDims(buf, mime) || { w: 0, h: 0 };
        out.width = d.w; out.height = d.h;
        if (kb < MIN_IMG_KB) { out.why = 'too-small(' + Math.round(kb) + 'KB<' + MIN_IMG_KB + ')'; return out; }
        if (!d.w || !d.h)    { out.why = 'no-dimensions'; return out; }
        if (d.w < MIN_IMG_DIM && d.h < MIN_IMG_DIM){
            out.why = 'logo-class(' + d.w + 'x' + d.h + '<' + MIN_IMG_DIM + ')'; return out;
        }
        out.ok = true; return out;
    }
    if (mime === 'image/gif' || kind === 'gif'){
        if (kb < MIN_GIF_MB * 1024) { out.why = 'loop-too-small(' + Math.round(kb) + 'KB)'; return out; }
        out.ok = true; return out;
    }
    if (mime.startsWith('video/')){
        if (bytes < MIN_VIDEO_MB * 1024 * 1024) { out.why = 'clip-too-small(' + Math.round(kb) + 'KB)'; return out; }
        out.ok = true; return out;
    }
    if (mime.startsWith('audio/')){
        if (kb < MIN_AUDIO_KB) { out.why = 'audio-too-small(' + Math.round(kb) + 'KB)'; return out; }
        out.ok = true; return out;
    }
    out.why = 'unexpected-mime(' + mime + ')'; return out;
}

/* ── DOWNLOAD + VERIFY in one call ─────────────────────────────
 * Ladder: plain UA → browser UA + same-origin Referer (hotlink
 * defense, same as the bot's old downloadAndCheck — the ladder
 * moved here WITH the download). Returns the verified payload or
 * throws with the exact verdict chain.                            */
const MAX_MB = { image: 20, gif: 45, video: 45, music: 20 };
async function downloadVerified(url, kind, opts = {}){
    const maxBytes = Math.ceil((MAX_MB[kind] || 20) * 1024 * 1024);
    utils.safeUrl(url);                                          /* SSRF guard before any fetch */
    let origin = '';
    try { origin = new URL(url).origin; } catch (_e) {}
    const attempts = [
        { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BreadBotScraper/4.10)' } },
        { headers: { 'User-Agent': UA_BROWSER, 'Referer': origin + '/', 'Accept': 'image/*,video/*,*/*' } }
    ];
    const errors = [];
    for (const a of attempts){
        try {
            const resp = await axios.get(url, {
                responseType: 'arraybuffer', timeout: opts.timeout || 60000,
                maxContentLength: maxBytes + 1, maxBodyLength: maxBytes + 1,
                validateStatus: s => s >= 200 && s < 300, ...a
            });
            const buf = Buffer.from(resp.data);
            const verdict = verifyMediaBuffer(buf, kind);
            if (!verdict.ok) throw new Error(verdict.why);
            verdict.referer = a.headers.Referer ? 'browser' : 'plain';
            verdict.buffer = buf;                            /* the verified bytes ride along */
            return verdict;                                  /* { ok, mime, width, height, bytes, buffer } */
        } catch (e) {
            errors.push(e.response ? 'http ' + e.response.status : (e.message || 'error'));
        }
    }
    throw new Error('download-verify failed [' + errors.join(' | ') + ']');
}

module.exports = { verifyMediaBuffer, downloadVerified, sniffMime, MIN_IMG_DIM, MIN_IMG_KB };
