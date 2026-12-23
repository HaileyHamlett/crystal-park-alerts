# Crystal Park Package & Emergency Alerts

A notification platform for a 365-home residential community. It replaces notification software the HOA reported spending about **$6,000 a year** on with a serverless system projected to cost **about $50 a year**.

**▶ 2-minute walkthrough** (all residents and phone numbers in it are simulated):

https://github.com/user-attachments/assets/55814bbb-c825-49f0-aee4-d19fffaf1660

![Office app: find a household and notify it with one click](media/packages.jpg)

## The problem

The community office needed to:

- tell a household when a package arrives, often with several residents per home
- reach 600+ residents at once in an emergency, and know who actually got the message

Their existing tool cost about $500 a month. The underlying costs are far lower: a text costs about 1 cent, and push notifications are free.

## What I built

**For office staff (web app, nothing to install)**

- Search residents by last name, address or lot number
- One-click package notice that notifies everyone in the household by free web push
- Emergency alerts from templates, sent to everyone or to selected streets and groups
- Live character, segment and cost estimate, so each alert stays one text
- Safeguards: a review screen, typing `SEND` and re-entering the password
- Live per-recipient delivery tracking, a "Retry failed" button and a CSV call list for anyone unreachable
- Role-based permissions (clerk, emergency sender, admin) and a full audit log

**For residents (no app download)**

- Sign up on a web page with a household code
- Turn on push notifications, including on iPhone via Add to Home Screen
- Reply YES to opt in to emergency texts and STOP to opt out, handled automatically
- A personal page showing packages waiting at the office

![Emergency safeguard: type SEND and re-enter password](media/emergency-confirm.jpg)

## How it works

| Layer | Technology | Why |
| --- | --- | --- |
| Web app | HTML, CSS, JavaScript, service worker | Works in any browser, no install |
| API and jobs | Cloudflare Workers (JavaScript) + 1-minute cron | Serverless, free tier covers this volume |
| Database | Cloudflare D1 (SQL) | Free, no server to maintain |
| Package alerts | Web Push (VAPID) | $0 per notification |
| Emergency texts | Telnyx SMS API + delivery webhooks | Lowest per-text price I compared, about 1 cent |

**Automation details**

- **Priority queue:** every outgoing message is a row in a `messages` table. Emergency rows (priority 1) are always claimed before package rows (priority 5), using an atomic `UPDATE … RETURNING`.
- **Retries:** temporary errors retry after 30 s, 2 min and 10 min. Permanent errors (landline, opted out) are marked failed with the carrier's reason.
- **Delivery tracking:** Telnyx webhooks update each message to delivered or failed. The webhook signature is verified with Ed25519.
- **Push without payload encryption:** the push is a "tickle"; the service worker then fetches the resident's new notices from the API.
- **Demo mode:** without Telnyx keys, texts are simulated, and numbers ending in 0000 fail on purpose so failure handling can be tested.

![Delivery tracking with failures flagged](media/delivery-tracking.jpg)

## Testing

- Seeded **722 simulated residents** in 365 homes (`demo/seed.sql`)
- Sent a full emergency broadcast to **634** opted-in numbers, de-duplicated across shared phones
- Confirmed 7 deliberately failing numbers were caught, labeled and re-queued with one click
- Confirmed a package notice logged mid-broadcast waited until every emergency message had gone out
- Tested YES/STOP replies and delivery receipts through simulated carrier webhooks
- Verified the push (VAPID) signatures and checked every screen in a headless browser

## Business impact

| Area | Result |
| --- | --- |
| Annual cost | ~$6,000 (as reported by the HOA) → ~$50 projected |
| Package notice | One click notifies the whole household, free |
| Emergency alert | 600+ residents in one guarded send, tracked per person |
| Follow-up | Automatic retries and a call list for anyone unreachable |

*Estimate: a $1.10/month texting number, about 5 emergency alerts a year at about 1 cent per text, and one-time opt-in texts. Package alerts use free web push.*

## Run it yourself

See [docs/SETUP.md](docs/SETUP.md). For a quick local demo with simulated data:

```bash
npm install
npm run db:init:local && npm run db:demo:local
npm run vapid      # put the two lines in .dev.vars, plus SETUP_KEY='demo'
npm run dev        # open http://localhost:8787/staff
```

## Status

Built and running in demo mode. Next steps: carrier approval of the texting number, loading the real resident list and a pilot with the HOA office.

---

Built by Hailey Hamlett, with AI as a pair programmer.
