create table if not exists public.bhai_accounts (
  id text primary key,
  version integer not null default 0,
  phone text unique,
  next_due timestamptz,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
create index if not exists bhai_accounts_due_idx on public.bhai_accounts (next_due) where next_due is not null;
alter table public.bhai_accounts enable row level security;
revoke all on public.bhai_accounts from anon, authenticated;
grant all on public.bhai_accounts to service_role;

create or replace function public.bhai_save_account(account_id text, expected_version integer, new_state jsonb, due timestamptz)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  update public.bhai_accounts
  set state = new_state, version = version + 1,
      phone = case when (new_state->>'phoneVerified')::boolean is true then new_state->>'phone' else null end,
      next_due = due, updated_at = now()
  where id = account_id and version = expected_version;
  return found;
end;
$$;
revoke all on function public.bhai_save_account(text, integer, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.bhai_save_account(text, integer, jsonb, timestamptz) to service_role;
