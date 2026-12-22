#!/usr/bin/env node
// Text recent callers a link to leave a Google review.
// Dry run (default): node review.mjs [--hours 48] [--config agent/review.json] [--call call_abc123]
// Send:              node review.mjs --send
// Run it every 15 to 30 minutes from cron. It sends nothing without --send.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { retell, arg } from './_retell.mjs';

const LEDGER = '.voice-agent/review-sent.json';
const OTHER_LEDGERS = ['.voice-agent/sms-sent.json', '.voice-agent/textback-sent.json']; // sms-follow-up, missed-call-textback
const OPTOUTS = 'agent/sms-optouts.txt'; // shared with the other SMS skills
const E164 = /^\+[1-9]\d{7,14}$/;

// Calls that ended the normal way. Anything else (voicemail, a phone menu, spam, errors,
// a do-not-call request, never connected) is not a real conversation and gets no text.
// Source: Retell's "Debug call disconnection" docs.
const NORMAL_ENDINGS = [
  'user_hangup', 'agent_hangup', 'call_transfer', 'transfer_bridged', 'transfer_cancelled',
  'call_take_over', 'inactivity', 'max_duration_reached'
];

// Google bans asking only happy customers for reviews. Refuse configs that try.
const GATING_KEYS = ['min_sentiment', 'sentiment', 'only_positive', 'positive_only', 'skip_negative', 'require_successful'];

const send = arg('send', false) === true;
const now = Number(arg('now-ms', Date.now())); // for testing a fixed time

function readJson(p, fallback) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; } }

function loadConfig(path) {
  const p = path || (existsSync('agent/review.json') ? 'agent/review.json' : new URL('../review.example.json', import.meta.url).pathname);
  let cfg;
  try { cfg = JSON.parse(readFileSync(p, 'utf8')); }
  catch (e) { throw new Error(`Could not read config ${p}: ${e.message}`); }
  const gating = GATING_KEYS.filter(k => k in cfg);
  if (gating.length) {
    throw new Error(`Config ${p} has ${gating.join(', ')}. Google's review policy bans asking only happy customers for reviews, so this skill doesn't filter by sentiment or outcome. Remove ${gating.length > 1 ? 'them' : 'it'}.`);
  }
  if (!cfg.template) throw new Error(`Config ${p} needs a "template"`);
  if (!cfg.review_link || /YOUR-PROFILE-CODE/.test(cfg.review_link)) {
    throw new Error(`Set "review_link" in ${p}. Copy it from your Google Business Profile (Read reviews, Get more reviews, Copy) or run find-place.mjs`);
  }
  if (!/^https:\/\//.test(cfg.review_link)) throw new Error('"review_link" must start with https://');
  if (!/\{\{review_link\}\}/.test(cfg.template)) throw new Error('The template must include {{review_link}}');
  if (!/stop/i.test(cfg.template)) throw new Error('Keep an opt-out line in the template, like "Reply STOP to opt out."');
  if (cfg.time_zone) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: cfg.time_zone }); }
    catch { throw new Error(`Unknown time_zone "${cfg.time_zone}". Use an IANA name like America/Chicago or Europe/London`); }
  }
  const out = {
    who: 'real_calls', delay_minutes: 60, min_seconds: 45, max_age_hours: 48, cooldown_days: 180,
    gap_after_other_texts_hours: 2, max_per_run: 20, agent_ids: [], ...cfg, _path: p
  };
  if (!['real_calls', 'booked'].includes(out.who)) throw new Error(`"who" must be "real_calls" or "booked", not "${out.who}"`);
  if (out.max_age_hours * 60 <= out.delay_minutes) throw new Error('"max_age_hours" must be longer than "delay_minutes", or nothing ever gets sent');
  if (!out.agent_ids.length) {
    const s = readJson('.voice-agent/state.json', {});
    if (s.agent_id) out.agent_ids = [s.agent_id];
  }
  return out;
}

function optOuts() {
  if (!existsSync(OPTOUTS)) return new Set();
  return new Set(readFileSync(OPTOUTS, 'utf8').split('\n').map(s => s.trim()).filter(Boolean));
}

// When did any other skill last text this number? Returns ms timestamp or 0.
function lastOtherText(to) {
  let last = 0;
  for (const p of OTHER_LEDGERS) {
    const data = readJson(p, {});
    const entries = p.endsWith('textback-sent.json') ? Object.values(data.calls || {}) : Object.values(data);
    for (const e of entries) if (e?.to === to && e.at) last = Math.max(last, Date.parse(e.at) || 0);
  }
  return last;
}

// Minutes until quiet hours end in the business's time zone, or 0 if it's fine to text now.
function quietWait(cfg, at = now) {
  const q = cfg.quiet_hours;
  if (!q?.start || !q?.end) return 0;
  const toMin = s => { const [h, m] = s.split(':').map(Number); return h * 60 + (m || 0); };
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.time_zone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const m = Number(parts.find(p => p.type === 'hour').value) * 60 + Number(parts.find(p => p.type === 'minute').value);
  const s = toMin(q.start), e = toMin(q.end);
  const quiet = s < e ? (m >= s && m < e) : (m >= s || m < e);
  return quiet ? ((e - m) + 1440) % 1440 : 0;
}

const yes = v => v === true || v === 'true' || v === 'yes';

// Decide one call. Returns { action: 'send' | 'wait' | 'skip', why, to? }.
export function decide(call, cfg, ctx) {
  if (call.call_type && call.call_type !== 'phone_call') return { action: 'skip', why: 'web call' };
  if (call.direction && call.direction !== 'inbound') return { action: 'skip', why: 'outbound call' };
  if (cfg.agent_ids.length && !cfg.agent_ids.includes(call.agent_id)) return { action: 'skip', why: 'different agent' };
  if (call.call_status === 'ongoing') return { action: 'wait', why: 'call still in progress' };
  if (call.call_status !== 'ended') return { action: 'skip', why: `call ${call.call_status || 'status unknown'}` };
  const r = call.disconnection_reason || '';
  if (!NORMAL_ENDINGS.includes(r)) return { action: 'skip', why: `ended as ${r || 'unknown'}, not a real conversation` };
  const secs = (call.duration_ms || 0) / 1000;
  if (secs < cfg.min_seconds) return { action: 'skip', why: `only ${Math.round(secs)}s, shorter than ${cfg.min_seconds}s` };
  const a = call.call_analysis;
  if (!a) return { action: 'wait', why: 'Retell has not analysed the call yet' };
  if (a.in_voicemail) return { action: 'skip', why: 'reached voicemail' };
  const custom = a.custom_analysis_data || {};
  if (yes(custom.do_not_call) || yes(custom.opted_out)) return { action: 'skip', why: 'caller asked not to be contacted' };
  if (cfg.who === 'booked' && !yes(custom.booked)) return { action: 'skip', why: 'did not book ("who" is "booked")' };

  const to = call.from_number;
  if (!to || !E164.test(to)) return { action: 'skip', why: 'hidden or invalid caller number' };
  if (ctx.optOuts.has(to)) return { action: 'skip', why: `${to} opted out` };
  if (ctx.ledger.calls[call.call_id]) return { action: 'skip', why: 'already asked for this call' };
  const lastAsk = Date.parse(ctx.ledger.numbers[to] || '') || 0;
  if (lastAsk && now - lastAsk < cfg.cooldown_days * 86400e3) return { action: 'skip', why: `${to} was asked in the last ${cfg.cooldown_days} days` };
  if (ctx.thisRun.has(to)) return { action: 'skip', why: `${to} already gets a text from another call in this run` };

  const ended = call.end_timestamp || (call.start_timestamp || 0) + (call.duration_ms || 0);
  const age = now - ended;
  if (age > cfg.max_age_hours * 3600e3) return { action: 'skip', why: `ended more than ${cfg.max_age_hours}h ago, too late to ask` };
  if (age < cfg.delay_minutes * 60e3) return { action: 'wait', why: `sends ${Math.ceil((cfg.delay_minutes * 60e3 - age) / 60e3)} min from now` };
  const other = lastOtherText(to);
  const gap = cfg.gap_after_other_texts_hours * 3600e3;
  if (other && now - other < gap) return { action: 'wait', why: `got another text ${Math.round((now - other) / 60e3)} min ago, waiting ${cfg.gap_after_other_texts_hours}h` };
  const q = quietWait(cfg);
  if (q) return { action: 'wait', why: `quiet hours, ${Math.floor(q / 60)}h ${q % 60}m left` };
  return { action: 'send', why: `${Math.round(secs)}s call, ended ${Math.round(age / 60e3)} min ago`, to };
}

function fill(text, call, cfg) {
  const custom = call.call_analysis?.custom_analysis_data || {};
  const vars = { ...(call.retell_llm_dynamic_variables || {}), ...custom, business_name: cfg.business_name, review_link: cfg.review_link };
  const name = String(vars.caller_name || vars.customer_name || '').trim().split(/\s+/)[0];
  vars.caller_name = name && name.length <= 20 ? name : 'there';
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '').replace(/\s+/g, ' ').trim();
}

async function sendSms(to, body) {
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
  if (!res.ok) {
    const err = new Error(`Twilio SMS failed (${res.status})${data.code ? ` code ${data.code}` : ''}: ${data.message || 'no message'}`);
    err.code = data.code;
    throw err;
  }
  return data.sid;
}

function record(ledger, call, to, sid) {
  const at = new Date(now).toISOString();
  ledger.calls[call.call_id] = { to, sid, at };
  ledger.numbers[to] = at;
  mkdirSync('.voice-agent', { recursive: true });
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2));
}

async function loadCalls(cfg, hours) {
  if (arg('call')) return [await retell('GET', `/v2/get-call/${arg('call')}`)];
  const filter = {
    call_type: { type: 'enum', op: 'in', value: ['phone_call'] },
    direction: { type: 'enum', op: 'in', value: ['inbound'] },
    start_timestamp: { type: 'range', op: 'bt', value: [now - hours * 3600e3 - 3600e3, now] }
  };
  if (cfg.agent_ids.length) filter.agent = cfg.agent_ids.map(agent_id => ({ agent_id }));
  const out = [];
  let pagination_key;
  do {
    const body = { filter_criteria: filter, limit: 1000, sort_order: 'ascending' };
    if (pagination_key) body.pagination_key = pagination_key;
    const page = await retell('POST', '/v3/list-calls', body);
    out.push(...(page.items || []));
    pagination_key = page.has_more ? page.pagination_key : undefined;
  } while (pagination_key && out.length < 10000);
  return out;
}

async function main() {
  const cfg = loadConfig(arg('config'));
  if (send && !(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.SMS_FROM)) {
    throw new Error('Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and SMS_FROM in .env before using --send');
  }
  const hours = Number(arg('hours', cfg.max_age_hours));
  const calls = await loadCalls(cfg, hours);
  const ledger = readJson(LEDGER, {});
  ledger.calls ||= {}; ledger.numbers ||= {};
  const ctx = { ledger, optOuts: optOuts(), thisRun: new Set() };

  console.log(`review-request: ${calls.length} call(s) from the last ${hours}h, config ${cfg._path}${send ? '' : ' (dry run, nothing is sent)'}`);
  if (!cfg.agent_ids.length) console.log('note: no agent_id in config or .voice-agent/state.json, so every agent on the account is included');
  const counts = { send: 0, wait: 0, skip: 0, sent: 0, failed: 0 };
  let sentThisRun = 0;
  for (const call of calls) {
    let d = decide(call, cfg, ctx);
    if (d.action === 'send' && sentThisRun >= cfg.max_per_run) d = { action: 'wait', why: `max_per_run (${cfg.max_per_run}) reached, next run` };
    counts[d.action]++;
    if (d.action !== 'send') { console.log(`${d.action.padEnd(4)} ${call.call_id}: ${d.why}`); continue; }
    ctx.thisRun.add(d.to);
    sentThisRun++;
    const body = fill(cfg.template, call, cfg);
    const warn = body.length > 160 ? ` [${body.length} chars, sends as ${Math.ceil(body.length / 153)} texts]` : '';
    if (!send) { console.log(`send ${call.call_id}: would text ${d.to} (${d.why})${warn}\n     "${body}"`); continue; }
    try {
      const sid = await sendSms(d.to, body);
      record(ledger, call, d.to, sid);
      counts.sent++;
      console.log(`sent ${call.call_id}: ${d.to} (${sid})${warn}`);
    } catch (e) {
      counts.failed++;
      console.error(`fail ${call.call_id}: ${e.message}`);
      if (e.code === 21610) {
        // The caller replied STOP to this sender before. Remember it so we never try again.
        mkdirSync('agent', { recursive: true });
        appendFileSync(OPTOUTS, `${existsSync(OPTOUTS) && !readFileSync(OPTOUTS, 'utf8').endsWith('\n') ? '\n' : ''}${d.to}\n`);
        console.error(`     added ${d.to} to ${OPTOUTS}`);
      }
      if (e.message.includes('(401)') || e.message.includes('(403)')) { console.error('Stopping: check the Twilio credentials.'); break; }
    }
  }
  const done = send ? `${counts.sent} sent, ${counts.failed} failed` : `${counts.send} would send`;
  console.log(`\n${done}, ${counts.wait} waiting, ${counts.skip} skipped`);
  if (!send && counts.send) console.log('Looks right? Run again with --send.');
  if (counts.failed) process.exitCode = 1;
}

main().catch(e => { console.error(e.message); process.exit(1); });
