#!/usr/bin/env node
// Check agent/hours.json and show what the agent would be told.
// Usage:
//   node hours.mjs                          status right now
//   node hours.mjs --at "2027-12-25 10:00"  status at a local time in the business time zone
//   node hours.mjs --week                   the next 7 days, with holidays
//   node hours.mjs --defaults               fallback variables to paste into agent.json
//   node hours.mjs --config path/to/hours.json
import { loadConfig, validate, variablesAt, inboundResponse, fromLocal, localParts, dayPlan, sayTime, SAFE_DEFAULTS, DAYS } from './_hours.mjs';
import { arg } from './_retell.mjs';

const path = arg('config', 'agent/hours.json');

if (arg('defaults', false) === true) {
  console.log('Add these to "dynamic_variables" in agent/agent.json, then rerun retell-deploy.');
  console.log('The agent uses them only when the webhook doesn\'t answer.\n');
  console.log(JSON.stringify(SAFE_DEFAULTS, null, 2));
  process.exit(0);
}

let cfg;
try { cfg = loadConfig(path); } catch (e) { console.error(e.message); process.exit(1); }
const errors = validate(cfg);
if (errors.length) {
  console.error(`${path} has ${errors.length} problem${errors.length > 1 ? 's' : ''}:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

let at = new Date();
if (arg('at')) {
  try { at = fromLocal(arg('at'), cfg.timezone); } catch (e) { console.error(e.message); process.exit(1); }
}

if (arg('week', false) === true) {
  const start = localParts(at, cfg.timezone);
  console.log(`${cfg.business_name}, ${cfg.timezone}\n`);
  for (let i = 0; i < 7; i++) {
    const [y, m, d] = start.ymd.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + i));
    const ymd = t.toISOString().slice(0, 10);
    const { holiday, ranges } = dayPlan(cfg, ymd, t.getUTCDay());
    const hours = ranges.length ? ranges.map(([a, b]) => `${sayTime(a, cfg.clock)} to ${sayTime(b, cfg.clock)}`).join(', ') : 'closed';
    console.log(`${ymd} ${DAYS[t.getUTCDay()]}  ${hours}${holiday ? `   (${holiday.name || 'holiday'})` : ''}`);
  }
  process.exit(0);
}

const { vars } = variablesAt(cfg, at);
const { body } = inboundResponse(cfg, at);
console.log(`${cfg.business_name} at ${vars.local_time || 'that time'}: ${vars.business_status.toUpperCase()}\n`);
if (body.call_inbound.reject) {
  console.log('Retell would hang up before the call connects (reject_when_closed is true).');
} else {
  if (body.call_inbound.override_agent_id) console.log(`Routes to agent ${body.call_inbound.override_agent_id}\n`);
  console.log('The agent gets:');
  for (const [k, v] of Object.entries(vars)) console.log(`  {{${k}}} = ${v}`);
}
console.log('\nWebhook reply:\n' + JSON.stringify(body, null, 2));
