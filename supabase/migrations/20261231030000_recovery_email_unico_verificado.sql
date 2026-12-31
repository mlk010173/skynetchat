-- Recovery: e-mail verificado único por conta.
--
-- Contexto (auditoria 2026-12-31): a recuperação buscava com ilike usando o
-- e-mail digitado ("_" e "%" são curingas) e enviava o código para o endereço
-- digitado. A função auth passou a buscar por igualdade sobre o e-mail
-- normalizado e a enviar somente para o recovery_email cadastrado/verificado.
--
-- Esta migration normaliza recovery_email (trim + lower) e cria índice único
-- parcial para e-mails verificados.
--
-- RISCO / PRÉ-CHECAGEM OBRIGATÓRIA antes de aplicar em produção: se existirem
-- duas contas com o mesmo recovery_email verificado (normalizado), a criação
-- do índice FALHA e a migration inteira aborta (transacional). Isso é
-- intencional: duplicado verificado é ambiguidade de posse e precisa ser
-- resolvido manualmente antes, nunca fundindo contas automaticamente.
-- Conferir antes com:
--   select lower(trim(recovery_email)) as email, count(*)
--   from public.accounts
--   where recovery_email_verified = true and recovery_email is not null
--   group by 1 having count(*) > 1;
--
-- NÃO aplicada automaticamente; aplicar manualmente após a pré-checagem.
-- Rollback: supabase/rollbacks/20261231030000_recovery_email_unico_verificado_down.sql

update public.accounts
set recovery_email = lower(trim(recovery_email))
where recovery_email is not null
  and recovery_email <> lower(trim(recovery_email));

create unique index if not exists accounts_recovery_email_verificado_unico
  on public.accounts (lower(recovery_email))
  where recovery_email_verified = true and recovery_email is not null;
