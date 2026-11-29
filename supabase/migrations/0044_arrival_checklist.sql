-- Короткий чек-лист у ролей без зоны (кухня: «Написать стоп-лист») — отметки
-- хранятся в записи прихода, видны в «Журнале смен».
alter table staff_arrivals add column if not exists checklist jsonb;
