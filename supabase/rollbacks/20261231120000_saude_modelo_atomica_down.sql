-- Rollback de 20261231120000_saude_modelo_atomica.sql.
-- O router volta sozinho ao caminho legado (select+upsert, contador
-- embutido em last_error) quando a RPC some — nenhum deploy é necessário.
drop function if exists public.registrar_saude_modelo(text, boolean, integer, text);
-- A coluna consec_fail é inofensiva para o código legado (ele a lê se
-- existir); só remova se quiser voltar ao schema exato anterior:
-- alter table public.model_health drop column if exists consec_fail;
