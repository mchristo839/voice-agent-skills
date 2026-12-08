---
name: missed-call-textback
description: Text anyone whose call to the voice agent was missed or dropped, within a minute, with a booking link. Uses Retell's call_ended webhook and Twilio SMS, skips callers who rang back, and respects quiet hours and opt-outs. Use when the user wants to win back missed, dropped or hung-up callers before they call a competitor.
---

# Missed Call Textback

A caller who hangs up after five seconds, or whose call drops, usually calls the next business on the list. This skill texts them within a minute: "Sorry we missed your call. Reply here or book a time."

It acts on Retell's `call_ended` event, so it doesn't wait for the post-call analysis. Before texting it waits a short delay (45 seconds by default), then checks that the caller hasn't rung straight back and got through, and that you haven't already called them.

Run every command from the user's project folder. `<skill-dir>` means the folder this SKILL.md lives in.

## Which calls get a text

Only inbound phone calls. Web calls, outbound calls and hidden numbers never get one.

| Text | When the call ended like this |
|---|---|
| `missed` | The caller hung up or went silent before `min_seconds` (15 by default) |
| `missed` | The agent never answered: concurrency limit, out of credit, budget reached, no valid payment, custom LLM unreachable |
| `dropped` | The call broke mid-way because of an error (LLM connection lost, speech recognition failed, a Retell error) |
| none | Any normal call, a do-not-call request, spam or scam flags |
| none | `no_concurrency_fallback` (sent to your fallback number), unless you set `text_on_fallback` to `true` |

Then it skips the caller if any of these are true:
- their number is in `agent/sms-optouts.txt`
- they got a text from this skill or `sms-follow-up` in the last `cooldown_hours` (24 by default)
- they called again and got through, or you called them back, after the missed call
- the call ended more than `max_age_hours` ago (12 by default). A text two days later just looks odd

## Setup

1. Copy `textback.example.json` from this folder to `agent/textback.json` and edit it with the user:
   - `business_name` and `booking_link`
   - `time_zone` (an IANA name like `America/Chicago`, `Europe/London`, `Australia/Sydney`) and `quiet_hours`. Texts that would land in quiet hours wait until they end
   - the two templates. Keep each under 160 characters, include the business name, and keep the opt-out line
   - `agent_ids`: leave empty to use the agent in `.voice-agent/state.json`
2. Add to `.env`:
   ```
   TWILIO_ACCOUNT_SID=AC...
   TWILIO_AUTH_TOKEN=...
   SMS_FROM=+15125550123        # a Twilio number that can send SMS, or a Messaging Service SID (MG...)
   ```
   Text from the number they called if you can. A text from a strange number gets ignored. That works when the agent's number is a Twilio number connected over SIP with `number-connect`.
3. See who would have got a text over the last 12 hours. This sends nothing:
   ```bash
   node <skill-dir>/scripts/check.mjs
   ```
   Options: `--hours 24`, `--call call_abc123` (one call), `--config agent/textback.json`.
4. Run the server in dry run mode first. It logs every text it would send:
   ```bash
   node <skill-dir>/scripts/server.mjs --port 8789
   ```
   Host it anywhere that runs Node (a VPS, Railway, Fly, Render) or put it behind a tunnel to test. Retell blocks localhost.
5. Set `webhook_url` in `agent/agent.json` to `https://your-host/retell` and rerun `retell-deploy`. Make a test call, hang up after a few seconds, and watch the log.
6. When the log looks right, restart it with `--send`:
   ```bash
   node <skill-dir>/scripts/server.mjs --port 8789 --send
   ```

The server checks Retell's `x-retell-signature` header on every request with `RETELL_API_KEY`, so nobody else can make it send texts. Retell says only an API key with the webhook badge in the dashboard can verify webhooks. Use that key.

## Running it with other skills

A Retell agent has one webhook URL. If you also run `crm-sync` or `sms-follow-up`, point the agent at this server and pass events on:

```bash
node <skill-dir>/scripts/server.mjs --send --forward https://your-host:8788/retell
```

`sms-follow-up` also sends a "missed" text after short calls. Both skills check and write `.voice-agent/sms-sent.json`, so a caller gets one text, not two. That only works when both run from the same project folder on the same machine. On different machines they can't see each other's file, and a caller can get two texts.

## Catching up

Held texts live in memory. If the server restarts during quiet hours or goes down, run the check in the morning to send what was missed:

```bash
node <skill-dir>/scripts/check.mjs --hours 12 --send
```

It skips anyone already texted, anyone who called back, and anything older than `max_age_hours`. During quiet hours it sends nothing, even with `--send`.

## What it doesn't do

- It doesn't see calls that never reached Retell. If your carrier, a phone menu or a forwarding rule drops the call first, Retell has no record of it.
- It doesn't reply to texts. Replies land in your Twilio number's inbox (or wherever its messaging webhook points). Someone has to answer them.
- It doesn't text outbound calls that went unanswered. That's the job of `outbound-campaign`.
- It doesn't handle failed transfers to a person yet. `warm-transfer` will.

## What can go wrong

- **US texts get blocked.** Sending from a US 10DLC number needs A2P 10DLC registration, or carriers filter the texts. Toll-free numbers need toll-free verification.
- **Twilio error 21610.** The caller replied STOP to your number before. Twilio won't send. Add them to `agent/sms-optouts.txt`.
- **Nothing happens.** Check the agent's `webhook_events` in Retell include `call_ended` (the default does), and that the webhook URL is public.
- **401s in the log.** The API key in `.env` isn't the one with the webhook badge.
- **Texts during an outage.** If your agent goes down, every caller gets a "dropped" text. That's usually what you want, but the cooldown stops repeat texts to the same person.

## Rules

- Only text people who called you. A caller has reached out first, but SMS rules still apply: A2P 10DLC and the TCPA in the US, the Spam Act in Australia, PECR in the UK. Keep it a reply to their call, not an ad. This isn't legal advice.
- Every text names the business and keeps an opt-out line. Numbers in `agent/sms-optouts.txt` (one per line) never get texts.
- One text per caller per `cooldown_hours`, and never between `quiet_hours`.
- Keep `.voice-agent/textback-sent.json` out of git. It holds real phone numbers.
