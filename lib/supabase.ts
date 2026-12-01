import { createClient } from '@supabase/supabase-js'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!

export const supabase = createClient(supabaseUrl, supabaseAnonKey)

const DUPLICATE_KEY = '23505'
const INVALID_ID_TYPE = '22P02'

// Inserta con ids generados aquí. El navegador puede reenviar un POST por su cuenta si se
// corta la conexión: con el id fijado, la clave primaria rechaza la copia.
export async function insertOnce(
  table: 'users' | 'entries',
  rows: (Record<string, string> & { id: string })[]
) {
  const { error } = await supabase.from(table).insert(rows)
  if (error?.code !== INVALID_ID_TYPE) {
    return { error, duplicate: error?.code === DUPLICATE_KEY, idsUsed: true }
  }

  // La tabla no usa UUID: dejamos que ella genere los ids
  const withoutIds = rows.map(row => Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'id')))
  const fallback = await supabase.from(table).insert(withoutIds)
  return { error: fallback.error, duplicate: false, idsUsed: false }
}
