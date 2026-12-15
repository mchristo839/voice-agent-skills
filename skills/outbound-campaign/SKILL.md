---
name: outbound-campaign
description: Call a CSV list of contacts with a Retell voice agent. Checks consent, a do-not-call list and each contact's local calling hours before every dial, paces the calls, retries no-answers and logs every result. Use when the user wants outbound calls to a list, like reminders, reactivation or follow-ups.
---

# Outbound Campaign

Calls a list of people with your Retell agent. Before every dial it checks three things: the person said yes to calls, they're not on your do-not-call list, and it's within calling hours where they live. Then it places the calls a few at a time, waits for each to finish, retries the ones nobody answered and writes down what happened.

Run every command from the user's project folder. `<skill-dir>` means the folder this SKILL.md lives in.

## What you need first

- An agent on Retell (`retell-deploy`) and a phone number that can make outbound calls (`number-connect`). Numbers bought through Retell can only call US numbers. Use Twilio SIP for other countries.
- A prompt written for outbound calls. The person didn't call you, so the agent says who it is and why it's calling in the first sentence, and offers to stop calling if they ask. Use `voice-prompt-writer` and say it's for outbound.
- `RETELL_API_KEY` in `.env`.

## Setup

1. Make the contact list. Save it as `campaigns/contacts.csv` (see `example.contacts.csv` in this folder):
   ```
   phone,first_name,timezone,consent,last_service
   +15125550101,Alex,America/Chicago,yes,water heater flush
   ```
   - `phone` in E.164 format. Required.
   - `consent` is `yes` only if this person agreed to get calls from this business. Required. Anything else means no call.
   - `timezone` is an IANA name like `America/New_York` or `Europe/London`. Leave it empty to use `default_timezone`.
   - Every other column goes to the agent as a dynamic variable, so `{{first_name}}` and `{{last_service}}` work in the prompt.
2. Copy `example.campaign.json` from this folder to `agent/campaign.json` and fill it in with the user.
3. Put numbers that must never be called in `agent/dnc.txt`, one per line. Text after `#` is a note.
4. Add `campaigns/` to the project's `.gitignore`. The list holds real people's numbers.

## Run it

1. See who would be called right now, and why the rest won't be:
   ```bash
   node <skill-dir>/scripts/campaign.mjs plan
   ```
   Add `--now 2026-03-02T15:00:00Z` to see the plan for another time. Nothing is dialled.
2. Show the plan to the user. Check the count, the calling hours and the skipped list with them.
3. Place the calls:
   ```bash
   node <skill-dir>/scripts/campaign.mjs run --yes
   ```
   Without `--yes` it only prints the plan. Press Ctrl+C once to stop after the calls in progress finish.
4. Run `run --yes` again later the same day or the next day. It skips anyone who's done and retries no-answers once `retry_after_hours` has passed.
5. If a run was cut off, collect the results of calls it didn't see finish:
   ```bash
   node <skill-dir>/scripts/campaign.mjs results
   ```

## campaign.json fields

| Field | What it does |
|---|---|
| `name` | Campaign name. The log is `.voice-agent/campaigns/<name>.json` |
| `contacts` | Path to the CSV |
| `dnc_file` | Do-not-call list. Default `agent/dnc.txt` |
| `from_number` | Number to call from. Empty uses `phone_number` from `.voice-agent/state.json` |
| `agent_id` | Agent to use. Empty uses `agent_id` from state, or the agent bound to the number |
| `default_timezone` | Used when a contact has no `timezone` |
| `calling_window` | Local start and end time, like `09:00` and `20:00` |
| `calling_days` | Days you may call, like `["Mon","Tue","Wed","Thu","Fri"]` |
| `max_attempts` | Most calls to one person. Default 2 |
| `retry_after_hours` | Wait before calling a no-answer again. Default 4 |
| `concurrency` | Calls at the same time. Keep it under your Retell concurrency limit. Default 1 |
| `gap_seconds` | Pause between dials. Default 20 |
| `max_calls_per_run` | Stop after this many dials. Default 50 |
| `poll_seconds` | How often to check if a call ended. Default 5 |
| `dynamic_variables` | Values every call gets, like `business_name` |

## What each result means

| Result | When | Called again? |
|---|---|---|
| `booked` | The call's analysis has `booked` true | No |
| `reached` | They picked up and talked | No |
| `no_answer` | No answer, busy, voicemail, phone menu or declined | Yes, up to `max_attempts` |
| `dnc` | They asked not to be called (Retell's `user_requested_dnc`, or `do_not_call` true in your analysis) | Never. Added to `dnc_file` |
| `bad_number` | Invalid or failed number | No |
| `error` | Retell or the phone network failed | Yes, up to `max_attempts` |

To catch "don't call me again" said in any words, add a boolean `do_not_call` field to `post_call_analysis` in `agent/agent.json` and redeploy. The `booked` field from `retell-deploy`'s example config is used for `booked`.

## The rules it follows

- No consent column, no calls. No `yes`, no call.
- The do-not-call list is read again before every dial, so a number added mid-run is never called.
- Every call sends `honor_internal_dnc: true`, so Retell also refuses numbers marked do-not-call in your Retell contacts. Those get added to your list.
- Each call has an idempotency key, so a retried request never rings someone twice.
- The calling window is checked again right before each dial, not just at the start.
- It stops the run if Retell refuses calls for billing or rate limits.

## What it doesn't do

- It doesn't know public holidays. Don't run it on one.
- It doesn't check national do-not-call registers. Scrub the list against the US National DNC Registry, the UK TPS or the Australian DNC Register before you load it, unless you have consent that covers it.
- It doesn't find a time zone from a phone number. One area code can span two zones, so put the zone in the CSV.
- It has to stay running while it calls. Run it on a machine that won't sleep, or use a small server.
- It doesn't text. Pair it with `sms-follow-up` if you want a text after each call.

## Legal basics

Check the rules where the people you call live, not where you are. This is not legal advice.

- **US (TCPA):** calls made with an AI voice count as artificial voice calls. You need prior express written consent for marketing calls. Calling hours are 8am to 9pm in the person's local time. Some states are stricter.
- **UK (PECR):** don't call anyone on the TPS without their consent. Say who's calling and give a way to opt out. Automated marketing calls need specific prior consent.
- **Australia (Telemarketing Standard):** weekdays 9am to 8pm, Saturday 9am to 5pm, no Sundays or national public holidays. Check the Do Not Call Register.
- Everywhere: the agent says it's an AI if asked, stops when asked, and you honour opt-outs straight away.

Set `calling_days` and `calling_window` to the strictest rule that applies. For Australia, run Saturday as a separate campaign with `"end": "17:00"`.

## What can go wrong

- **Calls fail with a concurrency error.** Lower `concurrency` or raise your limit in the Retell dashboard.
- **"Only US numbers are supported".** Retell numbers only call the US. Import a Twilio number with `number-connect` for other countries.
- **Everyone is "outside calling hours".** Check `default_timezone` and run `plan --now` with a time in the window.
- **The agent sounds like it's answering a call.** The prompt is written for inbound. Rewrite the opening for outbound.
