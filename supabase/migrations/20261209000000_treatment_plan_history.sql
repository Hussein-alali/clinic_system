-- ═══════════════════════════════════════════════════════════════════════
-- Treatment-plan revision history (سجل تعديلات خطة العلاج)
--
-- A therapist can now edit a patient's active treatment plan while running a
-- session. Every edit must PRESERVE the previous version of the plan — the
-- patient's record keeps the full history of what the plan looked like before
-- each change, who changed it and when, with nothing deleted.
--
-- Implementation: a `treatment_revisions` table stores one immutable snapshot
-- of the plan AS IT WAS before each edit. `update_treatment` is extended to
-- write that snapshot (inside the same transaction, before applying the new
-- values), so history is captured for every edit path — session screen,
-- doctor's التشخيص screen, anywhere. A `list_treatment_revisions` RPC reads
-- the history back for the UI. Writes go only through the security-definer
-- RPC; clinical roles may read.
-- ═══════════════════════════════════════════════════════════════════════

-- ── Revision snapshots ────────────────────────────────────────
create table if not exists treatment_revisions (
  revision_id     text primary key,
  treatment_id    text not null references treatments(treatment_id) on delete cascade,
  version_num     int  not null,                 -- 1 = state before the 1st edit
  snapshot        jsonb not null,                -- full treatments row before the edit
  change_source   text,                          -- 'session' | 'plan' | null
  edited_by       uuid,
  edited_by_name  text,
  edited_at       timestamptz not null default now()
);
create index if not exists tx_rev_treatment_idx
  on treatment_revisions(treatment_id, version_num desc);

alter table treatment_revisions enable row level security;

drop policy if exists "clinical read treatment revisions" on treatment_revisions;
create policy "clinical read treatment revisions" on treatment_revisions for select using (
  public.app_role() in ('admin','doctor','therapist')
);
-- No write policy: only the security-definer RPCs insert here.

-- ── RPC: update a treatment, snapshotting the previous version ──
-- Identical behaviour to the original update_treatment, PLUS: before the row
-- is changed, its current state is copied verbatim into treatment_revisions
-- so the prior plan is never lost. The optional payload key `_change_source`
-- ('session' / 'plan') records where the edit came from; it is not a column,
-- so it is ignored by the field mapping below.
create or replace function public.update_treatment(
  p_treatment_id text,
  p_payload      jsonb
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_role text := public.app_role();
  v_uid  uuid := auth.uid();
  v_name text := coalesce((select raw_user_meta_data->>'name' from auth.users where id = v_uid),'—');
  v_th_id text := nullif(btrim(coalesce(p_payload->>'therapist_id','')),'');
  v_th_nm text;
  v_row  treatments%rowtype;
  v_src  text := nullif(btrim(coalesce(p_payload->>'_change_source','')),'');
  v_vnum int;
begin
  if v_role not in ('admin','doctor','therapist') then
    raise exception 'غير مصرح';
  end if;
  select * into v_row from treatments where treatment_id = p_treatment_id;
  if v_row.treatment_id is null then raise exception 'سجل العلاج غير موجود'; end if;

  if p_payload ? 'patient_id'
     and nullif(btrim(coalesce(p_payload->>'patient_id','')),'') is distinct from v_row.patient_id then
    if not exists (select 1 from patients where patient_id = p_payload->>'patient_id') then
      raise exception 'المريض غير موجود';
    end if;
  end if;
  if v_th_id is not null and v_th_id is distinct from v_row.therapist_id then
    select name into v_th_nm from therapists where id = v_th_id;
    if v_th_nm is null then
      select name into v_th_nm from staff
       where staff_id = v_th_id and role in ('therapist','doctor','admin');
    end if;
    if v_th_nm is null then raise exception 'الأخصائي غير موجود'; end if;
  end if;

  -- ── Preserve the PREVIOUS plan version before changing anything ──
  select coalesce(max(version_num),0) + 1 into v_vnum
    from treatment_revisions where treatment_id = p_treatment_id;
  insert into treatment_revisions (
    revision_id, treatment_id, version_num, snapshot, change_source,
    edited_by, edited_by_name
  ) values (
    'TRV-' || to_char(now(),'YYYYMMDD-HH24MISS') || '-' || upper(substr(md5(random()::text),1,4)),
    p_treatment_id, v_vnum, to_jsonb(v_row), v_src, v_uid, v_name
  );

  update treatments set
    patient_id             = coalesce(nullif(btrim(coalesce(p_payload->>'patient_id','')),''), patient_id),
    therapist_id           = coalesce(v_th_id, therapist_id),
    therapist_name         = coalesce(v_th_nm, therapist_name),
    name                   = coalesce(p_payload->>'name', name),
    category               = case when p_payload ? 'category'  then p_payload->>'category'  else category  end,
    diagnosis              = case when p_payload ? 'diagnosis' then p_payload->>'diagnosis' else diagnosis end,
    body_part              = case when p_payload ? 'body_part' then p_payload->>'body_part' else body_part end,
    goals                  = coalesce(p_payload->'goals', goals),
    exercises              = coalesce(p_payload->'exercises', exercises),
    methods                = coalesce(p_payload->'methods', methods),
    home_instructions      = case when p_payload ? 'home_instructions'     then p_payload->>'home_instructions'     else home_instructions end,
    notes                  = case when p_payload ? 'notes'                 then p_payload->>'notes'                 else notes end,
    warnings               = case when p_payload ? 'warnings'              then p_payload->>'warnings'              else warnings end,
    followup_instructions  = case when p_payload ? 'followup_instructions' then p_payload->>'followup_instructions' else followup_instructions end,
    estimated_sessions     = case when p_payload ? 'estimated_sessions'     then nullif(p_payload->>'estimated_sessions','')::int     else estimated_sessions end,
    weekly_frequency       = case when p_payload ? 'weekly_frequency'       then nullif(p_payload->>'weekly_frequency','')::int       else weekly_frequency end,
    expected_recovery_days = case when p_payload ? 'expected_recovery_days' then nullif(p_payload->>'expected_recovery_days','')::int else expected_recovery_days end,
    attachments            = coalesce(p_payload->'attachments', attachments),
    extra_fields           = coalesce(p_payload->'extra_fields', extra_fields),
    treatment_date         = coalesce(nullif(p_payload->>'treatment_date','')::date, treatment_date),
    start_date             = case when p_payload ? 'start_date' then nullif(p_payload->>'start_date','')::date else start_date end,
    status                 = case when coalesce(p_payload->>'status','') in ('draft','active','completed','cancelled')
                                  then p_payload->>'status' else status end,
    updated_by             = v_uid,
    updated_by_name        = v_name,
    updated_at             = now()
  where treatment_id = p_treatment_id;

  insert into audit_events (actor_uid, actor_role, action, table_name, row_pk, payload)
  values (v_uid, v_role, 'treatment_update', 'treatments', p_treatment_id,
          p_payload || jsonb_build_object('_revision', v_vnum));

  select * into v_row from treatments where treatment_id = p_treatment_id;
  return to_jsonb(v_row);
end;
$$;
grant execute on function public.update_treatment(text, jsonb) to authenticated;

-- ── RPC: list a plan's revision history (newest first) ─────────
create or replace function public.list_treatment_revisions(
  p_treatment_id text,
  p_limit        int default 100,
  p_offset       int default 0
) returns jsonb
language plpgsql security definer set search_path = public stable as $$
declare
  v_lim  int := least(greatest(coalesce(p_limit,100),1),500);
  v_off  int := greatest(coalesce(p_offset,0),0);
  v_rows jsonb;
  v_cnt  int;
begin
  if public.app_role() not in ('admin','doctor','therapist') then
    raise exception 'غير مصرح';
  end if;
  if p_treatment_id is null or btrim(p_treatment_id) = '' then
    return jsonb_build_object('rows','[]'::jsonb,'count',0);
  end if;

  select count(*)::int into v_cnt
    from treatment_revisions where treatment_id = p_treatment_id;

  select coalesce(jsonb_agg(to_jsonb(r.*) order by r.version_num desc),'[]'::jsonb)
    into v_rows
    from (
      select * from treatment_revisions
       where treatment_id = p_treatment_id
       order by version_num desc
       limit v_lim offset v_off
    ) r;

  return jsonb_build_object('rows', v_rows, 'count', v_cnt);
end;
$$;
grant execute on function public.list_treatment_revisions(text,int,int) to authenticated;
