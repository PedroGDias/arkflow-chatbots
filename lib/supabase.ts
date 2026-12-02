import { createClient, type SupabaseClient } from "@supabase/supabase-js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var: ${name}`);
  return value;
}

let client: SupabaseClient | null = null;

/** Memoized: a serverless invocation handles several queries per message, and
 *  each createClient() built a fresh connection pool and auth machinery. */
export function getSupabaseClient(): SupabaseClient {
  if (!client) {
    client = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));
  }
  return client;
}

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

const HISTORY_LIMIT = 20;

/**
 * The Messages API requires the first message to be `user`, so a window that
 * opens on an assistant turn is a hard 400 — no reply at all until the window
 * slides past it. Rows usually arrive in user/assistant pairs, but two paths
 * write a lone row and break the alternation: the bot-paused branch in the
 * webhook (user only) and POST /api/reply (assistant only).
 */
function dropLeadingAssistantTurns(history: ConversationMessage[]): ConversationMessage[] {
  const firstUser = history.findIndex((m) => m.role === "user");
  return firstUser === -1 ? [] : history.slice(firstUser);
}

export async function getConversationHistory(
  phoneNumber: string
): Promise<ConversationMessage[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("messages")
    .select("id, role, content")
    .eq("phone_number", phoneNumber)
    // `id` breaks ties: a turn's user and assistant rows land in the same
    // millisecond, and created_at alone can order the answer before the question.
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(HISTORY_LIMIT);

  if (error) throw error;

  const chronological = (data ?? [])
    .reverse()
    .map((row) => ({ role: row.role, content: row.content }) as ConversationMessage);

  return dropLeadingAssistantTurns(chronological);
}

/** Returns the stored row id, which the Arkflow chat mirror uses as its turn key. */
export async function appendMessage(
  phoneNumber: string,
  message: ConversationMessage
): Promise<number> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from("messages")
    .insert({
      phone_number: phoneNumber,
      role: message.role,
      content: message.content,
    })
    .select("id")
    .single();

  if (error) throw error;
  return data.id as number;
}
