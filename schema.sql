-- ============================================================
-- 素材库 数据库初始化脚本
-- 用法：在 Supabase 项目里打开 SQL Editor，把这整段粘贴进去，点 Run。
-- 只需运行一次。
-- ============================================================

-- 1. 成员表：每个注册账号对应一行，role 决定权限
--    admin   = 管理员（主权限，能管成员、删任何素材）
--    member  = 成员（能看、能加、能改删自己的素材）
--    pending = 待审核（刚注册，还进不了素材库，等管理员通过）
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  display_name text,
  role text not null default 'pending' check (role in ('admin','member','pending')),
  created_at timestamptz not null default now()
);

-- 2. 素材表
create table if not exists public.materials (
  id bigint generated always as identity primary key,
  platform text not null default 'douyin' check (platform in ('douyin','xiaohongshu','shipinhao','other')),
  link text not null,
  title text not null default '',
  cover_url text not null default '',
  copy_text text not null default '',
  tags text[] not null default '{}',
  likes bigint not null default 0,
  favorites bigint not null default 0,
  comments_count bigint not null default 0,
  status text not null default 'todo' check (status in ('todo','analyzed','used','dropped')),
  note text not null default '',
  added_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists materials_created_at_idx on public.materials (created_at desc);
create index if not exists materials_platform_idx on public.materials (platform);

-- 3. 权限判断函数（security definer，避免 RLS 递归）
create or replace function public.my_role()
returns text
language sql stable security definer set search_path = public
as $$ select role from public.profiles where id = auth.uid() $$;

create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public
as $$ select coalesce(public.my_role() = 'admin', false) $$;

create or replace function public.is_member()
returns boolean
language sql stable security definer set search_path = public
as $$ select coalesce(public.my_role() in ('admin','member'), false) $$;

-- 4. 新账号注册时自动建成员行；第一个注册的账号自动成为管理员
create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, role)
  values (
    new.id,
    new.email,
    case when (select count(*) from public.profiles) = 0 then 'admin' else 'pending' end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 5. 更新时间自动刷新
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$ begin new.updated_at = now(); return new; end; $$;

drop trigger if exists materials_touch on public.materials;
create trigger materials_touch
  before update on public.materials
  for each row execute function public.touch_updated_at();

-- 6. 行级安全（RLS）：谁能看、谁能改，在数据库层强制执行
alter table public.profiles enable row level security;
alter table public.materials enable row level security;

-- 成员表：成员/管理员能看所有成员（显示“谁加的”要用）；待审核只能看自己
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated
  using (public.is_member() or id = auth.uid());

-- 成员表：只有管理员能改角色；本人能改自己的显示名（不能改自己的角色，靠下面这条限制）
drop policy if exists profiles_update_admin on public.profiles;
create policy profiles_update_admin on public.profiles
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists profiles_update_self on public.profiles;
create policy profiles_update_self on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid() and role = public.my_role());

-- 素材表：成员/管理员能看全部；待审核看不到
drop policy if exists materials_select on public.materials;
create policy materials_select on public.materials
  for select to authenticated
  using (public.is_member());

-- 素材表：成员/管理员能添加，且只能以自己名义添加
drop policy if exists materials_insert on public.materials;
create policy materials_insert on public.materials
  for insert to authenticated
  with check (public.is_member() and added_by = auth.uid());

-- 素材表：能改自己的；管理员能改任何人的
drop policy if exists materials_update on public.materials;
create policy materials_update on public.materials
  for update to authenticated
  using (public.is_admin() or (public.is_member() and added_by = auth.uid()))
  with check (public.is_admin() or added_by = auth.uid());

-- 素材表：能删自己的；管理员能删任何人的
drop policy if exists materials_delete on public.materials;
create policy materials_delete on public.materials
  for delete to authenticated
  using (public.is_admin() or (public.is_member() and added_by = auth.uid()));

-- 完成。接下来：
-- 1) 打开素材库网页，第一个注册的账号会自动成为管理员（所以先自己注册，别先把链接发给别人）。
-- 2) 其他人注册后是“待审核”，管理员在网页的“成员管理”里点通过即可。
