# Bhai: a voice-first assistant for Bharat's small businesses

Bhai lets a shopkeeper speak a reminder in Hindi, English or Hinglish, for example "kal subah 10 baje supplier ko payment yaad dilana". Bhai saves the reminder and is designed to phone them when it is due, so they can move it in the same call.

Live: https://bhai.pratyooshbhatia.workers.dev (installable Android PWA)

## Capability status (honest)

| Capability | Status |
| --- | --- |
| Typed Hindi/English/Hinglish reminder → saved reminder (OpenAI reasoning, Supabase) | Live-tested on the deployed URL |
| Move/cancel reminders by natural language | Implemented, unit-tested |
| Browser voice input (OpenAI `gpt-transcribe`; Wispr Flow switchable via `STT_PROVIDER=wispr`) | Implemented, not yet live-tested |
| Spoken replies (OpenAI TTS) | Implemented, not yet live-tested |
| Scheduled outbound reminder call + rescheduling in-call (Twilio) | Implemented; blocked on Twilio trial number and verified recipient |
| Phone verification (Twilio Verify) | Implemented, not yet live-tested |
| Gmail missing-parcel draft with exact-version approval, single send | Implemented, unit-tested; needs Google OAuth setup |
| Google Calendar listing | Implemented; needs Google OAuth setup |
| Automated WhatsApp assistant chat in India | Provider-blocked (Meta AI-provider policy excludes India); share-to-Bhai via Android share sheet is implemented |
| Offline shell and clear failed/offline states | Implemented |

Bhai never reports a call, send or schedule as done unless the provider has confirmed it. It does not auto-retry uncertain calls or emails.

## Run locally (no secrets needed)

```
npm install
npm start   # http://localhost:8787, local SQLite, providers shown as not configured
npm test
```

One command with Docker (no secrets needed):

```
docker build -t bhai . && docker run -p 8787:8787 bhai
```

## Configure for live use

See `.env.example`. Deploy with Cloudflare Workers (`npm run deploy`), apply `supabase/schema.sql`, then set the Worker secrets: `OPENAI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `APP_ENCRYPTION_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `TWILIO_VERIFY_SERVICE_SID`, and optionally `WISPR_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Set `PUBLIC_URL` to the deployed HTTPS URL.

## Privacy

Bhai sees only the current conversation, Bhai calls, content you explicitly share, and Google data you authorize. It cannot see unrelated WhatsApp chats or your phone's call history.
