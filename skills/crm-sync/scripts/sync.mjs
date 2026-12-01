#!/usr/bin/env node
// Send Retell call results to HubSpot or GoHighLevel. Dry run unless you pass --yes.
// One call:  node sync.mjs --call call_abc123 [--yes] [--force]
// Backfill:  node sync.mjs --days 7 [--agent <agent id>] [--yes] [--force]
// Options:   --config agent/crm.json
import { readFileSync, existsSync } from 'node:fs';
import { retell, listCalls, arg, daysAgoMs } from './_retell.mjs';
import { loadConfig, syncCall } from './_crm.mjs';

const cfg = loadConfig(arg('config'));
const write = arg('yes', false) === true;
const force = arg('force', false) === true;
const state = existsSync('.voice-agent/state.json') ? JSON.parse(readFileSync('.voice-agent/state.json', 'utf8')) : {};

let calls;
try {
  if (arg('call')) {
    calls = [await retell('GET', `/v2/get-call/${arg('call')}`)];
  } else if (arg('days')) {
    const agentId = arg('agent', state.agent_id);
    if (!agentId) console.log('No agent ID in .voice-agent/state.json or --agent, so this reads calls for every agent.');
    calls = await listCalls({ agentId, sinceMs: daysAgoMs(arg('days')) });
    calls.sort((a, b) => (a.start_timestamp || 0) - (b.start_timestamp || 0));
  } else {
    console.error('Pass --call <call id> or --days <n>.');
    process.exit(1);
  }
} catch (e) {
  console.error(`Could not load calls from Retell: ${e.message}`);
  process.exit(1);
}

let synced = 0, skipped = 0, failed = 0, planned = 0;
for (const call of calls) {
  try {
    const line = await syncCall(call, cfg, { write, force });
    console.log(line);
    if (line.startsWith('synced')) synced++;
    else if (line.startsWith('[dry run]')) planned++;
    else skipped++;
  } catch (e) {
    failed++;
    console.error(`fail ${call.call_id}: ${e.message}`);
  }
}

console.log(`\n${calls.length} calls: ${write ? `${synced} synced` : `${planned} would sync`}, ${skipped} skipped, ${failed} failed.`);
if (!write && planned) console.log('Dry run. Nothing was written. Add --yes to write to the CRM.');
if (failed) process.exit(1);
