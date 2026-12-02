-- ┌──────────────────────────────────────────────────────────────────────────┐
-- │ Applies to the BOT'S OWN Supabase project — the one schema.sql created.   │
-- │ NOT the shared Arkflow ERP project that 002–005 target.                   │
-- └──────────────────────────────────────────────────────────────────────────┘
--
-- Webhook exactly-once delivery + one-turn-at-a-time-per-contact. See
-- lib/message-guard.ts for why each exists.

-- 1. Idempotency. Meta re-delivers an inbound message whenever it doesn't see a
--    timely 200; the primary key is what makes the second delivery a no-op.
create table if not exists processed_messages (
  wa_message_id text primary key,
  processed_at timestamptz not null default now()
);

-- Claims are only interesting while Meta might still retry (~24h at the outside).
-- Without this the table grows forever.
create index if not exists processed_messages_processed_at_idx
  on processed_messages (processed_at);

-- 2. Per-contact turn lock, so two messages sent seconds apart don't each build
--    a reply from the same pre-write history.
create table if not exists conversation_locks (
  phone_number text primary key,
  locked_until timestamptz not null,
  updated_at timestamptz not null default now()
);

-- Atomic claim-or-fail in one statement. When the ON CONFLICT WHERE clause is
-- false (someone else holds an unexpired lease) no row is updated, RETURNING
-- yields nothing, and v_acquired stays null — so the caller is told to wait.
create or replace function claim_conversation(
  p_phone_number text,
  p_lease_seconds int
)
returns boolean
language plpgsql
as $$
declare
  v_acquired boolean;
begin
  insert into conversation_locks (phone_number, locked_until)
  values (p_phone_number, now() + make_interval(secs => p_lease_seconds))
  on conflict (phone_number) do update
    set locked_until = now() + make_interval(secs => p_lease_seconds),
        updated_at   = now()
    where conversation_locks.locked_until <= now()
  returning true into v_acquired;

  return coalesce(v_acquired, false);
end;
$$;

-- Releasing just expires the lease, so the next waiter's claim_conversation wins
-- immediately instead of sitting out the remainder of the lease.
create or replace function release_conversation(p_phone_number text)
returns void
language sql
as $$
  update conversation_locks
     set locked_until = now(),
         updated_at   = now()
   where phone_number = p_phone_number;
$$;

-- Housekeeping, safe to run from pg_cron or by hand:
--   delete from processed_messages where processed_at < now() - interval '7 days';
