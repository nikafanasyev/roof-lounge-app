-- «Применить мою скидку»: гость из приложения сообщает официанту, что у него
-- карта лояльности и её надо привязать к счёту до оплаты (фидбек Никиты 07.12.2026).
alter table service_calls drop constraint if exists service_calls_type_check;
alter table service_calls add constraint service_calls_type_check
  check (type in ('waiter', 'bill', 'help', 'master', 'discount'));
