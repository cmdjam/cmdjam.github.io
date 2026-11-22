// Pure rule logic: counting strikes, expiry windows and the state of each call.
// Everything is a function of (rule, strikes, now) with times as epoch milliseconds,
// so it runs the same in the page and under `node --test`.

export const UNITS = ['day', 'week', 'month'];
export const DURATION_UNITS = ['day', 'week'];   // a call's consequence runs for N days or weeks

// The moment `amount` units after `t`, in local calendar terms (DST-safe). A month step
// clamps to the end of a shorter month: 31 Jan + 1 month is 28/29 Feb, not 2/3 Mar.
export function addPeriod(t, amount, unit) {
  const d = new Date(t);
  if (unit === 'month') {
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + amount);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
  } else {
    d.setDate(d.getDate() + amount * (unit === 'week' ? 7 : 1));
  }
  return d.getTime();
}

// When a strike stops counting, or Infinity for a rule whose strikes never expire.
export function expiresAt(strike, rule) {
  return rule.expiry ? addPeriod(strike.at, rule.expiry.amount, rule.expiry.unit) : Infinity;
}

export function ruleStrikes(rule, strikes) {
  return strikes.filter(s => s.ruleId === rule.id).sort((a, b) => a.at - b.at);
}

// Strikes counting at time t: logged at or before t and not yet expired.
export function liveStrikes(rule, strikes, t) {
  return ruleStrikes(rule, strikes).filter(s => s.at <= t && expiresAt(s, rule) > t);
}

// When the next live strike drops off: the soonest expiry among strikes counting at `now`, or
// null when none are live or the rule's strikes never expire.
export function nextExpiry(rule, strikes, now) {
  if (!rule.expiry) return null;
  const live = liveStrikes(rule, strikes, now);
  return live.length ? Math.min(...live.map(s => expiresAt(s, rule))) : null;
}

export function countAt(rule, strikes, t) {
  return liveStrikes(rule, strikes, t).length;
}

export function sortedCalls(rule) {
  return rule.calls.slice().sort((a, b) => a.threshold - b.threshold);
}

export function lastEnforcement(call) {
  return call.enforcements.reduce((m, e) => (!m || e.at > m.at ? e : m), null);
}

// A call's last enforcement still stands while the count has stayed at or above its threshold
// ever since. The count only falls when a strike expires, so checking the enforcement moment
// and each expiry after it is enough. When it falls below, the call re-arms: its history stays,
// and it is due again once the count climbs back.
export function enforcementStands(rule, call, strikes, now) {
  const last = lastEnforcement(call);
  if (!last || last.at > now) return false;
  if (countAt(rule, strikes, last.at) < call.threshold) return false;
  for (const s of ruleStrikes(rule, strikes)) {
    const x = expiresAt(s, rule);
    if (x > last.at && x <= now && countAt(rule, strikes, x) < call.threshold) return false;
  }
  return true;
}

// 'enforced' | 'due' | 'pending'
export function callState(rule, call, strikes, now) {
  if (enforcementStands(rule, call, strikes, now)) return 'enforced';
  return countAt(rule, strikes, now) >= call.threshold ? 'due' : 'pending';
}

// Everything the views need about a rule at `now`.
export function ruleStatus(rule, strikes, now) {
  const count = countAt(rule, strikes, now);
  const calls = sortedCalls(rule).map((call, i, all) => ({
    call,
    state: callState(rule, call, strikes, now),
    final: i === all.length - 1,
  }));
  const top = calls.length ? calls[calls.length - 1].call.threshold : 0;
  const next = calls.find(c => c.call.threshold > count) || null;
  return {
    count,
    calls,
    due: calls.filter(c => c.state === 'due'),
    next,                                   // the next call still to be reached, if any
    overLimit: calls.length ? Math.max(0, count - top) : 0,
    limit: top,
  };
}

// ---- Consequences with a duration ----------------------------------------------------------
// A call may have `duration: { amount, unit }`. Enforcing it records `until` on the enforcement
// (addPeriod from the enforcement moment); Extend moves `until` (each step kept in `extensions`)
// and End early records `endedAt`. None of this touches the count or re-arming above.

// When an enforcement's consequence stops running: the earlier of `until` and an early end, or
// null for an enforcement without a duration.
export function consequenceEnd(e) {
  if (e.until == null) return null;
  return e.endedAt != null ? Math.min(e.endedAt, e.until) : e.until;
}

// Whether the consequence of enforcement `e` is running at `now`.
export function inForce(e, now) {
  const end = consequenceEnd(e);
  return end != null && e.at <= now && now < end;
}

// Every consequence running at `now` on a rule, soonest end first: [{ call, enforcement, until }].
export function inForceOn(rule, now) {
  const out = [];
  for (const call of rule.calls) {
    for (const e of call.enforcements) if (inForce(e, now)) out.push({ call, enforcement: e, until: consequenceEnd(e) });
  }
  return out.sort((a, b) => a.until - b.until);
}

// Calendar days from `now`'s date to `until`'s date in local time: 0 means it ends today.
// Rounding absorbs the 23- or 25-hour day of a DST change.
export function daysLeft(until, now) {
  const day = t => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  return Math.max(0, Math.round((day(until) - day(now)) / 864e5));
}

export function describeDuration(duration) {
  if (!duration) return '';
  return `${duration.amount} ${duration.amount === 1 ? duration.unit : duration.unit + 's'}`;
}

// The rule's story, newest first: strikes (flagged once expired), enforcements and what became
// of a timed consequence (extended, ended early, served).
const KIND_ORDER = { served: 0, ended: 1, extended: 2, enforced: 3, strike: 4 };
export function history(rule, strikes, now) {
  const out = [];
  for (const s of ruleStrikes(rule, strikes)) {
    const x = expiresAt(s, rule);
    out.push({ kind: 'strike', at: s.at, strike: s, expiresAt: x, expired: x <= now });
  }
  for (const call of rule.calls) {
    for (const e of call.enforcements) {
      out.push({ kind: 'enforced', at: e.at, call, enforcement: e });
      for (const x of e.extensions || []) if (x.at <= now) out.push({ kind: 'extended', at: x.at, call, enforcement: e, extension: x });
      const end = consequenceEnd(e);
      if (end == null || end > now) continue;
      if (e.endedAt != null && e.endedAt < e.until) out.push({ kind: 'ended', at: e.endedAt, call, enforcement: e });
      else out.push({ kind: 'served', at: e.until, call, enforcement: e });
    }
  }
  return out.sort((a, b) => b.at - a.at || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

export function describeExpiry(expiry) {
  if (!expiry) return 'Strikes never expire';
  const u = expiry.amount === 1 ? expiry.unit : expiry.unit + 's';
  return `Strikes expire after ${expiry.amount} ${u}`;
}
