-- ============================================================================
-- GYMK Coach — coach-issued trainee credentials + device binding (migration)
-- Run in Supabase Dashboard -> SQL Editor on the EXISTING gymk-coach project,
-- after schema.sql / custom_exercises.sql. Idempotent: safe to rerun.
-- Fresh installs do not need this file: schema.sql already contains it.
--
-- Model:
--   * The coach creates each trainee account (Edge Function
--     coach-trainee-admin, service role). Trainees never self-register:
--     client-side profile insert is coach-only from now on.
--   * Trainee login identity is a username; the internal auth email is
--     username@trainee.gymkcoach.local (never shown, never emailed).
--   * A temporary password must be changed on first login
--     (must_change_password). Until then, and until the current device is
--     approved, trainee data policies below return nothing.
--   * First device (after password change) is auto-approved and claims the
--     account (claimed_at). Exactly one approved device at a time; any other
--     device stays 'pending' until the coach approves it in the Edge
--     Function. 'rejected'/'revoked' devices stay blocked and do NOT
--     re-pend automatically; only a coach approve action unblocks them.
--   * The frontend must send the device id on EVERY Supabase request as the
--     x-device-id header (createClient global headers), including storage
--     signed-URL creation. Device ids are random UUIDs kept in localStorage.
--   * Existing trainee profiles keep working: username stays null,
--     must_change_password=false, claimed_at=null, so their first device
--     after this migration auto-approves and claims the account.
-- ============================================================================

create extension if not exists pgcrypto with schema extensions;

-- Prerequisites from schema.sql. Fail loudly instead of half-activating.
do $$
begin
  if to_regclass('public.profiles') is null
     or to_regclass('public.coach_clients') is null
     or to_regclass('public.programmes') is null
     or to_regprocedure('public.my_role()') is null
     or to_regprocedure('public.is_my_trainee(uuid)') is null
     or to_regprocedure('public.is_my_coach(uuid)') is null then
    raise exception 'Run supabase/schema.sql before coach_issued_trainees.sql';
  end if;
end $$;

grant usage on schema public to authenticated;

-- ---------- profiles: credential / access columns ---------------------------
alter table public.profiles add column if not exists username text;
alter table public.profiles add column if not exists must_change_password boolean not null default false;
alter table public.profiles add column if not exists access_disabled boolean not null default false;
alter table public.profiles add column if not exists last_login_at timestamptz;
alter table public.profiles add column if not exists claimed_at timestamptz;

-- Username: normalized lowercase by the Edge Function; 3-32 chars of
-- a-z 0-9 . _ - and must start/end with a letter or digit. Trainees only.
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'profiles_username_format'
                   and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles add constraint profiles_username_format
      check (username is null
             or username ~ '^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$');
  end if;
  if not exists (select 1 from pg_constraint
                 where conname = 'profiles_username_trainee_only'
                   and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles add constraint profiles_username_trainee_only
      check (role = 'trainee' or username is null);
  end if;
end $$;

create unique index if not exists profiles_username_lower_unique_idx
  on public.profiles (lower(username)) where username is not null;

-- ---------- account_devices ---------------------------------------------------
create table if not exists public.account_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  device_id text not null
    check (device_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  label text check (label is null or char_length(label) <= 120),
  user_agent text check (user_agent is null or char_length(user_agent) <= 512),
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','revoked')),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  approved_at timestamptz,
  approved_by uuid references public.profiles(id) on delete set null,
  unique (user_id, device_id)
);

-- Exactly one approved device per trainee, enforced even under races.
create unique index if not exists account_devices_one_approved_idx
  on public.account_devices (user_id) where status = 'approved';
create index if not exists idx_account_devices_user_status
  on public.account_devices (user_id, status, last_seen_at desc);

-- ---------- helpers -----------------------------------------------------------
-- Device id from the x-device-id request header (PostgREST exposes headers
-- as JSON in request.headers, names lowercased). Null when absent/invalid,
-- which makes every device gate below fail closed.
create or replace function public.current_device_id()
returns text language plpgsql stable security definer set search_path = public as $$
declare
  v text;
begin
  begin
    v := nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-device-id';
  exception when others then
    return null;
  end;
  v := nullif(lower(trim(coalesce(v, ''))), '');
  if v is null
     or v !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  return v;
end $$;

-- True only for a trainee who is enabled, has changed the temporary
-- password, and whose current x-device-id is the approved device.
create or replace function public.current_trainee_device_approved()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.profiles p
    join public.account_devices d
      on d.user_id = p.id
     and d.device_id = public.current_device_id()
     and d.status = 'approved'
    where p.id = auth.uid()
      and p.role = 'trainee'
      and not p.access_disabled
      and not p.must_change_password
  )
$$;

-- Policy shorthand: the caller is this trainee on the approved device.
create or replace function public.trainee_access_ok(p_trainee uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_trainee is not null
     and p_trainee = auth.uid()
     and public.current_trainee_device_approved()
$$;

-- Wrapper used by custom_exercises.sql so rerunning that file can never
-- weaken the gate (its version delegates here once this migration exists).
create or replace function public.coach_access_gate_ok()
returns boolean language plpgsql stable security definer set search_path = public as $$
begin
  if to_regprocedure('public.current_coach_access_ok()') is null then
    return public.my_role() in ('coach','master')
       and not exists (select 1 from public.profiles
                        where id = auth.uid() and access_disabled);
  end if;
  return public.current_coach_access_ok();
end $$;

create or replace function public.trainee_device_gate_ok()
returns boolean language sql stable security definer set search_path = public as $$
  select public.current_trainee_device_approved()
$$;

revoke all on function public.current_device_id(),
                     public.current_trainee_device_approved(),
                     public.trainee_access_ok(uuid),
                     public.trainee_device_gate_ok(), public.coach_access_gate_ok()
  from public, anon;
grant execute on function public.current_device_id(),
                          public.current_trainee_device_approved(),
                          public.trainee_access_ok(uuid),
                          public.trainee_device_gate_ok(), public.coach_access_gate_ok()
  to authenticated;

-- Session revocation for the Edge Function (service_role ONLY).
-- supabase-js auth.admin.signOut(jwt, scope) needs the trainee's own JWT,
-- which the coach's request does not carry, so there is no supported
-- by-user-id admin sign-out. Deleting the GoTrue session rows is the
-- server-side equivalent: refresh tokens die immediately. An already
-- issued access JWT still expires on its own schedule (default <= 1h),
-- but the RLS gates in this file block trainee data immediately because
-- must_change_password / access_disabled are checked on every policy.
create or replace function public.admin_revoke_user_sessions(p_user_id uuid)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_count int := 0;
begin
  if p_user_id is null then return 0; end if;
  if to_regclass('auth.sessions') is not null then
    delete from auth.sessions where user_id = p_user_id;
    get diagnostics v_count = row_count;
  end if;
  if to_regclass('auth.refresh_tokens') is not null then
    delete from auth.refresh_tokens where user_id = p_user_id::text;
  end if;
  return v_count;
end $$;
revoke all on function public.admin_revoke_user_sessions(uuid)
  from public, anon, authenticated;
grant execute on function public.admin_revoke_user_sessions(uuid) to service_role;

-- ---------- trainee device / password RPCs ------------------------------------
-- register_current_device: called by the trainee after login AND after the
-- forced password change. Returns jsonb:
--   {status, device_id, device_row_id, claimed_at, last_login_at}
-- status is approved | pending | rejected | revoked. Rejected/revoked are
-- terminal from the trainee side: repeat calls keep returning that status
-- until the coach approves the device via the Edge Function.
create or replace function public.register_current_device(
  p_device_id text,
  p_label text default null,
  p_user_agent text default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles%rowtype;
  v_device public.account_devices%rowtype;
  v_device_id text := nullif(lower(trim(coalesce(p_device_id, ''))), '');
  v_label text := nullif(left(trim(coalesce(p_label, '')), 120), '');
  v_ua text := nullif(left(trim(coalesce(p_user_agent, '')), 512), '');
  v_has_approved boolean;
  v_ever_approved boolean;
  v_device_found boolean;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if v_device_id is null
     or v_device_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'DEVICE_ID_INVALID';
  end if;

  -- Lock the profile row so two simultaneous first logins cannot both claim.
  select * into v_profile from public.profiles where id = v_uid for update;
  if not found then raise exception 'PROFILE_NOT_FOUND'; end if;
  if v_profile.role <> 'trainee' then raise exception 'TRAINEE_ONLY'; end if;
  if v_profile.access_disabled then raise exception 'ACCESS_DISABLED'; end if;
  if v_profile.must_change_password then raise exception 'MUST_CHANGE_PASSWORD'; end if;

  select * into v_device from public.account_devices
   where user_id = v_uid and device_id = v_device_id for update;
  v_device_found := found;

  select exists (select 1 from public.account_devices
                  where user_id = v_uid and status = 'approved'),
         exists (select 1 from public.account_devices
                  where user_id = v_uid and approved_at is not null)
    into v_has_approved, v_ever_approved;

  if v_device_found and v_device.status in ('rejected', 'revoked') then
    -- Blocked device: record the attempt, never auto re-pend.
    update public.account_devices
       set last_seen_at = now(),
           label = coalesce(v_label, label),
           user_agent = coalesce(v_ua, user_agent)
     where id = v_device.id
     returning * into v_device;
    return jsonb_build_object(
      'status', v_device.status,
      'device_id', v_device.device_id,
      'device_row_id', v_device.id,
      'claimed_at', v_profile.claimed_at,
      'last_login_at', v_profile.last_login_at);
  end if;

  if not v_has_approved and not v_ever_approved and v_profile.claimed_at is null then
    -- First device ever: auto-approve and claim the account.
    if v_device.id is not null then
      update public.account_devices
         set status = 'approved', approved_at = now(), approved_by = null,
             last_seen_at = now(),
             label = coalesce(v_label, label),
             user_agent = coalesce(v_ua, user_agent)
       where id = v_device.id
       returning * into v_device;
    else
      insert into public.account_devices
        (user_id, device_id, label, user_agent, status, approved_at, approved_by)
      values (v_uid, v_device_id, v_label, v_ua, 'approved', now(), null)
      returning * into v_device;
    end if;
    update public.profiles
       set claimed_at = coalesce(claimed_at, now()), last_login_at = now()
     where id = v_uid
     returning * into v_profile;
  elsif v_device.id is not null and v_device.status = 'approved' then
    update public.account_devices
       set last_seen_at = now(),
           label = coalesce(v_label, label),
           user_agent = coalesce(v_ua, user_agent)
     where id = v_device.id
     returning * into v_device;
    update public.profiles
       set claimed_at = coalesce(claimed_at, now()), last_login_at = now()
     where id = v_uid
     returning * into v_profile;
  elsif v_device.id is not null then
    -- Already pending: refresh the attempt the coach will review.
    update public.account_devices
       set last_seen_at = now(),
           label = coalesce(v_label, label),
           user_agent = coalesce(v_ua, user_agent)
     where id = v_device.id
     returning * into v_device;
  else
    -- Another device is (or was) approved: this one waits for the coach.
    insert into public.account_devices
      (user_id, device_id, label, user_agent, status)
    values (v_uid, v_device_id, v_label, v_ua, 'pending')
    returning * into v_device;
  end if;

  return jsonb_build_object(
    'status', v_device.status,
    'device_id', v_device.device_id,
    'device_row_id', v_device.id,
    'claimed_at', v_profile.claimed_at,
    'last_login_at', v_profile.last_login_at);
end $$;

-- touch_last_login: approved device only; updates profile + device stamps.
create or replace function public.touch_last_login(p_device_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_device_id text := nullif(lower(trim(coalesce(p_device_id, ''))), '');
  v_header text := public.current_device_id();
  v_now timestamptz := now();
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if v_device_id is null
     or v_device_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'DEVICE_ID_INVALID';
  end if;
  if v_header is not null and v_header <> v_device_id then
    raise exception 'DEVICE_HEADER_MISMATCH';
  end if;
  if not exists (
    select 1 from public.profiles p
    join public.account_devices d
      on d.user_id = p.id and d.device_id = v_device_id and d.status = 'approved'
    where p.id = v_uid and p.role = 'trainee'
      and not p.access_disabled and not p.must_change_password
  ) then
    raise exception 'DEVICE_NOT_APPROVED';
  end if;
  update public.account_devices set last_seen_at = v_now
   where user_id = v_uid and device_id = v_device_id;
  update public.profiles set last_login_at = v_now where id = v_uid;
  return jsonb_build_object(
    'status', 'approved', 'device_id', v_device_id, 'last_login_at', v_now);
end $$;

-- complete_password_change: frontend sequence is
--   1. supabase.auth.updateUser({password: newPassword})  (must succeed)
--   2. supabase.rpc('complete_password_change')
--   3. supabase.rpc('register_current_device', {...})
-- Note: this RPC cannot itself prove step 1 happened. That is acceptable:
-- anyone able to call it already holds the temporary password and could
-- change it directly; the forced-change flag exists to protect the trainee
-- from the coach-known temporary password, and skipping it only harms the
-- account holder. Disabled accounts can never clear the flag.
create or replace function public.complete_password_change()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_profile public.profiles%rowtype;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select * into v_profile from public.profiles where id = auth.uid() for update;
  if not found then raise exception 'PROFILE_NOT_FOUND'; end if;
  if v_profile.role <> 'trainee' then raise exception 'TRAINEE_ONLY'; end if;
  if v_profile.access_disabled then raise exception 'ACCESS_DISABLED'; end if;
  update public.profiles set must_change_password = false
   where id = auth.uid()
   returning * into v_profile;
  return jsonb_build_object(
    'must_change_password', false, 'username', v_profile.username);
end $$;

revoke all on function public.register_current_device(text, text, text),
                     public.touch_last_login(text),
                     public.complete_password_change()
  from public, anon;
grant execute on function public.register_current_device(text, text, text),
                          public.touch_last_login(text),
                          public.complete_password_change()
  to authenticated;

-- ---------- grants + RLS --------------------------------------------------------
alter table public.account_devices enable row level security;

revoke all on public.profiles, public.coach_clients, public.invites,
              public.programmes, public.workout_logs, public.nutrition_plans,
              public.check_ins, public.coach_notes, public.account_devices
  from anon;

-- profiles: clients may insert ONLY a coach self-profile, and only the
-- non-security columns. Trainee profiles are created by the Edge Function
-- (service role). Security columns are never client-writable.
revoke insert, update on public.profiles from authenticated;
revoke insert (username, must_change_password, access_disabled,
               last_login_at, claimed_at, created_at, updated_at)
  on public.profiles from authenticated;
revoke update (id, role, username, must_change_password, access_disabled,
               last_login_at, claimed_at, created_at)
  on public.profiles from authenticated;
grant select on public.profiles to authenticated;
grant insert (id, role, display_name, whatsapp_e164) on public.profiles to authenticated;
grant update (display_name, whatsapp_e164, updated_at) on public.profiles to authenticated;
grant select, insert, update, delete
  on public.profiles, public.coach_clients, public.account_devices
  to service_role;

-- Own profile stays readable before password change / device approval so
-- the frontend can show the forced screens. Coach reads linked trainees as
-- before. A trainee reads the coach profile only on the approved device.
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (
    id = auth.uid()
    or (public.coach_access_gate_ok() and public.is_my_trainee(id))
    or (public.is_my_coach(id) and public.current_trainee_device_approved())
  );
drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles for insert to authenticated
  with check (id = auth.uid() and role = 'coach');
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- account_devices: read-only for clients. Trainee sees own devices; coach
-- sees devices of linked trainees. All writes go through the RPCs above or
-- the Edge Function (service role). No insert/update/delete grant or policy.
revoke all on public.account_devices from authenticated;
grant select on public.account_devices to authenticated;
drop policy if exists account_devices_select on public.account_devices;
create policy account_devices_select on public.account_devices
  for select to authenticated
  using (user_id = auth.uid() or (public.coach_access_gate_ok() and public.is_my_trainee(user_id)));

-- coach_clients: own link stays readable so a pending/disabled trainee can
-- see the waiting screen. Programme/data access below is device-gated.
grant select on public.coach_clients to authenticated;
drop policy if exists coach_clients_select on public.coach_clients;
create policy coach_clients_select on public.coach_clients for select to authenticated
  using (trainee_id = auth.uid() or (coach_id = auth.uid() and public.coach_access_gate_ok()));

-- programmes: coach unchanged; trainee side requires the approved device.
drop policy if exists programmes_select on public.programmes;
create policy programmes_select on public.programmes for select to authenticated
  using ((coach_id = auth.uid() and public.coach_access_gate_ok()) or public.trainee_access_ok(trainee_id));

-- workout_logs: coach read unchanged; trainee read/write device-gated.
drop policy if exists workout_logs_select on public.workout_logs;
create policy workout_logs_select on public.workout_logs for select to authenticated
  using ((coach_id = auth.uid() and public.coach_access_gate_ok()) or public.trainee_access_ok(trainee_id));
drop policy if exists workout_logs_insert on public.workout_logs;
create policy workout_logs_insert on public.workout_logs for insert to authenticated
  with check (
    public.trainee_access_ok(trainee_id)
    and public.is_my_coach(coach_id)
    and exists (select 1 from public.programmes p
                where p.id = programme_id and p.trainee_id = auth.uid()
                  and p.coach_id = workout_logs.coach_id and p.status = 'published')
  );
drop policy if exists workout_logs_update on public.workout_logs;
create policy workout_logs_update on public.workout_logs for update to authenticated
  using (public.trainee_access_ok(trainee_id))
  with check (public.trainee_access_ok(trainee_id));
drop policy if exists workout_logs_delete on public.workout_logs;
create policy workout_logs_delete on public.workout_logs for delete to authenticated
  using (public.trainee_access_ok(trainee_id));

-- nutrition_plans: coach unchanged; trainee read device-gated.
drop policy if exists nutrition_select on public.nutrition_plans;
create policy nutrition_select on public.nutrition_plans for select to authenticated
  using ((coach_id = auth.uid() and public.coach_access_gate_ok()) or public.trainee_access_ok(trainee_id));

-- check_ins: coach read unchanged; trainee read/write device-gated.
drop policy if exists check_ins_select on public.check_ins;
create policy check_ins_select on public.check_ins for select to authenticated
  using ((coach_id = auth.uid() and public.coach_access_gate_ok()) or public.trainee_access_ok(trainee_id));
drop policy if exists check_ins_insert on public.check_ins;
create policy check_ins_insert on public.check_ins for insert to authenticated
  with check (public.trainee_access_ok(trainee_id) and public.is_my_coach(coach_id));
drop policy if exists check_ins_update on public.check_ins;
create policy check_ins_update on public.check_ins for update to authenticated
  using (public.trainee_access_ok(trainee_id))
  with check (public.trainee_access_ok(trainee_id));

-- coach_notes were already coach-only; restated so a trainee can never read
-- them, approved device or not.
drop policy if exists coach_notes_select on public.coach_notes;
create policy coach_notes_select on public.coach_notes for select to authenticated
  using (coach_id = auth.uid() and public.coach_access_gate_ok());

-- ---------- legacy invites ------------------------------------------------------
-- create_invite stays for compatibility (frontend no longer uses it as the
-- primary path); a disabled coach cannot mint invites.
create or replace function public.create_invite(
  p_trainee_name text,
  p_trainee_whatsapp text default null,
  p_expires_days int default 7
)
returns table (invite_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_token text;
  v_id uuid;
  v_expires timestamptz;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not public.coach_access_gate_ok() then raise exception 'COACH_NOT_APPROVED_OR_DEVICE'; end if;
  if exists (select 1 from public.profiles
              where id = auth.uid() and access_disabled) then
    raise exception 'ACCESS_DISABLED';
  end if;
  if p_trainee_name is null or char_length(trim(p_trainee_name)) < 2 then
    raise exception 'TRAINEE_NAME_REQUIRED';
  end if;
  if p_trainee_whatsapp is not null and p_trainee_whatsapp !~ '^\+[1-9][0-9]{7,14}$' then
    raise exception 'WHATSAPP_INVALID';
  end if;
  v_token := 'gymk_' || encode(extensions.gen_random_bytes(16), 'hex');
  v_expires := now() + make_interval(days => least(greatest(coalesce(p_expires_days, 7), 1), 30));
  insert into public.invites (coach_id, trainee_name, trainee_whatsapp_e164, token_hash, expires_at)
  values (auth.uid(), trim(p_trainee_name), p_trainee_whatsapp,
          encode(extensions.digest(v_token, 'sha256'), 'hex'), v_expires)
  returning id into v_id;
  return query select v_id, v_token, v_expires;
end $$;

-- redeem_invite is DISABLED: trainees are coach-issued now. Keeping the
-- function (same signature) so old frontend builds fail with a clear code
-- instead of a missing-function error, and so no arbitrary self-signup can
-- create a trainee profile or link.
create or replace function public.redeem_invite(p_token text)
returns table (coach_id uuid, coach_name text, coach_whatsapp text, trainee_name text)
language plpgsql security definer set search_path = public, extensions as $$
begin
  raise exception 'LEGACY_INVITE_DISABLED';
end $$;

revoke all on function public.create_invite(text, text, int) from public, anon;
revoke all on function public.redeem_invite(text) from public, anon;
grant execute on function public.create_invite(text, text, int) to authenticated;
grant execute on function public.redeem_invite(text) to authenticated;

-- ---------- custom exercises / storage (only if that section exists) ----------
-- Gate the trainee side of custom exercises, shares and the private
-- exercise-videos bucket. Coach access is unchanged. Rerunning
-- custom_exercises.sql afterwards keeps the gate via trainee_device_gate_ok.
do $migration$
begin
  if to_regclass('public.custom_exercises') is not null
     and to_regclass('public.custom_exercise_shares') is not null then

    execute $fn$
      create or replace function public.can_read_custom_exercise(p_exercise uuid)
      returns boolean language sql stable security definer set search_path = public as $body$
        select exists (
          select 1 from public.custom_exercises ce
          where ce.id = p_exercise
            and (
              (ce.coach_id = auth.uid() and public.coach_access_gate_ok())
              or (
                public.current_trainee_device_approved()
                and (
                  exists (
                    select 1 from public.custom_exercise_shares sh
                    where sh.exercise_id = ce.id
                      and sh.coach_id = ce.coach_id
                      and sh.trainee_id = auth.uid()
                  )
                  or exists (
                    select 1 from public.programmes p
                    where p.trainee_id = auth.uid()
                      and p.coach_id = ce.coach_id
                      and p.status = 'published'
                      and p.programme::text like '%' || ce.id::text || '%'
                  )
                )
              )
            )
        )
      $body$
    $fn$;

    execute $fn$
      create or replace function public.can_read_custom_exercise_object(p_name text)
      returns boolean language sql stable security definer set search_path = public as $body$
        select exists (
          select 1 from public.custom_exercises ce
          where (ce.video_path = p_name or ce.thumbnail_path = p_name)
            and public.can_read_custom_exercise(ce.id)
        )
      $body$
    $fn$;

    execute 'revoke all on function public.can_read_custom_exercise(uuid), '
          || 'public.can_read_custom_exercise_object(text) from public, anon';
    execute 'grant execute on function public.can_read_custom_exercise(uuid), '
          || 'public.can_read_custom_exercise_object(text) to authenticated';

    execute $pol$
      -- IMPORTANT (INSERT .. RETURNING): evaluate the SELECT policy directly on
      -- this row's columns. Do NOT call can_read_custom_exercise(id) here: that
      -- helper re-queries custom_exercises, and under the inserting statement's
      -- snapshot it cannot see the just-inserted row, so PostgREST
      -- insert().select() failed with 42501 RLS even for the owner coach.
      -- can_read_custom_exercise stays only for storage-object checks after commit.
      drop policy if exists custom_exercises_select on public.custom_exercises;
      create policy custom_exercises_select on public.custom_exercises
        for select to authenticated
        using (
          (coach_id = auth.uid() and public.coach_access_gate_ok())
          or (
            public.current_trainee_device_approved()
            and (
              exists (
                select 1 from public.custom_exercise_shares sh
                where sh.exercise_id = custom_exercises.id
                  and sh.coach_id = custom_exercises.coach_id
                  and sh.trainee_id = auth.uid()
              )
              or exists (
                select 1 from public.programmes p
                where p.trainee_id = auth.uid()
                  and p.coach_id = custom_exercises.coach_id
                  and p.status = 'published'
                  and p.programme::text like '%' || custom_exercises.id::text || '%'
              )
            )
          )
        );
    $pol$;

    execute 'drop policy if exists custom_shares_select on public.custom_exercise_shares';
    execute $pol$
      create policy custom_shares_select on public.custom_exercise_shares
        for select to authenticated
        using ((coach_id = auth.uid() and public.coach_access_gate_ok()) or public.trainee_access_ok(trainee_id))
    $pol$;

    -- Storage read delegates to can_read_custom_exercise_object (gated
    -- above); restate the policy so its text is the known-good version.
    if to_regclass('storage.objects') is not null then
      execute 'drop policy if exists exercise_videos_read on storage.objects';
      execute $pol$
        create policy exercise_videos_read on storage.objects
          for select to authenticated
          using (
            bucket_id = 'exercise-videos'
            and (
              (storage.foldername(name))[1] = auth.uid()::text
              or public.can_read_custom_exercise_object(name)
            )
          )
      $pol$;
    end if;
  end if;
end
$migration$;

notify pgrst, 'reload schema';

-- ============================================================================
-- Verification (single result set; every row should read PASS).
-- ============================================================================
select check_name, result, details from (
  select 'profiles credential columns' as check_name,
         case when count(*) = 5 then 'PASS' else 'FAIL' end as result,
         coalesce(string_agg(column_name, ', ' order by column_name), 'missing') as details
  from information_schema.columns
  where table_schema = 'public' and table_name = 'profiles'
    and column_name in ('username','must_change_password','access_disabled',
                        'last_login_at','claimed_at')
  union all
  select 'username unique + format',
         case when exists (select 1 from pg_indexes
                            where schemaname = 'public'
                              and indexname = 'profiles_username_lower_unique_idx')
               and exists (select 1 from pg_constraint
                            where conname = 'profiles_username_format'
                              and conrelid = 'public.profiles'::regclass)
              then 'PASS' else 'FAIL' end,
         'lower(username) unique index + format check (3-32, a-z0-9._-)'
  union all
  select 'account_devices table + RLS + one-approved index',
         case when count(*) = 1 and bool_and(relrowsecurity)
               and exists (select 1 from pg_indexes
                            where schemaname = 'public'
                              and indexname = 'account_devices_one_approved_idx')
              then 'PASS' else 'FAIL' end,
         coalesce(string_agg(relname || ' rls=' || relrowsecurity::text, ', '), 'missing')
  from pg_class where oid = 'public.account_devices'::regclass
  union all
  select 'account_devices grants (select-only clients)',
         case when has_table_privilege('authenticated','public.account_devices','SELECT')
               and not has_table_privilege('authenticated','public.account_devices','INSERT')
               and not has_table_privilege('authenticated','public.account_devices','UPDATE')
               and not has_table_privilege('authenticated','public.account_devices','DELETE')
               and not has_table_privilege('anon','public.account_devices','SELECT')
              then 'PASS' else 'FAIL' end,
         'authenticated SELECT only; writes via RPC/Edge Function; anon denied'
  union all
  select 'profiles security columns not client-writable',
         case when not has_column_privilege('authenticated','public.profiles','username','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','must_change_password','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','access_disabled','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','claimed_at','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','last_login_at','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','username','INSERT')
               and not has_column_privilege('authenticated','public.profiles','must_change_password','INSERT')
               and has_column_privilege('authenticated','public.profiles','display_name','UPDATE')
               and has_column_privilege('authenticated','public.profiles','whatsapp_e164','UPDATE')
              then 'PASS' else 'FAIL' end,
         'display_name/whatsapp updatable; username/must_change/access_disabled/claimed/last_login not'
  union all
  select 'profiles_insert is coach-only',
         case when count(*) = 1 and bool_and(with_check like '%coach%')
              then 'PASS' else 'FAIL' end,
         coalesce(string_agg(policyname || ': ' || coalesce(with_check, ''), '; '), 'missing')
  from pg_policies
  where schemaname = 'public' and tablename = 'profiles'
    and policyname = 'profiles_insert'
  union all
  select 'device RPCs executable by authenticated, not anon',
         case when has_function_privilege('authenticated','public.register_current_device(text,text,text)','EXECUTE')
               and has_function_privilege('authenticated','public.touch_last_login(text)','EXECUTE')
               and has_function_privilege('authenticated','public.complete_password_change()','EXECUTE')
               and has_function_privilege('authenticated','public.current_device_id()','EXECUTE')
               and has_function_privilege('authenticated','public.current_trainee_device_approved()','EXECUTE')
               and has_function_privilege('authenticated','public.trainee_access_ok(uuid)','EXECUTE')
               and not has_function_privilege('anon','public.register_current_device(text,text,text)','EXECUTE')
               and not has_function_privilege('anon','public.touch_last_login(text)','EXECUTE')
               and not has_function_privilege('anon','public.complete_password_change()','EXECUTE')
               and not has_function_privilege('anon','public.current_trainee_device_approved()','EXECUTE')
              then 'PASS' else 'FAIL' end,
         'register_current_device/touch_last_login/complete_password_change + helpers'
  union all
  select 'session revoke RPC is service_role only',
         case when has_function_privilege('service_role','public.admin_revoke_user_sessions(uuid)','EXECUTE')
               and not has_function_privilege('authenticated','public.admin_revoke_user_sessions(uuid)','EXECUTE')
               and not has_function_privilege('anon','public.admin_revoke_user_sessions(uuid)','EXECUTE')
              then 'PASS' else 'FAIL' end,
         'admin_revoke_user_sessions(uuid)'
  union all
  select 'device-gated trainee policies',
         case when count(*) >= 10 then 'PASS' else 'FAIL' end,
         count(*)::text || ' policies: '
           || coalesce(string_agg(tablename || '.' || policyname, ', '
                                  order by tablename, policyname), 'none')
  from pg_policies
  where schemaname = 'public'
    and (coalesce(qual, '') || ' ' || coalesce(with_check, ''))
        ~ 'current_trainee_device_approved|trainee_access_ok|trainee_device_gate_ok'
  union all
  select 'anon denied on core tables',
         case when not has_table_privilege('anon','public.profiles','SELECT')
               and not has_table_privilege('anon','public.programmes','SELECT')
               and not has_table_privilege('anon','public.workout_logs','SELECT')
               and not has_table_privilege('anon','public.account_devices','SELECT')
              then 'PASS' else 'FAIL' end,
         'anon SELECT must be denied everywhere'
  union all
  select 'legacy redeem_invite disabled',
         case when count(*) = 1 and bool_and(prosrc like '%LEGACY_INVITE_DISABLED%')
              then 'PASS' else 'FAIL' end,
         'redeem_invite raises LEGACY_INVITE_DISABLED'
  from pg_proc
  where proname = 'redeem_invite'
    and pronamespace = 'public'::regnamespace
  union all
  select 'custom_exercises_select direct-row policy (insert-returning safe)',
         case when to_regclass('public.custom_exercises') is null then 'PASS'
              when exists (select 1 from pg_policies
                            where schemaname = 'public'
                              and tablename = 'custom_exercises'
                              and policyname = 'custom_exercises_select'
                              and coalesce(qual, '') like '%coach_id = auth.uid()%'
                              and (coalesce(qual, '') like '%coach_access_gate_ok%'
                                   or coalesce(qual, '') like '%current_coach_access_ok%')
                              and coalesce(qual, '') like '%custom_exercise_shares%'
                              and coalesce(qual, '') like '%programmes%'
                              and coalesce(qual, '') not like '%can_read_custom_exercise%')
              then 'PASS' else 'FAIL' end,
         'direct row columns only; retest coach save with video (insert returning)'
) checks
order by check_name;


-- ============================================================================
-- Master approval overlay (same as master_coach_approval.sql; included so
-- rerunning this file can never weaken master/coach device gates).
-- ============================================================================
-- ============================================================================
-- GYMK Coach — master (Eslam) approval over coaches + coach device limit
-- Run LAST, after schema.sql / custom_exercises.sql / coach_issued_trainees.sql.
-- Safe to rerun (idempotent). Rerun this file after rerunning any older SQL
-- file so coach gates can never be weakened by an older definition.
--
-- Model:
--   * Roles: master (Eslam only), coach, trainee.
--   * A new coach signup is PENDING. It cannot see trainees, programmes,
--     custom exercises, notes, nutrition or check-ins until the master
--     approves the coach account. Approving a coach also approves the
--     pending first device that coach signed up from (unless the master
--     explicitly approves the account without a device).
--   * Each coach has ONE approved device by default
--     (profiles.allowed_device_limit = 1). Logging in from a laptop/second
--     phone with correct credentials only creates a pending device request;
--     no coach data loads until the master approves it, either as a
--     REPLACEMENT (old device revoked) or as an explicit EXTRA device
--     (allowed_device_limit raised by the master). A coach can never
--     approve their own extra device.
--   * The master may also work as a coach for his own trainees and is
--     exempt from the device limit (devices auto-approve).
--   * Trainee device approval stays with the linked coach, unchanged.
--   * Existing non-master coaches are NOT silently approved: the first run
--     marks them pending_master_approval (coach_status='pending'), so the
--     test coach must be approved by the master in the E2E. Reruns never
--     reset an approved/rejected/disabled coach.
-- ============================================================================

create extension if not exists pgcrypto with schema extensions;

do $$
begin
  if to_regclass('public.profiles') is null
     or to_regclass('public.coach_clients') is null
     or to_regclass('public.account_devices') is null
     or to_regprocedure('public.my_role()') is null
     or to_regprocedure('public.is_my_trainee(uuid)') is null
     or to_regprocedure('public.is_my_coach(uuid)') is null
     or to_regprocedure('public.current_device_id()') is null then
    raise exception 'Run schema.sql + coach_issued_trainees.sql before master_coach_approval.sql';
  end if;
end $$;

grant usage on schema public to authenticated;

-- ---------- profiles: master/coach approval columns -------------------------
alter table public.profiles add column if not exists coach_status text;
alter table public.profiles add column if not exists allowed_device_limit int;
alter table public.profiles add column if not exists coach_approved_at timestamptz;
alter table public.profiles add column if not exists coach_approved_by uuid
  references public.profiles(id) on delete set null;

-- Role now includes master. Replace whichever role check exists.
do $$
declare r record;
begin
  for r in
    select conname from pg_constraint
    where conrelid = 'public.profiles'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%role%'
      and pg_get_constraintdef(oid) like '%coach%'
      and pg_get_constraintdef(oid) not like '%coach_status%'
      and conname not in ('profiles_username_trainee_only',
                          'profiles_coach_status_role',
                          'profiles_allowed_device_limit_range')
  loop
    execute format('alter table public.profiles drop constraint %I', r.conname);
  end loop;
  if not exists (select 1 from pg_constraint
                  where conname = 'profiles_role_master_coach_trainee'
                    and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles
      add constraint profiles_role_master_coach_trainee
      check (role in ('master','coach','trainee'));
  end if;
end $$;

-- Backfill only rows that have never been through this migration.
update public.profiles
   set coach_status = case when role = 'coach' then 'pending'
                           when role = 'master' then 'approved'
                           else null end
 where coach_status is null;
update public.profiles
   set allowed_device_limit = 1
 where allowed_device_limit is null;

alter table public.profiles
  alter column allowed_device_limit set default 1,
  alter column allowed_device_limit set not null;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'profiles_coach_status_role'
                    and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles
      add constraint profiles_coach_status_role check (
        (role = 'trainee' and coach_status is null)
        or (role = 'coach' and coach_status in ('pending','approved','rejected','disabled'))
        or (role = 'master' and coach_status = 'approved')
      );
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'profiles_allowed_device_limit_range'
                    and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles
      add constraint profiles_allowed_device_limit_range
      check (allowed_device_limit between 1 and 10);
  end if;
end $$;

-- Promote Eslam to master when his auth user + profile already exist.
-- If this matches nobody, use the manual query in README.md after signup.
update public.profiles p
   set role = 'master',
       coach_status = 'approved',
       access_disabled = false,
       coach_approved_at = coalesce(p.coach_approved_at, now()),
       coach_approved_by = p.id
  from auth.users u
 where u.id = p.id
   and lower(u.email) = 'eslamhimeda29@gmail.com'
   and p.role in ('coach','master');

-- One coach account per WhatsApp number where the existing data allows it.
-- Auth email is already unique in GoTrue. If duplicate coach WhatsApp
-- numbers already exist, do not fail the whole migration: leave the index
-- off, and the verification row below reports the duplicates for cleanup;
-- rerunning this file after cleanup creates the index.
do $$
begin
  if not exists (
    select 1 from public.profiles
    where role in ('master','coach') and whatsapp_e164 is not null
    group by whatsapp_e164 having count(*) > 1
  ) then
    create unique index if not exists profiles_coach_whatsapp_unique_idx
      on public.profiles (whatsapp_e164)
      where role in ('master','coach') and whatsapp_e164 is not null;
  else
    raise notice 'Duplicate coach WhatsApp numbers exist; unique index skipped until cleaned up';
  end if;
end $$;

-- New self-signup profiles always start pending; clients cannot choose a
-- status/limit. Service-role inserts (trainee creation) are normalised too.
create or replace function public.normalize_profile_approval()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.role = 'trainee' then
    new.coach_status := null;
  elsif new.role = 'master' then
    new.coach_status := 'approved';
  elsif tg_op = 'INSERT' then
    -- A coach row created by a client is always pending. Only the master
    -- actions in the Edge Function (service role, UPDATE) can approve it.
    if coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       and session_user <> 'postgres' then
      new.coach_status := 'pending';
      new.coach_approved_at := null;
      new.coach_approved_by := null;
      new.allowed_device_limit := 1;
    else
      new.coach_status := coalesce(new.coach_status, 'pending');
    end if;
  end if;
  new.allowed_device_limit := coalesce(new.allowed_device_limit, 1);
  return new;
end $$;
drop trigger if exists trg_profiles_approval_normalize on public.profiles;
create trigger trg_profiles_approval_normalize
  before insert or update of role, coach_status on public.profiles
  for each row execute function public.normalize_profile_approval();

-- Approved-device count is now governed by allowed_device_limit (coach) /
-- one device (trainee) in RPC + Edge Function under a profile-row lock, so
-- the old one-approved partial unique index must go.
drop index if exists public.account_devices_one_approved_idx;
create index if not exists idx_account_devices_user_status
  on public.account_devices (user_id, status, last_seen_at desc);

-- ---------- helpers ----------------------------------------------------------
create or replace function public.is_master()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles
                  where id = auth.uid() and role = 'master'
                    and coach_status = 'approved' and not access_disabled)
$$;

create or replace function public.my_coach_status()
returns text language sql stable security definer set search_path = public as $$
  select coach_status from public.profiles where id = auth.uid()
$$;

-- Current browser device is approved for the caller (any role).
create or replace function public.current_account_device_approved()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.account_devices d
    where d.user_id = auth.uid()
      and d.device_id = public.current_device_id()
      and d.status = 'approved'
  )
$$;

-- Master working as a coach: exempt from device limit, never from a
-- disabled flag or a forced temporary-password change.
create or replace function public.current_master_access_ok()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles
                  where id = auth.uid() and role = 'master'
                    and coach_status = 'approved'
                    and not access_disabled and not must_change_password)
$$;

-- The one gate every coach-facing policy uses: approved coach (or master)
-- on an approved device, enabled, temporary password already changed.
create or replace function public.current_coach_access_ok()
returns boolean language sql stable security definer set search_path = public as $$
  select public.current_master_access_ok()
      or exists (
        select 1 from public.profiles p
        where p.id = auth.uid()
          and p.role = 'coach'
          and p.coach_status = 'approved'
          and not p.access_disabled
          and not p.must_change_password
          and public.current_account_device_approved()
      )
$$;

-- Wrapper for older SQL files: delegates here once this migration exists,
-- legacy coach-only behaviour before it. Rerunning an older file can never
-- weaken the master gate because its policies call this wrapper.
create or replace function public.coach_access_gate_ok()
returns boolean language plpgsql stable security definer set search_path = public as $$
begin
  if to_regprocedure('public.current_coach_access_ok()') is null then
    return public.my_role() in ('coach','master')
       and not exists (select 1 from public.profiles
                        where id = auth.uid() and access_disabled);
  end if;
  return public.current_coach_access_ok();
end $$;

revoke all on function public.is_master(), public.my_coach_status(),
                     public.current_account_device_approved(),
                     public.current_master_access_ok(),
                     public.current_coach_access_ok(),
                     public.coach_access_gate_ok()
  from public, anon;
grant execute on function public.is_master(), public.my_coach_status(),
                          public.current_account_device_approved(),
                          public.current_master_access_ok(),
                          public.current_coach_access_ok(),
                          public.coach_access_gate_ok()
  to authenticated;

-- ---------- device registration for every role -------------------------------
-- Returns jsonb {status, gate, role, coach_status, access_disabled,
-- must_change_password, allowed_device_limit, approved_device_count, ...}.
-- status = device status; gate = approved | coachPending | coachRejected |
-- coachDisabled | disabled | mustChange | pending | rejected | revoked.
-- Coach devices are NEVER auto-approved here: first device waits with the
-- pending coach account, extra devices wait for the master.
create or replace function public.register_current_device(
  p_device_id text,
  p_label text default null,
  p_user_agent text default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles%rowtype;
  v_device public.account_devices%rowtype;
  v_device_id text := nullif(lower(trim(coalesce(p_device_id, ''))), '');
  v_label text := nullif(left(trim(coalesce(p_label, '')), 120), '');
  v_ua text := nullif(left(trim(coalesce(p_user_agent, '')), 512), '');
  v_has_approved boolean;
  v_ever_approved boolean;
  v_device_found boolean;
  v_approved_count int;
  v_gate text;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if v_device_id is null
     or v_device_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'DEVICE_ID_INVALID';
  end if;

  select * into v_profile from public.profiles where id = v_uid for update;
  if not found then raise exception 'PROFILE_NOT_FOUND'; end if;

  select * into v_device from public.account_devices
   where user_id = v_uid and device_id = v_device_id for update;
  v_device_found := found;

  select exists (select 1 from public.account_devices
                  where user_id = v_uid and status = 'approved'),
         exists (select 1 from public.account_devices
                  where user_id = v_uid and approved_at is not null),
         count(*) filter (where status = 'approved')
    into v_has_approved, v_ever_approved, v_approved_count
    from public.account_devices where user_id = v_uid;

  -- Record/refresh the device row first so the approver (coach for a
  -- trainee, master for a coach) always sees the request, even while the
  -- account itself is pending/disabled/must-change.
  if v_device_found then
    update public.account_devices
       set last_seen_at = now(),
           label = coalesce(v_label, label),
           user_agent = coalesce(v_ua, user_agent)
     where id = v_device.id
     returning * into v_device;
  else
    insert into public.account_devices
      (user_id, device_id, label, user_agent, status)
    values (v_uid, v_device_id, v_label, v_ua, 'pending')
    returning * into v_device;
    v_device_found := true;
  end if;

  if v_profile.access_disabled or v_profile.coach_status = 'disabled' then
    v_gate := case when v_profile.role = 'coach' then 'coachDisabled' else 'disabled' end;
  elsif v_profile.role = 'coach' and v_profile.coach_status = 'pending' then
    v_gate := 'coachPending';
  elsif v_profile.role = 'coach' and v_profile.coach_status = 'rejected' then
    v_gate := 'coachRejected';
  elsif v_profile.must_change_password then
    v_gate := 'mustChange';
  elsif v_profile.role = 'master' then
    -- Master is exempt from the device limit: auto-approve this device.
    if v_device.status <> 'approved' then
      update public.account_devices
         set status = 'approved', approved_at = now(), approved_by = v_uid
       where id = v_device.id returning * into v_device;
    end if;
    update public.profiles
       set claimed_at = coalesce(claimed_at, now()), last_login_at = now()
     where id = v_uid returning * into v_profile;
    v_gate := 'approved';
  elsif v_profile.role = 'trainee'
        and not v_has_approved and not v_ever_approved
        and v_profile.claimed_at is null
        and v_device.status not in ('rejected','revoked') then
    -- Trainee first device ever: auto-approve and claim (unchanged model).
    update public.account_devices
       set status = 'approved', approved_at = now(), approved_by = null
     where id = v_device.id returning * into v_device;
    update public.profiles
       set claimed_at = coalesce(claimed_at, now()), last_login_at = now()
     where id = v_uid returning * into v_profile;
    v_gate := 'approved';
  elsif v_device.status = 'approved' then
    update public.profiles
       set claimed_at = coalesce(claimed_at, now()), last_login_at = now()
     where id = v_uid returning * into v_profile;
    v_gate := 'approved';
  else
    -- pending / rejected / revoked device: terminal until the approver acts.
    v_gate := v_device.status;
  end if;

  select count(*) into v_approved_count from public.account_devices
   where user_id = v_uid and status = 'approved';

  return jsonb_build_object(
    'status', v_device.status,
    'gate', v_gate,
    'role', v_profile.role,
    'coach_status', v_profile.coach_status,
    'access_disabled', v_profile.access_disabled,
    'must_change_password', v_profile.must_change_password,
    'allowed_device_limit', v_profile.allowed_device_limit,
    'approved_device_count', v_approved_count,
    'device_id', v_device.device_id,
    'device_row_id', v_device.id,
    'claimed_at', v_profile.claimed_at,
    'last_login_at', v_profile.last_login_at);
end $$;

create or replace function public.touch_last_login(p_device_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_device_id text := nullif(lower(trim(coalesce(p_device_id, ''))), '');
  v_header text := public.current_device_id();
  v_now timestamptz := now();
  v_ok boolean;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if v_device_id is null
     or v_device_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'DEVICE_ID_INVALID';
  end if;
  if v_header is not null and v_header <> v_device_id then
    raise exception 'DEVICE_HEADER_MISMATCH';
  end if;
  select exists (
    select 1 from public.profiles p
    where p.id = v_uid and not p.access_disabled and not p.must_change_password
      and (
        p.role = 'master'
        or (p.role = 'coach' and p.coach_status = 'approved'
            and exists (select 1 from public.account_devices d
                         where d.user_id = p.id and d.device_id = v_device_id
                           and d.status = 'approved'))
        or (p.role = 'trainee'
            and exists (select 1 from public.account_devices d
                         where d.user_id = p.id and d.device_id = v_device_id
                           and d.status = 'approved'))
      )
  ) into v_ok;
  if not v_ok then raise exception 'DEVICE_NOT_APPROVED'; end if;
  update public.account_devices set last_seen_at = v_now
   where user_id = v_uid and device_id = v_device_id;
  update public.profiles set last_login_at = v_now where id = v_uid;
  return jsonb_build_object(
    'status', 'approved', 'device_id', v_device_id, 'last_login_at', v_now);
end $$;

-- Forced temporary-password change now applies to coach/master too (master
-- reset). Same caveat as before: caller already holds the temp password.
create or replace function public.complete_password_change()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_profile public.profiles%rowtype;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  select * into v_profile from public.profiles where id = auth.uid() for update;
  if not found then raise exception 'PROFILE_NOT_FOUND'; end if;
  if v_profile.access_disabled or v_profile.coach_status = 'disabled' then
    raise exception 'ACCESS_DISABLED';
  end if;
  update public.profiles set must_change_password = false
   where id = auth.uid()
   returning * into v_profile;
  return jsonb_build_object(
    'must_change_password', false,
    'username', v_profile.username,
    'role', v_profile.role,
    'coach_status', v_profile.coach_status);
end $$;

revoke all on function public.register_current_device(text, text, text),
                     public.touch_last_login(text),
                     public.complete_password_change()
  from public, anon;
grant execute on function public.register_current_device(text, text, text),
                          public.touch_last_login(text),
                          public.complete_password_change()
  to authenticated;

-- ---------- RLS: coach side now requires master approval + device ----------
alter table public.profiles enable row level security;
alter table public.coach_clients enable row level security;
alter table public.account_devices enable row level security;

revoke insert, update on public.profiles from authenticated;
revoke insert (username, must_change_password, access_disabled, claimed_at,
               last_login_at, coach_status, allowed_device_limit,
               coach_approved_at, coach_approved_by)
  on public.profiles from authenticated;
revoke update (id, role, username, must_change_password, access_disabled,
               claimed_at, last_login_at, coach_status, allowed_device_limit,
               coach_approved_at, coach_approved_by)
  on public.profiles from authenticated;
grant select on public.profiles to authenticated;
grant insert (id, role, display_name, whatsapp_e164) on public.profiles to authenticated;
grant update (display_name, whatsapp_e164, updated_at) on public.profiles to authenticated;
grant select, insert, update, delete
  on public.profiles, public.coach_clients, public.account_devices
  to service_role;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (
    id = auth.uid()
    or (public.current_coach_access_ok() and public.is_my_trainee(id))
    or (public.is_my_coach(id) and public.current_trainee_device_approved())
  );
drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles for insert to authenticated
  with check (id = auth.uid() and role = 'coach');
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

grant select on public.coach_clients to authenticated;
drop policy if exists coach_clients_select on public.coach_clients;
create policy coach_clients_select on public.coach_clients for select to authenticated
  using (
    trainee_id = auth.uid()
    or (coach_id = auth.uid() and public.current_coach_access_ok())
  );

-- Devices: own rows; an approved coach sees linked trainees' devices; the
-- master sees coach/master devices for approval work. Writes stay RPC/Edge.
grant select on public.account_devices to authenticated;
drop policy if exists account_devices_select on public.account_devices;
create policy account_devices_select on public.account_devices
  for select to authenticated
  using (
    user_id = auth.uid()
    or (public.current_coach_access_ok() and public.is_my_trainee(user_id))
    or (public.is_master() and exists (
          select 1 from public.profiles p
           where p.id = user_id and p.role in ('coach','master')))
  );

-- Coach-owned operational tables. Guarded so this file still runs if a
-- table is absent in a partial install; in the real project all exist.
do $$
begin
  if to_regclass('public.invites') is not null then
    execute 'drop policy if exists invites_select on public.invites';
    execute 'create policy invites_select on public.invites for select to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())';
    execute 'drop policy if exists invites_revoke on public.invites';
    execute 'create policy invites_revoke on public.invites for update to authenticated
               using (coach_id = auth.uid() and status = ''pending''
                      and public.current_coach_access_ok())
               with check (coach_id = auth.uid() and status = ''revoked''
                      and public.current_coach_access_ok())';
  end if;

  if to_regclass('public.programmes') is not null then
    execute 'drop policy if exists programmes_select on public.programmes';
    execute 'create policy programmes_select on public.programmes for select to authenticated
               using ((coach_id = auth.uid() and public.current_coach_access_ok())
                      or public.trainee_access_ok(trainee_id))';
    execute 'drop policy if exists programmes_insert on public.programmes';
    execute 'create policy programmes_insert on public.programmes for insert to authenticated
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and public.is_my_trainee(trainee_id))';
    execute 'drop policy if exists programmes_update on public.programmes';
    execute 'create policy programmes_update on public.programmes for update to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and public.is_my_trainee(trainee_id))';
    execute 'drop policy if exists programmes_delete on public.programmes';
    execute 'create policy programmes_delete on public.programmes for delete to authenticated
               using (coach_id = auth.uid() and status = ''draft''
                      and public.current_coach_access_ok())';
  end if;

  if to_regclass('public.workout_logs') is not null then
    execute 'drop policy if exists workout_logs_select on public.workout_logs';
    execute 'create policy workout_logs_select on public.workout_logs for select to authenticated
               using ((coach_id = auth.uid() and public.current_coach_access_ok())
                      or public.trainee_access_ok(trainee_id))';
  end if;

  if to_regclass('public.nutrition_plans') is not null then
    execute 'drop policy if exists nutrition_select on public.nutrition_plans';
    execute 'create policy nutrition_select on public.nutrition_plans for select to authenticated
               using ((coach_id = auth.uid() and public.current_coach_access_ok())
                      or public.trainee_access_ok(trainee_id))';
    execute 'drop policy if exists nutrition_insert on public.nutrition_plans';
    execute 'create policy nutrition_insert on public.nutrition_plans for insert to authenticated
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and public.is_my_trainee(trainee_id))';
    execute 'drop policy if exists nutrition_update on public.nutrition_plans';
    execute 'create policy nutrition_update on public.nutrition_plans for update to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and public.is_my_trainee(trainee_id))';
    execute 'drop policy if exists nutrition_delete on public.nutrition_plans';
    execute 'create policy nutrition_delete on public.nutrition_plans for delete to authenticated
               using (coach_id = auth.uid() and status = ''draft''
                      and public.current_coach_access_ok())';
  end if;

  if to_regclass('public.check_ins') is not null then
    execute 'drop policy if exists check_ins_select on public.check_ins';
    execute 'create policy check_ins_select on public.check_ins for select to authenticated
               using ((coach_id = auth.uid() and public.current_coach_access_ok())
                      or public.trainee_access_ok(trainee_id))';
  end if;

  if to_regclass('public.coach_notes') is not null then
    execute 'drop policy if exists coach_notes_select on public.coach_notes';
    execute 'create policy coach_notes_select on public.coach_notes for select to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())';
    execute 'drop policy if exists coach_notes_insert on public.coach_notes';
    execute 'create policy coach_notes_insert on public.coach_notes for insert to authenticated
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and public.is_my_trainee(trainee_id))';
    execute 'drop policy if exists coach_notes_delete on public.coach_notes';
    execute 'create policy coach_notes_delete on public.coach_notes for delete to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())';
  end if;
end $$;

-- Custom exercises: owner side requires the same coach gate. Trainee side
-- keeps the approved-device gate. Guarded for partial installs.
do $$
begin
  if to_regclass('public.custom_exercises') is not null
     and to_regprocedure('public.can_read_custom_exercise(uuid)') is not null then
    execute $fn$
      create or replace function public.can_read_custom_exercise(p_exercise uuid)
      returns boolean language sql stable security definer set search_path = public as $body$
        select exists (
          select 1 from public.custom_exercises ce
          where ce.id = p_exercise
            and (
              (ce.coach_id = auth.uid() and public.current_coach_access_ok())
              or (
                public.trainee_device_gate_ok()
                and (
                  exists (
                    select 1 from public.custom_exercise_shares sh
                    where sh.exercise_id = ce.id
                      and sh.coach_id = ce.coach_id
                      and sh.trainee_id = auth.uid()
                  )
                  or exists (
                    select 1 from public.programmes p
                    where p.trainee_id = auth.uid()
                      and p.coach_id = ce.coach_id
                      and p.status = 'published'
                      and p.programme::text like '%' || ce.id::text || '%'
                  )
                )
              )
            )
        )
      $body$
    $fn$;
    execute $pol$
      -- IMPORTANT (INSERT .. RETURNING): evaluate the SELECT policy directly on
      -- this row's columns. Do NOT call can_read_custom_exercise(id) here: that
      -- helper re-queries custom_exercises, and under the inserting statement's
      -- snapshot it cannot see the just-inserted row, so PostgREST
      -- insert().select() failed with 42501 RLS even for the owner coach.
      -- can_read_custom_exercise stays only for storage-object checks after commit.
      drop policy if exists custom_exercises_select on public.custom_exercises;
      create policy custom_exercises_select on public.custom_exercises
        for select to authenticated
        using (
          (coach_id = auth.uid() and public.current_coach_access_ok())
          or (
            public.trainee_device_gate_ok()
            and (
              exists (
                select 1 from public.custom_exercise_shares sh
                where sh.exercise_id = custom_exercises.id
                  and sh.coach_id = custom_exercises.coach_id
                  and sh.trainee_id = auth.uid()
              )
              or exists (
                select 1 from public.programmes p
                where p.trainee_id = auth.uid()
                  and p.coach_id = custom_exercises.coach_id
                  and p.status = 'published'
                  and p.programme::text like '%' || custom_exercises.id::text || '%'
              )
            )
          )
        );
    $pol$;

    execute 'drop policy if exists custom_exercises_insert on public.custom_exercises';
    execute 'create policy custom_exercises_insert on public.custom_exercises
               for insert to authenticated
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and visibility = ''private'')';
    execute 'drop policy if exists custom_exercises_update on public.custom_exercises';
    execute 'create policy custom_exercises_update on public.custom_exercises
               for update to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())
               with check (coach_id = auth.uid() and public.current_coach_access_ok()
                           and visibility = ''private'')';
    execute 'drop policy if exists custom_exercises_delete on public.custom_exercises';
    execute 'create policy custom_exercises_delete on public.custom_exercises
               for delete to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())';
  end if;

  if to_regclass('public.custom_exercise_shares') is not null then
    execute 'drop policy if exists custom_shares_select on public.custom_exercise_shares';
    execute 'create policy custom_shares_select on public.custom_exercise_shares
               for select to authenticated
               using ((coach_id = auth.uid() and public.current_coach_access_ok())
                      or (trainee_id = auth.uid() and public.trainee_device_gate_ok()))';
    execute 'drop policy if exists custom_shares_insert on public.custom_exercise_shares';
    execute 'create policy custom_shares_insert on public.custom_exercise_shares
               for insert to authenticated
               with check (
                 coach_id = auth.uid()
                 and public.current_coach_access_ok()
                 and public.is_my_trainee(trainee_id)
                 and exists (
                   select 1 from public.custom_exercises ce
                   where ce.id = exercise_id and ce.coach_id = auth.uid()
                 )
               )';
    execute 'drop policy if exists custom_shares_delete on public.custom_exercise_shares';
    execute 'create policy custom_shares_delete on public.custom_exercise_shares
               for delete to authenticated
               using (coach_id = auth.uid() and public.current_coach_access_ok())';
  end if;

  if to_regclass('storage.objects') is not null then
    execute 'drop policy if exists exercise_videos_coach_insert on storage.objects';
    execute 'create policy exercise_videos_coach_insert on storage.objects
               for insert to authenticated
               with check (
                 bucket_id = ''exercise-videos''
                 and (storage.foldername(name))[1] = auth.uid()::text
                 and public.current_coach_access_ok()
               )';
    execute 'drop policy if exists exercise_videos_coach_update on storage.objects';
    execute 'create policy exercise_videos_coach_update on storage.objects
               for update to authenticated
               using (
                 bucket_id = ''exercise-videos''
                 and (storage.foldername(name))[1] = auth.uid()::text
                 and public.current_coach_access_ok()
               )
               with check (
                 bucket_id = ''exercise-videos''
                 and (storage.foldername(name))[1] = auth.uid()::text
                 and public.current_coach_access_ok()
               )';
    execute 'drop policy if exists exercise_videos_coach_delete on storage.objects';
    execute 'create policy exercise_videos_coach_delete on storage.objects
               for delete to authenticated
               using (
                 bucket_id = ''exercise-videos''
                 and (storage.foldername(name))[1] = auth.uid()::text
                 and public.current_coach_access_ok()
               )';
    execute 'drop policy if exists exercise_videos_read on storage.objects';
    execute 'create policy exercise_videos_read on storage.objects
               for select to authenticated
               using (
                 bucket_id = ''exercise-videos''
                 and (
                   ((storage.foldername(name))[1] = auth.uid()::text
                    and public.current_coach_access_ok())
                   or public.can_read_custom_exercise_object(name)
                 )
               )';
  end if;
end $$;

-- Legacy invite creation: approved coach/master on approved device only.
create or replace function public.create_invite(
  p_trainee_name text,
  p_trainee_whatsapp text default null,
  p_expires_days int default 7
)
returns table (invite_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_token text;
  v_id uuid;
  v_expires timestamptz;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if not public.current_coach_access_ok() then
    raise exception 'COACH_NOT_APPROVED_OR_DEVICE';
  end if;
  if p_trainee_name is null or char_length(trim(p_trainee_name)) < 2 then
    raise exception 'TRAINEE_NAME_REQUIRED';
  end if;
  if p_trainee_whatsapp is not null and p_trainee_whatsapp !~ '^\+[1-9][0-9]{7,14}$' then
    raise exception 'WHATSAPP_INVALID';
  end if;
  v_token := 'gymk_' || encode(extensions.gen_random_bytes(16), 'hex');
  v_expires := now() + make_interval(days => least(greatest(coalesce(p_expires_days, 7), 1), 30));
  insert into public.invites (coach_id, trainee_name, trainee_whatsapp_e164, token_hash, expires_at)
  values (auth.uid(), trim(p_trainee_name), p_trainee_whatsapp,
          encode(extensions.digest(v_token, 'sha256'), 'hex'), v_expires)
  returning id into v_id;
  return query select v_id, v_token, v_expires;
end $$;
revoke all on function public.create_invite(text, text, int) from public, anon;
grant execute on function public.create_invite(text, text, int) to authenticated;

notify pgrst, 'reload schema';

-- ============================================================================
-- Verification (single result set; every row should read PASS, except the
-- master row which reads ACTION if Eslam has not signed up yet — then use
-- the manual promotion query in README.md and rerun this file).
-- ============================================================================
select check_name, result, details from (
  select 'master/coach approval columns' as check_name,
         case when count(*) = 4 then 'PASS' else 'FAIL' end as result,
         coalesce(string_agg(column_name, ', ' order by column_name), 'missing') as details
  from information_schema.columns
  where table_schema = 'public' and table_name = 'profiles'
    and column_name in ('coach_status','allowed_device_limit',
                        'coach_approved_at','coach_approved_by')
  union all
  select 'role includes master',
         case when exists (select 1 from pg_constraint
                            where conname = 'profiles_role_master_coach_trainee'
                              and conrelid = 'public.profiles'::regclass)
              then 'PASS' else 'FAIL' end,
         'role in (master, coach, trainee)'
  union all
  select 'coach status + device limit constraints',
         case when exists (select 1 from pg_constraint
                            where conname = 'profiles_coach_status_role'
                              and conrelid = 'public.profiles'::regclass)
               and exists (select 1 from pg_constraint
                            where conname = 'profiles_allowed_device_limit_range'
                              and conrelid = 'public.profiles'::regclass)
               and not exists (select 1 from public.profiles
                                where allowed_device_limit < 1
                                   or allowed_device_limit > 10)
              then 'PASS' else 'FAIL' end,
         'trainee status null; coach pending/approved/rejected/disabled; limit 1-10 default 1'
  union all
  select 'Eslam master promotion',
         case when exists (select 1 from public.profiles p
                            join auth.users u on u.id = p.id
                            where lower(u.email) = 'eslamhimeda29@gmail.com'
                              and p.role = 'master'
                              and p.coach_status = 'approved')
              then 'PASS'
              when exists (select 1 from auth.users
                            where lower(email) = 'eslamhimeda29@gmail.com')
              then 'FAIL' else 'ACTION' end,
         'PASS once eslamhimeda29@gmail.com profile is master; ACTION = sign up first, then rerun'
  union all
  select 'no silently approved coaches',
         case when not exists (select 1 from public.profiles
                                where role = 'coach' and coach_status is null)
              then 'PASS' else 'FAIL' end,
         (select count(*)::text || ' pending, '
               || count(*) filter (where coach_status = 'approved')::text || ' approved coaches'
            from public.profiles where role = 'coach')
  union all
  select 'coach WhatsApp uniqueness',
         case when exists (select 1 from pg_indexes
                            where schemaname = 'public'
                              and indexname = 'profiles_coach_whatsapp_unique_idx')
              then 'PASS'
              when exists (select 1 from public.profiles
                            where role in ('master','coach')
                              and whatsapp_e164 is not null
                            group by whatsapp_e164 having count(*) > 1)
              then 'FAIL' else 'PASS' end,
         'unique coach/master WhatsApp index, or duplicate numbers to clean up'
  union all
  select 'device limit index removed',
         case when not exists (select 1 from pg_indexes
                                where schemaname = 'public'
                                  and indexname = 'account_devices_one_approved_idx')
              then 'PASS' else 'FAIL' end,
         'approved count governed by allowed_device_limit under profile lock'
  union all
  select 'approval helpers executable by authenticated, not anon',
         case when has_function_privilege('authenticated','public.is_master()','EXECUTE')
               and has_function_privilege('authenticated','public.current_coach_access_ok()','EXECUTE')
               and has_function_privilege('authenticated','public.coach_access_gate_ok()','EXECUTE')
               and has_function_privilege('authenticated','public.register_current_device(text,text,text)','EXECUTE')
               and not has_function_privilege('anon','public.is_master()','EXECUTE')
               and not has_function_privilege('anon','public.current_coach_access_ok()','EXECUTE')
               and not has_function_privilege('anon','public.register_current_device(text,text,text)','EXECUTE')
              then 'PASS' else 'FAIL' end,
         'is_master/current_coach_access_ok/coach_access_gate_ok/register_current_device'
  union all
  select 'approval columns not client-writable',
         case when not has_column_privilege('authenticated','public.profiles','coach_status','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','allowed_device_limit','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','coach_approved_by','UPDATE')
               and not has_column_privilege('authenticated','public.profiles','coach_status','INSERT')
               and not has_column_privilege('authenticated','public.profiles','role','UPDATE')
              then 'PASS' else 'FAIL' end,
         'no self-promotion to master/approved via client writes'
  union all
  select 'coach-gated policies',
         case when count(*) >= 12 then 'PASS' else 'FAIL' end,
         count(*)::text || ' policies: '
           || coalesce(string_agg(tablename || '.' || policyname, ', '
                                  order by tablename, policyname), 'none')
  from pg_policies
  where schemaname = 'public'
    and (coalesce(qual, '') || ' ' || coalesce(with_check, ''))
        like '%current_coach_access_ok%'
  union all
  select 'register RPC covers coach pending + master',
         case when count(*) = 1
               and bool_and(prosrc like '%coachPending%')
               and bool_and(prosrc like '%coachRejected%')
               and bool_and(prosrc like '%allowed_device_limit%')
              then 'PASS' else 'FAIL' end,
         'register_current_device returns gate/role/coach_status/limit'
  from pg_proc
  where proname = 'register_current_device'
    and pronamespace = 'public'::regnamespace
  union all
  select 'custom_exercises_select direct-row policy (insert-returning safe)',
         case when to_regclass('public.custom_exercises') is null then 'PASS'
              when exists (select 1 from pg_policies
                            where schemaname = 'public'
                              and tablename = 'custom_exercises'
                              and policyname = 'custom_exercises_select'
                              and coalesce(qual, '') like '%coach_id = auth.uid()%'
                              and (coalesce(qual, '') like '%coach_access_gate_ok%'
                                   or coalesce(qual, '') like '%current_coach_access_ok%')
                              and coalesce(qual, '') like '%custom_exercise_shares%'
                              and coalesce(qual, '') like '%programmes%'
                              and coalesce(qual, '') not like '%can_read_custom_exercise%')
              then 'PASS' else 'FAIL' end,
         'direct row columns only; retest coach save with video (insert returning)'
) checks
order by check_name;
