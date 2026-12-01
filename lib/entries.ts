import { supabase, insertOnce } from './supabase'
import { encrypt, decrypt, encryptBackup, decryptBackup, isPasswordBackup } from './crypto'

export interface Entry {
  id?: string
  service: string
  username: string
  password: string
  notes?: string
  clientId?: string // Identifica el formulario: reintentar un guardado no crea otra fila
}

export interface Vault {
  entries: Entry[]
  unreadable: number // Entradas que no se han podido descifrar
}

// Obtiene el user_id a partir del username
async function getUserId(username: string): Promise<string> {
  const { data, error } = await supabase
    .from('users')
    .select('id')
    .eq('username', username.toLowerCase().trim())
    .single()

  if (error || !data) throw new Error('Usuario no encontrado')
  return data.id
}

// Guarda una entrada nueva y devuelve su id.
// En un reintento comprueba antes si el intento anterior llegó a guardarse.
export async function createEntry(
  username: string,
  entry: Entry,
  vaultKey: CryptoKey,
  isRetry = false
): Promise<string> {
  if (isRetry && entry.clientId) {
    const { entries } = await getEntries(username, vaultKey)
    const saved = entries.find(e => e.clientId === entry.clientId)
    if (saved?.id) {
      await updateEntry(saved.id, entry, vaultKey)
      return saved.id
    }
  }

  const userId = await getUserId(username)
  const encryptedData = await encrypt(JSON.stringify(entry), vaultKey)

  const id = entry.clientId ?? crypto.randomUUID()
  const { error, duplicate, idsUsed } = await insertOnce('entries', [
    { id, user_id: userId, encrypted_data: encryptedData },
  ])

  if (duplicate) {
    // Ya se había guardado: lo dejamos con el contenido actual
    await updateEntry(id, entry, vaultKey)
  } else if (error) {
    throw new Error(error.message)
  }
  if (idsUsed) return id

  const { entries } = await getEntries(username, vaultKey)
  const saved = entries.find(e => e.clientId === entry.clientId)
  if (!saved?.id) throw new Error('No se ha podido confirmar el guardado')
  return saved.id
}

// Obtiene y descifra todas las entradas de un usuario
export async function getEntries(
  username: string,
  vaultKey: CryptoKey
): Promise<Vault> {
  const userId = await getUserId(username)

  const { data, error } = await supabase
    .from('entries')
    .select('id, encrypted_data')
    .eq('user_id', userId)
    .order('created_at', { ascending: true })

  if (error) throw new Error(error.message)

  // Una entrada dañada no debe impedir abrir el resto de la bóveda
  const rows = await Promise.all(
    data.map(async (row): Promise<Entry | null> => {
      try {
        const entry = JSON.parse(await decrypt(row.encrypted_data, vaultKey)) as Entry
        return { ...entry, id: row.id }
      } catch {
        return null
      }
    })
  )

  const entries = rows.filter(e => e !== null)
  return { entries, unreadable: rows.length - entries.length }
}

// Actualiza una entrada existente
export async function updateEntry(
  entryId: string,
  entry: Entry,
  vaultKey: CryptoKey
): Promise<void> {
  const encryptedData = await encrypt(JSON.stringify(entry), vaultKey)

  const { data, error } = await supabase
    .from('entries')
    .update({
      encrypted_data: encryptedData,
      updated_at: new Date().toISOString(),
    })
    .eq('id', entryId)
    .select('id')

  if (error) throw new Error(error.message)
  // Sin filas afectadas Supabase no da error, pero no se ha guardado nada
  if (data.length !== 1) throw new Error('La entrada ya no existe')
}

// Borra una entrada
export async function deleteEntry(entryId: string): Promise<void> {
  const { error } = await supabase
    .from('entries')
    .delete()
    .eq('id', entryId)

  if (error) throw new Error(error.message)
}

// Exporta todas las entradas cifradas con una contraseña elegida por el usuario
export async function exportVault(
  username: string,
  vaultKey: CryptoKey,
  password: string
): Promise<{ content: string; count: number; unreadable: number }> {
  const { entries, unreadable } = await getEntries(username, vaultKey)
  const json = JSON.stringify(entries)
  const content = await encryptBackup(json, password)

  // Comprobamos que la copia se puede abrir antes de entregarla
  if (await decryptBackup(content, password) !== json) throw new Error('Backup no verificable')

  return { content, count: entries.length, unreadable }
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return [e.service, e.username, e.password].every(v => typeof v === 'string')
}

const contentKey = (e: Entry) => JSON.stringify([e.service, e.username, e.password, e.notes ?? ''])

// Importa un backup (nuevo con contraseña, o antiguo con la clave de la bóveda)
export async function importVault(
  username: string,
  content: string,
  vaultKey: CryptoKey,
  password: string
): Promise<{ count: number; skipped: number }> {
  let parsed: unknown
  try {
    parsed = JSON.parse(isPasswordBackup(content)
      ? await decryptBackup(content, password)
      : await decrypt(content.trim(), vaultKey))
  } catch {
    throw new Error("No s'ha pogut desxifrar el fitxer. La contrasenya o l'usuari són incorrectes.")
  }
  if (!Array.isArray(parsed) || !parsed.every(isEntry)) {
    throw new Error('El fitxer no conté una còpia vàlida.')
  }

  // Omitimos las claves idénticas a las que ya existen
  const userId = await getUserId(username)
  const seen = new Set((await getEntries(username, vaultKey)).entries.map(contentKey))
  const fresh = parsed.filter(entry => {
    const key = contentKey(entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  // Un único insert: o entran todas o no entra ninguna
  if (fresh.length > 0) {
    const rows = await Promise.all(fresh.map(async e => ({
      id: crypto.randomUUID(),
      user_id: userId,
      encrypted_data: await encrypt(
        JSON.stringify({ service: e.service, username: e.username, password: e.password, notes: e.notes ?? '' }),
        vaultKey
      ),
    })))
    const { error, duplicate } = await insertOnce('entries', rows)
    // Con ids recién generados, un duplicado es este mismo envío repetido
    if (error && !duplicate) throw new Error("No s'han pogut guardar les claus. Comprova la connexió.")
  }

  return { count: fresh.length, skipped: parsed.length - fresh.length }
}
