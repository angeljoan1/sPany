-- sPany · Fase 3 · Pas 1: NOMÉS AFEGEIX.
-- L'app actual continua funcionant igual: no s'esborra ni es canvia cap dada existent.
-- Executa-ho al SQL Editor de Supabase abans de publicar la versió nova.

-- Enllaç amb Supabase Auth i les dues claus noves (amb el PIN i amb el codi en paper)
alter table public.users
  add column if not exists auth_id uuid unique references auth.users (id) on delete set null,
  add column if not exists wrapped_pin text,
  add column if not exists wrapped_recovery text;

-- Els comptes nous ja no fan servir el PIN antic
alter table public.users alter column pin_hash drop not null;
alter table public.users alter column encrypted_vault_key drop not null;

-- Un nom d'usuari només pot existir una vegada
create unique index if not exists users_username_unique on public.users (username);
