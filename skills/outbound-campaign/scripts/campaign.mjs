#!/usr/bin/env node
// Call a CSV list with your Retell agent. Checks consent, a do-not-call list and each
// contact's local calling hours before every dial.
//
// Usage:
//   node campaign.mjs plan    [--config agent/campaign.json] [--now 2026-03-02T15:00:00Z]
//   node campaign.mjs run     [--config agent/campaign.json] --yes
//   node campaign.mjs results [--config agent/campaign.json]
//
// plan is always a dry run. run without --yes prints the plan and stops.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { retell, arg } from './_retell.mjs';

const cmd = ['plan', 'run', 'results'].includes(process.argv[2]) ? process.argv[2] : 'plan';
const cfgPath = arg('config', 'agent/campaign.json');
if (!existsSync(cfgPath)) {
  console.error(`Missing ${cfgPath}. Copy example.campaign.json from the skill folder and fill it in.`);
  process.exit(1);
}
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
const state = existsSync('.voice-agent/state.json') ? JSON.parse(readFileSync('.voice-agent/state.json', 'utf8')) : {};
const name = String(cfg.name || 'campaign').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60);
const logPath = `.voice-agent/campaigns/${name}.json`;
const dncPath = cfg.dnc_file || 'agent/dnc.txt';
const fromNumber = cfg.from_number || state.phone_number;
const agentId = cfg.agent_id || state.agent_id;
const maxAttempts = cfg.max_attempts ?? 2;
const retryMs = (cfg.retry_after_hours ?? 4) * 3600e3;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- files ----------

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v.trim() !== '')) rows.push(row);
  const head = (rows.shift() || []).map(h => h.trim().toLowerCase());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const normalise = n => {
  const s = String(n || '').replace(/[\s().-]/g, '');
  return s.startsWith('00') ? '+' + s.slice(2) : s;
};

function loadDnc() {
  if (!existsSync(dncPath)) return new Set();
  return new Set(readFileSync(dncPath, 'utf8').split('\n').map(s => normalise(s.split('#')[0])).filter(Boolean));
}

function addDnc(phone, why) {
  mkdirSync(dirname(dncPath), { recursive: true });
  appendFileSync(dncPath, `${phone}  # ${why} ${new Date().toISOString().slice(0, 10)}\n`);
}

function loadLog() {
  return existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : { campaign: name, contacts: {} };
}

function saveLog(log) {
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, JSON.stringify(log, null, 2));
}

// ---------- rules ----------

function localTime(tz, at) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(at);
  const get = t => parts.find(p => p.type === t)?.value;
  return { day: get('weekday'), mins: Number(get('hour')) * 60 + Number(get('minute')), label: `${get('weekday')} ${get('hour')}:${get('minute')}` };
}

const toMins = hhmm => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };
const winStart = toMins(cfg.calling_window?.start || '09:00');
const winEnd = toMins(cfg.calling_window?.end || '20:00');
const days = cfg.calling_days || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

function inWindow(tz, at) {
  let t;
  try { t = localTime(tz, at); } catch { return { ok: false, why: `unknown time zone "${tz}"` }; }
  if (!days.includes(t.day)) return { ok: false, why: `not a calling day there (${t.label})`, wait: true };
  if (t.mins < winStart || t.mins >= winEnd) return { ok: false, why: `outside calling hours there (${t.label})`, wait: true };
  return { ok: true, label: t.label };
}

const yes = v => ['yes', 'y', 'true', '1', 'opted_in', 'opted-in'].includes(String(v).trim().toLowerCase());
const FINAL = ['reached', 'booked', 'dnc', 'bad_number'];

// Decide for one contact. Returns { call: true } or { call: false, why, wait }.
function decide(c, entry, dnc, at) {
  if (!/^\+\d{8,15}$/.test(c.phone)) return { call: false, why: 'phone is not in E.164 format (+15125550101)' };
  if (!yes(c.consent)) return { call: false, why: 'no consent recorded' };
  if (dnc.has(c.phone)) return { call: false, why: 'on the do-not-call list' };
  const attempts = entry?.attempts || [];
  const last = attempts[attempts.length - 1];
  if (last && FINAL.includes(last.outcome)) return { call: false, why: `done (${last.outcome})` };
  if (last && !last.outcome) return { call: false, why: 'last call has no result yet, run results' };
  if (attempts.length >= maxAttempts) return { call: false, why: `tried ${attempts.length} times` };
  if (last && at - Date.parse(last.at) < retryMs) return { call: false, why: 'too soon to retry', wait: true };
  const tz = c.timezone || cfg.default_timezone;
  if (!tz) return { call: false, why: 'no time zone (add a timezone column or default_timezone)' };
  const w = inWindow(tz, at);
  if (!w.ok) return { call: false, why: w.why, wait: w.wait };
  return { call: true, local: w.label };
}

// Map a finished Retell call to an outcome.
function outcome(call) {
  const reason = call.disconnection_reason || '';
  const custom = call.call_analysis?.custom_analysis_data || {};
  if (reason === 'user_requested_dnc' || yes(custom.do_not_call)) return 'dnc';
  if (['no_valid_payment', 'credit_exhausted', 'budget_reached'].includes(reason)) return 'stop';
  if (['invalid_destination', 'dial_failed'].includes(reason)) return 'bad_number';
  if (call.call_status === 'not_connected' || ['dial_no_answer', 'dial_busy', 'voicemail_reached', 'ivr_reached', 'user_declined'].includes(reason)) return 'no_answer';
  if (call.call_status === 'error' || reason.startsWith('error_') || reason.includes('concurrency') || reason.startsWith('telephony_') || ['sip_routing_error', 'marked_as_spam', 'network_blocked', 'registered_call_timeout'].includes(reason)) return 'error';
  if (yes(custom.booked)) return 'booked';
  return 'reached';
}

// ---------- commands ----------

function loadContacts() {
  const path = arg('contacts', cfg.contacts);
  if (!path || !existsSync(path)) { console.error(`Contacts file not found: ${path}`); process.exit(1); }
  const rows = parseCsv(readFileSync(path, 'utf8'));
  if (rows.length && !('phone' in rows[0])) { console.error('The CSV needs a "phone" column.'); process.exit(1); }
  if (rows.length && !('consent' in rows[0])) { console.error('The CSV needs a "consent" column (yes or no). No consent column, no calls.'); process.exit(1); }
  const seen = new Set();
  return rows.map(r => ({ ...r, phone: normalise(r.phone) })).filter(r => !seen.has(r.phone) && seen.add(r.phone));
}

function plan(at) {
  const contacts = loadContacts();
  const log = loadLog();
  const dnc = loadDnc();
  const now = [], later = [], never = [];
  for (const c of contacts) {
    const d = decide(c, log.contacts[c.phone], dnc, at);
    if (d.call) now.push({ c, local: d.local });
    else (d.wait ? later : never).push({ c, why: d.why });
  }
  return { now, later, never, log };
}

function printPlan({ now, later, never }) {
  const cap = cfg.max_calls_per_run ?? 50;
  console.log(`Campaign: ${name}`);
  console.log(`From ${fromNumber || '(no number set)'}${agentId ? ` with agent ${agentId}` : ''}`);
  console.log(`Window ${cfg.calling_window?.start || '09:00'} to ${cfg.calling_window?.end || '20:00'} local, ${days.join(' ')}\n`);
  console.log(`Ready to call now: ${now.length}${now.length > cap ? ` (this run stops at ${cap})` : ''}`);
  for (const { c, local } of now.slice(0, cap)) console.log(`  ${c.phone}  ${c.first_name || ''}  (${local} there)`);
  if (later.length) {
    console.log(`\nLater: ${later.length}`);
    for (const { c, why } of later) console.log(`  ${c.phone}  ${why}`);
  }
  if (never.length) {
    console.log(`\nSkipped: ${never.length}`);
    for (const { c, why } of never) console.log(`  ${c.phone}  ${why}`);
  }
}

async function waitForEnd(callId, pollMs) {
  for (;;) {
    const call = await retell('GET', `/v2/get-call/${callId}`);
    if (['ended', 'error', 'not_connected'].includes(call.call_status)) return call;
    await sleep(pollMs);
  }
}

function record(log, phone, callId, call) {
  const entry = log.contacts[phone];
  const a = entry.attempts.find(x => x.call_id === callId);
  a.outcome = outcome(call);
  a.reason = call.disconnection_reason || call.call_status;
  a.seconds = Math.round((call.duration_ms || 0) / 1000);
  if (a.outcome === 'dnc') addDnc(phone, 'asked not to be called');
  return a;
}

async function run() {
  const at = new Date();
  const p = plan(at);
  printPlan(p);
  if (arg('yes') !== true) {
    console.log('\nDry run. Nothing was dialled. Add --yes to place these calls.');
    return;
  }
  if (!fromNumber) { console.error('\nNo from number. Set from_number in the config or run number-connect first.'); process.exit(1); }
  if (arg('now')) { console.error('\n--now only works with plan. Real calls always use the real time.'); process.exit(1); }

  const { log } = p;
  const queue = p.now.slice(0, cfg.max_calls_per_run ?? 50).map(x => x.c);
  const concurrency = Math.max(1, cfg.concurrency ?? 1);
  const gapMs = (cfg.gap_seconds ?? 20) * 1000;
  const pollMs = (cfg.poll_seconds ?? 5) * 1000;
  let stopping = false;
  process.on('SIGINT', () => { stopping = true; console.log('\nStopping after the calls in progress finish.'); });

  const active = new Set();
  const tally = {};
  console.log('');

  const dial = async c => {
    const dnc = loadDnc(); // re-read so a DNC added mid-run counts
    const d = decide(c, log.contacts[c.phone], dnc, new Date());
    if (!d.call) { console.log(`skip ${c.phone}: ${d.why}`); return; }
    const attempt = (log.contacts[c.phone]?.attempts.length || 0) + 1;
    const { phone, consent, timezone, ...rest } = c;
    const vars = Object.fromEntries(Object.entries({ ...(cfg.dynamic_variables || {}), ...rest }).map(([k, v]) => [k, String(v)]));
    const body = {
      from_number: fromNumber,
      to_number: phone,
      idempotency_key: `${name}-${phone.slice(1)}-${attempt}`.slice(0, 255),
      honor_internal_dnc: true,
      retell_llm_dynamic_variables: vars,
      metadata: { source: 'outbound-campaign', campaign: name, attempt }
    };
    if (agentId) body.override_agent_id = agentId;
    let created;
    try {
      created = await retell('POST', '/v2/create-phone-call', body);
    } catch (e) {
      console.log(`fail ${phone}: ${e.message}`);
      if (/\((402|429)\)/.test(e.message)) { stopping = true; console.log('Retell refused for billing or rate limits. Stopping the run.'); }
      if (/\(400\)/.test(e.message) && /dnc|do_not_call|do not call/i.test(e.message)) addDnc(phone, 'marked do not call in Retell');
      return;
    }
    const entry = log.contacts[phone] ||= { attempts: [] };
    entry.attempts.push({ call_id: created.call_id, at: new Date().toISOString(), attempt });
    saveLog(log);
    console.log(`dial ${phone} (attempt ${attempt}) call ${created.call_id}`);
    const call = await waitForEnd(created.call_id, pollMs);
    const a = record(log, phone, created.call_id, call);
    saveLog(log);
    tally[a.outcome] = (tally[a.outcome] || 0) + 1;
    console.log(`done ${phone}: ${a.outcome} (${a.reason}, ${a.seconds}s)`);
    if (a.outcome === 'stop') { stopping = true; console.log('Retell stopped the call for billing. Stopping the run.'); }
  };

  for (const c of queue) {
    if (stopping) break;
    while (active.size >= concurrency) await Promise.race(active);
    if (stopping) break;
    const job = dial(c).catch(e => console.log(`error ${c.phone}: ${e.message}`)).finally(() => active.delete(job));
    active.add(job);
    if (gapMs) await sleep(gapMs);
  }
  await Promise.all(active);
  console.log(`\nRun finished. ${Object.entries(tally).map(([k, v]) => `${k}: ${v}`).join(', ') || 'no calls placed'}`);
  console.log(`Log: ${logPath}`);
}

async function results() {
  const log = loadLog();
  let updated = 0;
  for (const [phone, entry] of Object.entries(log.contacts)) {
    for (const a of entry.attempts) {
      if (a.outcome) continue;
      const call = await retell('GET', `/v2/get-call/${a.call_id}`);
      if (!['ended', 'error', 'not_connected'].includes(call.call_status)) continue;
      record(log, phone, a.call_id, call);
      updated++;
    }
  }
  saveLog(log);
  const counts = {};
  for (const entry of Object.values(log.contacts)) {
    const last = entry.attempts[entry.attempts.length - 1];
    const k = last?.outcome || 'waiting';
    counts[k] = (counts[k] || 0) + 1;
  }
  console.log(`Campaign: ${name}. Updated ${updated} call${updated === 1 ? '' : 's'}.`);
  for (const k of ['booked', 'reached', 'no_answer', 'dnc', 'bad_number', 'error', 'stop', 'waiting']) {
    if (counts[k]) console.log(`  ${k.padEnd(11)} ${counts[k]}`);
  }
  const contacts = cfg.contacts && existsSync(cfg.contacts) ? loadContacts() : [];
  if (contacts.length) console.log(`  ${'not called'.padEnd(11)} ${contacts.filter(c => !log.contacts[c.phone]).length}`);
}

if (cmd === 'plan') {
  const at = arg('now') ? new Date(arg('now')) : new Date();
  if (isNaN(at)) { console.error('--now must be a date, e.g. 2026-03-02T15:00:00Z'); process.exit(1); }
  printPlan(plan(at));
  console.log('\nThis is a plan. Nothing was dialled.');
} else if (cmd === 'run') await run();
else await results();
