// Fase 3 · Comptes amb Supabase Auth.
//
// Cada persona té un compte de Supabase Auth: així la base de dades pot deixar que cadascú
// només llegeixi les seves files. Els comptes no fan servir correu: Supabase en demana un,
// així que es deriva del nom d'usuari, i la contrasenya del compte és el codi en paper.
// Amb «Confirm email» desactivat, Supabase no envia mai res a aquestes adreces.
//
// En el dia a dia la sessió queda desada al mòbil i només es demana el PIN.

import type { AuthError } from '@supabase/supabase-js'
import { supabase } from './supabase'
import { CONNECTION_ERROR } from './auth'
import {
  createVault, generateRecoveryCode, normalizeRecoveryCode,
  rewrapPin, unlockWithPin, unlockWithRecovery, wrapRecovery,
} from './vault-recovery'

const AUTH_EMAIL_DOMAIN = 'claus.angeljoan.com'
// L'adreça admet 64 caràcters abans de l'@: «u-» més el nom en hexadecimal
export const MAX_USERNAME_BYTES = 30

export interface Account {
  id: string
  username: string
  wrapped_pin: string
  wrapped_recovery: string
}

// 'legacy': compte encara amb el sistema antic. 'migrated': ja té codi en paper.
// 'unknown': no existeix, o (quan la porta estigui tancada) no es pot saber.
export type AccountKind = 'legacy' | 'migrated' | 'unknown'

const hex = (text: string) =>
  Array.from(new TextEncoder().encode(text), b => b.toString(16).padStart(2, '0')).join('')

const authEmail = (username: string) => `u-${hex(username)}@${AUTH_EMAIL_DOMAIN}`

export const usernameTooLong = (username: string) =>
  new TextEncoder().encode(username).length > MAX_USERNAME_BYTES

function authError(error: AuthError): Error {
  if (error.name === 'AuthRetryableFetchError' || !error.status || error.status >= 500) {
    return new Error(CONNECTION_ERROR)
  }
  if (error.status === 429) return new Error('Massa intents. Espera uns minuts i torna-ho a provar.')
  if (error.code === 'invalid_credentials') return new Error('Usuari o codi incorrectes.')
  return new Error(error.message)
}

// Abans d'entrar en un mòbil sense sessió: indica quin camí ha de seguir l'usuari
export async function lookupAccount(username: string): Promise<AccountKind> {
  const { data, error } = await supabase
    .from('users')
    .select('id, auth_id')
    .eq('username', username)
    .maybeSingle()
  if (error) throw new Error(CONNECTION_ERROR)
  if (!data) return 'unknown'
  return data.auth_id ? 'migrated' : 'legacy'
}

// El compte de la sessió desada en aquest mòbil, si n'hi ha
export async function currentAccount(): Promise<Account | null> {
  const { data: { session }, error: sessionError } = await supabase.auth.getSession()
  if (sessionError) {
    if (sessionError.name === 'AuthRetryableFetchError') throw new Error(CONNECTION_ERROR)
    await supabase.auth.signOut({ scope: 'local' }) // Sessió caducada o revocada
    return null
  }
  if (!session) return null

  const { data, error } = await supabase
    .from('users')
    .select('id, username, wrapped_pin, wrapped_recovery')
    .eq('auth_id', session.user.id)
    .maybeSingle()
  if (error) throw new Error(CONNECTION_ERROR)
  if (!data?.wrapped_pin || !data.wrapped_recovery) return null
  return data as Account
}

export async function signOutAccount(): Promise<void> {
  await supabase.auth.signOut({ scope: 'local' })
}

export async function unlockAccount(account: Account, pin: string): Promise<CryptoKey> {
  try {
    return await unlockWithPin(pin, account.wrapped_pin)
  } catch {
    throw new Error('PIN incorrecte')
  }
}

// Inicia sessió a Supabase Auth amb el codi. Amb `create`, primer intenta crear el compte;
// si ja existeix i el codi coincideix, és un reintent nostre i es continua.
async function authenticate(username: string, code: string, create: boolean): Promise<string> {
  const email = authEmail(username)
  const password = normalizeRecoveryCode(code)

  if (create) {
    const { data, error } = await supabase.auth.signUp({ email, password })
    if (!error) {
      if (!data.session) throw new Error('Cal desactivar «Confirm email» a Supabase.')
      return data.session.user.id
    }
    if (error.code !== 'user_already_exists') throw authError(error)
  }

  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) {
    if (create && error.code === 'invalid_credentials') {
      throw new Error('Aquest usuari ja té un compte amb un altre codi.')
    }
    throw authError(error)
  }
  return data.user.id
}

// Mòbil nou o PIN oblidat: entra amb el codi en paper
export async function signInWithCode(
  username: string,
  code: string
): Promise<{ account: Account; vaultKey: CryptoKey }> {
  await authenticate(username, code, false)
  const account = await currentAccount()
  if (!account) {
    await signOutAccount()
    throw new Error('Aquest compte no està complet. Demana ajuda.')
  }
  try {
    return { account, vaultKey: await unlockWithRecovery(code, account.wrapped_recovery) }
  } catch {
    await signOutAccount()
    throw new Error('Usuari o codi incorrectes.')
  }
}

// Desa un PIN nou per al compte (després d'entrar amb el codi)
export async function changePin(account: Account, vaultKey: CryptoKey, pin: string): Promise<Account> {
  const wrapped_pin = await rewrapPin(vaultKey, pin)
  const { data, error } = await supabase
    .from('users')
    .update({ wrapped_pin })
    .eq('id', account.id)
    .select('id')
  if (error || data.length !== 1) throw new Error("No s'ha pogut desar el PIN. Torna-ho a provar.")
  return { ...account, wrapped_pin }
}

export async function createAccount(
  username: string,
  pin: string,
  code: string
): Promise<{ account: Account; vaultKey: CryptoKey }> {
  const authId = await authenticate(username, code, true)

  // Si un intent anterior ja va crear la fila, la reutilitzem
  const existing = await currentAccount()
  if (existing) return { account: existing, vaultKey: await unlockWithRecovery(code, existing.wrapped_recovery) }

  const { vaultKey, wrapping } = await createVault(pin, code)
  const account: Account = {
    id: crypto.randomUUID(),
    username,
    wrapped_pin: wrapping.pin,
    wrapped_recovery: wrapping.recovery,
  }
  const { error } = await supabase.from('users').insert({ ...account, auth_id: authId })
  if (error) {
    // El navegador pot haver reenviat la petició: si la fila és nostra, ja està
    const saved = await currentAccount()
    if (saved) return { account: saved, vaultKey: await unlockWithRecovery(code, saved.wrapped_recovery) }
    if (error.code === '23505') throw new Error('Aquest usuari ja existeix.')
    throw new Error(CONNECTION_ERROR)
  }
  return { account, vaultKey }
}

// Passa un compte del sistema antic al nou sense tocar les claus: només canvia la clau
// que obre la bóveda. Les dades antigues es queden fins al pas 3, per si cal tornar enrere.
export async function migrateLegacy(
  username: string,
  legacyId: string,
  pin: string,
  vaultKey: CryptoKey,
  code: string
): Promise<Account> {
  const authId = await authenticate(username, code, true)
  const wrapped_pin = await rewrapPin(vaultKey, pin)
  const wrapped_recovery = await wrapRecovery(vaultKey, code)

  const { data, error } = await supabase
    .from('users')
    .update({ auth_id: authId, wrapped_pin, wrapped_recovery })
    .eq('id', legacyId)
    .is('auth_id', null)
    .select('id')
  if (error) throw new Error(CONNECTION_ERROR)

  if (data.length !== 1) {
    // Un intent anterior ja la va migrar
    const saved = await currentAccount()
    if (saved?.id === legacyId) return saved
    throw new Error("No s'ha pogut protegir el compte. Demana ajuda.")
  }
  return { id: legacyId, username, wrapped_pin, wrapped_recovery }
}

// El codi pendent es desa en aquest mòbil fins que el compte queda protegit. Així, si es
// tanca l'app a mig procés, es mostra el mateix codi que potser ja s'ha apuntat.
const PENDING_CODE = 'spany_codi_pendent_'

export function pendingCode(username: string): string {
  const key = PENDING_CODE + username
  let code = localStorage.getItem(key)
  if (!code) {
    code = generateRecoveryCode()
    localStorage.setItem(key, code)
  }
  return code
}

export function clearPendingCode(username: string): void {
  localStorage.removeItem(PENDING_CODE + username)
}
