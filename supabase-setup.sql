create table if not exists public.practice_state (
  user_id uuid not null references auth.users(id) on delete cascade,
  site text not null,
  s jsonb not null default '{}'::jsonb,
  ns jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, site)
);
alter table public.practice_state enable row level security;
drop policy if exists "own practice rows" on public.practice_state;
create policy "own practice rows" on public.practice_state
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
