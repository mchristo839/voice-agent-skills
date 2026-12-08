// Shared logic for missed-call-textback: which calls get a text, when, and sending it.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { retell } from './_retell.mjs';

// Retell disconnection reasons, grouped by what they mean for the caller.
// Source: Retell's "Debug call disconnection" docs.
export const NEVER_ANSWERED = [
  'concurrency_limit_reached', 'no_valid_payment', 'credit_exhausted', 'budget_reached',
  'error_llm_websocket_open', 'registered_call_timeout'
];
export const DROPPED = [
  'error_llm_websocket_lost_connection', 'error_llm_websocket_runtime', 'error_llm_websocket_corrupt_payload',
  'error_no_audio_received', 'error_asr', 'error_retell', 'error_unknown'
];
export const HUNG_UP = ['user_hangup', 'inactivity'];
// Never text these callers, whatever else is true.
export const NEVER_TEXT = ['user_requested_dnc', 'scam_detected', 'marked_as_spam', 'network_blocked'];

const LEDGER = '.voice-agent/textback-sent.json';
const SMS_LEDGER = '.voice-agent/sms-sent.json'; // shared with sms-follow-up
const OPTOUTS = 'agent/sms-optouts.txt'; // shared with sms-follow-up
const E164 = /^\+[1-9]\d{7,14}$/;

export function loadConfig(path) {
  const p = path || (existsSync('agent/textback.json') ? 'agent/textback.json' : new URL('../textback.example.json', import.meta.url).pathname);
  let cfg;
  try { cfg = JSON.parse(readFileSync(p, 'utf8')); }
  catch (e) { throw new Error(`Could not read config ${p}: ${e.message}`); }
  for (const k of ['missed', 'dropped']) if (!cfg.templates?.[k]) throw new Error(`Config ${p} needs a "${k}" template`);
  if (cfg.time_zone) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: cfg.time_zone }); }
    catch { throw new Error(`Unknown time_zone "${cfg.time_zone}". Use an IANA name like America/Chicago or Europe/London`); }
  }
  if (!cfg.agent_ids?.length) {
    try { const s = JSON.parse(readFileSync('.voice-agent/state.json', 'utf8')); if (s.agent_id) cfg.agent_ids = [s.agent_id]; } catch {}
  }
  return { delay_seconds: 45, min_seconds: 15, cooldown_hours: 24, max_age_hours: 12, agent_ids: [], ...cfg, _path: p };
}

function readJson(p, fallback) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; } }

function optedOut(num) {
  if (!existsSync(OPTOUTS)) return false;
  return readFileSync(OPTOUTS, 'utf8').split('\n').map(s => s.trim()).includes(num);
}

// Is this call one we text back? Returns 'missed', 'dropped' or null, with the reason.
export function classify(call, cfg) {
  const r = call.disconnection_reason || '';
  const secs = (call.duration_ms || 0) / 1000;
  if (NEVER_TEXT.includes(r)) return { kind: null, why: `ended as ${r}, never texted` };
  if (NEVER_ANSWERED.includes(r)) return { kind: 'missed', why: `agent never answered (${r})` };
  if (DROPPED.includes(r)) return { kind: 'dropped', why: `call dropped (${r}) after ${Math.round(secs)}s` };
  if (r === 'no_concurrency_fallback') {
    return cfg.text_on_fallback ? { kind: 'missed', why: 'sent to the fallback number' } : { kind: null, why: 'sent to the fallback number (text_on_fallback is off)' };
  }
  if (HUNG_UP.includes(r) && secs < cfg.min_seconds) return { kind: 'missed', why: `caller gone after ${Math.round(secs)}s (${r})` };
  if (call.call_status === 'error') return { kind: 'missed', why: `call errored (${r || 'no reason given'})` };
  return { kind: null, why: `normal call (${r || call.call_status || 'unknown'}, ${Math.round(secs)}s)` };
}

// Everything we can decide from the call and local files alone.
export function decide(call, cfg, now = Date.now()) {
  const id = call.call_id;
  if (call.call_type && call.call_type !== 'phone_call') return { ok: false, why: 'web call' };
  if (call.direction && call.direction !== 'inbound') return { ok: false, why: 'outbound call' };
  if (cfg.agent_ids?.length && !cfg.agent_ids.includes(call.agent_id)) return { ok: false, why: 'different agent' };
  const { kind, why } = classify(call, cfg);
  if (!kind) return { ok: false, why };
  const to = call.from_number;
  if (!to || !E164.test(to)) return { ok: false, why: 'hidden or invalid caller number' };
  if (optedOut(to)) return { ok: false, why: `${to} opted out` };
  const ended = call.end_timestamp || call.start_timestamp || now;
  if (now - ended > cfg.max_age_hours * 3600e3) return { ok: false, why: `older than ${cfg.max_age_hours}h, too late to text` };
  const ledger = readJson(LEDGER, { calls: {}, numbers: {} });
  const sms = readJson(SMS_LEDGER, {});
  if (ledger.calls?.[id] || sms[id]) return { ok: false, why: 'already texted for this call' };
  const cutoff = now - cfg.cooldown_hours * 3600e3;
  const recent = [ledger.numbers?.[to], ...Object.values(sms).filter(e => e?.to === to).map(e => e.at)]
    .filter(Boolean).some(at => Date.parse(at) > cutoff);
  if (recent) return { ok: false, why: `${to} already got a text in the last ${cfg.cooldown_hours}h` };
  return { ok: true, kind, to, why };
}

// Did the caller get through on a later call, or did the business call them back?
export async function calledBack(call, to, cfg) {
  const since = call.start_timestamp || call.end_timestamp || 0;
  const from = { type: 'string', op: 'eq', value: to };
  const after = { type: 'number', op: 'ge', value: since };
  const pages = await Promise.all([
    retell('POST', '/v3/list-calls', { filter_criteria: { from_number: from, start_timestamp: after, direction: { type: 'enum', op: 'in', value: ['inbound'] } }, limit: 50 }),
    retell('POST', '/v3/list-calls', { filter_criteria: { to_number: from, start_timestamp: after, direction: { type: 'enum', op: 'in', value: ['outbound'] } }, limit: 50 })
  ]);
  for (const c of pages.flatMap(p => p?.items || [])) {
    if (c.call_id === call.call_id) continue;
    if (c.call_status === 'ongoing') return `${c.direction === 'outbound' ? 'you are calling them' : 'they are on another call with the agent'} now`;
    if (c.call_status === 'ended' && (c.duration_ms || 0) >= cfg.min_seconds * 1000) {
      return c.direction === 'outbound' ? 'you already called them back' : 'they called again and got through';
    }
  }
  return null;
}

// Quiet hours in the business's time zone. Returns ms to wait, or 0.
export function quietWait(cfg, now = Date.now()) {
  const q = cfg.quiet_hours;
  if (!q?.start || !q?.end) return 0;
  const toMin = s => { const [h, m] = s.split(':').map(Number); return h * 60 + (m || 0); };
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.time_zone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const m = Number(parts.find(p => p.type === 'hour').value) * 60 + Number(parts.find(p => p.type === 'minute').value);
  const s = toMin(q.start), e = toMin(q.end);
  const quiet = s < e ? (m >= s && m < e) : (m >= s || m < e);
  if (!quiet) return 0;
  return (((e - m) + 1440) % 1440) * 60e3;
}

export function fill(text, call, cfg) {
  const vars = { business_name: cfg.business_name, booking_link: cfg.booking_link, ...(call.retell_llm_dynamic_variables || {}) };
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '').replace(/\s+/g, ' ').trim();
}

export async function sendSms(to, body) {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token, SMS_FROM: from } = process.env;
  if (!sid || !token || !from) throw new Error('Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and SMS_FROM in .env');
  const base = process.env.TWILIO_BASE_URL || 'https://api.twilio.com';
  const form = new URLSearchParams({ To: to, Body: body });
  // SMS_FROM can be a phone number or a Messaging Service SID (starts with MG).
  if (/^MG[0-9a-f]{32}$/i.test(from)) form.set('MessagingServiceSid', from); else form.set('From', from);
  const res = await fetch(`${base}/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Twilio SMS failed (${res.status})${data.code ? ` code ${data.code}` : ''}: ${data.message || 'no message'}`);
  return data.sid;
}

export function record(call, to, kind, sid, now = Date.now()) {
  mkdirSync('.voice-agent', { recursive: true });
  const at = new Date(now).toISOString();
  const ledger = readJson(LEDGER, { calls: {}, numbers: {} });
  ledger.calls = { ...(ledger.calls || {}), [call.call_id]: { to, kind, sid, at } };
  ledger.numbers = { ...(ledger.numbers || {}), [to]: at };
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2));
  // Mark the call in sms-follow-up's file too, so it doesn't send a second "missed" text.
  const sms = readJson(SMS_LEDGER, {});
  writeFileSync(SMS_LEDGER, JSON.stringify({ ...sms, [call.call_id]: { to, key: `textback_${kind}`, sid, at } }, null, 2));
}

// Final checks and send. Used by the server after its delay, and by check.mjs.
export async function finish(call, cfg, { send }) {
  const d = decide(call, cfg);
  if (!d.ok) return `skip ${call.call_id}: ${d.why}`;
  const back = await calledBack(call, d.to, cfg);
  if (back) return `skip ${call.call_id}: ${back}`;
  const body = fill(cfg.templates[d.kind], call, cfg);
  if (!send) return `[dry run] ${d.kind} text to ${d.to} (${d.why}): ${body}`;
  const sid = await sendSms(d.to, body);
  record(call, d.to, d.kind, sid);
  return `sent ${d.kind} text to ${d.to} (${sid})`;
}
