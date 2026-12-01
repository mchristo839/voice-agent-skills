// Shared CRM logic for crm-sync. No dependencies. Node 18+.
// Turns a Retell call into a small record, then writes it to HubSpot or GoHighLevel.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import './_retell.mjs'; // loads .env

const E164 = /^\+\d{8,15}$/;
const syncedPath = '.voice-agent/crm-synced.json';

export function loadConfig(path) {
  const p = path || (existsSync('agent/crm.json') ? 'agent/crm.json' : new URL('../crm.example.json', import.meta.url).pathname);
  let cfg;
  try { cfg = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { console.error(`Could not read ${p}: ${e.message}`); process.exit(1); }
  if (!['hubspot', 'gohighlevel'].includes(cfg.crm)) { console.error(`"crm" in ${p} must be "hubspot" or "gohighlevel"`); process.exit(1); }
  cfg.fields = { name: 'caller_name', email: 'email', reason: 'reason', booked: 'booked', callback_number: 'callback_number', ...(cfg.fields || {}) };
  return cfg;
}

// The few things a CRM needs from a call.
export function toRecord(call, cfg) {
  const custom = call.call_analysis?.custom_analysis_data || {};
  const vars = call.retell_llm_dynamic_variables || {};
  const f = cfg.fields;
  const callback = String(custom[f.callback_number] || '').replace(/[\s()-]/g, '');
  const lineNumber = call.direction === 'outbound' ? call.to_number : call.from_number;
  const phone = E164.test(callback) ? callback : (E164.test(lineNumber || '') ? lineNumber : null);
  const bookedRaw = custom[f.booked];
  const name = String(custom[f.name] || vars.customer_name || '').trim();
  const email = String(custom[f.email] || '').trim();
  return {
    call_id: call.call_id,
    type: call.call_type || 'phone_call',
    direction: call.direction === 'outbound' ? 'outbound' : 'inbound',
    phone,
    name,
    email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : '',
    reason: String(custom[f.reason] || '').trim(),
    booked: bookedRaw === true || bookedRaw === 'true',
    summary: call.call_analysis?.call_summary || '',
    started: call.start_timestamp || Date.now(),
    duration_ms: call.duration_ms || 0,
    ended_because: call.disconnection_reason || '',
    from_number: call.from_number || '',
    to_number: call.to_number || '',
    recording_url: cfg.include_recording && /^https:\/\//.test(call.recording_url || '') ? call.recording_url : ''
  };
}

// Returns a reason to skip, or null if the call should be synced.
export function skipReason(call, rec, cfg) {
  if (call.call_status && call.call_status !== 'ended' && call.call_status !== 'not_connected') return 'call not finished';
  if (cfg.skip_web_calls !== false && rec.type === 'web_call') return 'web call (test)';
  if (!rec.phone) return 'no valid phone number';
  if (rec.duration_ms < (cfg.min_seconds || 0) * 1000) return `shorter than ${cfg.min_seconds}s`;
  return null;
}

export function noteText(rec) {
  const secs = Math.round(rec.duration_ms / 1000);
  return [
    `Voice agent call (${rec.direction}), ${new Date(rec.started).toISOString().replace('T', ' ').slice(0, 16)} UTC, ${secs}s`,
    `Booked: ${rec.booked ? 'yes' : 'no'}`,
    rec.reason && `Reason: ${rec.reason}`,
    rec.summary && `Summary: ${rec.summary}`,
    rec.ended_because && `Ended because: ${rec.ended_because}`,
    `Retell call ID: ${rec.call_id}`
  ].filter(Boolean).join('\n');
}

function splitName(name) {
  const parts = name.split(/\s+/).filter(Boolean);
  return { first: parts[0] || '', last: parts.slice(1).join(' ') };
}

async function http(base, method, path, body, headers) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  return data;
}

// ---------- HubSpot ----------
// Docs: developers.hubspot.com/docs/api-reference/latest/crm (date-versioned paths)
const HS_VERSION = '2026-09';

function hubspot() {
  const token = process.env.HUBSPOT_TOKEN;
  if (!token) throw new Error('Set HUBSPOT_TOKEN in .env (a HubSpot private app token with contacts read and write scopes)');
  const base = process.env.HUBSPOT_BASE_URL || 'https://api.hubapi.com';
  return (method, path, body) => http(base, method, `/crm/objects/${HS_VERSION}${path}`, body, { Authorization: `Bearer ${token}` });
}

async function hubspotFindContact(hs, phone) {
  const tail = phone.replace(/\D/g, '').slice(-9);
  const groups = ['phone', 'mobilephone'].flatMap(p => [
    { filters: [{ propertyName: p, operator: 'EQ', value: phone }] },
    { filters: [{ propertyName: p, operator: 'CONTAINS_TOKEN', value: `*${tail}` }] }
  ]).slice(0, 5);
  const found = await hs('POST', '/contacts/search', { filterGroups: groups, properties: ['firstname', 'lastname', 'phone', 'mobilephone', 'email'], limit: 10 });
  // The wildcard search is loose, so only accept a contact whose digits really end the same way.
  const digits = phone.replace(/\D/g, '');
  return (found?.results || []).find(c => ['phone', 'mobilephone'].some(p => {
    const d = String(c.properties?.[p] || '').replace(/\D/g, '');
    return d.length >= 9 && d.slice(-9) === digits.slice(-9);
  })) || null;
}

async function hubspotSync(rec) {
  const hs = hubspot();
  const { first, last } = splitName(rec.name);
  let contact = await hubspotFindContact(hs, rec.phone);
  let created = false;
  if (!contact) {
    const properties = { phone: rec.phone };
    if (first) properties.firstname = first;
    if (last) properties.lastname = last;
    if (rec.email) properties.email = rec.email;
    contact = await hs('POST', '/contacts', { properties });
    created = true;
  } else {
    // Fill gaps only. Never overwrite what someone typed into the CRM.
    const p = contact.properties || {};
    const fill = {};
    if (first && !p.firstname) fill.firstname = first;
    if (last && !p.lastname) fill.lastname = last;
    if (rec.email && !p.email) fill.email = rec.email;
    if (Object.keys(fill).length) await hs('PATCH', `/contacts/${contact.id}`, { properties: fill });
  }
  const status = ['dial_no_answer'].includes(rec.ended_because) ? 'NO_ANSWER'
    : ['dial_busy'].includes(rec.ended_because) ? 'BUSY'
    : ['dial_failed'].includes(rec.ended_because) ? 'FAILED' : 'COMPLETED';
  const properties = {
    hs_timestamp: new Date(rec.started).toISOString(),
    hs_call_title: `Voice agent: ${rec.booked ? 'booked' : 'not booked'}${rec.reason ? `, ${rec.reason}` : ''}`.slice(0, 250),
    hs_call_body: noteText(rec),
    hs_call_direction: rec.direction === 'outbound' ? 'OUTBOUND' : 'INBOUND',
    hs_call_duration: String(rec.duration_ms),
    hs_call_from_number: rec.from_number,
    hs_call_to_number: rec.to_number,
    hs_call_status: status
  };
  if (rec.recording_url) properties.hs_call_recording_url = rec.recording_url;
  const call = await hs('POST', '/calls', {
    properties,
    associations: [{ to: { id: contact.id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 194 }] }]
  });
  return { contact_id: contact.id, created, activity_id: call?.id };
}

// ---------- GoHighLevel ----------
// Docs: marketplace.gohighlevel.com/docs (contacts endpoints, Version v3)
function ghl() {
  const token = process.env.GHL_API_KEY;
  const location = process.env.GHL_LOCATION_ID;
  if (!token || !location) throw new Error('Set GHL_API_KEY (a sub-account Private Integration token) and GHL_LOCATION_ID in .env');
  const base = process.env.GHL_BASE_URL || 'https://services.leadconnectorhq.com';
  const call = (method, path, body) => http(base, method, path, body, { Authorization: `Bearer ${token}`, Version: 'v3' });
  return { call, location };
}

async function ghlSync(rec, cfg) {
  const { call, location } = ghl();
  const { first, last } = splitName(rec.name);
  const body = { locationId: location, phone: rec.phone, source: 'Voice agent' };
  if (first) body.firstName = first;
  if (last) body.lastName = last;
  if (rec.email) body.email = rec.email;
  // No tags here. Upsert replaces every tag on the contact, so tags go through Add Tags below.
  const up = await call('POST', '/contacts/upsert', body);
  const id = up?.contact?.id;
  if (!id) throw new Error('GoHighLevel upsert returned no contact ID');
  const tags = [...(cfg.tags || []), rec.booked ? cfg.booked_tag : cfg.not_booked_tag].filter(Boolean);
  if (tags.length) await call('POST', `/contacts/${id}/tags`, { tags });
  const note = await call('POST', `/contacts/${id}/notes`, { body: noteText(rec) });
  return { contact_id: id, created: up.new === true, activity_id: note?.note?.id, tags };
}

export async function writeToCrm(rec, cfg) {
  return cfg.crm === 'hubspot' ? hubspotSync(rec) : ghlSync(rec, cfg);
}

export function plan(rec, cfg) {
  const tags = cfg.crm === 'gohighlevel' ? [...(cfg.tags || []), rec.booked ? cfg.booked_tag : cfg.not_booked_tag].filter(Boolean) : [];
  return `${cfg.crm}: contact ${rec.phone}${rec.name ? ` (${rec.name})` : ''}, ${rec.booked ? 'booked' : 'not booked'}`
    + `${rec.reason ? `, "${rec.reason}"` : ''}${tags.length ? `, tags ${tags.join(', ')}` : ''}`;
}

// ---------- Memory of what was already synced ----------
export function loadSynced() { return existsSync(syncedPath) ? JSON.parse(readFileSync(syncedPath, 'utf8')) : {}; }
export function markSynced(callId, info) {
  const all = loadSynced();
  all[callId] = { ...info, at: new Date().toISOString() };
  mkdirSync('.voice-agent', { recursive: true });
  writeFileSync(syncedPath, JSON.stringify(all, null, 2));
}

// One call, start to finish. Returns a log line.
export async function syncCall(call, cfg, { write = false, force = false } = {}) {
  if (!force && loadSynced()[call.call_id]) return `skip ${call.call_id}: already synced`;
  const rec = toRecord(call, cfg);
  const why = skipReason(call, rec, cfg);
  if (why) return `skip ${call.call_id}: ${why}`;
  if (!write) return `[dry run] ${call.call_id} -> ${plan(rec, cfg)}`;
  const out = await writeToCrm(rec, cfg);
  markSynced(call.call_id, { crm: cfg.crm, ...out });
  return `synced ${call.call_id} -> ${cfg.crm} contact ${out.contact_id}${out.created ? ' (new)' : ''}`;
}
