// Fase 3 · Núcleo de cifrado: desbloqueo con PIN y recuperación con código en papel.
//
// La clave de la bóveda (vaultKey) se envuelve dos veces, de forma independiente:
//   - con el PIN, para el día a día.
//   - con un código de recuperación, que el usuario guarda en papel.
// Así, olvidar el PIN no pierde la bóveda: se abre con el código y se pone un PIN nuevo.
// Cada envoltorio lleva su propia sal aleatoria, de modo que el PIN ya no se puede
// adivinar a partir de datos públicos ni predecibles (antes la sal venía del usuario).
//
// Este módulo NO habla con Supabase: solo produce y abre los envoltorios. Guardarlos y
// atar cada bóveda a su dueño (Supabase Auth + RLS) es el siguiente paso de la fase 3.

import { deriveKey, generateVaultKey, exportKey, importKey, encrypt, decrypt } from './crypto'

// Alfabeto Crockford base32 sin caracteres ambiguos (falta I, L, O, U).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const GROUPS = 6
const GROUP_LEN = 4

// Dos columnas de texto en la base de datos, una por envoltorio.
export interface VaultWrapping {
  pin: string
  recovery: string
}

interface Envelope {
  v: 1
  salt: string
  data: string
}

const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const fromB64 = (b64: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(b64), c => c.charCodeAt(0))

// Genera un código de 120 bits: XXXX-XXXX-XXXX-XXXX-XXXX-XXXX. Sin sesgo de módulo.
export function generateRecoveryCode(): string {
  const length = GROUPS * GROUP_LEN
  const limit = 256 - (256 % ALPHABET.length)
  let code = ''
  while (code.length < length) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1))
    if (byte < limit) code += ALPHABET[byte % ALPHABET.length]
  }
  return code.match(/.{1,4}/g)!.join('-')
}

// Acepta el código como lo escriba la persona: minúsculas, espacios, guiones y los
// caracteres que suelen confundirse (I/L→1, O→0, U→V).
export function normalizeRecoveryCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
    .replace(/U/g, 'V')
}

async function wrap(vaultKeyB64: string, secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await deriveKey(secret, salt)
  const envelope: Envelope = { v: 1, salt: toB64(salt), data: await encrypt(vaultKeyB64, key) }
  return JSON.stringify(envelope)
}

async function unwrap(wrapped: string, secret: string): Promise<string> {
  const envelope = JSON.parse(wrapped) as Envelope
  const key = await deriveKey(secret, fromB64(envelope.salt))
  return decrypt(envelope.data, key) // Lanza si el secreto es incorrecto o el dato está manipulado
}

// Crea una bóveda nueva y devuelve los dos envoltorios para guardar.
export async function createVault(
  pin: string,
  recoveryCode: string
): Promise<{ vaultKey: CryptoKey; wrapping: VaultWrapping }> {
  const vaultKey = await generateVaultKey()
  const vaultKeyB64 = await exportKey(vaultKey)
  return {
    vaultKey,
    wrapping: {
      pin: await wrap(vaultKeyB64, pin),
      recovery: await wrap(vaultKeyB64, normalizeRecoveryCode(recoveryCode)),
    },
  }
}

export async function unlockWithPin(pin: string, wrappedPin: string): Promise<CryptoKey> {
  return importKey(await unwrap(wrappedPin, pin))
}

export async function unlockWithRecovery(code: string, wrappedRecovery: string): Promise<CryptoKey> {
  return importKey(await unwrap(wrappedRecovery, normalizeRecoveryCode(code)))
}

// Tras recuperar con el código, se fija un PIN nuevo sobre la misma bóveda.
export async function rewrapPin(vaultKey: CryptoKey, newPin: string): Promise<string> {
  return wrap(await exportKey(vaultKey), newPin)
}

// Envuelve con un código ya mostrado al usuario (alta o migración de una cuenta antigua).
export async function wrapRecovery(vaultKey: CryptoKey, code: string): Promise<string> {
  return wrap(await exportKey(vaultKey), normalizeRecoveryCode(code))
}

// Rota el código: al usar el de papel se emite otro y se invalida el anterior.
export async function rewrapRecovery(vaultKey: CryptoKey): Promise<{ code: string; wrapped: string }> {
  const code = generateRecoveryCode()
  return { code, wrapped: await wrap(await exportKey(vaultKey), normalizeRecoveryCode(code)) }
}
