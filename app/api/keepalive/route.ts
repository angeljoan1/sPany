import { supabase } from '@/lib/supabase'

// Lo llama el cron de Vercel para que Supabase registre actividad diaria.
// Solo lee: no puede modificar ni borrar nada.
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return new Response('Unauthorized', { status: 401 })
  }

  const { error } = await supabase.from('users').select('id').limit(1)
  if (error) {
    console.error('Keepalive:', error.message)
    return Response.json({ ok: false }, { status: 500 })
  }
  return Response.json({ ok: true })
}
