# Arkflow WhatsApp Ordering Assistant

A WhatsApp ordering bot for Arkflow: Next.js webhook on Vercel, WhatsApp Cloud
API for messaging, Claude (Sonnet 5) with tools for the conversation, and two
Supabase projects — the bot's own chat history, plus the shared Arkflow ERP where
the catalog, customers and orders live.

> Despite the directory name, this is **not** a reusable template. The system
> prompt, the seven catalog categories in `lib/erp.ts`, and the whole tool set
> are specific to Arkflow (`client_id = 3`).

## Architecture

| Path | Role |
|---|---|
| `app/api/webhook/route.ts` | Inbound messages (`POST`) and Meta's verification handshake (`GET`) |
| `app/api/reply/route.ts` | Lets an operator send a reply from the Arkflow portal; pauses the bot 24h |
| `lib/whatsapp.ts` | Cloud API sends, interactive menus, media download, signature verification |
| `lib/claude.ts` | The tool loop: catalog search, cart, confirm, WhatsApp menus |
| `lib/erp.ts` | Shared ERP: `service_tariffs`, `customers`, quotes-as-orders, `runs` telemetry |
| `lib/arkflow-chat.ts` | Mirrors every turn into the ERP Conversations page; fails open |
| `lib/message-guard.ts` | Exactly-once delivery + one-turn-at-a-time per contact |
| `lib/supabase.ts` | The bot's own `messages` table (20-message context window) |
| `lib/transcribe.ts` | Voice notes via OpenAI Whisper |
| `scripts/backfill-arkflow-chats.mjs` | Backfills historical threads into the ERP mirror |

### Two databases, two sets of migrations

This trips people up, so read it before running any SQL:

- **The bot's own project** — `supabase/schema.sql` and
  `supabase/schema_002_message_guard.sql`. Referenced by `SUPABASE_URL`.
- **The shared Arkflow ERP project** — `supabase/002` through `supabase/005`.
  Referenced by `ERP_SUPABASE_URL`. These touch tables other tenants share; read
  each file's header before applying.

## Setup

### 1. Meta / WhatsApp Cloud API

1. Create an app at [developers.facebook.com](https://developers.facebook.com/apps) and add the **WhatsApp** product.
2. Under **API Setup**, note your **Phone number ID** and generate a **temporary access token** (or a permanent one via a System User for production).
3. Under **App Settings > Basic**, copy the **App Secret** — this becomes `WHATSAPP_APP_SECRET` and is required.
4. Send yourself a test message from the dashboard to confirm the number works.

### 2. Databases

**Bot project** — create one at [supabase.com](https://supabase.com), then run in
the SQL editor, in order:

1. [`supabase/schema.sql`](supabase/schema.sql) — the `messages` table
2. [`supabase/schema_002_message_guard.sql`](supabase/schema_002_message_guard.sql) — dedup + per-contact locks

Grab the URL and `service_role` key from **Project Settings > API**.

**ERP project** — already provisioned. If you're standing up a fresh one, apply
`002_catalog_and_orders.sql`, `003_seed_catalog.sql`, `004_erp_integration.sql`
and `005_assign_ai_worker.sql`, and confirm the `chat_ingest_turns` /
`chat_bot_paused` RPCs the portal owns are present.

### 3. API keys

- Anthropic: [console.anthropic.com](https://console.anthropic.com)
- OpenAI (voice note transcription): [platform.openai.com](https://platform.openai.com)

### 4. Environment variables

```bash
cp .env.example .env.local
```

Fill in every non-optional value — `.env.example` explains each one. Two are
easy to miss:

- `WHATSAPP_APP_SECRET` — the webhook returns `500 not_configured` and processes
  nothing until this is set. **Set it before or with the deploy, not after.**
- `ALLOWED_PHONE_NUMBERS` — empty means the bot answers nobody.

### 5. Run locally

```bash
npm install
npm run dev
```

To let Meta reach your local webhook, tunnel it (e.g. `ngrok http 3000`) and use
the tunnel URL in the next step.

### 6. Register the webhook with Meta

In your Meta app's **WhatsApp > Configuration**:

- Callback URL: `https://<your-domain>/api/webhook`
- Verify token: the same value as `WHATSAPP_VERIFY_TOKEN`
- Subscribe to the `messages` field.

### 7. Deploy

Push to Vercel and set the same environment variables there (**Project Settings
> Environment Variables**), then update the Meta callback URL to the production
domain.

`maxDuration = 60` on both routes needs a plan that permits it — on Hobby the
function is killed at 10s, mid-reply.

## How it works

1. A contact messages the WhatsApp number; Meta POSTs to `/api/webhook`.
2. The handler verifies `X-Hub-Signature-256` against `WHATSAPP_APP_SECRET`,
   rejecting anything unsigned.
3. It returns `200` immediately and does the work in `after()` — a reply takes
   ~15s, far longer than Meta will wait before retrying.
4. Each message is claimed by its `wamid` (so a re-delivery is a no-op) and the
   contact's turn lock is taken (so two quick messages don't answer each other's
   history).
5. If a human has replied from the portal in the last 24h, the inbound message is
   recorded and left unanswered.
6. Otherwise: load history, run Claude's tool loop against the ERP catalog and
   cart, send the reply, then record history, mirror the turn into the ERP, and
   log a `runs` row.

Voice notes are transcribed first. Interactive taps and unreadable media (images,
documents) are turned into a synthetic user message and passed through Claude, so
the answer comes back in the contact's own language.

## Operational notes

- **A handler failure loses that turn.** The `200` is already sent, so Meta never
  retries and the dedup claim is never released. Alert on
  `[webhook] handler failed`.
- **`processed_messages` grows forever** unless you prune it. The migration ends
  with the `delete` to schedule.
- **No automated tests.** Node 20 here can't run TypeScript under `node:test`
  without a loader, so adding a suite means picking a test runner first. The
  highest-value targets are the pure functions: `verifyWebhookSignature`,
  `extractIncomingMessages`, `dropLeadingAssistantTurns`, `ilikeOperand`.
- **Prompt caching may be a no-op.** `lib/claude.ts` sets `cache_control` on the
  system prompt, but tools + system may fall under the model's minimum cacheable
  prefix. Check `usage.cache_read_input_tokens` on a live call; if it's `0`, the
  breakpoint isn't earning anything.
- **`whisper-1` is OpenAI's legacy transcription model.** Newer ones exist; left
  alone deliberately since swapping it changes transcription behavior.

## Extending it

- **New tools** (bookings, lookups, CRM actions): add to `TOOLS` and
  `executeTool` in `lib/claude.ts`. Pure-navigation tools that send their own
  WhatsApp message go in `NAVIGATION_TOOLS` so the loop doesn't also send text.
- **Readable media** (images, documents): `extractIncomingMessages` currently
  routes anything that isn't text/audio/interactive to `kind: "unsupported"`.
  Give it a real branch and pass the bytes to Claude as an image block.
- **Making it multi-tenant**: the blockers are the hardcoded `SYSTEM_PROMPT`,
  the `CATEGORIES` literal in `lib/erp.ts`, and `ARKFLOW_CLIENT_ID` being a
  single env var rather than a per-phone-number lookup.
