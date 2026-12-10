# Babuta Bot — handoff notes for the next agent

Read this first. It explains what the project is, how it runs, what works, what is pending,
and the rules the owner expects. Secrets are NOT in this file — they live in Render env vars
and in the dashboard settings.

## The owner
- Runs **Babuta**, a Bangladeshi baby-products shop (Facebook page + Instagram + WhatsApp).
- Speaks **Bangla**, is not technical. Keep replies **short**, simple, step-by-step. Long messages frustrate him.
- **Budget is zero.** Never propose paid services (except small bKash top-ups for SMS, which he accepts).
- Wants things **automated**: do the work yourself; only ask him for things that need his login/password/OTP.
- The business is legally owned by his mother (her NID is used for accounts). He is the developer.

## Hard rules
- Never type passwords, tokens, API keys, NID numbers or OTPs into forms — the owner pastes them himself.
- Never echo secrets in chat or commit them to git.
- Don't build anything that breaks Meta policy (no auto-driving Meta Business Suite, no paid "marketing messages" workarounds).
- Ask before changing account/security settings or sending messages on his behalf.

## Stack
- **Node 20 / Express**, single repo: `github.com/gtagamin/babuta-bot1`, branch `main`.
- Hosted on **Render free plan** (service `babuta-bot1`, https://babuta-bot1.onrender.com). Push to `main` → auto deploy (~3-4 min).
  Browsers cache the old dashboard: use Ctrl+Shift+R or `/?v=N`.
- **MongoDB Atlas** keeps state (`persist.js`): `state` doc + `sessions` + `orders` collections, WhatsApp login in `wa_web_auth`.
  `loadData()` keeps unknown top-level keys (promoCodes, smsContacts…) across restarts.
- AI: **Gemini** (4 keys: `GEMINI_API_KEY`, `_2.._4`) with rotation + cooldowns, fallback **Groq** (4 keys `GROQ_API_KEY`, `_2.._4`).
  "Save mode": when today's Gemini use ≥ `geminiSaveModeAt` (70%), text goes to Groq; Gemini kept for photos/voice.

## Files
- `server.js` (~5k lines) — everything: webhooks, AI, campaigns, SMS, comments, dashboard API.
- `public/index.html` — the only dashboard (Bangla UI, Tailwind). Login = secret link `/?token=<waLinkKey>` (stored in localStorage). No password.
- `wa-web.js` — WhatsApp via **Baileys** linked device (owner's own number 01725720544). Anti-ban pacing, caps 60/h, 400/day. Link page `/wa-link?token=...`.
- `persist.js` — MongoDB persistence.

## Channels — how each works
| Channel | Path |
|---|---|
| Messenger + Instagram DM | **Botcake** (Pancake) owns the threads (app 556376998159104). Its JSON API step calls `POST /botcake/reply` (`psid`, `name`, `text`, optional `pic`, `channel`) and sends our `reply` + images back. |
| WhatsApp | Baileys linked device (`wa-web.js`), messages handled by `handleWaWebMessage`. |
| FB comments | **Our server**, not Botcake. `syncFacebookCommentsInternal` polls every 30 s; `autoProcessNewComment` → `classifyComment` (buy / negative / other). Only "buy" (pp, price, dam koto, ib, tags…) gets a public reply + ONE private-reply card (photo + name + price + quick replies). Negative → no reply, Telegram alert, shows under "⚠️ আপনার উত্তর দরকার". Botcake's comment auto-reply and auto-inbox are switched **off**. |
| Owner replies from dashboard | Within Meta's 24 h window only. `sendWithThreadControl` does take → send → pass back to Botcake. Outside 24 h: copy text + open Business Suite (manual). |
| SMS | **Alpha SMS** (sms.net.bd) via `sendSmsBatch`. Env `SMS_API_KEY`. BulkSMSBD code kept behind `SMS_PROVIDER=bulksmsbd`. Brand "- Babuta" auto-appended. |

Facebook token: the dashboard setting "Facebook Page Access Token" holds a never-expiring **user** token from Graph API Explorer;
`resolvePageToken()` derives the page token. Env `FB_PAGE_TOKEN` is an old dead token — ignore it.
Page ID 1320411354498740, IG business id 17841474297461454.

## Known limits (Meta)
- Our own Meta app "BABUTA BOT" is unpublished (no business verification) → no direct webhooks, no Advanced Access.
- Commenter names/photos and Messenger profile photos can't be read with our token → names come from Botcake when the customer chats.
- A customer who chatted before has a Botcake-owned thread → our comment private reply fails ("another app is controlling");
  the public reply then asks them to message the page instead. Conversation routing is not enabled, so take_thread_control fails there.
- Only one private reply per comment; marketing messages outside 24 h are paid (not used).

## Dashboard features (campaign page etc.)
- Inbox redesign (channel filters, star, unread, avatars, 🎁 offer button).
- Campaigns: ✅ send now (24 h) / ⏰ manual list (copy text + open Business Suite chat) / ✕ needs SMS.
- Promo codes (applied at order creation), WhatsApp community link + offer template.
- SMS card: audience (buyers/all), upload numbers from Steadfast/Excel/CSV (`/api/sms-contacts`), test number.
- Diagnostics: `GET /api/fb/diag` (token permissions, why names fail).

## Pending / ideas
1. Botcake JSON API step: add `&pic={{profile picture variable}}` so customer photos reach the dashboard (careful — breaking this step stops Messenger replies).
2. Comment cards for customers with old Botcake threads (maybe via Botcake's own API or enabling Meta conversation routing).
3. Owner still needs to: upload product photos, create the WhatsApp community link, top up Alpha SMS.
4. Not yet tested live: promo discount on a real order, WhatsApp campaign queue, key rotation under real quota.

## Working conventions
- Check syntax before pushing: `node --check server.js` and extract `<script>` blocks of `public/index.html` and `node --check` them.
- Bengali text in Python patches can fail on Unicode normalization — anchor on ASCII text or use regex.
- Commit small, push to `main`, wait ~4 min, then verify on the live site.
