-- Homebase — household-wide calendar tags: a word in an event title ("GU13", "JSMS") means that event is for one person,
-- so it takes that person's color. Works on every calendar (synced and Homebase-made). Edited on Settings or by any Homebase box.
create table if not exists public.event_tags (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  keyword      text not null check (length(btrim(keyword)) between 2 and 60),
  person_id    uuid not null references public.people(id) on delete cascade,
  created_by   uuid default auth.uid(),
  created_at   timestamptz not null default now()
);
create unique index if not exists event_tags_kw on public.event_tags (household_id, lower(btrim(keyword)));
alter table public.event_tags enable row level security;
drop policy if exists event_tags_all on public.event_tags;
create policy event_tags_all on public.event_tags for all to authenticated
  using (public.is_member(household_id)) with check (public.is_member(household_id));
revoke all on public.event_tags from anon, authenticated;
grant select, insert, update, delete on public.event_tags to authenticated;
grant select, insert, update, delete on public.event_tags to service_role;

create or replace function public.tag_word_re(k text) returns text language sql immutable as $$
  select '\m' || regexp_replace(btrim(k), '([.^$*+?()\[\]{}|\\])', '\\\1', 'g') || '\M'
$$;

-- Initial ("O RSM", "P piano") first, then the calendar's keywords, then the household's tags; only tag when exactly one person matches.
create or replace function public.events_tag_initial()
returns trigger language plpgsql security definer set search_path = public as $$
declare ini text; pid uuid; n int;
begin
  if new.person_id is null and new.title ~ '^[A-Za-z][ :]' and new.title !~* '^[a-z]\s*(&|/|\+|and)\s*[a-z]\M' then
    ini := upper(left(new.title, 1));
    select count(*), min(id::text)::uuid into n, pid from public.people
      where household_id = new.household_id and kind = 'kid' and upper(left(name, 1)) = ini;
    if n = 1 then new.person_id := pid; end if;
  end if;
  if new.person_id is null then
    select count(distinct person_id), min(person_id::text)::uuid into n, pid from public.connection_tags
      where connection_id = new.connection_id and new.title ~* public.tag_word_re(keyword);
    if n = 1 then new.person_id := pid; end if;
  end if;
  if new.person_id is null then
    select count(distinct person_id), min(person_id::text)::uuid into n, pid from public.event_tags
      where household_id = new.household_id and new.title ~* public.tag_word_re(keyword);
    if n = 1 then new.person_id := pid; end if;
  end if;
  return new;
end $$;
revoke execute on function public.events_tag_initial() from public, anon, authenticated;

-- A new tag applies to the events already there that nobody is set on; removing a tag frees the synced events it set
-- (the next sync re-tags them from whatever rules are left). Homebase-made events keep whoever was set.
create or replace function public.event_tags_apply()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op in ('DELETE', 'UPDATE') then
    update public.events set person_id = null
      where household_id = old.household_id and person_id = old.person_id and uid not like 'hb-%'
        and title ~* public.tag_word_re(old.keyword);
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    update public.events set person_id = new.person_id
      where household_id = new.household_id and person_id is null and title ~* public.tag_word_re(new.keyword);
  end if;
  return null;
end $$;
revoke execute on function public.event_tags_apply() from public, anon, authenticated;
drop trigger if exists event_tags_apply on public.event_tags;
create trigger event_tags_apply after insert or update or delete on public.event_tags
  for each row execute function public.event_tags_apply();
