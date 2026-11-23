// Persistence: one JSON document in localStorage, sanitised on load and import by normalize().
// Changing the shape means bumping KEY or migrating in normalize().
import { UNITS, DURATION_UNITS } from './rules.js';

export const KEY = 'umpire-v1';
export const COLOURS = ['#1F6F6B', '#C2410C', '#7C3AED', '#2563EB', '#B45309', '#BE185D', '#15803D', '#475569'];

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function empty() {
  return { children: [], rules: [], strikes: [] };
}

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const id = v => (typeof v === 'string' && v ? v.slice(0, 40) : uid());

function normExpiry(e) {
  if (!e || typeof e !== 'object') return null;
  const amount = Math.round(num(e.amount) || 0);
  if (amount < 1 || !UNITS.includes(e.unit)) return null;
  return { amount: Math.min(amount, 999), unit: e.unit };
}

// A call's optional duration: N days or weeks, or null.
function normDuration(d) {
  if (!d || typeof d !== 'object') return null;
  const amount = Math.round(num(d.amount) || 0);
  if (amount < 1 || !DURATION_UNITS.includes(d.unit)) return null;
  return { amount: Math.min(amount, 999), unit: d.unit };
}

// An enforcement: { at, note } plus, for a timed consequence, `until` (when it ends), optional
// `endedAt`/`endNote` (ended early) and `extensions` [{ at, from, until, note }].
function normEnforcement(e) {
  const out = { at: e.at, note: str(e.note, 500) };
  const until = num(e.until);
  if (until === null || until <= e.at) return out;
  out.until = until;
  const ended = num(e.endedAt);
  if (ended !== null && ended >= e.at) { out.endedAt = ended; out.endNote = str(e.endNote, 500); }
  const ext = (Array.isArray(e.extensions) ? e.extensions : [])
    .filter(x => x && typeof x === 'object' && num(x.at) !== null && num(x.until) !== null)
    .map(x => ({ at: x.at, from: num(x.from) ?? e.at, until: x.until, note: str(x.note, 500) }))
    .sort((a, b) => a.at - b.at);
  if (ext.length) out.extensions = ext;
  return out;
}

// A rule's optional earned pardon: one strike can come off after N clean days (1-365).
function normPardonAfter(v) {
  const n = Math.round(num(v) || 0);
  return n >= 1 ? { pardonAfter: Math.min(n, 365) } : {};
}

function normCall(c) {
  if (!c || typeof c !== 'object') return null;
  const threshold = Math.round(num(c.threshold) || 0);
  if (threshold < 1) return null;
  const enforcements = (Array.isArray(c.enforcements) ? c.enforcements : [])
    .filter(e => e && num(e.at) !== null)
    .map(normEnforcement)
    .sort((a, b) => a.at - b.at);
  const out = { id: id(c.id), threshold: Math.min(threshold, 999), consequence: str(c.consequence) || 'Consequence', enforcements };
  const duration = normDuration(c.duration);
  if (duration) out.duration = duration;
  return out;
}

// Sanitises loaded or imported data: drops anything malformed or orphaned, fills defaults.
export function normalize(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const children = (Array.isArray(d.children) ? d.children : [])
    .filter(c => c && typeof c === 'object')
    .map((c, i) => ({
      id: id(c.id),
      name: str(c.name, 60) || 'Player',
      colour: typeof c.colour === 'string' && /^#[0-9a-f]{6}$/i.test(c.colour) ? c.colour : COLOURS[i % COLOURS.length],
      order: num(c.order) ?? i,
    }))
    .sort((a, b) => a.order - b.order);
  const childIds = new Set(children.map(c => c.id));
  const rules = (Array.isArray(d.rules) ? d.rules : [])
    .filter(r => r && typeof r === 'object' && childIds.has(r.childId))
    .map(r => ({
      id: id(r.id),
      childId: r.childId,
      name: str(r.name, 120) || 'Rule',
      expiry: normExpiry(r.expiry),
      calls: (Array.isArray(r.calls) ? r.calls : []).map(normCall).filter(Boolean),
      ...normPardonAfter(r.pardonAfter),
      archived: r.archived === true,
      createdAt: num(r.createdAt) ?? Date.now(),
    }));
  const ruleIds = new Set(rules.map(r => r.id));
  const strikes = (Array.isArray(d.strikes) ? d.strikes : [])
    .filter(s => s && typeof s === 'object' && ruleIds.has(s.ruleId) && num(s.at) !== null)
    .map(s => {
      const out = { id: id(s.id), ruleId: s.ruleId, at: s.at, note: str(s.note, 500) };
      // A pardon: optional, never before the strike itself.
      const p = num(s.pardonedAt);
      if (p !== null && p >= s.at) { out.pardonedAt = p; out.pardonNote = str(s.pardonNote, 500); }
      return out;
    });
  return { children, rules, strikes };
}

export function load(storage = globalThis.localStorage) {
  try {
    const text = storage && storage.getItem(KEY);
    return text ? normalize(JSON.parse(text)) : empty();
  } catch {
    return empty();
  }
}

export function save(data, storage = globalThis.localStorage) {
  try {
    storage.setItem(KEY, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}
