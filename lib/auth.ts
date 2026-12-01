// Sistema antiguo (PIN con sal derivada del usuario). Solo se usa para abrir una cuenta
// por última vez y migrarla al sistema nuevo (lib/account.ts). Se elimina tras el paso 3.

import { supabase } from './supabase'
import { deriveKey, importKey, decrypt } from './crypto'

export const CONNECTION_ERROR = 'No es pot connectar amb el servidor. Torna-ho a provar més tard.'

function getSalt(username: string): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const encoded = encoder.encode(username.padEnd(16, '0').slice(0, 16))
  const buf = new ArrayBuffer(16)
  new Uint8Array(buf).set(encoded)
  return new Uint8Array(buf)
}

async function hashPin(pin: string, username: string): Promise<string> {
  const data = new TextEncoder().encode(pin + username)
  const hash = await crypto.subtle.digest('SHA-256', data)
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}

export async function legacyLogin(username: string, pin: string): Promise<{ id: string; vaultKey: CryptoKey }> {
  const { data: user, error } = await supabase
    .from('users')
    .select('id, pin_hash, encrypted_vault_key')
    .eq('username', username)
    .maybeSingle()

  if (error) throw new Error(CONNECTION_ERROR)
  if (!user) throw new Error('Usuari no trobat')

  const pinHash = await hashPin(pin, username)
  if (pinHash !== user.pin_hash) throw new Error('PIN incorrecte')

  const pinKey = await deriveKey(pin, getSalt(username))
  const vaultKeyB64 = await decrypt(user.encrypted_vault_key, pinKey)
  return { id: user.id, vaultKey: await importKey(vaultKeyB64) }
}
