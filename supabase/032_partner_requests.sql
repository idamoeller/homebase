-- Full-access partners (Chris) can see and sort the Requests inbox,
-- including requests read from Ida's email (which are saved as personal).
-- Once sorted, an item is either family (everyone sees it) or Ida's own again.

create or replace function public.is_partner(hid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    join public.people p on p.user_id = m.user_id and p.household_id = m.household_id
    where m.household_id = hid and m.user_id = auth.uid()
      and (m.role = 'owner' or (p.kind = 'partner' and p.access = 'full'))
  )
$$;
revoke execute on function public.is_partner(uuid) from public, anon;
grant execute on function public.is_partner(uuid) to authenticated;

drop policy if exists items_select on public.items;
create policy items_select on public.items for select using (
  is_member(household_id) and (
    visibility = 'family' or created_by = auth.uid()
    or (inbox and is_partner(household_id))
  )
);

drop policy if exists items_update on public.items;
create policy items_update on public.items for update using (
  is_member(household_id) and (
    visibility = 'family' or created_by = auth.uid()
    or (inbox and is_partner(household_id))
  )
) with check (
  is_member(household_id) and (
    visibility = 'family' or created_by = auth.uid()
    or (inbox and is_partner(household_id))
  )
);
