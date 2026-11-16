import { parseTwilioWebhook, isTwilioProvider } from '../_shared/twilio.ts'
import { verifyMetaSignature } from '../../../src/domain/whatsapp.ts'
import { checked, db, env, json } from '../_shared/whatsapp.ts'
import type { Contact, Inbound } from '../_shared/whatsapp.ts'
import { runWhatsAppJob } from '../_shared/whatsapp-job.ts'

declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void }
function startJob(client: ReturnType<typeof db>, message: Inbound, contact: Contact) {
  const task = runWhatsAppJob(client, message, contact)
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(task)
  return task
}

export async function handleWhatsAppWebhook(request: Request): Promise<Response> {
  try {
    if (request.method === 'GET' && new URL(request.url).searchParams.get('health') === '1') {
      // Report names only, never credential values. Useful when secrets were
      // accidentally configured in a frontend deployment instead of Supabase.
      const required = isTwilioProvider() ? ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_NUMBER', 'ANTHROPIC_API_KEY']
        : ['WHATSAPP_APP_SECRET', 'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_API_VERSION', 'ANTHROPIC_API_KEY']
      const missing = [...required, 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter((name) => !Deno.env.get(name))
      return json({ status: missing.length ? 'configuration_missing' : 'ready', provider: isTwilioProvider() ? 'twilio' : 'meta', missing }, missing.length ? 503 : 200)
    }
    if (request.method === 'GET' && !isTwilioProvider()) {
      const params = new URL(request.url).searchParams
      return params.get('hub.mode') === 'subscribe' && params.get('hub.verify_token') === env('WHATSAPP_VERIFY_TOKEN')
        ? new Response(params.get('hub.challenge') ?? '') : new Response('Forbidden', { status: 403 })
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 })
    if (Number(request.headers.get('content-length')) > 1_000_000) return json({}, 413)
    const raw = await request.text()
    if (raw.length > 1_000_000) return json({}, 413)
    let event
    if (isTwilioProvider()) {
      if (!request.headers.get('x-twilio-signature')) return json({ error: 'missing_twilio_signature' }, 401)
      if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return json({}, 415)
      const incoming = parseTwilioWebhook(raw, request.headers.get('x-twilio-signature'))
      if (!incoming) {
        console.warn('Twilio webhook authentication rejected: check Auth Token, public webhook URL, Account SID and receiving number.')
        return json({ error: 'invalid_twilio_signature_or_sender', hint: 'Check the Twilio Auth Token, exact webhook URL, Account SID and WhatsApp receiving number.' }, 401)
      }
      event = { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [incoming] } }] }] }
    } else {
      if (!await verifyMetaSignature(raw, request.headers.get('x-hub-signature-256'), env('WHATSAPP_APP_SECRET'))) return json({}, 401)
      event = JSON.parse(raw)
    }
    if (event.object !== 'whatsapp_business_account') return json({ received: true })
    const client = db()
    for (const entry of event.entry ?? []) for (const change of entry.changes ?? []) {
      if (!isTwilioProvider() && change.value?.metadata?.phone_number_id !== env('WHATSAPP_PHONE_NUMBER_ID')) continue
      for (const incoming of change.value.messages ?? []) {
        if (typeof incoming.id !== 'string' || !/^[1-9]\d{7,14}$/.test(incoming.from)) continue
        let contact = checked(await client.from('whatsapp_contacts').select('*').eq('phone_number', incoming.from).maybeSingle()) as Contact | null
        if (!contact) continue
        // A signed Twilio retry has no original message timestamp. Do not let
        // already-queued deliveries reopen the reply window or relink a number.
        const duplicate = checked(await client.from('whatsapp_messages').select('*').eq('provider_message_id', incoming.id).maybeSingle()) as Inbound | null
        if (duplicate) {
          if (contact.verified_at && (!duplicate.reply_sent || duplicate.status !== 'completed')) {
            const task = startJob(client, duplicate, contact)
            if (typeof EdgeRuntime === 'undefined') await task
          }
          continue
        }
        const body = incoming.text?.body ?? ''
        const link = /^link ([a-f0-9]{32})$/i.exec(body.trim())
        if (!contact.verified_at) {
          if (!link) continue
          const linked = checked(await client.from('whatsapp_contacts').update({ verified_at: new Date().toISOString(), link_code: crypto.randomUUID().replaceAll('-', '') })
            .eq('id', contact.id).eq('link_code', link[1].toLowerCase()).gt('link_expires_at', new Date().toISOString()).select('*').maybeSingle())
          if (!linked) continue
          contact = linked as Contact
        }
        // Meta supplies event time; Twilio uses first webhook receipt time.
        const timestamp = Number(incoming.timestamp) * 1000
        if (!Number.isFinite(timestamp) || timestamp > Date.now() + 60_000 || timestamp < Date.now() - 24 * 3600_000) continue
        checked(await client.from('whatsapp_contacts').update({ last_inbound_at: new Date(timestamp).toISOString() }).eq('id', contact.id))
        contact.last_inbound_at = new Date(timestamp).toISOString()
        const membership = checked(await client.from('household_members').select('id').eq('household_id', contact.household_id).eq('user_id', contact.user_id).is('deleted_at', null))
        if (!membership?.length) continue
        const recent = await client.from('whatsapp_messages').select('id', { count: 'exact', head: true }).eq('contact_id', contact.id).gte('created_at', new Date(Date.now() - 3600_000).toISOString())
        if (recent.error) throw recent.error
        if ((recent.count ?? 0) >= 30) continue
        const stored = await client.from('whatsapp_messages').insert({ contact_id: contact.id, household_id: contact.household_id, provider_message_id: incoming.id,
          message_type: incoming.type, payload: incoming.type === 'image' ? { image: { id: incoming.image?.id } } : { text: { body: body.slice(0, 1000) } } }).select('*').single()
        if (stored.error && stored.error.code !== '23505') throw stored.error
        if (stored.data) {
          const task = startJob(client, stored.data as Inbound, contact)
          if (typeof EdgeRuntime === 'undefined') await task
        }
        // Acknowledge immediately; vision processing continues via waitUntil.
      }
    }
    return isTwilioProvider() ? new Response('<Response/>', { headers: { 'Content-Type': 'text/xml' } }) : json({ received: true })
  } catch { return json({ error: 'Webhook unavailable' }, 503) }
}

if (import.meta.main) Deno.serve(handleWhatsAppWebhook)
