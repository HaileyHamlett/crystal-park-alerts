# Crystal Park Alerts: Simple Guide

## What it does

**Packages (free)**
1. A package comes in.
2. The office types the resident's last name and clicks their house.
3. The office clicks **Package arrived — notify them**.
4. Everyone in that house gets a notification on their phone. It costs nothing.

**Emergencies (texts)**
1. The office writes the message, or picks a ready-made one like "Water outage".
2. The office types **SEND** and their password.
3. Every resident gets a **text message** and a phone notification.
4. A screen shows who got it and who didn't.

Residents don't download any app. They sign up on a website.

## What it costs

- **One phone number for the whole HOA:** about $1 a month. You buy only one. Residents don't buy anything.
- **Each emergency text:** about 1 cent per person, so about $7 to text everyone once.
- **Package notifications:** free.
- **The website:** free.

A month with no emergency costs about **$1**.

---

## How to set it up

It takes about an hour. The first part needs 1–3 weeks of waiting, so start it first.

Use an **HOA email address** (not a personal one) for every account.

### Step 1: Get the HOA's texting number (Telnyx)

Telnyx is the company that sends the text messages.

1. Go to **telnyx.com** and sign up with the HOA's name.
2. Add a credit card and put **$20** on the account. That lasts a long time.
3. Buy **one toll-free number** (a number starting with 800, 888, 877 and so on). This is the number every alert will come from.
4. Fill out the **toll-free verification** form. This tells the phone companies you're a real HOA, so your texts don't get blocked.
   - What you're sending: "Emergency alerts for our HOA residents."
   - How people sign up: "Residents sign up on our website and reply YES to a text."
5. Wait 1–3 weeks for approval. You'll get an email.

### Step 2: Put the website online (Cloudflare, free, about 10 minutes)

Cloudflare runs the website for free. You only click; there's nothing to type except a name.

1. **Install Node.js** (a free program the setup needs): go to **nodejs.org**, click the big **LTS** download button, open it and click **Next** until it's done.
2. **Unzip the folder.** Right-click `crystal-park.zip` and choose **Extract All**, then click **Extract**.
3. Open the new `crystal-park` folder and **double-click `setup.bat`**.
   - If Windows says "Windows protected your PC", click **More info**, then **Run anyway**.
   - If **Smart App Control** blocks it, do this instead: in the `crystal-park` folder, click the **address bar** at the top, type `cmd` and press **Enter**. In the black window, type `node scripts\setup.mjs` and press **Enter**.
4. A browser window opens. **Sign in to Cloudflare**, or click **Sign up** to make a free account with the HOA email. Then click **Allow**.
5. If it asks for a **workers.dev subdomain**, type a short name like `crystalpark-hoa` and press **Enter**.
6. Wait about 2 minutes. When it says **ALL DONE**, your website opens by itself. Your website address and your **setup key** are saved in the folder in a file called `YOUR-WEBSITE-INFO.txt`.

**Later, when Telnyx approves your number:** double-click `connect-telnyx.bat` (or type `node scripts\connect-telnyx.mjs` in the black window) and paste in the 3 things it asks for. Until then, texts are in demo mode and nothing is actually sent.

### Step 3: Add residents

1. Open your new website and add **/staff** to the end of the address. That's the office screen.
2. Create your login. Use the **setup key** from `YOUR-WEBSITE-INFO.txt`.
3. Add residents, either one at a time or all at once from a spreadsheet.
4. Each house gets a **sign-up code**. Print flyers with the website address and each house's code so residents can sign up themselves.

### Step 4: Test it

Before telling everyone, send a test package notice and a test emergency to a few office phones.

---

## How residents sign up

1. Go to the website and tap **Sign up**.
2. Enter the house code from the flyer, their name and their cell phone number.
3. Reply **YES** to the text they receive. This turns on emergency texts.
4. Tap **Turn on notifications** for package alerts.
   - **iPhone:** first tap the Share button in Safari, then **Add to Home Screen**. Open it from the home screen, then tap **Turn on notifications**.

---

## For the tech person (only if setup.bat doesn't work)

You'll need Node.js 20 or newer on your computer.

```bash
npm install
npx wrangler login                     # sign in to a free Cloudflare account
npx wrangler d1 create crystal-park    # paste the database_id it prints into wrangler.toml
npm run db:init
npm run vapid                          # prints two keys for phone notifications
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_JWK
npx wrangler secret put SETUP_KEY      # any long password, used once for the first login
npm run deploy                         # prints the website address
```

Put the website address into `PUBLIC_URL` in `wrangler.toml` and run `npm run deploy` again.

**When Telnyx approves the number:**

```bash
npx wrangler secret put TELNYX_API_KEY      # Telnyx > API Keys
npx wrangler secret put TELNYX_FROM         # the toll-free number, like +18885551234
npx wrangler secret put TELNYX_PUBLIC_KEY   # Telnyx > Keys & Credentials
```

In Telnyx, set the messaging profile's inbound webhook to `https://<website>/api/webhooks/telnyx`. This lets YES and STOP replies work.

Until Telnyx is connected, the site runs in **demo mode**: nothing is actually texted.

**Try it locally with fake data (365 houses):**

```bash
npm install && npm run db:init:local && npm run db:demo:local
npm run vapid    # put the two lines in a file called .dev.vars, plus SETUP_KEY='demo'
npm run dev      # open http://localhost:8787/staff
```

**What's in the code:** `src/` is the server (queue, texting, notifications), `public/` is the web pages and `schema.sql` is the database. Emergency texts always go out before package notices. Failed texts retry automatically, and there's a "Retry failed" button.
