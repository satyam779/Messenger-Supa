create extension if not exists "pgcrypto";

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_]{3,20}$'),
  last_seen_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles (id) on delete cascade,
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  text text not null check (char_length(text) between 1 and 1000),
  created_at timestamptz not null default timezone('utc', now()),
  constraint messages_no_self check (sender_id <> recipient_id)
);

create index if not exists idx_messages_sender_recipient_created
  on public.messages (sender_id, recipient_id, created_at desc);

create index if not exists idx_messages_recipient_sender_created
  on public.messages (recipient_id, sender_id, created_at desc);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  incoming_username text;
begin
  incoming_username := lower(coalesce(new.raw_user_meta_data ->> 'username', ''));
  incoming_username := regexp_replace(incoming_username, '[^a-z0-9_]', '', 'g');
  incoming_username := substring(incoming_username from 1 for 20);

  if incoming_username !~ '^[a-z0-9_]{3,20}$' then
    incoming_username := 'user_' || substring(replace(new.id::text, '-', '') from 1 for 8);
  end if;

  insert into public.profiles (id, username, last_seen_at)
  values (new.id, incoming_username, timezone('utc', now()))
  on conflict (id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;

create trigger on_auth_user_created
after insert on auth.users
for each row
execute procedure public.handle_new_user();

alter table public.profiles enable row level security;
alter table public.messages enable row level security;

drop policy if exists "Profiles are viewable by authenticated users" on public.profiles;
create policy "Profiles are viewable by authenticated users"
on public.profiles
for select
to authenticated
using (true);

drop policy if exists "Users can insert their own profile" on public.profiles;
create policy "Users can insert their own profile"
on public.profiles
for insert
to authenticated
with check (auth.uid() = id);

drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
on public.profiles
for update
to authenticated
using (auth.uid() = id)
with check (auth.uid() = id);

drop policy if exists "Users can read their own conversations" on public.messages;
create policy "Users can read their own conversations"
on public.messages
for select
to authenticated
using (auth.uid() = sender_id or auth.uid() = recipient_id);

drop policy if exists "Users can send messages as themselves" on public.messages;
create policy "Users can send messages as themselves"
on public.messages
for insert
to authenticated
with check (auth.uid() = sender_id);

alter table public.profiles replica identity full;
alter table public.messages replica identity full;

do $$
begin
  execute 'alter publication supabase_realtime add table public.profiles';
exception
  when duplicate_object then null;
end;
$$;

do $$
begin
  execute 'alter publication supabase_realtime add table public.messages';
exception
  when duplicate_object then null;
end;
$$;

grant usage on schema public to anon, authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select, insert on public.messages to authenticated;
