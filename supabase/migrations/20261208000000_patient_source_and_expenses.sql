-- ═══════════════════════════════════════════════════════════════════
-- patient_source_and_expenses
--
-- Two additive changes that back the reworked financial reports:
--   1. patients.source  — how the clinic heard about the patient
--      (جوجل آدز / أصدقاء / عميل سابق / تيك توك / إنستغرام / فيسبوك /
--       تحويل طبيب). Captured on the new-patient form.
--   2. expenses          — clinic-wide outgoings (التزامات / مشتريات)
--      added by doctors and receptionists from their dashboards. One row
--      per expense: amount + the item that was bought + method.
--
-- ADDITIVE migration: adds one nullable column and one NEW table. No
-- existing column, row, or policy is modified. Safe to re-run.
-- ═══════════════════════════════════════════════════════════════════

-- 1. Patient acquisition source ──────────────────────────────────────
alter table public.patients add column if not exists source text;

-- 2. Clinic expenses ─────────────────────────────────────────────────
create table if not exists public.expenses (
  expense_id      text primary key,
  amount          numeric not null default 0,
  item            text,                 -- what was bought / the obligation
  category        text,
  method          text,                 -- كاش / فيزا / فودافون كاش / انستاباي
  notes           text,
  date            date not null default current_date,
  created_by      uuid,
  created_by_name text,
  status          text not null default 'active',
  created_at      timestamptz not null default now()
);

create index if not exists expenses_date_idx
  on public.expenses(date desc);

alter table public.expenses enable row level security;

-- Expenses are shared clinic-wide: every staff role reads them, and
-- doctors / receptionists / admins may add them. Only admins may edit or
-- delete an existing expense (append-only for the rest), to protect the
-- financial record.
drop policy if exists "staff read expenses" on public.expenses;
create policy "staff read expenses" on public.expenses
  for select using (public.app_role() in ('admin','receptionist','doctor','therapist'));

drop policy if exists "staff insert expenses" on public.expenses;
create policy "staff insert expenses" on public.expenses
  for insert with check (public.app_role() in ('admin','receptionist','doctor'));

drop policy if exists "admin manage expenses" on public.expenses;
create policy "admin manage expenses" on public.expenses
  for all using (public.app_role() = 'admin') with check (public.app_role() = 'admin');

grant select, insert, update, delete on public.expenses to authenticated;
