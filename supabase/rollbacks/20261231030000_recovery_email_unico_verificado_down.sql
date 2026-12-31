-- Rollback de 20261231030000_recovery_email_unico_verificado.sql
-- Remove apenas o índice único. A normalização (trim + lower) de
-- recovery_email não é revertida: é a forma canônica esperada pelo código.
drop index if exists public.accounts_recovery_email_verificado_unico;
