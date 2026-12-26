-- Белая ЗП за период (банк): каждый период вычитается из «к выдаче» в табеле (фидбек Андрея 26.12.2026).
alter table staff add column if not exists white_salary numeric;
alter table staff add column if not exists white_salary_from date;
