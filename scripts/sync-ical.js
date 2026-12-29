#!/usr/bin/env node
/**
 * sync-ical.js
 *
 * Autonomous booking calendar sync for gajowkawegorzewo.github.io
 *
 * Reads:
 *   availability/sources.json     - iCal URLs per object (Airbnb etc.)
 *   availability/manual-blocks.json - manually added booking ranges (Booking, direct etc.)
 *
 * Writes:
 *   availability.json             - { "Object Name": [ {from, to, source}, ... ], ... }
 *   calendar/<slug>.ics           - our merged iCal export per object (import to Booking)
 *
 * Node 18+ (uses built-in fetch). No external dependencies.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const SOURCES_PATH = path.join(ROOT, 'availability', 'sources.json');
const MANUAL_PATH = path.join(ROOT, 'availability', 'manual-blocks.json');
const OUT_AVAIL = path.join(ROOT, 'availability.json');
const CAL_DIR = path.join(ROOT, 'calendar');

const FETCH_TIMEOUT_MS = 15000;
const SITE_DOMAIN = 'gajowkawegorzewo.github.io';

// SUMMARY values we treat as "blocked" (case-insensitive contains).
// Sources we know:
//   Airbnb:   "Reserved", "Airbnb (Not available)"
//   Booking:  "CLOSED - Not available"
//   Slowhop:  "airbnb - 1221520 finalized", "Airbnbb - 1266952 finalized",
//             "Oskar - 1268257 finalized"  (← guest name leaks via SUMMARY)
// Any SUMMARY not matching is still kept (marked source=unknown) so an unusual
// upstream format never silently drops a real block. Our own ICS output
// re-writes SUMMARY to "Reserved" unconditionally — guest names never leak.
const BLOCKED_SUMMARY_PATTERNS = [
  /reserv/i,         // covers: reserved, reservation, "Manual reservation" (Aloha), "Reservation no XXX at alohacamp.com"
  /not available/i,
  /confirmed/i,
  /closed/i,
  /booking/i,
  /blocked/i,
  /busy/i,
  /unavailable/i,
  /finalized/i,      // Slowhop: "Oskar - 1268257 finalized"
  /airbnb/i,
];

// -------------------- HTTP fetch (built-in https, timeout, redirects) --------------------

function httpGet(urlStr, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch (err) {
      return reject(new Error(`Invalid URL: ${urlStr}`));
    }
    const req = https.get(
      {
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        port: urlObj.port || 443,
        headers: {
          'User-Agent': 'gajowka-ical-sync/1.0 (+https://gajowkawegorzewo.github.io)',
          'Accept': 'text/calendar, text/plain, */*',
        },
        timeout: FETCH_TIMEOUT_MS,
      },
      (res) => {
        // Handle redirects
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          if (redirectsLeft <= 0) {
            res.resume();
            return reject(new Error(`Too many redirects: ${urlStr}`));
          }
          const next = new URL(res.headers.location, urlStr).toString();
          res.resume();
          return resolve(httpGet(next, redirectsLeft - 1));
        }
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${urlStr}`));
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolve(data));
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout after ${FETCH_TIMEOUT_MS}ms: ${urlStr}`));
    });
    req.on('error', (err) => reject(err));
  });
}

// -------------------- iCal parsing --------------------

/**
 * Unfold iCal lines per RFC 5545 (lines starting with space/tab are continuations).
 */
function unfoldIcs(text) {
  // Normalise line endings first
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

/**
 * Parse VEVENT blocks from raw iCal text.
 * Returns array of { uid, summary, dtstart, dtend, description }
 * Date values are normalised to 'YYYYMMDD' strings (date-only).
 */
function parseIcs(text) {
  const lines = unfoldIcs(text);
  const events = [];
  let cur = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === 'BEGIN:VEVENT') {
      cur = {};
      continue;
    }
    if (line === 'END:VEVENT') {
      if (cur && cur.dtstart && cur.dtend) {
        events.push(cur);
      }
      cur = null;
      continue;
    }
    if (!cur) continue;

    // Split into "key (with params)" : "value"
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const keyFull = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const key = keyFull.split(';')[0].toUpperCase();

    if (key === 'UID') cur.uid = value;
    else if (key === 'SUMMARY') cur.summary = value;
    else if (key === 'DESCRIPTION') cur.description = value;
    else if (key === 'DTSTART') cur.dtstart = normaliseDate(value);
    else if (key === 'DTEND') cur.dtend = normaliseDate(value);
  }
  return events;
}

/**
 * Normalise an iCal date/datetime to YYYYMMDD (date-only).
 * Accepts: 20260528, 20260528T120000, 20260528T120000Z, 2026-05-28
 */
function normaliseDate(v) {
  if (!v) return null;
  const m = v.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
  if (!m) return null;
  return `${m[1]}${m[2]}${m[3]}`;
}

function ymdToIso(ymd) {
  // YYYYMMDD -> YYYY-MM-DD
  if (!ymd || ymd.length !== 8) return null;
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

function isoToYmd(iso) {
  // YYYY-MM-DD -> YYYYMMDD
  if (!iso) return null;
  return iso.replace(/-/g, '');
}

function isBlockedSummary(summary) {
  if (!summary) return false;
  return BLOCKED_SUMMARY_PATTERNS.some((re) => re.test(summary));
}

// -------------------- Merge / dedupe --------------------

/**
 * Merge overlapping or contiguous half-open ranges [from, to).
 * Input: array of { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD', source: '...' }
 * (DTEND in Airbnb iCal is exclusive — checkout day, when guest leaves)
 * Output: same shape, sorted, merged.
 */
function mergeRanges(ranges) {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.from.localeCompare(b.from));
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1];
    const cur = sorted[i];
    if (cur.from <= last.to) {
      // overlap or touch — extend
      if (cur.to > last.to) last.to = cur.to;
      // combine source labels (dedup)
      const srcs = new Set(
        String(last.source || '').split('+').map((s) => s.trim()).filter(Boolean)
      );
      for (const x of String(cur.source || '').split('+').map((v) => v.trim()).filter(Boolean)) srcs.add(x);
      last.source = Array.from(srcs).join('+');
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

// -------------------- Reguły łączenia linków --------------------
//
// ZASADA WŁAŚCICIELA: terminy otwierają się i zamykają wyłącznie z linków.
// Nie wpisuj tu ani w sources.json żadnych dat otwarcia.
//
// 1. Każda blokada z Airbnb, Bookingu i Slowhop zamyka termin.
// 2. Alohacamp sprzedaje tylko kilka miesięcy naprzód, a całą dalszą przyszłość oddaje jako
//    jedną "Manual reservation" na ok. 2 lata, której początek co dzień przesuwa się o dzień.
//    To limit kalendarza, nie rezerwacja: w ciągu najbliższego roku decydują inne linki.
// 3. Pokoje Gajówki ("pokoje"): poza sezonem dom idzie na Bookingu na 4 pokoje, w sezonie
//    wynajmowany jest w całości i wtedy wszystkie pokoje są zamknięte naraz. Dlatego noc,
//    w której zajęta jest tylko część pokoi, zamyka cały dom, a noc z zamkniętym kompletem
//    pokoi zostawiamy linkom całego domu (Airbnb i Booking).

const LIMIT_KALENDARZA_NOCY = 365;

function nightsBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 86400000);
}

function addDays(iso, n) {
  return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
}

function isCalendarLimit(key, summary, fromIso, toIso) {
  return (
    key === 'alohacamp' &&
    /^\s*manual reservation/i.test(summary || '') &&
    nightsBetween(fromIso, toIso) >= LIMIT_KALENDARZA_NOCY
  );
}

// Noce zajęte w części pokoi, ale nie we wszystkich. roomFeeds: tablica list zakresów.
function partlyBookedNights(roomFeeds) {
  if (roomFeeds.length < 2) return [];
  const closed = new Map();
  for (const feed of roomFeeds) {
    const nights = new Set();
    for (const r of feed) for (let d = r.from; d < r.to; d = addDays(d, 1)) nights.add(d);
    for (const d of nights) closed.set(d, (closed.get(d) || 0) + 1);
  }
  return [...closed]
    .filter(([, n]) => n < roomFeeds.length)
    .map(([d]) => ({ from: d, to: addDays(d, 1), source: 'Booking' }));
}

// -------------------- iCal output --------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}

function nowDtStamp() {
  const d = new Date();
  return (
    d.getUTCFullYear().toString() +
    pad2(d.getUTCMonth() + 1) +
    pad2(d.getUTCDate()) +
    'T' +
    pad2(d.getUTCHours()) +
    pad2(d.getUTCMinutes()) +
    pad2(d.getUTCSeconds()) +
    'Z'
  );
}

function buildIcs(objectName, slug, ranges) {
  const dtstamp = nowDtStamp();
  const lines = [];
  lines.push('BEGIN:VCALENDAR');
  lines.push('PRODID:-//Gajowka Wegorzewo//Booking Calendar 1.0//PL');
  lines.push('CALSCALE:GREGORIAN');
  lines.push('VERSION:2.0');
  lines.push(`X-WR-CALNAME:Gajowka - ${objectName}`);
  lines.push('X-WR-TIMEZONE:Europe/Warsaw');
  for (const r of ranges) {
    const fromYmd = isoToYmd(r.from);
    const toYmd = isoToYmd(r.to);
    if (!fromYmd || !toYmd) continue;
    const uid = `gajowka-${slug}-${fromYmd}-${toYmd}@${SITE_DOMAIN}`;
    lines.push('BEGIN:VEVENT');
    lines.push(`DTSTAMP:${dtstamp}`);
    lines.push(`DTSTART;VALUE=DATE:${fromYmd}`);
    lines.push(`DTEND;VALUE=DATE:${toYmd}`);
    lines.push('SUMMARY:Reserved');
    lines.push(`UID:${uid}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  // RFC 5545 requires CRLF
  return lines.join('\r\n') + '\r\n';
}

// -------------------- Main --------------------

async function main() {
  // Read configs
  let sources, manual;
  try {
    sources = JSON.parse(fs.readFileSync(SOURCES_PATH, 'utf8'));
  } catch (err) {
    console.error(`[fatal] Cannot read ${SOURCES_PATH}: ${err.message}`);
    process.exit(2);
  }
  try {
    manual = JSON.parse(fs.readFileSync(MANUAL_PATH, 'utf8'));
  } catch (err) {
    console.error(`[warn] Cannot read ${MANUAL_PATH}, using empty: ${err.message}`);
    manual = {};
  }

  if (!fs.existsSync(CAL_DIR)) fs.mkdirSync(CAL_DIR, { recursive: true });

  let previous = {};
  try {
    previous = JSON.parse(fs.readFileSync(OUT_AVAIL, 'utf8'));
  } catch (err) {
    console.error(`[warn] No previous availability.json: ${err.message}`);
  }

  const availability = {};
  const counts = {};
  let hadError = false;

  for (const [objectName, cfg] of Object.entries(sources)) {
    const slug = cfg.slug;
    if (!slug) {
      console.error(`[skip] ${objectName}: missing slug`);
      continue;
    }

    const ranges = [];

    // Manual blocks first
    const manualEntries = Array.isArray(manual[objectName]) ? manual[objectName] : [];
    for (const entry of manualEntries) {
      if (!entry || !entry.from || !entry.to) continue;
      ranges.push({
        from: entry.from,
        to: entry.to,
        source: entry.source || 'Manual',
      });
    }

    // External iCal sources
    const feeds = ['airbnb', 'booking', 'slowhop', 'alohacamp'].map((key) => ({ key, url: cfg[key], room: '' }));
    for (const [room, url] of Object.entries(cfg.pokoje || {})) feeds.push({ key: 'booking', url, room });
    const roomFeeds = [];
    const today = new Date().toISOString().slice(0, 10);
    let airbnbOk = false;
    let feedFailed = false;
    for (const { key, url, room } of feeds) {
      if (!url) continue;
      const feedName = room ? `${key} (${room})` : key;
      try {
        const text = await httpGet(url);
        if (!/BEGIN:VCALENDAR/.test(text)) throw new Error('not a calendar');
        const events = parseIcs(text);
        const target = room ? [] : ranges;
        if (room) roomFeeds.push(target);
        if (key === 'airbnb') airbnbOk = true;
        let kept = 0;
        let keptUnknown = 0;
        for (const ev of events) {
          let fromIso = ymdToIso(ev.dtstart);
          const toIso = ymdToIso(ev.dtend);
          if (!fromIso || !toIso) continue;
          if (toIso <= fromIso) continue;
          if (airbnbOk && isCalendarLimit(key, ev.summary, fromIso, toIso)) {
            const yearAhead = addDays(today, LIMIT_KALENDARZA_NOCY);
            if (fromIso < yearAhead) fromIso = yearAhead;
            if (toIso <= fromIso) continue;
          }
          // Defensive: if SUMMARY doesn't match any known "blocked" pattern, we
          // still keep the event (treat as block) but tag source=unknown so
          // someone reviewing availability.json can spot an unfamiliar format.
          // We never trust upstream SUMMARY in our output — buildIcs() rewrites
          // every event to "SUMMARY:Reserved" unconditionally.
          const matched = isBlockedSummary(ev.summary);
          const sourceLabel = matched
            ? key.charAt(0).toUpperCase() + key.slice(1)
            : 'unknown';
          target.push({
            from: fromIso,
            to: toIso,
            source: sourceLabel,
            // NOTE: deliberately NOT storing original UID / SUMMARY / DESCRIPTION —
            // those leak guest names (Slowhop "Oskar - 1268257 finalized"),
            // reservation IDs, and Airbnb last4 phone / URL. Scrubbed by design.
          });
          if (matched) kept++; else keptUnknown++;
        }
        const tag = keptUnknown > 0 ? `${kept} kept, ${keptUnknown} unknown-format kept` : `${kept} events kept`;
        console.error(`[ok] ${objectName} <- ${feedName}: ${tag}`);
      } catch (err) {
        hadError = true;
        feedFailed = true;
        console.error(`[err] ${objectName} <- ${feedName}: ${err.message}`);
      }
    }

    // Portal nie odpowiedział: zostaw też poprzednie blokady, żeby zajęte terminy się nie otworzyły.
    const kept = [...ranges, ...partlyBookedNights(roomFeeds)];
    if (feedFailed && Array.isArray(previous[objectName])) kept.push(...previous[objectName]);
    const merged = mergeRanges(kept);
    availability[objectName] = merged;
    counts[objectName] = merged.length;

    // Write per-object ICS (even if empty — valid VCALENDAR placeholder)
    const ics = buildIcs(objectName, slug, merged);
    const icsPath = path.join(CAL_DIR, `${slug}.ics`);
    // Zapisz tylko przy prawdziwej zmianie (sam znacznik czasu DTSTAMP nią nie jest),
    // żeby nie publikować strony od nowa przy każdym sprawdzeniu.
    const bezCzasu = (t) => t.replace(/^DTSTAMP:.*$/gm, '').replace(/\r/g, '');
    const stary = fs.existsSync(icsPath) ? fs.readFileSync(icsPath, 'utf8') : '';
    if (bezCzasu(stary) !== bezCzasu(ics)) fs.writeFileSync(icsPath, ics, 'utf8');
  }

  // Write availability.json
  fs.writeFileSync(OUT_AVAIL, JSON.stringify(availability, null, 2) + '\n', 'utf8');

  // Summary to stdout (machine-parseable)
  console.log(
    JSON.stringify({
      updated: true,
      objects: counts,
      hadFetchError: hadError,
    })
  );

  // If every external fetch failed (and there were any), exit non-zero so the workflow
  // surfaces the issue. Manual-only objects still succeed.
  if (hadError && Object.values(counts).every((n) => n === 0)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[fatal] ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
