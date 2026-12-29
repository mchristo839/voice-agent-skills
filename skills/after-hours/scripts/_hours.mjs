// Business hours logic for the after-hours skill. No dependencies. Node 18+.
// Works out whether the business is open right now in its own time zone,
// and builds the answer Retell's inbound call webhook expects.
import { readFileSync, existsSync } from 'node:fs';

export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const STATUSES = ['open', 'closing_soon', 'closed', 'holiday'];

// What the agent hears if the webhook is down. Put these in agent.json so the call still makes sense.
export const SAFE_DEFAULTS = {
  business_status: 'unknown',
  is_open: 'unknown',
  local_time: '',
  today_hours: '',
  closes_at: '',
  next_open: '',
  holiday_name: '',
  greeting: 'Thanks for calling. How can I help?',
  hours_instructions: 'You do not know if the team is in right now. Do not promise a transfer or a same day callback. Take a message with the caller\'s name, number and reason, and say someone will call back.',
  transfer_allowed: 'false'
};

export function loadConfig(path) {
  if (!existsSync(path)) throw new Error(`Missing ${path}. Copy hours.example.json from the skill folder to get started.`);
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { throw new Error(`${path} is not valid JSON: ${e.message}`); }
}

const RANGE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-4]):([0-5]\d)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function toMin(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }

// "07:00-18:00" -> [420, 1080]. An end at or before the start runs past midnight.
function parseRange(r) {
  const [a, b] = r.split('-');
  const start = toMin(a);
  let end = toMin(b);
  if (end <= start) end += 1440;
  return [start, end];
}

export function validate(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') return ['Config must be a JSON object'];
  if (!cfg.business_name) errors.push('Set business_name');
  try { new Intl.DateTimeFormat('en-US', { timeZone: cfg.timezone }).format(); if (!cfg.timezone) throw 0; }
  catch { errors.push(`timezone "${cfg.timezone ?? ''}" is not a valid IANA time zone, e.g. America/Chicago, Europe/London, Australia/Sydney`); }
  const checkRanges = (list, where) => {
    if (!Array.isArray(list)) { errors.push(`${where} must be a list like ["08:00-17:00"]. Use [] for closed`); return; }
    for (const r of list) {
      if (typeof r !== 'string' || !RANGE.test(r)) errors.push(`${where}: "${r}" should look like "08:00-17:00"`);
      else if (r.split('-')[0] === r.split('-')[1]) errors.push(`${where}: "${r}" starts and ends at the same time. For 24 hours use "00:00-24:00"`);
    }
  };
  if (!cfg.hours || typeof cfg.hours !== 'object') errors.push('Set hours, e.g. { "mon": ["08:00-17:00"], "sun": [] }');
  else {
    for (const k of Object.keys(cfg.hours)) if (!DAYS.includes(k)) errors.push(`hours: unknown day "${k}". Use ${DAYS.join(', ')}`);
    for (const d of DAYS) if (cfg.hours[d] !== undefined) checkRanges(cfg.hours[d], `hours.${d}`);
  }
  for (const [i, h] of (cfg.holidays || []).entries()) {
    const where = `holidays[${i}]${h?.name ? ` (${h.name})` : ''}`;
    const dates = h.date ? [h.date] : [h.from, h.to];
    if (!dates.every(d => typeof d === 'string' && DATE.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z')))) {
      errors.push(`${where}: give "date": "YYYY-MM-DD", or "from" and "to"`);
      continue;
    }
    if (h.from && h.from > h.to) errors.push(`${where}: "from" is after "to"`);
    if (h.hours !== undefined) checkRanges(h.hours, `${where}.hours`);
  }
  const csm = cfg.closing_soon_minutes ?? 15;
  if (typeof csm !== 'number' || csm < 0 || csm > 120) errors.push('closing_soon_minutes must be a number from 0 to 120');
  if (!cfg.flows || typeof cfg.flows !== 'object') errors.push('Set flows for open and closed (closing_soon and holiday are optional)');
  else {
    for (const k of Object.keys(cfg.flows)) if (!STATUSES.includes(k)) errors.push(`flows: unknown status "${k}". Use ${STATUSES.join(', ')}`);
    for (const k of ['open', 'closed']) if (!cfg.flows[k]) errors.push(`flows.${k} is missing`);
    for (const [k, f] of Object.entries(cfg.flows)) {
      if (!f || typeof f !== 'object') { errors.push(`flows.${k} must be an object`); continue; }
      if (f.agent_id && !/^agent_[A-Za-z0-9]+$/.test(f.agent_id)) errors.push(`flows.${k}.agent_id "${f.agent_id}" doesn't look like a Retell agent ID`);
      if (f.transfer_allowed !== undefined && ![true, false, 'emergencies'].includes(f.transfer_allowed)) errors.push(`flows.${k}.transfer_allowed must be true, false or "emergencies"`);
    }
    if (cfg.flows.open?.agent_id) errors.push('flows.open.agent_id is not allowed. Open calls use the agent bound to the number');
  }
  if (cfg.reject_when_closed !== undefined && typeof cfg.reject_when_closed !== 'boolean') errors.push('reject_when_closed must be true or false');
  if (cfg.clock && !['12h', '24h'].includes(cfg.clock)) errors.push('clock must be "12h" or "24h"');
  return errors;
}

// Local calendar parts of an instant in a time zone.
export function localParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23'
  });
  const p = Object.fromEntries(f.formatToParts(date).map(x => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return {
    ymd: `${p.year}-${p.month}-${p.day}`,
    dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
    minute: hour * 60 + Number(p.minute)
  };
}

// "2027-11-25 10:00" in the business time zone -> Date. Used by --at.
export function fromLocal(str, tz) {
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!m) {
    const d = new Date(str);
    if (isNaN(d)) throw new Error(`Can't read the time "${str}". Use "YYYY-MM-DD HH:MM" in the business time zone`);
    return d;
  }
  const [, y, mo, d, h, mi] = m.map(Number);
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wanted;
  for (let i = 0; i < 3; i++) {
    const p = localParts(new Date(guess), tz);
    const [py, pm, pd] = p.ymd.split('-').map(Number);
    const seen = Date.UTC(py, pm - 1, pd, Math.floor(p.minute / 60), p.minute % 60);
    if (seen === wanted) break;
    guess += wanted - seen;
  }
  return new Date(guess);
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return { ymd: t.toISOString().slice(0, 10), dow: t.getUTCDay(), month: t.getUTCMonth(), day: t.getUTCDate() };
}

function holidayFor(cfg, ymd) {
  return (cfg.holidays || []).find(h => h.date ? h.date === ymd : (h.from <= ymd && ymd <= h.to)) || null;
}

// Opening ranges that start on this local date, in minutes from its midnight.
export function dayPlan(cfg, ymd, dow) {
  const holiday = holidayFor(cfg, ymd);
  const list = holiday ? (holiday.hours || []) : (cfg.hours[DAYS[dow]] || []);
  return { holiday, ranges: list.map(parseRange).sort((a, b) => a[0] - b[0]) };
}

export function sayTime(min, clock = '12h') {
  min = ((min % 1440) + 1440) % 1440;
  const h = Math.floor(min / 60), m = min % 60;
  if (clock === '24h') return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (min === 0) return 'midnight';
  if (min === 720) return 'noon';
  const h12 = h % 12 || 12;
  return `${h12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`;
}

function sayRanges(ranges, clock) {
  if (!ranges.length) return 'closed';
  if (ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] === 1440) return 'open all day';
  return ranges.map(([a, b]) => `${sayTime(a, clock)} to ${sayTime(b, clock)}`).join(' and ');
}

function sayDay(offset, info) {
  if (offset === 0) return 'today';
  if (offset === 1) return 'tomorrow';
  if (offset < 7) return DAY_NAMES[info.dow];
  return `${DAY_NAMES[info.dow]}, ${MONTHS[info.month]} ${info.day}`;
}

// The heart of it: status of the business at an instant.
export function statusAt(cfg, date = new Date()) {
  const clock = cfg.clock || '12h';
  const now = localParts(date, cfg.timezone);
  const today = dayPlan(cfg, now.ymd, now.dow);
  const prev = addDays(now.ymd, -1);
  const spill = dayPlan(cfg, prev.ymd, prev.dow).ranges
    .filter(([, b]) => b > 1440).map(([a, b]) => [a - 1440, b - 1440]);
  const live = [...spill, ...today.ranges].find(([a, b]) => a <= now.minute && now.minute < b);

  let status;
  let closesAt = '';
  let after = now.minute; // look for the next opening after this minute, in today's frame
  if (live) {
    // Follow on into the next days when one range runs straight into the next (24 hour or overnight cover).
    let end = live[1];
    for (let off = 0, guard = 0; off <= 8 && guard < 50; guard++) {
      const d = addDays(now.ymd, off);
      const next = dayPlan(cfg, d.ymd, d.dow).ranges.find(([a]) => a + off * 1440 === end);
      if (!next) { if (off * 1440 + 1440 > end) break; off++; continue; }
      end = next[1] + off * 1440;
    }
    const left = end - now.minute;
    status = left <= (cfg.closing_soon_minutes ?? 15) ? 'closing_soon' : 'open';
    closesAt = left > 1440 ? '' : sayTime(end, clock);
    after = left > 1440 ? Infinity : end; // open for over a day: no next opening to give
  } else {
    status = today.holiday && !today.ranges.length ? 'holiday' : 'closed';
  }

  // Next opening, up to 14 days out. While open, that's the next opening after today's close.
  let nextOpen = '';
  for (let off = 0; off <= 14 && !nextOpen && after !== Infinity; off++) {
    const info = addDays(now.ymd, off);
    const start = dayPlan(cfg, info.ymd, info.dow).ranges.find(([a]) => a + off * 1440 > after);
    if (start) nextOpen = `${sayDay(off, info)} at ${sayTime(start[0], clock)}`;
  }

  const t = addDays(now.ymd, 0);
  return {
    status,
    is_open: live ? 'true' : 'false',
    local_time: `${DAY_NAMES[now.dow]}, ${MONTHS[t.month]} ${t.day}, ${sayTime(now.minute, clock)}`,
    today_hours: sayRanges(today.ranges, clock),
    closes_at: closesAt,
    next_open: nextOpen,
    holiday_name: today.holiday?.name || ''
  };
}

function fill(text, vars) {
  return String(text || '').replace(/\{\{(\w+)\}\}/g, (all, k) => (vars[k] !== undefined ? vars[k] : all)).replace(/\s+/g, ' ').trim();
}

// The flow for a status. closing_soon falls back to open, holiday falls back to closed.
export function flowFor(cfg, status) {
  const f = cfg.flows || {};
  if (status === 'closing_soon') return f.closing_soon || f.open;
  if (status === 'holiday') return f.holiday || f.closed;
  return f[status];
}

// Everything the agent gets as dynamic variables. Retell wants every value as a string.
export function variablesAt(cfg, date = new Date()) {
  const s = statusAt(cfg, date);
  const base = {
    business_name: cfg.business_name,
    business_status: s.status,
    is_open: s.is_open,
    local_time: s.local_time,
    today_hours: s.today_hours,
    closes_at: s.closes_at,
    next_open: s.next_open || (s.is_open === 'true' ? '' : 'not in the next two weeks'),
    holiday_name: s.holiday_name
  };
  const flow = flowFor(cfg, s.status) || {};
  const vars = {
    ...base,
    greeting: fill(flow.greeting, base) || SAFE_DEFAULTS.greeting,
    hours_instructions: fill(flow.instructions, base) || SAFE_DEFAULTS.hours_instructions,
    transfer_allowed: String(flow.transfer_allowed ?? (s.is_open === 'true'))
  };
  for (const [k, v] of Object.entries(cfg.extra_variables || {})) if (!(k in vars)) vars[k] = String(v);
  return { vars, flow, status: s.status };
}

// The JSON body for Retell's inbound webhook reply.
export function inboundResponse(cfg, date = new Date()) {
  const { vars, flow, status } = variablesAt(cfg, date);
  const closed = status === 'closed' || status === 'holiday';
  if (closed && cfg.reject_when_closed === true) return { status, body: { call_inbound: { reject: true } } };
  const call_inbound = { dynamic_variables: vars, metadata: { business_status: status } };
  if (flow.agent_id) call_inbound.override_agent_id = flow.agent_id;
  return { status, body: { call_inbound } };
}
