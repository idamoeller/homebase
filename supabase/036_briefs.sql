-- Homebase daily summary: a few sentences Claude writes for the top of Today, one per person.
-- The `brief` Edge Function (signed in as that person) saves it with a fingerprint of what it was written from,
-- and only asks Claude again when that changes (a new day, a new request, a moved event…).
create table if not exists public.briefs (
  user_id      uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  household_id uuid not null references public.households(id) on delete cascade,
  hash         text not null,
  text         text not null,
  made_at      timestamptz not null default now()
);
alter table public.briefs enable row level security;
drop policy if exists briefs_own on public.briefs;
create policy briefs_own on public.briefs for all
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.is_member(household_id));
grant select, insert, update, delete on public.briefs to authenticated;
