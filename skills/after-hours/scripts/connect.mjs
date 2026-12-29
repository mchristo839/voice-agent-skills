#!/usr/bin/env node
// Point a Retell phone number's inbound webhook at the after-hours server.
// Dry run by default. Nothing changes without --yes.
// Usage:
//   node connect.mjs --url https://your-host/inbound [--number +15125550123] [--yes]
//   node connect.mjs --remove [--yes]          take the webhook off the number
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { retell, arg } from './_retell.mjs';
import { loadConfig, validate } from './_hours.mjs';

const statePath = '.voice-agent/state.json';
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
const number = arg('number', state.phone_number);
const url = arg('url');
const remove = arg('remove', false) === true;
const yes = arg('yes', false) === true;
const cfgPath = arg('config', 'agent/hours.json');

if (!number || number === true || !/^\+\d{8,15}$/.test(number)) {
  console.error('No phone number. Pass --number +15125550123 or run number-connect first so it is in .voice-agent/state.json');
  process.exit(1);
}
if (!remove && (!url || url === true)) {
  console.error('Pass --url with the public address of server.mjs, e.g. --url https://your-host/inbound');
  process.exit(1);
}
if (!remove) {
  let u;
  try { u = new URL(url); } catch { console.error(`"${url}" is not a valid URL`); process.exit(1); }
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) { console.error('Use an https:// URL. Retell sends caller numbers in the webhook.'); process.exit(1); }
}

const warnings = [];
// Print Retell errors (wrong key, unknown number) as one clear line.
async function api(method, path, body) {
  try { return await retell(method, path, body); }
  catch (e) { console.error(e.message); process.exit(1); }
}

const num = await api('GET', `/get-phone-number/${number}`);
const inbound = num.inbound_agents || [];
console.log(`Number:          ${num.phone_number_pretty || num.phone_number}`);
console.log(`Inbound agents:  ${inbound.length ? inbound.map(a => `${a.agent_id} (weight ${a.weight})`).join(', ') : 'none'}`);
console.log(`Webhook now:     ${num.inbound_webhook_url || 'none'}`);

if (!inbound.length && !remove) {
  warnings.push('The number has no inbound agent. If the webhook is down, Retell hangs up on the caller. Bind an agent with number-connect first.');
}

// Check the after-hours agents in hours.json exist, so a closed-hours call doesn't fail.
if (!remove && existsSync(cfgPath)) {
  const cfg = loadConfig(cfgPath);
  const errors = validate(cfg);
  if (errors.length) { console.error(`\n${cfgPath} has problems. Run hours.mjs to see them.`); process.exit(1); }
  for (const [status, flow] of Object.entries(cfg.flows)) {
    if (!flow.agent_id) continue;
    try {
      const a = await retell('GET', `/get-agent/${flow.agent_id}`);
      console.log(`Flow ${status.padEnd(12)} -> ${a.agent_name || flow.agent_id}`);
    } catch (e) {
      console.error(`\nflows.${status}.agent_id ${flow.agent_id} was not found in this Retell account. Fix it before connecting. (${e.message})`);
      process.exit(1);
    }
  }
  if (cfg.reject_when_closed) warnings.push('reject_when_closed is on. Callers outside hours hear nothing and the call never shows up in Retell.');
} else if (!remove) {
  warnings.push(`${cfgPath} not found here. The server needs it.`);
}

// Is the server up? Retell waits up to 10 seconds per try while the caller hears ringing.
if (!remove) {
  const health = new URL(url);
  health.pathname = '/health';
  health.search = '';
  try {
    const r = await fetch(health, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`status ${r.status}`);
    console.log(`Server check:    ${health} is up`);
  } catch (e) {
    warnings.push(`Could not reach ${health} (${e.message}). Start server.mjs and make sure it's public before going live.`);
  }
}

for (const w of warnings) console.log(`\nWarning: ${w}`);

const body = { inbound_webhook_url: remove ? null : url };
console.log(`\nWill send PATCH /update-phone-number/${number} ${JSON.stringify(body)}`);
if (!yes) {
  console.log('Dry run. Nothing changed. Add --yes to apply.');
  process.exit(0);
}

const updated = await api('PATCH', `/update-phone-number/${number}`, body);
console.log(`Done. Webhook is now ${updated.inbound_webhook_url || 'off'}.`);
mkdirSync('.voice-agent', { recursive: true });
const fresh = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
if (remove) delete fresh.inbound_webhook_url; else fresh.inbound_webhook_url = url;
writeFileSync(statePath, JSON.stringify(fresh, null, 2));
console.log(remove ? 'Calls go straight to the number\'s agent again.' : 'Call the number now and check the greeting matches the status hours.mjs prints.');
