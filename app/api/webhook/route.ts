import { NextRequest, NextResponse, after } from "next/server";
import {
  downloadMedia,
  extractIncomingMessages,
  sendWhatsAppMessage,
  verifyWebhookSignature,
  verifyWebhookSubscription,
  type IncomingMessage,
} from "@/lib/whatsapp";
import { appendMessage, getConversationHistory } from "@/lib/supabase";
import { getAssistantReply } from "@/lib/claude";
import { transcribeAudio } from "@/lib/transcribe";
import { findOrCreateCustomer, logRun } from "@/lib/erp";
import { isBotPaused, logChatTurns, turnKey } from "@/lib/arkflow-chat";
import { claimMessage, withConversationLock } from "@/lib/message-guard";

// A reply costs a Claude turn plus tool calls — measured at ~15s on real
// traffic. The platform default is well under that on some plans, and a killed
// function means the user never receives the answer. This also bounds the
// after() work below, which runs on the same invocation budget.
export const maxDuration = 60;

// Meta calls this once when you register/verify the webhook URL.
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const challenge = verifyWebhookSubscription(
    searchParams.get("hub.mode"),
    searchParams.get("hub.verify_token"),
    searchParams.get("hub.challenge")
  );

  if (challenge === null) {
    return new NextResponse("Forbidden", { status: 403 });
  }
  return new NextResponse(challenge, { status: 200 });
}

function isAllowedSender(phoneNumber: string): boolean {
  const allowList = (process.env.ALLOWED_PHONE_NUMBERS ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  return allowList.includes(phoneNumber);
}

// Meta calls this for every inbound message/status update.
export async function POST(request: NextRequest) {
  // Read the body as text, not JSON: the signature is over the exact bytes Meta
  // sent, and JSON.stringify(parsed) is not byte-identical to them.
  const rawBody = await request.text();

  const verdict = verifyWebhookSignature(rawBody, request.headers.get("x-hub-signature-256"));
  if (verdict === "not_configured") {
    // Refusing beats processing unauthenticated traffic. Same stance as
    // /api/reply with an unset REPLY_API_SECRET.
    console.error("[webhook] WHATSAPP_APP_SECRET is not set — refusing to process");
    return NextResponse.json({ error: "not_configured" }, { status: 500 });
  }
  if (verdict === "invalid") {
    // 403 rather than 5xx: a forged payload is not something to retry.
    console.warn("[webhook] rejected a payload with a bad signature");
    return NextResponse.json({ error: "bad_signature" }, { status: 403 });
  }

  let messages: IncomingMessage[];
  try {
    messages = extractIncomingMessages(JSON.parse(rawBody));
  } catch (err) {
    console.error("[webhook] unparseable payload:", err);
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  // Meta retries anything it doesn't get a prompt 200 for, and a retry re-runs
  // Claude: a second reply to the contact and a second write to their cart.
  // A reply takes ~15s, so answering inline was never "quick" — the work moves
  // to after(), which runs once the 200 is already on the wire.
  after(async () => {
    for (const message of messages) {
      if (!isAllowedSender(message.from)) continue;
      if (!(await claimMessage(message.id))) {
        console.log(`[webhook] ${message.id} already handled — skipping retry`);
        continue;
      }
      try {
        // Serialized per contact: two messages seconds apart would otherwise
        // both read history before either wrote, and each reply would be blind
        // to the other.
        await withConversationLock(message.from, () => handleIncomingMessage(message));
      } catch (err) {
        // Terminal for this message: the 200 went out before this ran, so Meta
        // has no reason to retry and the claim above is never released. That is
        // the deliberate trade — a lost turn on a hard failure, in exchange for
        // never double-charging a cart. Alert on this log line.
        console.error(`[webhook] handler failed for ${message.id}:`, err);
      }
    }
  });

  return NextResponse.json({ ok: true });
}

// Interactive taps (buttons/list rows) are turned into a synthetic user message so they
// flow through the same Claude tool loop as typed text — this keeps replies consistent
// and in the user's language instead of hardcoded English branches bypassing Claude.
function describeInteractiveTap(message: IncomingMessage & { kind: "interactive" }): string {
  if (message.replyId === "menu_products" || message.replyId === "menu_services") {
    return `[The user tapped "${message.replyTitle}"]`;
  }
  if (message.replyId.startsWith("cat_")) {
    const slug = message.replyId.slice("cat_".length);
    return `[The user tapped the category "${message.replyTitle}" — call list_items_in_category with category_slug="${slug}"]`;
  }
  return `[The user tapped "${message.replyTitle}"]`;
}

// Same trick for media the bot can't read: hand Claude a description instead of
// the content, so the apology comes back in the contact's own language rather
// than a hardcoded English string.
//
// Kept short and readable because this string is also what the ERP mirror shows
// an operator reviewing the thread — a long instruction aimed at Claude reads
// like noise there. Avoids "a"/"an" by naming the type instead.
function describeUnsupportedMedia(mediaType: string): string {
  return `[The user sent a message of type "${mediaType}", which you cannot open — tell them so briefly and ask them to describe what they need in text or a voice note.]`;
}

async function handleIncomingMessage(message: IncomingMessage): Promise<void> {
  const from = message.from;
  const startedAt = Date.now();

  let text: string;
  let respondingTo: string; // human-facing inbound content, for the runs telemetry row
  if (message.kind === "audio") {
    text = await transcribeAudio(await downloadMedia(message.mediaId));
    respondingTo = text;
  } else if (message.kind === "interactive") {
    text = describeInteractiveTap(message);
    respondingTo = message.replyTitle;
  } else if (message.kind === "unsupported") {
    text = describeUnsupportedMedia(message.mediaType);
    respondingTo = `[${message.mediaType}]`;
  } else {
    text = message.text;
    respondingTo = message.text;
  }

  // A person replying from the portal takes the thread over for a while. Record
  // what the contact said so the transcript and Claude's context stay complete,
  // but don't answer — two replies to one message contradict each other, and the
  // human is mid-conversation.
  if (await isBotPaused(from)) {
    const messageId = await appendMessage(from, { role: "user", content: text });
    await logChatTurns(from, [
      { key: turnKey(messageId), role: "user", content: text, at: new Date().toISOString() },
    ]);
    // No logRun: the automation deliberately handled nothing here.
    console.log(`[webhook] ${from} is human-handled — recorded without replying`);
    return;
  }

  // Run status reflects whether we produced a reply — not whether the outbound
  // WhatsApp send succeeded — so logRun fires exactly once per message.
  let reply: string;
  try {
    const [customerId, history] = await Promise.all([
      findOrCreateCustomer(from),
      getConversationHistory(from),
    ]);
    reply = await getAssistantReply(history, text, { phoneNumber: from, customerId });
  } catch (err) {
    // Swallow the telemetry write's own failure: letting it throw here would
    // replace the real cause with an ERP error in the logs.
    await logRun({
      customer: from,
      respondingTo,
      responseTimeSec: (Date.now() - startedAt) / 1000,
      success: false,
    }).catch((logErr) => console.error("[webhook] failed to log failed run:", logErr));
    throw err;
  }

  const elapsedSec = (Date.now() - startedAt) / 1000;
  const assistantContent = reply || "[menu shown to user]";

  // Dispatch the reply FIRST. Reaching a reply already costs ~15s of Claude and
  // tool calls, so anything awaited in front of the send eats into the function's
  // remaining budget — and if the function is killed at the limit, the user gets
  // nothing even though the answer was ready.
  const sending = reply ? sendWhatsAppMessage(from, reply) : Promise.resolve();

  // History + mirror. The row ids are the mirror's de-duplication keys, so these
  // stay ordered relative to each other — just no longer ahead of the send.
  const recording = (async () => {
    // Sequential, not Promise.all: the ids come from one identity sequence and
    // are what the mirror sorts on, so a race could give the assistant row the
    // lower id and render the answer above the question.
    const userMsgId = await appendMessage(from, { role: "user", content: text });
    const assistantMsgId = await appendMessage(from, {
      role: "assistant",
      content: assistantContent,
    });
    // Distinct timestamps (inbound vs. reply) so the thread reads in order.
    await logChatTurns(from, [
      { key: turnKey(userMsgId), role: "user", content: text, at: new Date(startedAt).toISOString() },
      { key: turnKey(assistantMsgId), role: "assistant", content: assistantContent, at: new Date().toISOString() },
    ]);
  })().catch((err) => console.error("[webhook] failed to record history:", err));

  // Bookkeeping must never fail the request: Meta retries a 5xx, which would
  // re-run Claude and send the user a second reply.
  const telemetry = logRun({
    customer: from,
    respondingTo,
    responseTimeSec: elapsedSec,
    success: true,
  }).catch((err) => console.error("[webhook] failed to log run:", err));

  await Promise.all([sending, recording, telemetry]);
}
