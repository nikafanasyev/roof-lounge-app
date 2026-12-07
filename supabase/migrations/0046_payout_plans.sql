-- Табель на выдачу: кто кому платит зарплату в периоде (фидбек Никиты 07.12.2026).
-- data = { assign: { staffId: "Андрей" }, extras: [{ id, payer, label, amount, paid }] }
create table if not exists payout_plans (
  period_start date primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table payout_plans disable row level security;
