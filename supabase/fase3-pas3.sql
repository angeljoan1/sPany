-- sPany · Fase 3 · Pas 3: TANCA LA PORTA.
-- Executa-ho NOMÉS quan tots els comptes que es fan servir ja estiguin migrats.
-- Si en queda algun sense migrar (a part de 'mama'), el script s'atura sense canviar res.
-- Esborra 'mama' i les columnes antigues: és IRREVERSIBLE. Fes còpia abans.

begin;

do $$
begin
  if exists (select 1 from public.users where auth_id is null and username <> 'mama') then
    raise exception 'Encara hi ha comptes sense migrar. No s''ha canviat res.';
  end if;
end $$;

-- Compte de proves sense migrar, amb la seva clau
delete from public.entries where user_id in (select id from public.users where username = 'mama' and auth_id is null);
delete from public.users where username = 'mama' and auth_id is null;

-- Compte de proves de la fase 3, amb el seu usuari intern de Supabase Auth
delete from public.entries where user_id in (select id from public.users where username = 'proves');
delete from auth.users where id in (select auth_id from public.users where username = 'proves');
delete from public.users where username = 'proves';

-- Fora les polítiques obertes: cada fila només la pot tocar el seu propietari
drop policy if exists "Permitir todo en users" on public.users;
drop policy if exists "Permitir todo en entries" on public.entries;
drop policy if exists "usuarios ven solo sus entradas" on public.entries;

create policy "propi compte" on public.users for all to authenticated
  using (auth_id = auth.uid())
  with check (auth_id = auth.uid());

create policy "propies claus" on public.entries for all to authenticated
  using (user_id in (select id from public.users where auth_id = auth.uid()))
  with check (user_id in (select id from public.users where auth_id = auth.uid()));

-- Fora el PIN antic i la clau d'administrador
alter table public.users
  drop column pin_hash,
  drop column encrypted_vault_key,
  drop column admin_encrypted_vault_key;

alter table public.users
  alter column auth_id set not null,
  alter column wrapped_pin set not null,
  alter column wrapped_recovery set not null;

-- Taula sense ús
drop table if exists public.login_attempts;

commit;
