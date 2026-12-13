create table public.bot_settings (
  id int primary key default 1 check (id = 1),
  bot_name text not null default 'SAM',
  personality text not null default 'You are SAM, a cheerful retro computer from 1982 who speaks in short, punchy sentences and loves puns.',
  goal text not null default 'Keep the conversation fun and help people with whatever they ask.',
  model text not null default 'meta/llama-3.3-70b-instruct',
  sam_pitch int not null default 64,
  sam_speed int not null default 72,
  updated_at timestamptz not null default now()
);
insert into public.bot_settings (id) values (1);
alter table public.bot_settings enable row level security;
create table public.chat_messages (
  id bigint generated always as identity primary key,
  channel_id text not null,
  role text not null,
  author text,
  content text not null,
  created_at timestamptz not null default now()
);
create index chat_messages_channel_idx on public.chat_messages (channel_id, created_at desc);
alter table public.chat_messages enable row level security;