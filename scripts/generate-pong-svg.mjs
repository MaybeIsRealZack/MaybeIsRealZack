#!/usr/bin/env node
/**
 * Contribution Pong generator.
 *
 * Fetches a GitHub user's public "contributions in the last year" calendar and
 * turns it into a self-contained, auto-playing Pong animation (animated SVG).
 *
 * Usage:
 *   node scripts/generate-pong-svg.mjs
 *   node scripts/generate-pong-svg.mjs --user MaybeIsRealZack --output pong-contributions.svg
 *   node scripts/generate-pong-svg.mjs --input contributions.html --output pong-contributions.svg
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_USERNAME = 'MaybeIsRealZack';

// Canvas and grid dimensions mirror GitHub's dark-mode contribution graph
// (53 weeks x 7 days, 12px cells with 3px gaps) with room for the Pong paddles
// and weekday labels on both sides.
const GEOMETRY = Object.freeze({
  width: 960,
  height: 170,
  court: { x0: 84, y0: 40, x1: 876, y1: 142 },
  grid: { x0: 84, y0: 40, cols: 53, rows: 7, cell: 12, gap: 3, pitch: 15 },
  ballRadius: 5,
  paddle: { width: 7, height: 42, leftX: 44, rightX: 916, inset: 4 },
  centerX: 480,
  centerY: 91,
});

// Official GitHub dark-theme contribution graph palette.
const COLORS = Object.freeze({
  levels: ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'],
  panel: '#0d1117',
  panelBorder: '#30363d',
  muted: '#8b949e',
  cyanLight: '#a5d6ff',
  greenLight: '#7ee787',
});

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";

const DAY_MS = 86_400_000;
const MAX_SEEDS = 3000;

/* -------------------------------------------------------------------------- */
/* Small utilities                                                            */
/* -------------------------------------------------------------------------- */

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function fmt(value, digits = 2) {
  const factor = 10 ** digits;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function decodeHtml(value) {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

function parseDateUTC(value) {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

function formatDate(date) {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function formatIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

/* -------------------------------------------------------------------------- */
/* Contribution parsing                                                       */
/* -------------------------------------------------------------------------- */

function attr(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return match ? decodeHtml(match[1]) : null;
}

/**
 * Parse the HTML returned by https://github.com/users/<name>/contributions
 * (also works with the HTML saved from the public profile page).
 */
export function parseContributions(html) {
  const tips = new Map();
  const tipPattern = /<tool-tip\b[^>]*\bfor="([^"]+)"[^>]*>([\s\S]*?)<\/tool-tip>/g;
  for (const match of html.matchAll(tipPattern)) {
    const text = decodeHtml(match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    tips.set(match[1], text);
  }

  const byId = new Map();
  const cellPattern = /<td\b([^>]*)>/g;
  for (const match of html.matchAll(cellPattern)) {
    const tag = match[1];
    const className = attr(tag, 'class') ?? '';
    if (!className.includes('ContributionCalendar-day')) continue;

    const date = attr(tag, 'data-date');
    const id = attr(tag, 'id');
    const levelRaw = attr(tag, 'data-level');
    if (!date || !id || levelRaw === null) continue;

    const idMatch = id.match(/^contribution-day-component-(\d+)-(\d+)$/);
    if (!idMatch) continue;

    const tip = tips.get(id);
    if (tip === undefined) {
      throw new Error(`Missing contribution tooltip for cell ${id} (${date}). GitHub may have changed its markup.`);
    }
    const countMatch = tip.match(/^([\d,]+)\s+contributions?\b/i);
    let count = 0;
    if (countMatch) count = Number(countMatch[1].replaceAll(',', ''));
    else if (!/^No contributions?\b/i.test(tip)) {
      throw new Error(`Unrecognized contribution tooltip for ${date}: "${tip}"`);
    }

    byId.set(id, {
      id,
      date,
      row: Number(idMatch[1]),
      col: Number(idMatch[2]),
      level: clamp(Number(levelRaw), 0, 4),
      count,
    });
  }

  if (byId.size === 0) {
    throw new Error('No contribution cells found in the HTML. GitHub may have changed its markup or blocked the request.');
  }

  const cells = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date));
  const seenDates = new Set();
  for (const cell of cells) {
    if (seenDates.has(cell.date)) throw new Error(`Duplicate contribution date: ${cell.date}`);
    seenDates.add(cell.date);
  }

  const cols = Math.max(...cells.map((cell) => cell.col)) + 1;
  const rows = Math.max(...cells.map((cell) => cell.row)) + 1;
  if (cols > GEOMETRY.grid.cols || rows > GEOMETRY.grid.rows) {
    throw new Error(
      `Contribution graph is ${cols} columns x ${rows} rows, but this animation supports at most ${GEOMETRY.grid.cols} x ${GEOMETRY.grid.rows}.`,
    );
  }
  const total = cells.reduce((sum, cell) => sum + cell.count, 0);
  const activeDays = cells.filter((cell) => cell.count > 0).length;
  const firstDate = parseDateUTC(cells[0].date);
  const lastDate = parseDateUTC(cells[cells.length - 1].date);

  const headingMatch = html.match(/id="js-contribution-activity-description"[^>]*>([\s\S]*?)<\/h2>/);
  if (!headingMatch) {
    throw new Error('Could not find the "contributions in the last year" heading in the GitHub response.');
  }
  const headingText = decodeHtml(headingMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  const countMatch = headingText.match(/([\d,]+)\s+contributions?\s+in the last year/i);
  let headingTotal;
  if (countMatch) headingTotal = Number(countMatch[1].replaceAll(',', ''));
  else if (/no contributions?\s+in the last year/i.test(headingText)) headingTotal = 0;
  else throw new Error(`Unrecognized contribution heading: "${headingText}"`);

  const inconsistentLevels = cells.some((cell) => (cell.level > 0) !== (cell.count > 0));
  if (inconsistentLevels) {
    throw new Error('Contribution counts and heat levels disagree; the page may be incomplete.');
  }
  if (headingTotal !== total) {
    throw new Error(`Contribution total mismatch: heading says ${headingTotal}, cells sum to ${total}.`);
  }

  return { cells, cols, rows, total, activeDays, firstDate, lastDate, headingTotal };
}

async function fetchContributionsHtml(username) {
  const url = `https://github.com/users/${encodeURIComponent(username)}/contributions`;
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; contribution-pong-svg-generator/1.0)',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status} for ${url}`);
  }
  return response.text();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadContributions({ input, username }) {
  if (input) {
    const html = await readFile(path.resolve(input), 'utf8');
    return parseContributions(html);
  }

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const html = await fetchContributionsHtml(username);
      return parseContributions(html);
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        console.warn(`Attempt ${attempt} failed (${error.message}); retrying...`);
        await sleep(attempt * 1500);
      }
    }
  }
  throw new Error(`Could not load contributions for ${username}: ${lastError?.message ?? lastError}`);
}

/* -------------------------------------------------------------------------- */
/* Deterministic auto-Pong simulation                                         */
/* -------------------------------------------------------------------------- */

function mulberry32(seed) {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bounds() {
  const { court, paddle, grid, ballRadius } = GEOMETRY;
  return {
    ballXMin: paddle.leftX + paddle.width / 2 + ballRadius,
    ballXMax: paddle.rightX - paddle.width / 2 - ballRadius,
    ballYMin: court.y0 + ballRadius,
    ballYMax: court.y1 - ballRadius,
    paddleYMin: court.y0 + paddle.inset + paddle.height / 2,
    paddleYMax: court.y1 - paddle.inset - paddle.height / 2,
  };
}

// Liang–Barsky segment / axis-aligned rectangle intersection.
function segmentRectEntry(a, b, rect) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const edges = [
    [-dx, a.x - rect.x0],
    [dx, rect.x1 - a.x],
    [-dy, a.y - rect.y0],
    [dy, rect.y1 - a.y],
  ];
  for (const [p, q] of edges) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  if (t1 < t0) return null;
  return { t0, t1 };
}

function activeCellRects(cells) {
  const { grid } = GEOMETRY;
  const inflate = 3;
  return cells
    .filter((cell) => cell.count > 0)
    .map((cell) => {
      const x = grid.x0 + cell.col * grid.pitch;
      const y = grid.y0 + cell.row * grid.pitch;
      return {
        ...cell,
        x,
        y,
        rect: {
          x0: x - inflate,
          y0: y - inflate,
          x1: x + grid.cell + inflate,
          y1: y + grid.cell + inflate,
        },
      };
    });
}

/**
 * Serve from the middle of the court, let two auto-paddles rally, and stop
 * when the ball next crosses the centre line after `target` seconds. The
 * return to the centre line gives us a natural, fade-masked loop point.
 */
function simulateRally(activeCells, seed, target = 27) {
  const { centerX, centerY } = GEOMETRY;
  const { ballXMin, ballXMax, ballYMin, ballYMax } = bounds();
  const rng = mulberry32(seed);
  const speed = 176 + rng() * 8;
  const dir = rng() < 0.5 ? -1 : 1;
  const angle = ((24 + rng() * 12) * Math.PI) / 180;
  const startY = centerY + (rng() * 2 - 1) * 10;

  let x = centerX;
  let y = startY;
  let vx = speed * Math.cos(angle);
  let vy = dir * speed * Math.sin(angle);
  let t = 0;

  const waypoints = [{ x, y, t }];
  const collisions = [];
  let centerCross = null;

  for (let step = 0; step < 400; step += 1) {
    const tWall = vy < 0 ? (ballYMin - y) / vy : (ballYMax - y) / vy;
    const tPaddle = vx > 0 ? (ballXMax - x) / vx : (ballXMin - x) / vx;
    const dt = Math.min(tWall, tPaddle);
    const cx = x + vx * dt;
    const cy = y + vy * dt;
    const ct = t + dt;

    // Stop on a centre-line crossing after the minimum round length.
    if (Math.abs(vx) > 1e-6 && (x - centerX) * (cx - centerX) < 0) {
      const k = (centerX - x) / (cx - x);
      const tc = t + dt * k;
      if (tc >= target && tc - t > 1e-6 && ct - tc > 1e-6) {
        centerCross = { t: tc, x: centerX, y: y + vy * dt * k };
        break;
      }
    }

    x = cx;
    y = cy;
    t = ct;

    if (tWall < tPaddle) {
      y = vy < 0 ? ballYMin : ballYMax;
      vy = -vy;
      collisions.push({ type: 'wall', side: vy > 0 ? 'top' : 'bottom', t, x, y });
      waypoints.push({ x, y, t });
    } else {
      x = vx > 0 ? ballXMax : ballXMin;
      collisions.push({ type: 'paddle', side: vx > 0 ? 'right' : 'left', t, x, y });
      waypoints.push({ x, y, t });

      // Paddle bounce: keep total speed constant, vary the angle a little so
      // the rally explores different rows of the contribution graph.
      vx = -vx;
      const nextAngle = ((19 + rng() * 18) * Math.PI) / 180;
      const verticalSign = vy < 0 ? -1 : 1;
      vy = verticalSign * speed * Math.sin(nextAngle);
      vx = Math.sign(vx) * Math.sqrt(Math.max(1, speed * speed - vy * vy));
    }
  }

  if (!centerCross) return null;

  const end = { x: centerCross.x, y: centerCross.y, t: centerCross.t };
  waypoints.push(end);
  const duration = centerCross.t;

  // Find every active contribution cell the ball crosses (expanded slightly by
  // its radius). Per-cell cooldown avoids double pulses at bounces.
  const entries = [];
  for (const cell of activeCells) {
    let lastT = -Infinity;
    for (let i = 0; i < waypoints.length - 1; i += 1) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const hit = segmentRectEntry(a, b, cell.rect);
      if (!hit) continue;

      const tEnter = a.t + (b.t - a.t) * hit.t0;
      if (tEnter < 0.7 || tEnter > duration - 0.55) continue;
      if (tEnter - lastT < 0.55) continue;

      // Ignore a segment that starts inside the (inflated) cell unless the
      // previous segment was actually outside it.
      if (hit.t0 <= 1e-6 && i > 0) {
        const prev = waypoints[i - 1];
        const prevPrev = waypoints[i - 2] ?? prev;
        const px = prev.x - (prev.x - prevPrev.x) * 1e-4;
        const py = prev.y - (prev.y - prevPrev.y) * 1e-4;
        const wasInside =
          px >= cell.rect.x0 && px <= cell.rect.x1 && py >= cell.rect.y0 && py <= cell.rect.y1;
        if (wasInside) continue;
      }

      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const k = clamp(hit.t0 + 1e-4, 0, 1);
      lastT = tEnter;
      entries.push({ cell, t: tEnter, x: a.x + dx * k, y: a.y + dy * k });
    }
  }
  entries.sort((a, b) => a.t - b.t);

  const paddleHits = collisions.filter((event) => event.type === 'paddle');
  const wallHits = collisions.filter((event) => event.type === 'wall');

  return {
    seed,
    duration,
    speed,
    serveY: startY,
    direction: dir,
    speedAngle: angle,
    waypoints,
    end,
    collisions,
    paddleHits,
    wallHits,
    entries,
  };
}

function groupEntries(entries, gap = 0.28, distance = 45) {
  const groups = [];
  for (const entry of entries) {
    const group = groups[groups.length - 1];
    if (
      group &&
      entry.t - group.lastT <= gap &&
      Math.hypot(entry.x - group.lastX, entry.y - group.lastY) <= distance
    ) {
      group.lastT = entry.t;
      group.lastX = entry.x;
      group.lastY = entry.y;
      group.members.push(entry);
    } else {
      groups.push({
        t: entry.t,
        x: entry.x,
        y: entry.y,
        lastT: entry.t,
        lastX: entry.x,
        lastY: entry.y,
        members: [entry],
      });
    }
  }
  return groups;
}

function chooseRally(activeCells) {
  let best = null;
  for (let seed = 1; seed <= MAX_SEEDS; seed += 1) {
    const rally = simulateRally(activeCells, seed);
    if (!rally) continue;

    const groups = groupEntries(rally.entries);
    const distinct = new Set(rally.entries.map((entry) => entry.cell.id)).size;
    const leftHits = rally.paddleHits.filter((event) => event.side === 'left').length;
    const rightHits = rally.paddleHits.filter((event) => event.side === 'right').length;
    const balance = Math.min(leftHits, rightHits);

    const score =
      distinct * 10 +
      groups.length * 2.4 +
      balance * 8 -
      Math.abs(rally.duration - 29) * 0.25 -
      Math.abs(rally.speed - 181) * 0.05;

    if (!best || score > best.score) {
      best = { ...rally, groups, distinct, leftHits, rightHits, score };
    }
  }
  if (!best) throw new Error('Could not simulate a rally for this contribution graph.');
  return best;
}

/* -------------------------------------------------------------------------- */
/* Paddle choreography                                                        */
/* -------------------------------------------------------------------------- */

function paddleKeysForSide(rally, side) {
  const { centerY } = GEOMETRY;
  const { paddleYMin, paddleYMax } = bounds();
  const own = rally.paddleHits.filter((hit) => hit.side === side).sort((a, b) => a.t - b.t);
  const opponent = rally.paddleHits.filter((hit) => hit.side !== side).sort((a, b) => a.t - b.t);

  const keys = [{ t: 0, y: centerY }];
  const push = (t, y) => {
    const last = keys[keys.length - 1];
    if (t <= last.t + 1e-4) return;
    keys.push({ t, y });
  };

  for (const hit of own) {
    let approachStart = 0;
    for (const other of opponent) {
      if (other.t < hit.t - 1e-6) approachStart = Math.max(approachStart, other.t);
    }
    // Drift back to the middle while the ball is away, then move out to meet
    // the incoming ball as it leaves the opposite paddle.
    push(approachStart, centerY);
    push(hit.t, clamp(hit.y, paddleYMin, paddleYMax));
  }
  push(rally.duration, centerY);
  return keys;
}

/* -------------------------------------------------------------------------- */
/* SMIL helpers                                                               */
/* -------------------------------------------------------------------------- */

function pulseKeys(times, duration, { ramp = 0.05, span = 0.4, peak = 1 } = {}) {
  const end = duration;
  const valid = [];
  for (const raw of [...times].sort((a, b) => a - b)) {
    const t = clamp(raw, 0, duration);
    if (t <= 0.08 || t + span + 0.06 >= end) continue;
    if (valid.length && t <= valid[valid.length - 1] + span + 0.02) continue;
    valid.push(t);
  }
  const keys = [{ t: 0, v: 0 }];
  for (const t of valid) {
    keys.push({ t, v: 0 });
    keys.push({ t: t + ramp, v: peak });
    keys.push({ t: t + span, v: 0 });
  }
  keys.push({ t: end, v: 0 });
  return keys;
}

function smilPulse(times, duration, options = {}) {
  const keys = pulseKeys(times, duration, options);
  const hasPulse = keys.some((key) => key.v > 0);
  if (!hasPulse) return '';
  const values = keys.map((key) => fmt(key.v, 2)).join(';');
  const keyTimes = keys.map((key) => fmt(key.t / duration, 5)).join(';');
  return `<animate attributeName="opacity" values="${values}" keyTimes="${keyTimes}" dur="${fmt(duration, 3)}s" repeatCount="indefinite"/>`;
}

function ringMarkup({ cx, cy, times, duration, startRadius = 3, endRadius = 17, span = 0.38, stroke = '#eafff2', strokeWidth = 1.4, peak = 0.85 }) {
  const valid = [...times]
    .sort((a, b) => a - b)
    .filter((t) => t > 0.08 && t + span + 0.06 < duration);
  if (valid.length === 0) return '';

  const rKeys = [{ t: 0, v: startRadius }];
  for (const t of valid) {
    rKeys.push({ t, v: startRadius });
    rKeys.push({ t: t + span, v: endRadius });
  }
  rKeys.push({ t: duration, v: endRadius });
  const rValues = rKeys.map((key) => fmt(key.v, 2)).join(';');
  const rKeyTimes = rKeys.map((key) => fmt(key.t / duration, 5)).join(';');

  const opacity = smilPulse(valid, duration, { ramp: 0.05, span, peak });
  return [
    `<circle cx="${fmt(cx, 2)}" cy="${fmt(cy, 2)}" r="${startRadius}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="0">`,
    `<animate attributeName="r" values="${rValues}" keyTimes="${rKeyTimes}" dur="${fmt(duration, 3)}s" repeatCount="indefinite"/>`,
    opacity,
    '</circle>',
  ].join('');
}

/* -------------------------------------------------------------------------- */
/* SVG rendering                                                              */
/* -------------------------------------------------------------------------- */

function monthLabels(data) {
  const { grid, width } = GEOMETRY;
  const labels = [];
  let previous = '';
  for (let col = 0; col < Math.min(data.cols, grid.cols); col += 1) {
    const weekStart = addDays(data.firstDate, col * 7);
    const key = `${weekStart.getUTCFullYear()}-${weekStart.getUTCMonth()}`;
    if (key !== previous) {
      labels.push(`<text x="${fmt(grid.x0 + col * grid.pitch, 1)}" y="${fmt(grid.y0 - 10, 1)}" class="month">${MONTHS[weekStart.getUTCMonth()]}</text>`);
      previous = key;
    }
  }
  return labels.join('');
}

function dayLabels() {
  const { grid } = GEOMETRY;
  const rows = [
    [1, 'Mon'],
    [3, 'Wed'],
    [5, 'Fri'],
  ];
  return rows
    .map(([row, label]) => {
      const baseline = grid.y0 + row * grid.pitch + grid.cell / 2 + 3.2;
      return `<text x="${fmt(grid.x0 - 9, 1)}" y="${fmt(baseline, 1)}" text-anchor="end" class="day">${label}</text>`;
    })
    .join('');
}

function renderSvg(data, rally, username) {
  const { width, height, grid, paddle, centerX } = GEOMETRY;
  const duration = rally.duration;
  const durationLabel = fmt(duration, 3);
  const activeCells = activeCellRects(data.cells);
  const activeById = new Map(activeCells.map((cell) => [cell.id, cell]));
  const total = data.total;

  const totalLabel = `${total} ${total === 1 ? 'contribution' : 'contributions'} in the last year`;

  /* ----- contributions & hit effects ----- */
  const cellBase = [];
  for (const cell of data.cells) {
    const x = grid.x0 + cell.col * grid.pitch;
    const y = grid.y0 + cell.row * grid.pitch;
    cellBase.push(
      `<rect x="${x}" y="${y}" width="${grid.cell}" height="${grid.cell}" rx="2" fill="${COLORS.levels[cell.level]}" data-date="${cell.date}" data-count="${cell.count}"/>`,
    );
  }

  const entriesByCell = new Map();
  for (const entry of rally.entries) {
    const list = entriesByCell.get(entry.cell.id) ?? [];
    list.push(entry.t);
    entriesByCell.set(entry.cell.id, list);
  }

  const cellOverlays = [];
  for (const [cellId, times] of entriesByCell) {
    const cell = activeById.get(cellId);
    if (!cell) continue;
    const anim = smilPulse(times, duration, { ramp: 0.05, span: 0.42, peak: 1 });
    if (!anim) continue;
    cellOverlays.push(
      `<rect x="${cell.x}" y="${cell.y}" width="${grid.cell}" height="${grid.cell}" rx="2" fill="#eafff0" opacity="0">${anim}</rect>`,
    );
  }

  /* ----- effects: cluster rings, paddle sparks, serve ring ----- */
  const cellRings = rally.groups
    .map((group) =>
      ringMarkup({ cx: group.x, cy: group.y, times: [group.t], duration, startRadius: 3, endRadius: 17, span: 0.4 }),
    )
    .join('');

  const leftHits = rally.paddleHits.filter((hit) => hit.side === 'left');
  const rightHits = rally.paddleHits.filter((hit) => hit.side === 'right');

  const paddleSparks = [
    ...leftHits.map((hit) =>
      ringMarkup({
        cx: paddle.leftX + paddle.width / 2 + 2,
        cy: hit.y,
        times: [hit.t],
        duration,
        startRadius: 3,
        endRadius: 15,
        span: 0.34,
        stroke: COLORS.cyanLight,
        peak: 0.9,
      }),
    ),
    ...rightHits.map((hit) =>
      ringMarkup({
        cx: paddle.rightX - paddle.width / 2 - 2,
        cy: hit.y,
        times: [hit.t],
        duration,
        startRadius: 3,
        endRadius: 15,
        span: 0.34,
        stroke: COLORS.greenLight,
        peak: 0.9,
      }),
    ),
  ].join('');

  const serveRingTime = fmt(0.58 / duration, 5);
  const serveRing = [
    `<circle cx="${centerX}" cy="${fmt(rally.serveY, 2)}" r="7" fill="none" stroke="${COLORS.greenLight}" stroke-width="1.5" opacity="0">`,
    `<animate attributeName="r" values="7;26;26" keyTimes="0;${serveRingTime};1" dur="${durationLabel}s" repeatCount="indefinite"/>`,
    `<animate attributeName="opacity" values="0.72;0;0" keyTimes="0;${serveRingTime};1" dur="${durationLabel}s" repeatCount="indefinite"/>`,
    '</circle>',
  ].join('');

  /* ----- paddles ----- */
  function paddleMarkup(side) {
    const isLeft = side === 'left';
    const x = isLeft ? paddle.leftX : paddle.rightX;
    const gradient = isLeft ? 'paddleLeftFill' : 'paddleRightFill';
    const hits = isLeft ? leftHits : rightHits;
    const keys = paddleKeysForSide(rally, side);

    const keyTimes = keys.map((key) => fmt(key.t / duration, 5)).join(';');
    const values = keys.map((key) => `0 ${fmt(key.y, 2)}`).join(';');
    const splines = Array(Math.max(0, keys.length - 1))
      .fill('0.42 0 0.58 1')
      .join(';');
    const flash = smilPulse(
      hits.map((hit) => hit.t),
      duration,
      { ramp: 0.04, span: 0.26, peak: 0.92 },
    );

    return [
      `<g transform="translate(${x} 0)">`,
      '<g>',
      `<animateTransform attributeName="transform" type="translate" values="${values}" keyTimes="${keyTimes}" dur="${durationLabel}s" repeatCount="indefinite" calcMode="spline" keySplines="${splines}"/>`,
      `<rect x="${-paddle.width / 2}" y="${-paddle.height / 2}" width="${paddle.width}" height="${paddle.height}" rx="${paddle.width / 2}" fill="url(#${gradient})" filter="url(#paddleGlow)"/>`,
      `<rect x="${-paddle.width / 2}" y="${-paddle.height / 2}" width="${paddle.width}" height="${paddle.height}" rx="${paddle.width / 2}" fill="#ffffff" opacity="0">${flash}</rect>`,
      '</g>',
      '</g>',
    ].join('');
  }

  /* ----- ball path, fade, trails ----- */
  const pathData = [
    `M${fmt(rally.waypoints[0].x, 2)} ${fmt(rally.waypoints[0].y, 2)}`,
    ...rally.waypoints.slice(1).map((point) => `L${fmt(point.x, 2)} ${fmt(point.y, 2)}`),
  ].join('');

  const fadeIn = 0.18;
  const fadeOut = 0.3;
  const ballFadeTimes = ['0', fmt(fadeIn / duration, 5), fmt((duration - fadeOut) / duration, 5), '1'].join(';');

  const trailLags = [0.06, 0.12, 0.18];
  const trailRadii = [4.0, 3.25, 2.55];
  const trailOpacities = [0.3, 0.16, 0.08];
  const trails = trailLags
    .map((lag, index) => {
      const begin = fmt(-(duration - lag), 3);
      return `<circle r="${trailRadii[index]}" fill="${COLORS.greenLight}" opacity="${trailOpacities[index]}"><animateMotion path="${pathData}" begin="${begin}s" dur="${durationLabel}s" repeatCount="indefinite" calcMode="paced"/></circle>`;
    })
    .join('');
  const trailTimes = ['0', fmt(0.46 / duration, 5), fmt(0.78 / duration, 5), fmt((duration - 0.38) / duration, 5), '1'].join(';');

  /* ----- month / day labels ----- */
  const monthMarkup = monthLabels(data);
  const dayMarkup = dayLabels();

  /* ----- title text ----- */
  const desc = `An auto-playing Pong rally across ${username}'s GitHub contribution graph. ${totalLabel} from ${formatDate(data.firstDate)} to ${formatDate(data.lastDate)}. ${rally.leftHits} left and ${rally.rightHits} right paddle returns; the ball lights up ${rally.distinct} active contribution days.`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Generated by scripts/generate-pong-svg.mjs · GitHub contributions: ${totalLabel} (${formatIsoDate(data.firstDate)} – ${formatIsoDate(data.lastDate)}) -->
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="pong-title pong-desc">
  <title id="pong-title">Contribution Pong — ${escapeXml(username)} (${totalLabel})</title>
  <desc id="pong-desc">${escapeXml(desc)}</desc>
  <defs>
    <linearGradient id="paddleLeftFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#a5d6ff"/>
      <stop offset="0.5" stop-color="#58a6ff"/>
      <stop offset="1" stop-color="#388bfd"/>
    </linearGradient>
    <linearGradient id="paddleRightFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#7ee787"/>
      <stop offset="0.5" stop-color="#39d353"/>
      <stop offset="1" stop-color="#2ea043"/>
    </linearGradient>
    <radialGradient id="ballHalo" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="#f0f6fc" stop-opacity="0.95"/>
      <stop offset="0.3" stop-color="#7ee787" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#7ee787" stop-opacity="0"/>
    </radialGradient>
    <filter id="paddleGlow" x="-240%" y="-45%" width="580%" height="190%">
      <feGaussianBlur stdDeviation="2.2" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <filter id="ballGlow" x="-200%" y="-200%" width="500%" height="500%">
      <feGaussianBlur stdDeviation="1.8" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <style>
      text { font-family: ${SANS}; }
      .month { font-size: 12px; fill: ${COLORS.muted}; }
      .day { font-size: 9px; fill: ${COLORS.muted}; }
    </style>
  </defs>

  <!-- GitHub-style contribution graph panel -->
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${COLORS.panel}"/>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="none" stroke="${COLORS.panelBorder}" stroke-width="1"/>

  <!-- month / weekday labels -->
  <g aria-hidden="true">${monthMarkup}${dayMarkup}</g>

  <!-- contributions in the last year -->
  <g id="contributions">${cellBase.join('')}</g>
  <g id="cell-flashes">${cellOverlays.join('')}</g>

  <!-- paddles -->
  <g id="paddles">${paddleMarkup('left')}${paddleMarkup('right')}</g>

  <!-- hit effects -->
  <g id="rings" fill="none">${cellRings}${paddleSparks}</g>
  <g id="serve-ring">${serveRing}</g>

  <!-- ball + comet trail -->
  <g id="trails" opacity="0">
    <animate attributeName="opacity" values="0;0;1;1;0" keyTimes="${trailTimes}" dur="${durationLabel}s" repeatCount="indefinite"/>${trails}
  </g>
  <g id="ball" opacity="0">
    <animate attributeName="opacity" values="0;1;1;0" keyTimes="${ballFadeTimes}" dur="${durationLabel}s" repeatCount="indefinite"/>
    <g>
      <animateMotion path="${pathData}" dur="${durationLabel}s" repeatCount="indefinite" calcMode="paced"/>
      <circle r="13" fill="url(#ballHalo)"/>
      <circle r="${GEOMETRY.ballRadius}" fill="#f0f6fc" filter="url(#ballGlow)"/>
      <circle cx="-1.3" cy="-1.3" r="1.55" fill="#ffffff" opacity="0.95"/>
    </g>
  </g>
</svg>
`;
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const options = {
    user: process.env.GITHUB_USER || DEFAULT_USERNAME,
    input: null,
    output: path.join(ROOT, 'pong-contributions.svg'),
    help: false,
    debug: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--debug') options.debug = true;
    else if (arg === '--user') options.user = argv[++i];
    else if (arg === '--input') options.input = argv[++i];
    else if (arg === '--output' || arg === '-o') options.output = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
    if (['--user', '--input', '--output', '-o'].includes(arg) && !argv[i]) {
      throw new Error(`Missing value for ${arg}`);
    }
  }
  return options;
}

function printHelp() {
  console.log(`Contribution Pong SVG generator

Options:
  --user <login>     GitHub username (default: ${DEFAULT_USERNAME})
  --input <file>     Parse a saved GitHub contributions HTML file instead of fetching
  --output <file>    Output SVG path (default: pong-contributions.svg)
  --debug            Print rally timing details
  -h, --help         Show this help

Environment:
  GITHUB_USER        Default username if --user is omitted
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (!options.user || !options.user.trim()) {
    throw new Error('GitHub username is required (use --user <login>).');
  }

  const data = await loadContributions({ input: options.input, username: options.user });
  const activeCells = activeCellRects(data.cells);
  const rally = chooseRally(activeCells);
  const svg = renderSvg(data, rally, options.user);
  const outputPath = path.resolve(options.output);
  await writeFile(outputPath, svg, 'utf8');

  if (options.debug) {
    console.log(
      `Rally seed ${rally.seed}: loop ${fmt(rally.duration, 3)}s, serve (480, ${fmt(rally.serveY, 2)}), speed ${fmt(rally.speed, 1)}px/s, end (${fmt(rally.end.x, 1)}, ${fmt(rally.end.y, 1)})`,
    );
    for (const event of rally.collisions) {
      console.log(`  ${event.type.padEnd(6)} ${event.side.padEnd(6)} t=${fmt(event.t, 2).padStart(6)}  (${fmt(event.x, 1)}, ${fmt(event.y, 1)})`);
    }
    console.log('  cluster rings:');
    for (const group of rally.groups) {
      console.log(`    t=${fmt(group.t, 2).padStart(6)}  (${fmt(group.x, 1)}, ${fmt(group.y, 1)})  cells=${group.members.length}  ${group.members.map((m) => m.cell.date).join(', ')}`);
    }
    console.log(`  cell pulses: ${rally.entries.length} across ${rally.distinct} active days`);
  }

  console.log(
    `Wrote ${path.relative(process.cwd(), outputPath)} — ${data.total} contributions, ${data.activeDays} active days, rally seed ${rally.seed}, ${fmt(rally.duration, 2)}s loop, ${rally.entries.length} cell hits (${rally.distinct} active days), ${rally.leftHits}L/${rally.rightHits}R returns.`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
