-- История изменений штрафов/премий: кто, когда, с какой суммы на какую и почему (фидбек 26.12.2026).
create table if not exists adjustment_history (
  id uuid primary key default gen_random_uuid(),
  adjustment_id uuid not null references adjustments(id) on delete cascade,
  changed_at timestamptz not null default now(),
  changed_by_name text,
  old_amount numeric not null,
  new_amount numeric not null,
  comment text not null
);
create index if not exists adjustment_history_adj_idx on adjustment_history(adjustment_id);
alter table adjustment_history disable row level security;
