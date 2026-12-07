-- Выплата/аванс «из кассы» (например, расчёт уволенного на месте): уменьшает
-- «к выплате», но не попадает в табель на выдачу у плательщиков.
alter table payouts add column if not exists from_cash boolean not null default false;
