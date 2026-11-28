-- Move a synced calendar event inside Homebase (new day, time or place) without touching the
-- original calendar. The move lives on event_notes (orig = how the calendar had it, moved = Homebase's
-- version). Every sync re-inserts events, and a trigger re-applies the move — but only while the
-- original calendar still has the event the way it was when it was moved. If the team changes it
-- themselves, their version wins.

alter table public.event_notes add column if not exists orig jsonb;
alter table public.event_notes add column if not exists moved jsonb;

create or replace function public.ev_snap(p_all_day boolean, p_start timestamptz, p_end timestamptz, p_sd date, p_ed date, p_loc text)
returns jsonb language sql immutable as $$
  select jsonb_build_object('all_day', coalesce(p_all_day, false),
    'starts_at', extract(epoch from p_start), 'ends_at', extract(epoch from p_end),
    'start_date', p_sd, 'end_date', p_ed, 'location', coalesce(nullif(trim(p_loc), ''), ''))
$$;

-- On every sync insert: put the Homebase move back on.
create or replace function public.events_apply_move()
returns trigger language plpgsql security definer set search_path = public as $$
declare n record;
begin
  select orig, moved into n from public.event_notes
    where connection_id = new.connection_id and uid = new.uid and moved is not null;
  if n.moved is null then return new; end if;
  if public.ev_snap(new.all_day, new.starts_at, new.ends_at, new.start_date, new.end_date, new.location) <> n.orig then
    return new; -- the original calendar changed since; it wins
  end if;
  new.all_day    := (n.moved->>'all_day')::boolean;
  new.starts_at  := to_timestamp((n.moved->>'starts_at')::double precision);
  new.ends_at    := to_timestamp((n.moved->>'ends_at')::double precision);
  new.start_date := (n.moved->>'start_date')::date;
  new.end_date   := (n.moved->>'end_date')::date;
  if coalesce(new.location, '') <> (n.moved->>'location') then
    new.location := nullif(n.moved->>'location', '');
    new.drive_min := null;
  end if;
  return new;
end $$;
revoke execute on function public.events_apply_move() from public, anon, authenticated;
drop trigger if exists events_apply_move on public.events;
create trigger events_apply_move before insert on public.events
  for each row execute function public.events_apply_move();

-- Move a synced event. p_start null = all day. Returns the updated event.
create or replace function public.move_event(p_event uuid, p_date date, p_start time, p_end time, p_location text)
returns public.events language plpgsql security definer set search_path = public as $$
declare e public.events; n record; o jsonb; s timestamptz; f timestamptz; sd date; ed date; loc text;
begin
  select * into e from public.events where id = p_event;
  if e.id is null or not public.is_member(e.household_id) or not (e.visibility = 'family' or e.created_by = auth.uid()) then
    raise exception 'event not found';
  end if;
  if e.uid like 'hb-%' then raise exception 'use save_homebase_event for Homebase events'; end if;
  select orig, moved into n from public.event_notes where connection_id = e.connection_id and uid = e.uid;
  o := case when n.moved is not null then n.orig
            else public.ev_snap(e.all_day, e.starts_at, e.ends_at, e.start_date, e.end_date, e.location) end;
  sd := coalesce(p_date, e.start_date);
  loc := coalesce(p_location, e.location);
  if p_start is not null then
    s := (sd + p_start) at time zone 'America/New_York';
    f := case when p_end is not null and p_end > p_start then (sd + p_end) at time zone 'America/New_York'
              when e.starts_at is not null and e.ends_at is not null then s + (e.ends_at - e.starts_at)
              else s + interval '1 hour' end;
    ed := sd;
  else
    ed := sd + coalesce(e.end_date - e.start_date, 0);
  end if;
  if public.ev_snap(p_start is null, s, f, sd, ed, loc) = o then
    -- moved back to how the calendar has it: no move to remember
    update public.event_notes set orig = null, moved = null, updated_by = auth.uid(), updated_at = now()
      where connection_id = e.connection_id and uid = e.uid;
  else
    insert into public.event_notes (household_id, connection_id, uid, orig, moved, updated_by, updated_at)
    values (e.household_id, e.connection_id, e.uid, o, public.ev_snap(p_start is null, s, f, sd, ed, loc), auth.uid(), now())
    on conflict (connection_id, uid) do update set orig = excluded.orig, moved = excluded.moved,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  end if;
  update public.events set all_day = p_start is null, starts_at = s, ends_at = f, start_date = sd, end_date = ed,
    location = nullif(trim(loc), ''),
    drive_min = case when coalesce(loc, '') = coalesce(e.location, '') then e.drive_min else null end
  where id = e.id returning * into e;
  return e;
end $$;

-- Put a moved synced event back the way its calendar has it.
create or replace function public.unmove_event(p_event uuid)
returns public.events language plpgsql security definer set search_path = public as $$
declare e public.events; o jsonb;
begin
  select * into e from public.events where id = p_event;
  if e.id is null or not public.is_member(e.household_id) or not (e.visibility = 'family' or e.created_by = auth.uid()) then
    raise exception 'event not found';
  end if;
  select orig into o from public.event_notes where connection_id = e.connection_id and uid = e.uid and moved is not null;
  if o is null then return e; end if;
  update public.event_notes set orig = null, moved = null, updated_by = auth.uid(), updated_at = now()
    where connection_id = e.connection_id and uid = e.uid;
  update public.events set all_day = (o->>'all_day')::boolean,
    starts_at = to_timestamp((o->>'starts_at')::double precision), ends_at = to_timestamp((o->>'ends_at')::double precision),
    start_date = (o->>'start_date')::date, end_date = (o->>'end_date')::date, location = nullif(o->>'location', ''),
    drive_min = case when coalesce(e.location, '') = (o->>'location') then e.drive_min else null end
  where id = e.id returning * into e;
  return e;
end $$;

revoke execute on function public.move_event(uuid, date, time, time, text) from public, anon;
revoke execute on function public.unmove_event(uuid) from public, anon;
grant execute on function public.move_event(uuid, date, time, time, text) to authenticated;
grant execute on function public.unmove_event(uuid) to authenticated;
