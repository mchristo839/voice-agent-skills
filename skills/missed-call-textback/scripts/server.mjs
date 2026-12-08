#!/usr/bin/env node
// Retell webhook receiver that texts callers whose call was missed or dropped.
// Run:  node server.mjs [--port 8789] [--config agent/textback.json] [--forward <url>] [--send]
// Without --send it logs the text it would send and sends nothing.
// It acts on call_ended (not call_analyzed), so the text goes out within a minute.
// --forward passes every verified event on to another receiver (like crm-sync),
// because a Retell agent has only one webhook URL.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { arg } from './_retell.mjs';
import { loadConfig, decide, quietWait, finish } from './_textback.mjs';

const port = Number(arg('port', process.env.PORT || 8789));
const send = arg('send', false) === true;
const forward = typeof arg('forward') === 'string' ? arg('forward') : null;
let cfg;
try { cfg = loadConfig(typeof arg('config') === 'string' ? arg('config') : undefined); }
catch (e) { console.error(e.message); process.exit(1); }
const KEY = process.env.RETELL_API_KEY;
if (!KEY) { console.error('Set RETELL_API_KEY in .env. The server uses it to check that each webhook really came from Retell.'); process.exit(1); }

// Retell signs every webhook: x-retell-signature = v=<ms timestamp>,d=<hex HMAC-SHA256(raw body + timestamp, API key)>
export function verify(raw, header, key = KEY, now = Date.now()) {
  const m = /^v=(\d+),d=([0-9a-f]{64})$/i.exec(header || '');
  if (!m) return false;
  if (Math.abs(now - Number(m[1])) > 5 * 60 * 1000) return false;
  const want = createHmac('sha256', key).update(raw + m[1]).digest();
  return timingSafeEqual(want, Buffer.from(m[2], 'hex'));
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const pending = new Set(); // call IDs waiting on the delay or quiet hours. Retell can send an event twice.

async function later(call) {
  try {
    const wait = quietWait(cfg);
    if (wait) {
      log(`hold ${call.call_id}: quiet hours, texting in ${Math.round(wait / 60e3)} min`);
      setTimeout(() => later(call), wait);
      return;
    }
    log(await finish(call, cfg, { send }));
  } catch (e) { log(`error ${call.call_id}:`, e.message); }
  pending.delete(call.call_id);
}

function onCall(call) {
  if (pending.has(call.call_id)) return;
  const d = decide(call, cfg);
  if (!d.ok) { log(`skip ${call.call_id}: ${d.why}`); return; }
  pending.add(call.call_id);
  log(`wait ${call.call_id}: ${d.why}, checking again in ${cfg.delay_seconds}s`);
  // The delay gives the caller a moment to ring straight back before we text.
  setTimeout(() => later(call), cfg.delay_seconds * 1000);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200).end('ok'); return; }
  if (req.method !== 'POST' || url.pathname !== '/retell') { res.writeHead(404).end(); return; }
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', c => { raw += c; if (raw.length > 5e6) req.destroy(); });
  req.on('end', () => {
    if (!verify(raw, req.headers['x-retell-signature'])) { res.writeHead(401).end(); return; }
    res.writeHead(204).end(); // answer Retell fast, work after
    if (forward) {
      fetch(forward, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-retell-signature': req.headers['x-retell-signature'] }, body: raw })
        .then(r => { if (!r.ok) log(`forward failed (${r.status})`); })
        .catch(e => log('forward error:', e.message));
    }
    try {
      const { event, call } = JSON.parse(raw);
      if (event === 'call_ended' && call?.call_id) onCall(call);
    } catch (e) { log('error:', e.message); }
  });
}).listen(port, () => log(`Missed call textback listening on :${port}/retell${forward ? `, forwarding to ${new URL(forward).host}` : ''}${send ? '' : ' (dry run, add --send to text)'}`));
