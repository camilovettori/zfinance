import { checked, processMessage } from './whatsapp.ts'
import type { db, Contact, Inbound } from './whatsapp.ts'

// The inbox is durable before this starts. Supabase keeps the task alive after
// Twilio receives its acknowledgement, without requiring a Phase 2 scheduler.
export async function runWhatsAppJob(client: ReturnType<typeof db>, message: Inbound, contact: Contact) {
  try {
    await processMessage(client, message, contact)
  } catch {
    try {
      // The transaction and completion status commit atomically. Reload before
      // reporting failure: the write may have succeeded despite a network error.
      const current = checked(await client.from('whatsapp_messages').select('*').eq('id', message.id).single()) as Inbound
      if (current.status !== 'completed') {
        const failed = checked(await client.from('whatsapp_messages').update({ status: 'completed', payload: {}, lease_until: null,
          reply: 'Could not process this message. Please check your planner and try again with a clear receipt photo.' })
          .eq('id', message.id).neq('status', 'completed').select('*').maybeSingle()) as Inbound | null
        if (failed) await processMessage(client, failed, contact)
      } else if (!current.reply_sent) {
        await processMessage(client, current, contact)
      }
    } catch {
      // No receipt contents, phone numbers or provider credentials in logs.
      console.error('WhatsApp job could not finish; its inbox record is retained for recovery.')
    }
  }
}
