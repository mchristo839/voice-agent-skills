#!/usr/bin/env node
// Look back over recent calls and show who should get a missed call text.
// Use it to test your setup, and to catch up after quiet hours or server downtime.
// Run:  node check.mjs [--hours 12] [--call call_abc123] [--config agent/textback.json] [--send]
// Without --send it prints the texts it would send and sends nothing.
import { retell, listCalls, arg } from './_retell.mjs';
import { loadConfig, quietWait, finish } from './_textback.mjs';

const send = arg('send', false) === true;
let cfg;
try { cfg = loadConfig(typeof arg('config') === 'string' ? arg('config') : undefined); }
catch (e) { console.error(e.message); process.exit(1); }

const hours = Number(arg('hours', cfg.max_age_hours));
if (!(hours > 0)) { console.error('--hours must be a number above 0'); process.exit(1); }

try {
  let calls;
  if (typeof arg('call') === 'string') {
    calls = [await retell('GET', `/v2/get-call/${encodeURIComponent(arg('call'))}`)];
  } else {
    const sinceMs = Date.now() - hours * 3600e3;
    const agents = cfg.agent_ids.length ? cfg.agent_ids : [undefined];
    calls = (await Promise.all(agents.map(agentId => listCalls({ agentId, sinceMs })))).flat();
    calls.sort((a, b) => (a.start_timestamp || 0) - (b.start_timestamp || 0));
  }

  const wait = quietWait(cfg);
  const doSend = send && !wait;
  if (send && wait) console.log(`Quiet hours in ${cfg.time_zone}. Showing what would go out, sending nothing. Run again in ${Math.round(wait / 60e3)} min.\n`);
  const scope = typeof arg('call') === 'string' ? '1 call' : `${calls.length} call(s) in the last ${hours}h${cfg.agent_ids.length ? ` for ${cfg.agent_ids.length} agent(s)` : ''}`;
  console.log(`${scope}.${doSend ? '' : ' Dry run.'}`);

  let texted = 0, failed = 0;
  for (const call of calls) {
    if (call.call_status === 'ongoing' || call.call_status === 'registered') continue;
    const ended = call.end_timestamp || call.start_timestamp || 0;
    if (Date.now() - ended < cfg.delay_seconds * 1000) { console.log(`skip ${call.call_id}: ended under ${cfg.delay_seconds}s ago, the server handles it`); continue; }
    try {
      const line = await finish(call, cfg, { send: doSend });
      console.log(line);
      if (line.startsWith('sent') || line.startsWith('[dry run]')) texted++;
      if (doSend && line.startsWith('sent')) await new Promise(r => setTimeout(r, 1100)); // stay under 1 text a second
    } catch (e) { failed++; console.error(`error ${call.call_id}: ${e.message}`); }
  }
  console.log(`\n${texted} ${doSend ? 'sent' : 'would be sent'}${failed ? `, ${failed} failed` : ''}.${!doSend && texted && !wait ? ' Add --send to text them.' : ''}`);
  process.exit(failed ? 1 : 0);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
