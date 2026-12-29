---
name: after-hours
description: Give a Retell voice agent business hours, holidays and a different call flow when the office is closed. A small webhook checks the clock before each inbound call and tells the agent the status, today's hours and the next opening, or routes to a separate after-hours agent. Use when the user wants open and closed call handling, holiday hours or an after-hours agent.
---

# After Hours

Your agent can't tell if the office is open. It sees the time, but not your hours, your lunch break or that you're shut for Thanksgiving. So it promises transfers nobody answers and same day callbacks that never happen.

This skill fixes that. Before every inbound call, Retell asks a small server you run. The server checks your hours and holidays in your own time zone and answers with:

- the status: `open`, `closing_soon`, `closed` or `holiday`
- today's hours, when you close, and when you next open ("tomorrow at 7 AM")
- a greeting and call instructions written for that status
- whether the agent may transfer (`true`, `false` or `emergencies`)
- optionally, a different agent to take the call when you're closed

Run every command from the user's project folder. `<skill-dir>` means the folder this SKILL.md lives in.

## Files

- `agent/hours.json`: hours, holidays and the flow for each status. Copy `hours.example.json` from this folder.
- `<skill-dir>/prompt-snippet.md`: the section to add to `agent/prompt.md`
- `.voice-agent/state.json`: reads `phone_number`, adds `inbound_webhook_url`. Other keys are left alone.

## Setup

1. Copy `hours.example.json` to `agent/hours.json` and fill it in with the user. Ask for the time zone, the weekly hours, lunch breaks, the holidays for the next year and what should happen when closed. Then check it:
   ```bash
   node <skill-dir>/scripts/hours.mjs
   node <skill-dir>/scripts/hours.mjs --week
   node <skill-dir>/scripts/hours.mjs --at "2027-12-25 10:00"
   ```
   `--at` takes a local time in the business time zone. Try a few: mid morning, five minutes before close, a holiday, a Sunday night.
2. Paste `prompt-snippet.md` into `agent/prompt.md`, near the top. Take out any hours the prompt states by hand, so there's one source of truth.
3. Put `{{greeting}}` in `agent/begin_message.txt` if you want the first line to change with the status.
4. Add the fallback values to `dynamic_variables` in `agent/agent.json`. The agent uses them only if the server doesn't answer:
   ```bash
   node <skill-dir>/scripts/hours.mjs --defaults
   ```
   Then run `retell-deploy`.
5. Start the server and host it anywhere that runs Node (a VPS, Railway, Fly, Render), on a public https address:
   ```bash
   node <skill-dir>/scripts/server.mjs --port 8788
   ```
   It needs `RETELL_API_KEY` to check that each request really comes from Retell. If you use a different key for webhooks (the one with the webhook badge in the dashboard), set `RETELL_WEBHOOK_KEY` too.
6. Point the phone number at it. This is a dry run until you add `--yes`:
   ```bash
   node <skill-dir>/scripts/connect.mjs --url https://your-host/inbound
   node <skill-dir>/scripts/connect.mjs --url https://your-host/inbound --yes
   ```
   It checks the number has an agent, that any after-hours agents in `hours.json` exist, and that the server answers on `/health`.
7. Call the number. Run `hours.mjs` at the same moment and check the greeting matches. Then run `test-caller` with an after-hours caller.

To take the webhook off the number: `node <skill-dir>/scripts/connect.mjs --remove --yes`.

## hours.json

| Field | What it does |
|---|---|
| `business_name` | Filled into `{{business_name}}` |
| `timezone` | IANA name, like `America/Chicago`, `Europe/London`, `Australia/Sydney`. Daylight saving is handled |
| `hours` | One list per day: `"mon": ["09:00-12:30", "13:30-17:30"]`. `[]` means closed. `"22:00-02:00"` runs past midnight. `"00:00-24:00"` is all day |
| `holidays` | `{ "date": "2027-12-25", "name": "Christmas" }` or `{ "from": "...", "to": "..." }`. Add `"hours"` for a short day |
| `closing_soon_minutes` | How close to closing counts as `closing_soon`. Default 15 |
| `clock` | `12h` ("6 PM", "noon") or `24h` ("18:00") |
| `flows` | `greeting`, `instructions`, `transfer_allowed` and optional `agent_id` for each status |
| `reject_when_closed` | `true` hangs up on callers outside hours. Off by default. Almost never what you want |
| `extra_variables` | Any other strings to pass to the agent |

Flows: `open` and `closed` are required. `closing_soon` falls back to `open`, `holiday` falls back to `closed`. Greetings and instructions can use `{{business_name}}`, `{{closes_at}}`, `{{next_open}}`, `{{holiday_name}}` and `{{today_hours}}`.

Set `agent_id` on `closed` or `holiday` to send those calls to a separate after-hours agent. Leave it out to keep one agent that changes its behaviour with the variables. One agent is easier to keep in sync, so start there.

## What the agent gets

| Variable | Example |
|---|---|
| `{{business_status}}` | `closed` |
| `{{is_open}}` | `false` |
| `{{local_time}}` | `Friday, March 5, 8 PM` |
| `{{today_hours}}` | `7 AM to 6 PM` |
| `{{closes_at}}` | `6 PM` (empty when closed) |
| `{{next_open}}` | `tomorrow at 8 AM` |
| `{{holiday_name}}` | `Thanksgiving` |
| `{{greeting}}` | the flow's greeting, filled in |
| `{{hours_instructions}}` | the flow's instructions, filled in |
| `{{transfer_allowed}}` | `true`, `false` or `emergencies` |

If the server is down or slow, the agent gets the fallback values from step 4: status `unknown`, no transfers, take a message.

## What it doesn't do

- It doesn't change the transfer tool. The agent decides from `{{transfer_allowed}}` and the prompt. A prompt is not a hard block, so test it with `test-caller`.
- It doesn't know about public holidays on its own. You list them in `hours.json`. Add next year's dates every December.
- It doesn't handle SMS. Inbound texts get passed through untouched.
- It doesn't cover web calls or calls you place yourself. Retell only sends this webhook for inbound phone calls.

## What can go wrong

- **The server is down.** Retell tries 3 times, 10 seconds each, while the caller hears ringing. Then it connects the number's own agent with the fallback values. If the number has no agent, Retell hangs up. `connect.mjs` warns about this.
- **A wrong after-hours agent ID.** Retell can drop the call. `connect.mjs` checks every `agent_id` before connecting.
- **Wrong time zone.** Everything is off by hours. Run `hours.mjs --week` and read it out loud.
- **Signature errors in the server log.** The key in `.env` isn't the one Retell signs with. Use the key with the webhook badge as `RETELL_WEBHOOK_KEY`.
- **The prompt still lists the old hours.** The agent gets two answers and picks one. Delete the hand-written hours.
- **`reject_when_closed` is on.** Callers outside hours get nothing, and the calls don't appear in Retell. Taking a message is nearly always better.

## Rules

- Keep `agent/hours.json` in git. Edits apply on the next call without a restart. A broken edit is ignored and the last good version stays in use.
- Life threatening emergencies go to 911, 999 or 000, never to a message. Say that in the closed flow if the business gets those calls.
- After any change to hours or flows, run `hours.mjs` at a few times and run `test-caller` before real calls hit it.
- The server log shows only the last four digits of caller numbers. Keep it that way.
