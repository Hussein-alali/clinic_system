-- Therapist gender — used to restrict a therapist's access to same-gender
-- patients (male therapists see only male patients, and vice versa). Nullable
-- so existing rows and gender-agnostic setups keep working unchanged.
alter table therapists add column if not exists gender text check (gender in ('M','F'));
