// Convierte string a ArrayBuffer
const str2ab = (str: string) =>
  new TextEncoder().encode(str)

// Convierte ArrayBuffer a base64
const ab2b64 = (buffer: ArrayBuffer) =>
  // Byte a byte: con spread, un backup grande desborda la pila
  btoa(Array.from(new Uint8Array(buffer), b => String.fromCharCode(b)).join(''))

// Convierte base64 a ArrayBuffer
const b642ab = (b64: string) =>
  Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer

// Deriva una clave AES-256 a partir de un PIN
export async function deriveKey(pin: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {

  const keyMaterial = await crypto.subtle.importKey(
    'raw', str2ab(pin), 'PBKDF2', false, ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  )
}

// Genera una vault key aleatoria
export async function generateVaultKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
  )
}

// Exporta una CryptoKey a base64
export async function exportKey(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', key)
  return ab2b64(raw)
}

// Importa una CryptoKey desde base64
export async function importKey(b64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', b642ab(b64), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
  )
}

// Cifra un string con una CryptoKey
export async function encrypt(text: string, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, str2ab(text)
  )
  // Guardamos iv + datos cifrados juntos en base64
  const combined = new Uint8Array(iv.byteLength + encrypted.byteLength)
  combined.set(iv, 0)
  combined.set(new Uint8Array(encrypted), iv.byteLength)
  return ab2b64(combined.buffer)
}

// Descifra un string con una CryptoKey
export async function decrypt(b64: string, key: CryptoKey): Promise<string> {
  const combined = new Uint8Array(b642ab(b64))
  const iv = combined.slice(0, 12)
  const data = combined.slice(12)
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv }, key, data
  )
  return new TextDecoder().decode(decrypted)
}

// --- Backups protegidos con contraseña propia (no dependen de Supabase) ---

const BACKUP_FORMAT = 'spany-backup'
const BACKUP_ITERATIONS = 600000

async function deriveBackupKey(password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw', str2ab(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: BACKUP_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export function isPasswordBackup(content: string): boolean {
  // Los backups antiguos son base64, nunca empiezan por '{'
  return content.trimStart().startsWith('{')
}

export async function encryptBackup(json: string, password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const data = await encrypt(json, await deriveBackupKey(password, salt))
  return JSON.stringify({ format: BACKUP_FORMAT, version: 2, salt: ab2b64(salt.buffer), data })
}

export async function decryptBackup(content: string, password: string): Promise<string> {
  const file = JSON.parse(content)
  if (file.format !== BACKUP_FORMAT || file.version !== 2) throw new Error('Format desconegut')
  const key = await deriveBackupKey(password, new Uint8Array(b642ab(file.salt)))
  return decrypt(file.data, key)
}

// Genera una contraseña con el generador criptográfico y sin sesgo
export function generatePassword(length = 16): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*'
  const limit = 256 - (256 % chars.length)
  let password = ''
  while (password.length < length) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1))
    if (byte < limit) password += chars[byte % chars.length]
  }
  return password
}
