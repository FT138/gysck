-- ============================================================
-- 爆款拆解 & 仿写台：权限隔离 + 私有拆解表
-- 在 Supabase SQL Editor 中整段运行一次
-- ============================================================

-- 1. 成员表新增「拆解台权限」开关，默认关闭
alter table public.profiles
  add column if not exists can_use_ai_lab boolean not null default false;

-- 2. 管理员默认开通
update public.profiles set can_use_ai_lab = true where role = 'admin';

-- 3. 权限判断函数（security definer，避免 RLS 递归）
create or replace function public.my_can_use_ai_lab()
returns boolean
language sql stable security definer set search_path = public
as $$ select coalesce((select can_use_ai_lab from public.profiles where id = auth.uid()), false) $$;

create or replace function public.has_ai_lab_access()
returns boolean
language sql stable security definer set search_path = public
as $$
  select coalesce(
    (select (role = 'admin' or can_use_ai_lab = true) from public.profiles where id = auth.uid()),
    false
  )
$$;

-- 4. 私有拆解表（materials.id 为 bigint）
create table if not exists public.ai_breakdowns (
  id uuid primary key default gen_random_uuid(),
  material_id bigint not null unique references public.materials(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('douyin','shipinhao')),
  topic_check jsonb not null default '{}'::jsonb,
  title_cover_analysis jsonb not null default '{}'::jsonb,
  hook_3s jsonb not null default '{}'::jsonb,
  script_structure jsonb not null default '{}'::jsonb,
  interaction_compliance jsonb not null default '{}'::jsonb,
  rewrite_plans jsonb not null default '[]'::jsonb,
  raw_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ai_breakdowns_created_by_idx on public.ai_breakdowns (created_by);

drop trigger if exists ai_breakdowns_touch on public.ai_breakdowns;
create trigger ai_breakdowns_touch
  before update on public.ai_breakdowns
  for each row execute function public.touch_updated_at();

-- 5. 授权（RLS 才是真正的权限边界）
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.ai_breakdowns to authenticated;

-- 6. RLS：仅管理员或已开通拆解台权限的成员可读写
alter table public.ai_breakdowns enable row level security;

drop policy if exists ai_breakdowns_select on public.ai_breakdowns;
create policy ai_breakdowns_select on public.ai_breakdowns
  for select to authenticated
  using (public.has_ai_lab_access());

drop policy if exists ai_breakdowns_insert on public.ai_breakdowns;
create policy ai_breakdowns_insert on public.ai_breakdowns
  for insert to authenticated
  with check (public.has_ai_lab_access() and created_by = auth.uid());

drop policy if exists ai_breakdowns_update on public.ai_breakdowns;
create policy ai_breakdowns_update on public.ai_breakdowns
  for update to authenticated
  using (public.has_ai_lab_access() and (created_by = auth.uid() or public.is_admin()))
  with check (public.has_ai_lab_access() and (created_by = auth.uid() or public.is_admin()));

drop policy if exists ai_breakdowns_delete on public.ai_breakdowns;
create policy ai_breakdowns_delete on public.ai_breakdowns
  for delete to authenticated
  using (public.has_ai_lab_access() and (created_by = auth.uid() or public.is_admin()));

-- 7. 防提权：本人自更新策略收紧（不能改 role 和 can_use_ai_lab）
drop policy if exists profiles_update_self on public.profiles;
create policy profiles_update_self on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (
    id = auth.uid()
    and role = public.my_role()
    and can_use_ai_lab = public.my_can_use_ai_lab()
  );

-- 8. 防提权触发器（双保险：非管理员禁止改动 role / can_use_ai_lab）
create or replace function public.guard_profile_privileges()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  -- 后台 SQL Editor / service_role 运维（session_user = postgres）放行，
  -- 前端 authenticated 会话只放行管理员
  if session_user <> 'postgres' and not public.is_admin() then
    if new.role is distinct from old.role
       or new.can_use_ai_lab is distinct from old.can_use_ai_lab then
      raise exception 'privilege escalation denied: role and can_use_ai_lab are admin-only';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_guard_privileges on public.profiles;
create trigger profiles_guard_privileges
  before update on public.profiles
  for each row execute function public.guard_profile_privileges();

-- 完成
