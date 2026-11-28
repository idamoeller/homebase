-- Move a whole weekly series (same calendar, title, weekday and start time) from one event onward:
-- each later occurrence keeps its own day and gets the new start/end (and place, if given).
create or replace function public.move_series(p_event uuid, p_start time, p_end time, p_location text)
returns integer language plpgsql security definer set search_path = public as $$
declare e public.events; x public.events; n integer := 0; s timestamptz; f timestamptz;
begin
  select * into e from public.events where id = p_event;
  if e.id is null or not public.is_member(e.household_id) or not (e.visibility = 'family' or e.created_by = auth.uid()) then
    raise exception 'event not found';
  end if;
  if e.all_day or e.starts_at is null or p_start is null then raise exception 'only timed events can move as a series'; end if;
  for x in
    select * from public.events
    where connection_id = e.connection_id and title = e.title and not all_day and start_date >= e.start_date
      and extract(dow from starts_at at time zone 'America/New_York') = extract(dow from e.starts_at at time zone 'America/New_York')
      and (starts_at at time zone 'America/New_York')::time = (e.starts_at at time zone 'America/New_York')::time
      and (visibility = 'family' or created_by = auth.uid())
    order by start_date
  loop
    if x.uid like 'hb-%' then
      s := (x.start_date + p_start) at time zone 'America/New_York';
      f := case when p_end is not null and p_end > p_start then (x.start_date + p_end) at time zone 'America/New_York'
                else s + coalesce(x.ends_at - x.starts_at, interval '1 hour') end;
      update public.events set starts_at = s, ends_at = f, location = coalesce(nullif(trim(p_location), ''), location) where id = x.id;
    else
      perform public.move_event(x.id, x.start_date, p_start, p_end, coalesce(nullif(trim(p_location), ''), x.location));
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function public.move_series(uuid, time, time, text) from public, anon;
grant execute on function public.move_series(uuid, time, time, text) to authenticated;
