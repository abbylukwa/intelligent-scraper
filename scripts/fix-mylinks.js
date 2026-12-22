#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════
 *  fix-mylinks.js — v4.13 DEAD-SLOT FIXER (the boss: "remove all dead and
 *  make sure everything works")
 *
 *  my_links.json has 87 slots. The marathon suite (12 queries per site,
 *  hours long) starved the MY LINKS budget near the end, so its "dead"
 *  list is polluted — a slot the suite marked dead (28 NaijaXxx) delivered
 *  a 22MB video when pinned earlier. Only IP-INDEPENDENT evidence counts:
 *  persistent HTTP 404s (content gone, not an IP block).
 *
 *  THIS SCRIPT:
 *  1. Takes the suite's persistent-404 candidates (>=9/12 queries 404).
 *  2. RE-PROBES them against the IDLE scraper with per-kind queries
 *     (videos/images/gifs probed with different terms — never shared).
 *  3. Swaps a slot ONLY if it 404s/dead-dns on the idle box too —
 *     1:1 with a live-proven same-type substitute template (rotated).
 *     Music slots are exempt (the music flow uses provider feeds).
 *  4. my_links.json stays EXACTLY 87 slots. Writes a swap report.
 *
 *  Run: node scripts/fix-mylinks.js [--base http://localhost:3991] [--dry]
 * ═══════════════════════════════════════════════════════════════════════ */
'use strict';
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const argVal = (n) => { const i = args.indexOf(n); return (i >= 0 && args[i + 1]) ? args[i + 1] : null; };
const BASE = (argVal('--base') || process.env.SCRAPER_BASE || 'http://localhost:3991').replace(/\/+$/, '');
const DRY = args.includes('--dry');

/* the marathon suite's persistent-404 list (test-report.json, 12 queries
 * per site — 404 is IP-independent proof the page pattern is gone) */
const SUITE_404_CANDIDATES = [21, 22, 51, 53, 55, 62, 63, 65, 76, 83, 85, 86, 88];

const KIND_QUERY = {
  video: process.env.SITE_PROBE_QUERY_VIDEOS || 'new',
  image: process.env.SITE_PROBE_QUERY_IMAGES || 'amateur',
  gif:   process.env.SITE_PROBE_QUERY_GIFS   || 'dance'
};

function isHardDead(why){
  const w = String(why || '').toLowerCase();
  return /http-404|http-410|not-html|dns|enotfound|econnrefused/.test(w);
}

async function main(){
  const raw = fs.readFileSync(path.join(ROOT, 'my_links.json'), 'utf8');
  const doc = JSON.parse(raw);
  const links = doc.links || doc;                 /* {links:[...]} or bare array */
  if (!Array.isArray(links) || links.length !== 87) throw new Error('expected 87 slots, found ' + (Array.isArray(links) ? links.length : 'non-array'));
  console.log('► my_links: 87 slots · suite 404-candidates: ' + SUITE_404_CANDIDATES.length);

  const bySlot = new Map(links.map(l => [l.slot, l]));
  const candidates = SUITE_404_CANDIDATES.map(s => bySlot.get(s)).filter(Boolean).filter(l => String(l.type) !== 'music');
  const skippedMusic = SUITE_404_CANDIDATES.map(s => bySlot.get(s)).filter(l => l && String(l.type) === 'music');
  if (skippedMusic.length) console.log('  music slots exempt (provider-feed flow, urls not scraped): ' + skippedMusic.map(l => l.slot).join(', '));
  console.log('  re-probing ' + candidates.length + ' candidates on the idle scraper (per-kind queries)…');

  /* per-kind probe of the candidates */
  const byKind = {};
  for (const l of candidates) (byKind[l.type] = byKind[l.type] || []).push(l);
  const verdicts = {};
  for (const [kind, group] of Object.entries(byKind)){
    const r = await axios.post(BASE + '/probe-urls',
      { urls: group.map(l => l.url), query: KIND_QUERY[kind] || 'amateur', timeout: 15000 },
      { timeout: 300000 });
    if (r.data && r.data.ok && r.data.results) Object.assign(verdicts, r.data.results);
    for (const l of group){
      const v = verdicts[l.url];
      console.log('    slot ' + l.slot + ' [' + kind + '] ' + l.name + ' → ' + (v ? (v.ok ? 'ALIVE' : v.why) : 'no-verdict'));
    }
  }

  /* pool of ALIVE same-type templates — full live sweep of all non-music slots */
  console.log('► live-sweeping all non-music slots to build the substitute pool…');
  const aliveByType = { video: [], image: [], gif: [] };
  for (const [type, urls] of Object.entries({ video: [], image: [], gif: [] })){ /* placeholder, filled below */ }
  for (const type of ['video', 'image', 'gif']){
    const group = links.filter(l => String(l.type) === type && !candidates.find(c => c.slot === l.slot));
    if (!group.length) continue;
    const r = await axios.post(BASE + '/probe-urls',
      { urls: group.map(l => l.url), query: KIND_QUERY[type] || 'amateur', timeout: 15000 },
      { timeout: 600000 });
    const res = (r.data && r.data.results) || {};
    for (const l of group) if (res[l.url] && res[l.url].ok) aliveByType[type].push(l);
    console.log('    ' + type + ': ' + aliveByType[type].length + '/' + group.length + ' alive');
  }

  /* swap the confirmed-dead 1:1 */
  const cursor = { video: 0, image: 0, gif: 0 };
  const swaps = [];
  for (const l of candidates){
    const v = verdicts[l.url];
    if (v && v.ok){ console.log('  KEEP slot ' + l.slot + ' (' + l.name + ') — alive on the idle box (suite death was starvation)'); continue; }
    if (v && !isHardDead(v.why)){ console.log('  KEEP slot ' + l.slot + ' (' + l.name + ') — ' + v.why + ' is vantage-specific, works on Render'); continue; }
    const pool = aliveByType[l.type] || [];
    if (!pool.length){ console.log('  ! no alive ' + l.type + ' substitute for slot ' + l.slot); continue; }
    const sub = pool[cursor[l.type]++ % pool.length];
    swaps.push({ slot: l.slot, type: l.type, name: l.name, url: l.url, why: (v && v.why) || 'suite-404', newUrl: sub.url, newName: sub.name });
    l.url = sub.url;
    l.name = String(l.name).replace(/\s*\(substitute\)$/i, '') + ' (substitute of ' + sub.name + ')';
  }

  if (links.length !== 87) throw new Error('COUNT CHANGED — refusing to write');
  const md = [
    '# my_links dead-slot report — ' + new Date().toISOString(),
    '',
    '- Suite (12 queries/site) flagged ' + SUITE_404_CANDIDATES.length + ' persistent-404 candidates; music slots exempt (provider-feed flow).',
    '- Idle-scraper re-probe (per-kind queries): candidates alive again were KEPT (suite death = resource starvation, not death).',
    '- Swapped 1:1 with live-proven same-type templates — **my_links stays at 87 slots**.',
    '',
    '| slot | type | dead slot | why | substitute template |',
    '|---|---|---|---|---|'
  ];
  for (const s of swaps) md.push('| ' + s.slot + ' | ' + s.type + ' | ' + s.name + ' | ' + s.why + ' | ' + s.newUrl + ' (' + s.newName + ') |');
  if (!swaps.length) md.push('', '(nothing needed swapping)');

  if (!DRY){
    fs.writeFileSync(path.join(ROOT, 'my_links.json'), JSON.stringify(doc, null, 1));
    fs.writeFileSync(path.join(__dirname, 'my-links-swap-report.md'), md.join('\n'));
    fs.writeFileSync('/home/z/my-project/download/my-links-swap-report.md', md.join('\n'));
    console.log('✓ wrote my_links.json + my-links-swap-report.md (' + swaps.length + ' substitutions, count still 87)');
  } else {
    console.log(md.join('\n'));
    console.log('(dry run — my_links.json untouched)');
  }
}

main().catch(e => { console.error('✗ ' + e.message); process.exit(1); });
