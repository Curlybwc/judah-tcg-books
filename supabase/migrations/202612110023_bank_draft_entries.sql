-- 023: Plaid bank feed, draft entries only (Jen RULED 2026-12-11, Decisions
-- #160, gate line 651). The feed may only create DRAFTS. Nothing posts on
-- its own: the set's named confirmer (Judah) confirms or rejects every
-- entry one at a time, in the database, not just on the screen. There is
-- no bulk confirm and no auto confirm in this schema on purpose.
--
-- Not in this migration, plainly: the Plaid pull itself. Which linked USAA
-- connection is Judah's was unconfirmed at build time and the Plaid
-- connection lives with the Muse connector, not in this app, so the
-- puller is a separate Maven-run leg that calls bank_draft_ingest below
-- once Jen confirms the account. No account number, mask, or credential
-- is stored here.
--
-- Money in: a confirmed deposit writes NO books row and stays out of every
-- total. Sales already enter the books by CSV and by hand, so booking the
-- deposit too would double count it. Confirming money in only marks the
-- draft seen and agreed. Money out: confirming writes one real expenses
-- row, which is what reaches the Schedule C totals.

-- Who may confirm this set's feed drafts. Null until the set owner names
-- Judah's signed-in member; while null, nobody can confirm or reject.
alter table public.book_sets
  add column if not exists feed_confirmer_user_id uuid references auth.users(id) on delete set null;

create table public.bank_draft_entries (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.book_sets(id) on delete cascade,
  source text not null default 'plaid' check (source in ('plaid')),
  plaid_transaction_id text not null check (length(trim(plaid_transaction_id)) > 0),
  pending_transaction_id text,
  -- One movement, two faces: Plaid's posted row carries the pending row's
  -- id in pending_transaction_id, so both faces land on the same key.
  movement_key text generated always as (coalesce(pending_transaction_id, plaid_transaction_id)) stored,
  happened_on date not null,
  -- Plaid sign: positive is money out, negative is money in.
  amount numeric(12,2) not null check (amount <> 0),
  name text not null default '',
  pending boolean not null default false,
  status text not null default 'draft' check (status in ('draft','confirmed','rejected')),
  category text check (category in ('supplies','postage','advertising','other')),
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  books_expense_id uuid references public.expenses(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, movement_key),
  check (status = 'draft' or (decided_by is not null and decided_at is not null))
);

alter table public.bank_draft_entries enable row level security;
revoke all on public.bank_draft_entries from anon, authenticated, service_role;
-- Members read their own set's drafts. Every write goes through the three
-- functions below, so the fences cannot be skipped from the client.
grant select on public.bank_draft_entries to authenticated;
grant select, insert, update, delete on public.bank_draft_entries to service_role;
create policy bdraft_member_select on public.bank_draft_entries
  for select to authenticated using (public.is_book_member(owner_id));
-- No anon policy at all: a minor's bank drafts are never demo readable.

-- The confirmer must be a member of the set they confirm for.
create or replace function public.bank_feed_confirmer_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.feed_confirmer_user_id is not null and not exists (
    select 1 from public.book_members m
    where m.set_id = new.id and m.user_id = new.feed_confirmer_user_id) then
    raise exception 'The feed confirmer must be a member of this set of books.';
  end if;
  return new;
end $$;
drop trigger if exists bank_feed_confirmer_guard on public.book_sets;
create trigger bank_feed_confirmer_guard
  before insert or update of feed_confirmer_user_id on public.book_sets
  for each row execute function public.bank_feed_confirmer_guard();

-- Ingest one feed row as a draft. Idempotent: re-pulling the same movement
-- refreshes a standing draft (pending face becoming posted included) and
-- never touches a draft Judah already confirmed or rejected. The posted
-- face wins for good: a stale pending replay arriving after it cannot put
-- the provisional amount and date back.
create or replace function public.bank_draft_ingest(
  p_set uuid, p_transaction_id text, p_pending_transaction_id text,
  p_happened_on date, p_amount numeric, p_name text, p_pending boolean
) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if auth.uid() is null or not public.is_book_member(p_set) then
    raise exception 'Only a member of this set of books can add feed drafts.';
  end if;
  insert into public.bank_draft_entries
    (owner_id, plaid_transaction_id, pending_transaction_id, happened_on, amount, name, pending)
  values (p_set, p_transaction_id, nullif(trim(coalesce(p_pending_transaction_id,'')),''),
          p_happened_on, p_amount, coalesce(p_name,''), coalesce(p_pending,false))
  on conflict (owner_id, movement_key) do update
    set plaid_transaction_id = excluded.plaid_transaction_id,
        pending_transaction_id = excluded.pending_transaction_id,
        happened_on = excluded.happened_on,
        amount = excluded.amount,
        name = excluded.name,
        pending = excluded.pending,
        updated_at = now()
    where public.bank_draft_entries.status = 'draft'
      and not (public.bank_draft_entries.pending = false and excluded.pending)
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.bank_draft_entries
    where owner_id = p_set
      and movement_key = coalesce(nullif(trim(coalesce(p_pending_transaction_id,'')),''), p_transaction_id);
  end if;
  return v_id;
end $$;

create or replace function public.bank_draft_decider(p_id uuid)
returns public.bank_draft_entries
language plpgsql security definer set search_path = public as $$
declare d public.bank_draft_entries; v_confirmer uuid;
begin
  select * into d from public.bank_draft_entries where id = p_id for update;
  if d.id is null then raise exception 'That draft does not exist.'; end if;
  select feed_confirmer_user_id into v_confirmer from public.book_sets where id = d.owner_id;
  if v_confirmer is null then
    raise exception 'No confirmer is named for this set yet, so no draft can be decided.';
  end if;
  if auth.uid() is distinct from v_confirmer then
    raise exception 'Only the named confirmer can decide feed drafts, one at a time.';
  end if;
  -- Membership again, at decision time. The guard trigger only checks when
  -- the confirmer column is assigned, and leaving a set or being removed
  -- from one deletes the book_members row without clearing that column, so
  -- without this a former member could still confirm drafts into expenses.
  if not public.is_book_member(d.owner_id) then
    raise exception 'The named confirmer is no longer a member of this set of books, so no draft can be decided.';
  end if;
  if d.status <> 'draft' then
    raise exception 'That draft was already %.', d.status;
  end if;
  return d;
end $$;

-- Confirm ONE draft. Money out writes one real expenses row. Money in
-- writes no books row and stays out of totals (sales are already booked;
-- see the header). Returns the expenses row id, or null for money in.
-- Pending never confirms, money in or out: its amount and date are
-- provisional, and ingest refuses to touch a decided draft, so the posted
-- face could never correct what the pending face booked. The draft simply
-- waits; the next pull brings the posted face onto the same movement and
-- Judah confirms the final values then.
create or replace function public.bank_draft_confirm(p_id uuid, p_category text default 'other')
returns uuid
language plpgsql security definer set search_path = public as $$
declare d public.bank_draft_entries; v_expense uuid;
begin
  d := public.bank_draft_decider(p_id);
  if d.pending then
    raise exception 'That one is still pending at the bank. It can be confirmed once it posts, with its final amount and date.';
  end if;
  if d.amount > 0 then
    if coalesce(p_category,'other') not in ('supplies','postage','advertising','other') then
      raise exception 'Pick supplies, postage, advertising, or other.';
    end if;
    insert into public.expenses (owner_id, amount, spent_on, category, note)
    values (d.owner_id, d.amount, d.happened_on, coalesce(p_category,'other'),
            'Bank feed, confirmed: ' || d.name)
    returning id into v_expense;
  end if;
  update public.bank_draft_entries
    set status = 'confirmed', decided_by = auth.uid(), decided_at = now(),
        category = case when d.amount > 0 then coalesce(p_category,'other') end,
        books_expense_id = v_expense, updated_at = now()
    where id = d.id;
  return v_expense;
end $$;

-- Reject stays open while pending, on purpose and unlike confirm: not TCG
-- is a decision about the movement itself, not about its provisional
-- dollars, and it is the only exit for a hold that never posts. The posted
-- face keys to the same movement, so it arrives already rejected and
-- ingest leaves it alone. The screen says exactly that where Judah taps.
create or replace function public.bank_draft_reject(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare d public.bank_draft_entries;
begin
  d := public.bank_draft_decider(p_id);
  update public.bank_draft_entries
    set status = 'rejected', decided_by = auth.uid(), decided_at = now(), updated_at = now()
    where id = d.id;
end $$;

revoke execute on function public.bank_draft_ingest(uuid,text,text,date,numeric,text,boolean) from public, anon;
revoke execute on function public.bank_draft_decider(uuid) from public, anon, authenticated;
revoke execute on function public.bank_draft_confirm(uuid,text) from public, anon;
revoke execute on function public.bank_draft_reject(uuid) from public, anon;
grant execute on function public.bank_draft_ingest(uuid,text,text,date,numeric,text,boolean) to authenticated;
grant execute on function public.bank_draft_confirm(uuid,text) to authenticated;
grant execute on function public.bank_draft_reject(uuid) to authenticated;
