---
name: crm-sync
description: Send every voice agent call's result (caller name, number, reason, booked or not, summary) to HubSpot or GoHighLevel, live from Retell's webhook or as a backfill of past calls. Use when the user wants calls logged in their CRM, contacts created from callers, or booked and not booked callers tagged for follow-up.
---

# CRM Sync

Puts every call into the CRM the business already uses. The caller becomes a contact (or is matched to an existing one), and the call lands on their record with who called, why, whether they booked and a short summary.

Works with HubSpot and GoHighLevel. Run every command from the user's project folder. `<skill-dir>` means the folder this SKILL.md lives in.

Nothing writes to the CRM until you add `--yes`. Without it, every script prints what it would write.

## What lands in the CRM

| | HubSpot | GoHighLevel |
|---|---|---|
| Contact | Found by phone number, or created | Upserted by phone number (follows the sub-account's duplicate contact setting) |
| Name and email | Filled in only if the contact doesn't have them yet | Sent with the upsert |
| The call | A call activity on the contact's timeline, with direction, duration and status | A note on the contact |
| Booked or not | In the call title and body | A `booked` or `not-booked` tag, plus `voice-agent` |

The note or call body looks like this:

```
Voice agent call (inbound), 2026-12-01 14:05 UTC, 95s
Booked: yes
Reason: blocked kitchen drain
Summary: Caller booked a drain clean for Friday morning.
Ended because: user_hangup
Retell call ID: call_...
```

## Setup

1. Make sure `retell-deploy`'s `post_call_analysis` has `booked`, `caller_name`, `reason` and `callback_number` (the example config does). Add an `email` string field if the agent collects emails. Without these the CRM only gets a phone number and a summary.
2. Copy `crm.example.json` from this folder to `agent/crm.json`. Set `"crm"` to `"hubspot"` or `"gohighlevel"`. If the analysis fields have other names, change them under `fields`.
3. Add the CRM keys to `.env`:

   **HubSpot.** Create a private app (Settings, Integrations, Private Apps) with the `crm.objects.contacts.read` and `crm.objects.contacts.write` scopes.
   ```
   HUBSPOT_TOKEN=pat-...
   ```

   **GoHighLevel.** In the sub-account, create a Private Integration token with the contacts scopes (`contacts.write`, `contacts.readonly`). The location ID is in the sub-account's settings.
   ```
   GHL_API_KEY=pit-...
   GHL_LOCATION_ID=...
   ```

4. Try it on one real call first, as a dry run:
   ```bash
   node <skill-dir>/scripts/sync.mjs --call call_abc123
   ```
   It prints the contact and tags it would write. Check it with the user, then run it again with `--yes` and look at the contact in the CRM.

## Live: every call as it ends

```bash
node <skill-dir>/scripts/server.mjs --port 8788 --yes
```

Host it anywhere that runs Node (a VPS, Railway, Fly, Render). Set `webhook_url` in `agent/agent.json` to `https://your-host/retell` and rerun `retell-deploy`. The server waits for Retell's `call_analyzed` event, so the summary and booked flag are ready.

The server checks the `x-retell-signature` header on every request with `RETELL_API_KEY`, and rejects anything unsigned or older than five minutes. Retell signs with the API key that has the webhook badge in the dashboard (Settings, API Keys). If every request gets a 401, `.env` holds a different key.

**Already running `sms-follow-up`?** A Retell agent has one webhook URL. Point it at this server and pass the events on:
```bash
node <skill-dir>/scripts/server.mjs --yes --forward "http://localhost:8787/retell?token=YOUR_WEBHOOK_TOKEN"
```

## Backfill: calls that already happened

```bash
node <skill-dir>/scripts/sync.mjs --days 30          # dry run
node <skill-dir>/scripts/sync.mjs --days 30 --yes    # write
```

It reads the agent in `.voice-agent/state.json` (or `--agent <id>`), oldest call first. Synced call IDs are saved in `.voice-agent/crm-synced.json`, so running it twice doesn't log a call twice. `--force` syncs a call again anyway.

## crm.json fields

| Field | What it does |
|---|---|
| `crm` | `hubspot` or `gohighlevel` |
| `skip_web_calls` | Skip dashboard and browser test calls. Default `true` |
| `min_seconds` | Skip calls shorter than this. `0` keeps missed and dropped calls, which are often the leads worth chasing |
| `tags` | GoHighLevel tags added to every caller |
| `booked_tag`, `not_booked_tag` | GoHighLevel tag for each outcome. Leave one empty to skip it |
| `include_recording` | HubSpot only. Adds the Retell recording link to the call. Off by default because the link opens the recording without a login |
| `fields` | Which `post_call_analysis` field holds the name, email, reason, booked flag and callback number |

## What it doesn't do

- It doesn't create deals or opportunities, move pipeline stages or assign owners. Use a CRM workflow triggered by the tag or the new contact for that.
- It doesn't write custom CRM properties. Everything goes in standard fields, the note and tags, so it works on a fresh account.
- It skips callers with a hidden number unless the agent captured `callback_number`.
- It doesn't send the transcript. The summary is enough for a sales rep and keeps the CRM lighter on customer data.

## What can go wrong

- **CRM automations fire.** A new contact or a new tag can start a GoHighLevel workflow or a HubSpot sequence that texts or emails the caller. Check what is listening on "contact created" and "tag added" before you turn on `--yes`, and run the backfill dry first so nobody gets 200 texts at once.
- **Duplicates in HubSpot.** HubSpot doesn't treat phone numbers as unique. The script looks for the number in `phone` and `mobilephone` in a few formats and matches on the last nine digits. Contacts stored with odd formats can still be missed and created twice.
- **GoHighLevel matching** follows the sub-account's "Allow Duplicate Contact" setting. If that allows duplicates, every call can make a new contact.
- **Wrong names.** The name comes from what the agent heard. HubSpot names are only filled when empty. GoHighLevel's upsert does overwrite the name, so set `fields.name` to `""` if your callers' names are often misheard.
- **The server was down.** Retell retries webhooks a few times, then gives up. Run the backfill for the missed days. Already synced calls are skipped.
- **API versions change.** HubSpot paths use the `2026-09` version and GoHighLevel uses `Version: v3`. If either starts returning 404 or 400 errors, check their docs and update `scripts/_crm.mjs`.

## Rules

- Caller details are customer data. Keep `.env`, `.voice-agent/` and any exports out of git.
- Only log calls from people who called the business or agreed to be called. Follow the privacy rules where the caller lives (GDPR in the UK and EU, the Privacy Act in Australia, state laws like the CCPA in the US) and delete a caller from the CRM when they ask.
- Test against a sandbox (a HubSpot developer test account or a spare GoHighLevel sub-account) before pointing it at a client's live CRM.
