// Two guards around handling one inbound WhatsApp message, both backed by the
// bot's own Supabase project (see supabase/schema_002_message_guard.sql).
//
// 1. claimMessage — exactly-once. Meta re-delivers a message whenever it doesn't
//    see a timely 200, and a retry re-runs Claude: the contact gets a second
//    reply and, worse, a second add_item_to_order against the same cart.
//
// 2. withConversationLock — one turn at a time per contact. Two messages sent
//    seconds apart both loaded history before either wrote, so each reply was
//    blind to the other.
//
// Both fail *open* on an unexpected database error. A duplicate reply is
// embarrassing; a bot that goes silent because a bookkeeping table is
// unreachable is worse, and matches how the ERP mirror already behaves.

import { getSupabaseClient } from "./supabase";

/** Postgres unique_violation — the message was already claimed. */
const UNIQUE_VIOLATION = "23505";

/**
 * How long a claim on a conversation is honoured if the holder never releases
 * it (function killed at the platform limit, hard crash). Sits just under the
 * route's maxDuration so a dead invocation can't wedge a contact for longer
 * than one turn.
 */
const LEASE_SECONDS = 45;

/** Total time a waiter will queue behind another turn before giving up. */
const MAX_WAIT_MS = 20_000;
const POLL_INTERVAL_MS = 1_500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True if this invocation is the one that should handle `waMessageId`.
 * False means a previous delivery already claimed it — drop it silently.
 */
export async function claimMessage(waMessageId: string): Promise<boolean> {
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from("processed_messages")
    .insert({ wa_message_id: waMessageId });

  if (!error) return true;
  if (error.code === UNIQUE_VIOLATION) return false;

  console.error(`[guard] claim failed for ${waMessageId}, handling anyway:`, error);
  return true;
}

async function acquireConversation(phoneNumber: string): Promise<boolean> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc("claim_conversation", {
    p_phone_number: phoneNumber,
    p_lease_seconds: LEASE_SECONDS,
  });

  if (error) {
    console.error(`[guard] lock acquire failed for ${phoneNumber}, proceeding:`, error);
    return true;
  }
  return data === true;
}

async function releaseConversation(phoneNumber: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.rpc("release_conversation", {
    p_phone_number: phoneNumber,
  });
  // Not fatal: the lease expires on its own, it just blocks the contact longer.
  if (error) console.error(`[guard] lock release failed for ${phoneNumber}:`, error);
}

/**
 * Runs `handler` with this contact's turn lock held, queueing behind an
 * in-flight turn for up to MAX_WAIT_MS. Past that it runs anyway — see the
 * fail-open note at the top of this file.
 */
export async function withConversationLock<T>(
  phoneNumber: string,
  handler: () => Promise<T>
): Promise<T> {
  const deadline = Date.now() + MAX_WAIT_MS;
  let acquired = await acquireConversation(phoneNumber);

  while (!acquired && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    acquired = await acquireConversation(phoneNumber);
  }

  if (!acquired) {
    console.warn(
      `[guard] ${phoneNumber} still locked after ${MAX_WAIT_MS}ms — handling without the lock`
    );
    return handler();
  }

  try {
    return await handler();
  } finally {
    await releaseConversation(phoneNumber);
  }
}
