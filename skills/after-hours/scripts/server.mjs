#!/usr/bin/env node
// Retell inbound call webhook. Answers every incoming call with the business status
// (open, closing soon, closed, holiday) and the matching call flow.
// Run:  node server.mjs [--port 8788] [--config agent/hours.json]
// Test: node server.mjs --test [--at "2027-12-25 10:00"]
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import { loadConfig, validate, inboundResponse, fromLocal, SAFE_DEFAULTS } from './_hours.mjs';
import { arg } from './_retell.mjs';

const path = arg('config', 'agent/hours.json');
const port = Number(arg('port', process.env.PORT || 8788));

function readGood(p) {
  const c = loadConfig(p);
  const errors = validate(c);
  if (errors.length) throw new Error(`${p} has problems:\n  - ${errors.join('\n  - ')}`);
  return c;
}

let cfg;
try { cfg = readGood(path); } catch (e) { console.error(e.message); process.exit(1); }

if (arg('test')) {
  let at = new Date();
  if (arg('at')) at = fromLocal(arg('at'), cfg.timezone);
  console.log(JSON.stringify(inboundResponse(cfg, at).body, null, 2));
  process.exit(0);
}

// Retell signs each webhook with an API key that has the webhook badge in the dashboard.
const KEY = process.env.RETELL_WEBHOOK_KEY || process.env.RETELL_API_KEY;
if (!KEY) { console.error('Set RETELL_API_KEY (or RETELL_WEBHOOK_KEY) in .env. It is needed to check that requests come from Retell.'); process.exit(1); }

// Signature header looks like v=<ms timestamp>,d=<hex HMAC-SHA256 of raw body + timestamp>.
function verify(raw, header, key, nowMs = Date.now()) {
  const m = String(header || '').match(/^v=(\d+),d=([0-9a-f]+)$/i);
  if (!m) return false;
  if (Math.abs(nowMs - Number(m[1])) > 5 * 60 * 1000) return false;
  const want = createHmac('sha256', key).update(raw + m[1]).digest();
  const got = Buffer.from(m[2], 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

// Reload the config when the file changes, so holiday edits apply without a restart.
let mtime = statSync(path).mtimeMs;
function current() {
  try {
    const t = statSync(path).mtimeMs;
    if (t !== mtime) {
      cfg = readGood(path);
      mtime = t;
      console.log(`Reloaded ${path}`);
    }
  } catch (e) {
    console.error(`Kept the last good config. ${e.message}`);
  }
  return cfg;
}

const mask = n => (n ? String(n).replace(/.(?=.{4})/g, '*') : 'unknown');
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
};

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.split('?')[0] === '/health') return send(res, 200, { ok: true });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const chunks = [];
  let size = 0;
  req.on('data', c => { size += c.length; if (size < 1e6) chunks.push(c); });
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!verify(raw, req.headers['x-retell-signature'], KEY)) {
      console.warn('Rejected a request with a missing or wrong signature');
      return send(res, 401, { error: 'Unauthorized' });
    }
    let payload;
    try { payload = JSON.parse(raw); } catch { return send(res, 400, { error: 'Bad JSON' }); }

    if (payload.event === 'chat_inbound') return send(res, 200, { chat_inbound: {} });
    if (payload.event !== 'call_inbound') return send(res, 204);

    const call = payload.call_inbound || {};
    try {
      const { status, body } = inboundResponse(current());
      const route = body.call_inbound.reject ? 'rejected' : (body.call_inbound.override_agent_id ? `agent ${body.call_inbound.override_agent_id}` : 'number\'s agent');
      console.log(`${new Date().toISOString()} ${call.call_id || 'call'} from ${mask(call.from_number)}: ${status}, ${route}`);
      send(res, 200, body);
    } catch (e) {
      // Never leave the caller ringing. Answer with the safe defaults so the number's own agent takes the call.
      console.error(`Error working out hours, sent safe defaults: ${e.message}`);
      send(res, 200, { call_inbound: { dynamic_variables: SAFE_DEFAULTS } });
    }
  });
}).listen(port, () => {
  console.log(`after-hours webhook listening on http://localhost:${port}`);
  console.log(`${cfg.business_name}, ${cfg.timezone}. Config: ${path}`);
});
