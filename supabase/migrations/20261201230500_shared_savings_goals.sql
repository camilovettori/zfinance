create table homecoin.savings_goals (
  id uuid primary key,
  household_id uuid not null references homecoin.households(id),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'
    and payload->>'id' = id::text and payload->>'householdId' = household_id::text),
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  created_by uuid not null references auth.users(id), updated_by uuid not null references auth.users(id),
  version integer not null default 1 check (version > 0), deleted_at timestamptz,
  client_updated_at timestamptz not null, device_id uuid
);
create index savings_goals_household_updated_idx on homecoin.savings_goals(household_id, updated_at);
create trigger set_savings_goals_insert before insert on homecoin.savings_goals
  for each row execute function homecoin.set_sync_insert_metadata();
create trigger touch_savings_goals_update before update on homecoin.savings_goals
  for each row execute function homecoin.touch_sync_row();
alter table homecoin.savings_goals enable row level security;
revoke all on homecoin.savings_goals from public, anon, authenticated;
grant select, insert, update on homecoin.savings_goals to authenticated;
create policy goals_read on homecoin.savings_goals for select to authenticated
  using (homecoin.is_household_member(household_id));
create policy goals_insert on homecoin.savings_goals for insert to authenticated
  with check (homecoin.is_household_member(household_id) and created_by = auth.uid() and updated_by = auth.uid());
create policy goals_update on homecoin.savings_goals for update to authenticated
  using (homecoin.is_household_member(household_id))
  with check (homecoin.is_household_member(household_id) and updated_by = auth.uid());
alter publication supabase_realtime add table homecoin.savings_goals;
