-- Homebase instructions: standing rules the family writes in plain words ("don't pull in RSM homework").
-- The email reader and every Tell Homebase / Ask Homebase box read them and follow them over their defaults.
-- Shown and edited on the Instructions page; anyone with a login in the household can add or delete.
create table if not exists public.instructions (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  text         text not null check (length(trim(text)) between 1 and 500),
  created_by   uuid default auth.uid() references auth.users(id) on delete set null,
  created_at   timestamptz not null default now()
);
create index if not exists instructions_household_idx on public.instructions (household_id, created_at);
alter table public.instructions enable row level security;
drop policy if exists instructions_select on public.instructions;
create policy instructions_select on public.instructions for select using (public.is_member(household_id));
drop policy if exists instructions_insert on public.instructions;
create policy instructions_insert on public.instructions for insert with check (public.is_member(household_id) and created_by = auth.uid());
drop policy if exists instructions_update on public.instructions;
create policy instructions_update on public.instructions for update using (public.is_member(household_id)) with check (public.is_member(household_id));
drop policy if exists instructions_delete on public.instructions;
create policy instructions_delete on public.instructions for delete using (public.is_member(household_id));
grant select, insert, update, delete on public.instructions to authenticated;
grant select on public.instructions to service_role;

-- The first one: what Ida asked for on 2026-11-28.
insert into public.instructions (household_id, text, created_by)
select h.id,
  'Don''t pull in RSM homework emails (homework assigned, not started, not turned in, or reminders). Still pull in RSM schedule changes, closures, events and anything that needs a parent.',
  (select user_id from public.members m where m.household_id = h.id and m.role = 'owner' limit 1)
from public.households h
where not exists (select 1 from public.instructions i where i.household_id = h.id);
