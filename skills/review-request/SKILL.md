---
name: review-request
description: Text callers a link to leave a Google review an hour after a real conversation with the voice agent. Reads calls from Retell, sends with Twilio, and skips voicemail, short calls, opt-outs and anyone asked recently. Dry run by default. Use when the user wants more Google reviews from the people their voice agent talks to.
---

# Review Request

Most happy customers never leave a review because nobody asks. This skill asks for you. An hour after a caller has a real conversation with your agent, they get one text with your Google review link.

It runs as a script on a schedule, not as a webhook, so it doesn't take your agent's one webhook URL. Every run looks at recent calls in Retell, decides who should get a text now, and sends only with `--send`.

Run every command from the user's project folder. `<skill-dir>` means the folder this SKILL.md lives in.

## Who gets asked

Everyone who had a real conversation. Not only the happy ones. Google's review policy says a business may not "selectively solicit positive reviews from customers", and the FTC says the same practice can break US law. So this skill never looks at sentiment or at whether the call went well, and it refuses a config that tries.

A call counts as a real conversation when all of these are true:
- it was an inbound phone call to your agent
- it ended normally: the caller or agent hung up, it was transferred, or it hit the time limit
- it lasted at least `min_seconds` (45 by default)
- Retell's analysis is done and didn't flag voicemail

Set `"who": "booked"` to ask only callers who booked a job. That's a fair line to draw: people who never became customers have nothing to review. It needs a `booked` field in your post-call analysis (the `retell-deploy` example config has one).

Then it skips the caller if any of these are true:
- their number is hidden, or is in `agent/sms-optouts.txt`
- the analysis has `do_not_call` or `opted_out` set to true, or the call ended with a do-not-call request
- they were asked for a review in the last `cooldown_days` (180 by default)
- the call ended more than `max_age_hours` ago (48 by default)

And it waits (tries again next run) when:
- the call ended less than `delay_minutes` ago (60 by default)
- it's quiet hours in your time zone
- `sms-follow-up` or `missed-call-textback` texted them in the last `gap_after_other_texts_hours` (2 by default). Two texts back to back looks like spam
- this run already sent `max_per_run` texts (20 by default). The cap stops a first run from texting two days of callers at once

## Setup

1. Get your review link. The easy way: open your Google Business Profile, select **Read reviews**, then **Get more reviews**, then **Copy**. Or look it up with the Places API (needs `GOOGLE_PLACES_API_KEY`):
   ```bash
   node <skill-dir>/scripts/find-place.mjs --query "Harbour Lane Plumbing Austin TX"
   node <skill-dir>/scripts/find-place.mjs --query "Harbour Lane Plumbing Austin TX" --yes
   ```
   The first command shows the request. The second runs it. Google bills Places lookups after the monthly free usage, but one lookup costs a fraction of a cent. Open the link on your phone and check it shows the review box.
2. Copy `review.example.json` from this folder to `agent/review.json` and fill it in with the user:
   - `business_name` and `review_link`
   - `time_zone` (an IANA name like `America/Chicago`, `Europe/London`, `Australia/Sydney`) and `quiet_hours`
   - `template`. Keep it under 160 characters so it sends as one text, name the business, and keep the opt-out line. Don't offer a discount or anything else for the review. Google and the FTC ban that too
   - `agent_ids`: leave empty to use the agent in `.voice-agent/state.json`
3. Add to `.env` (the same keys `sms-follow-up` uses):
   ```
   TWILIO_ACCOUNT_SID=AC...
   TWILIO_AUTH_TOKEN=...
   SMS_FROM=+15125550123        # a Twilio number that can send SMS, or a Messaging Service SID (MG...)
   ```
4. See who would get a text right now. This sends nothing:
   ```bash
   node <skill-dir>/scripts/review.mjs
   ```
   Options: `--hours 72` (look further back), `--call call_abc123` (check one call), `--config agent/review.json`.
5. When the list looks right, send:
   ```bash
   node <skill-dir>/scripts/review.mjs --send
   ```
6. Run it every 15 minutes with cron (or any scheduler) so texts go out about an hour after each call:
   ```
   */15 * * * * cd /path/to/project && node /path/to/review-request/scripts/review.mjs --send >> .voice-agent/review.log 2>&1
   ```

## What it prints

One line per call: `send`, `wait` or `skip`, with the reason. In a dry run, `send` lines show the exact text. A text over 160 characters gets a warning, because it costs two or more texts.

## What it doesn't do

- It doesn't ask people who never reached your agent. Pair it with `missed-call-textback` for those.
- It doesn't wait for the job to be done. If the review should come after the visit, set `"who": "booked"` and raise `delay_minutes` (and `max_age_hours`) to match, like 1440 and 48 for the next day. It still won't know if the visit was moved.
- It doesn't check whether the person already left a review. The cooldown is the only guard.
- It doesn't reply to texts. Replies go to your Twilio number's inbox.
- It only covers Google. For another site, put that site's link in `review_link`.

## What can go wrong

- **Wrong review link.** A link to the wrong listing sends reviews to someone else. Open it on a phone before you turn on `--send`.
- **US texts get blocked.** Sending from a US 10DLC number needs A2P 10DLC registration, or carriers filter the texts. Toll-free numbers need toll-free verification.
- **Twilio error 21610.** The person replied STOP to your number before. The script adds them to `agent/sms-optouts.txt` and moves on.
- **Everyone shows "waiting for analysis".** Retell analyses a call a little after it ends. If calls stay that way for hours, check post-call analysis is turned on for the agent.
- **Nothing to send.** Check `agent_ids` (or `.voice-agent/state.json`) names the right agent, and that calls last longer than `min_seconds`.
- **Two machines.** The ledger lives in `.voice-agent/review-sent.json`. Run the schedule from one folder on one machine, or people get asked twice.

## Rules

- Ask everyone who had a real conversation, or everyone who booked. Never only the happy callers, and never offer anything in return for a review.
- Only text people who called you. SMS rules still apply: A2P 10DLC and the TCPA in the US, the Spam Act in Australia, PECR in the UK. This isn't legal advice.
- Every text names the business and keeps an opt-out line. Numbers in `agent/sms-optouts.txt` (one per line) never get texts.
- One ask per number per `cooldown_days`, and never in quiet hours.
- Keep `.voice-agent/review-sent.json` and `.voice-agent/review.log` out of git. They hold real phone numbers.
