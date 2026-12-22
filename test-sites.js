#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════
 *  test-sites.js — v4.11 SITE EFFICIENCY SUITE (the boss's rule:
 *  "test all sites on 12 different queries and on each site to see
 *  if they work efficiently or not")
 *
 *  Drives POST /test-all-sites on a running scraper and writes:
 *    · test-report.json — raw per-slot × per-query results
 *    · test-report.md   — human-readable efficiency table
 *
 *  Usage:
 *    node test-sites.js                       # localhost:10000
 *    SCRAPER_BASE=https://… node test-sites.js
 *    node test-sites.js http://localhost:10000
 *    node test-sites.js --queries q1,q2,…     # override the roster
 *    node test-sites.js --type image          # one kind only
 * ═══════════════════════════════════════════════════════════════ */
'use strict';
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const args = process.argv.slice(2);
function argValue(name){
    const i = args.indexOf(name);
    return (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) ? args[i + 1] : null;
}
const POSITIONAL = args.find(a => !a.startsWith('--') && a !== (argValue('--base') || '') && a !== (argValue('--queries') || '') && a !== (argValue('--type') || ''));
const BASE = (argValue('--base') || process.env.SCRAPER_BASE || POSITIONAL || 'http://localhost:10000').replace(/\/+$/, '');
const TOKEN = process.env.SCRAPER_TOKEN || '';
const TYPE = argValue('--type');
const QUERIES = argValue('--queries')
    ? argValue('--queries').split(',').map(s => s.trim()).filter(Boolean)
    : null;                                              /* null → server default (12) */

const headers = TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {};

function ms2s(ms){ return (ms / 1000).toFixed(1) + 's'; }

async function main(){
    console.log('► testing ' + BASE + ' — 12 queries per site, one by one (this takes minutes)');
    const body = {};
    if (QUERIES) body.queries = QUERIES;
    if (TYPE) body.type = TYPE;
    const t0 = Date.now();
    const r = await axios.post(BASE + '/test-all-sites', body,
        { headers, timeout: 4 * 60 * 60 * 1000, maxContentLength: 64 * 1024 * 1024, validateStatus: () => true });
    if (r.status !== 200 || !r.data || !r.data.ok){
        console.error('✗ test-all-sites failed: HTTP ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 300));
        process.exit(1);
    }
    const d = r.data;
    console.log('► done in ' + ms2s(Date.now() - t0) + ' — ' + d.alive + '/' + d.slots + ' slots alive with ' + d.queriesPerSlot + ' queries each');

    /* ── markdown report ── */
    const rows = d.report.slice().sort((a, b) => b.successRate - a.successRate);
    const md = [
        '# Site efficiency report — ' + new Date().toISOString(),
        '',
        '- Target: `' + BASE + '`',
        '- Queries per slot: **' + d.queriesPerSlot + '** (one call at a time)',
        '- Slots alive (≥1 query returned media): **' + d.alive + '/' + d.slots + '**',
        '- Total wall time: **' + ms2s(d.ms) + '**',
        '',
        '| slot | site | type | hit rate | avg ms | avg size/query | biggest | results | verdict |',
        '|---:|---|---|---:|---:|---:|---|'
    ];
    for (const s of rows){
        const verdict = s.successRate >= 70 ? '✅ efficient'
            : s.successRate >= 30 ? '⚠️ flaky'
            : s.ok > 0 ? '⚠️ barely alive'
            : '❌ dead';
        md.push('| ' + s.slot + ' | ' + s.name + ' | ' + s.type + ' | ' + s.successRate + '% | ' +
            s.avgMs + ' | ' + (s.avgBytes ? (s.avgBytes / 1048576).toFixed(2) + ' MB' : '—') + ' | ' +
            (s.maxBytes ? (s.maxBytes / 1048576).toFixed(1) + ' MB' : '—') + ' | ' + s.totalResults + ' | ' + verdict + ' |');
    }
    md.push('', '## Per-query detail (with returned file size)', '');
    for (const s of rows){
        md.push('### ' + s.slot + ' — ' + s.name + ' (' + s.type + ')');
        md.push('');
        md.push('| query | ok | results | ms | file size | via | error |');
        md.push('|---|---|---:|---:|---:|---|---|');
        for (const q of s.queries){
            const size = q.bytes > 0
                ? (q.bytes >= 1048576 ? (q.bytes / 1048576).toFixed(2) + ' MB' : (q.bytes / 1024).toFixed(0) + ' KB')
                : (q.ok ? 'unknown' : '—');
            md.push('| ' + q.q + ' | ' + (q.ok ? '✅' : '❌') + ' | ' + q.results + ' | ' + q.ms + ' | ' +
                size + ' | ' + (q.sizeVia || '') + (q.ctype ? ' · ' + q.ctype : '') + ' | ' + (q.error || '') + ' |');
        }
        md.push('');
    }
    fs.writeFileSync(path.join(__dirname, 'test-report.json'), JSON.stringify(d, null, 2));
    fs.writeFileSync(path.join(__dirname, 'test-report.md'), md.join('\n'));
    console.log('► wrote test-report.json + test-report.md');
    /* ── console summary ── */
    console.log('');
    console.log('SITE                          TYPE    HIT     AVG      SIZE/Q     RESULTS');
    for (const s of rows.slice(0, 40)){
        const sizeQ = s.avgBytes ? (s.avgBytes / 1048576).toFixed(2) + 'MB' : '—';
        console.log((s.name || '').slice(0, 28).padEnd(30) + s.type.padEnd(8) +
            (s.successRate + '%').padEnd(8) + String(s.avgMs + 'ms').padEnd(9) + sizeQ.padEnd(11) + s.totalResults);
    }
    const dead = rows.filter(s => s.ok === 0);
    if (dead.length) console.log('\n✗ DEAD SLOTS (0/' + d.queriesPerSlot + ' queries): ' + dead.map(s => s.slot + ':' + s.name).join(', '));
}

main().catch(e => { console.error('✗ ' + e.message); process.exit(1); });
