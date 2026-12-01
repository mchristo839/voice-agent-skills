#!/usr/bin/env node
// Retell webhook receiver that sends each analysed call to HubSpot or GoHighLevel.
// Run:  node server.mjs [--port 8788] [--config agent/crm.json] [--forward <url>] [--yes]
// Without --yes it logs what it would write and writes nothing.
// --forward passes every verified event on to another receiver (like sms-follow-up),
// because a Retell agent has only one webhook URL.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { arg } from './_retell.mjs';
import { loadConfig, syncCall } from './_crm.mjs';

const port = Number(arg('port', process.env.PORT || 8788));
const write = arg('yes', false) === true;
const cfg = loadConfig(arg('config'));
const forward = typeof arg('forward') === 'string' ? arg('forward') : null;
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

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method !== 'POST' || url.pathname !== '/retell') { res.writeHead(404).end(); return; }
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', c => { raw += c; if (raw.length > 5e6) req.destroy(); });
  req.on('end', async () => {
    if (!verify(raw, req.headers['x-retell-signature'])) { res.writeHead(401).end(); return; }
    res.writeHead(204).end(); // answer Retell fast, work after
    if (forward) {
      fetch(forward, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-retell-signature': req.headers['x-retell-signature'] }, body: raw })
        .then(r => { if (!r.ok) console.error(new Date().toISOString(), `forward failed (${r.status})`); })
        .catch(e => console.error(new Date().toISOString(), 'forward error:', e.message));
    }
    try {
      const { event, call } = JSON.parse(raw);
      if (event !== 'call_analyzed' || !call) return;
      console.log(new Date().toISOString(), await syncCall(call, cfg, { write }));
    } catch (e) { console.error(new Date().toISOString(), 'error:', e.message); }
  });
}).listen(port, () => console.log(`CRM sync (${cfg.crm}) listening on :${port}/retell${forward ? `, forwarding to ${new URL(forward).host}` : ''}${write ? '' : ' (dry run, add --yes to write)'}`));
