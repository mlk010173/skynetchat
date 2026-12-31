-- Rollback de 20261231110000_rbac_piso_permissoes.sql (manual, NÃO é migration).
-- ATENÇÃO: reabre o domínio de tier/role/politica e volta o default de
-- acc_permissoes.politica para 'livre' (insert sem política nasce liberado).
-- Só usar se a migration precisar ser desfeita; o piso na edge continua.
alter table public.accounts drop constraint if exists accounts_tier_dominio;
alter table public.accounts drop constraint if exists accounts_role_dominio;
alter table public.acc_permissoes drop constraint if exists acc_permissoes_politica_dominio;
alter table public.acc_permissoes alter column politica set default 'livre';
-- grants revogados NÃO são restaurados aqui de propósito (fail-closed):
-- reabrir anon/authenticated exige decisão explícita do dono, tabela a tabela.
