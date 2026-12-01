import { createClient } from '@supabase/supabase-js'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!

export const supabase = createClient(supabaseUrl, supabaseAnonKey)

const DUPLICATE_KEY = '23505'

// Inserta claves con ids generados aquí. El navegador puede reenviar un POST por su cuenta si
// se corta la conexión: con el id fijado, la clave primaria rechaza la copia.
export async function insertEntriesOnce(rows: { id: string; user_id: string; encrypted_data: string }[]) {
  const { error } = await supabase.from('entries').insert(rows)
  return { error, duplicate: error?.code === DUPLICATE_KEY }
}
