import twilio from 'npm:twilio@6.2.0'

const required = (name: string) => {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`Missing ${name}`)
  return value
}
export const isTwilioProvider = () => (Deno.env.get('WHATSAPP_PROVIDER') ?? 'twilio') === 'twilio'
const whatsappNumber = () => required('TWILIO_WHATSAPP_NUMBER').replace(/^whatsapp:/, '')
export const twilioAuth = () => ({ Authorization: `Basic ${btoa(`${required('TWILIO_ACCOUNT_SID')}:${required('TWILIO_AUTH_TOKEN')}`)}` })

export function parseTwilioWebhook(raw: string, signature: string | null) {
  const params = new URLSearchParams(raw)
  // Twilio signs the public URL, not the internal Supabase gateway URL.
  const url = Deno.env.get('TWILIO_WEBHOOK_URL') ?? `${required('SUPABASE_URL').replace(/\/$/, '')}/functions/v1/whatsapp-webhook`
  if (!signature || !twilio.validateRequest(required('TWILIO_AUTH_TOKEN'), signature, url, Object.fromEntries(params))) return null
  if (params.get('AccountSid') !== required('TWILIO_ACCOUNT_SID') || params.get('To') !== `whatsapp:${whatsappNumber()}`) return null
  const from = params.get('From') ?? ''
  const id = params.get('MessageSid') ?? ''
  if (!/^whatsapp:\+[1-9]\d{7,14}$/.test(from) || !/^(SM|MM)[a-f0-9]{32}$/i.test(id)) return null
  const hasMedia = Number(params.get('NumMedia')) > 0
  const image = hasMedia && (params.get('MediaContentType0') ?? '').startsWith('image/')
  return { id: `twilio:${id}`, from: from.slice('whatsapp:+'.length), timestamp: String(Math.floor(Date.now() / 1000)),
    type: image ? 'image' : hasMedia ? 'unsupported' : 'text', text: { body: params.get('Body') ?? '' },
    image: { id: params.get('MediaUrl0') ?? '' } }
}

export async function sendTwilio(to: string, body: string, template: boolean) {
  const params = new URLSearchParams({ From: `whatsapp:${whatsappNumber()}`, To: `whatsapp:+${to}` })
  if (template) {
    params.set('ContentSid', required('TWILIO_REMINDER_CONTENT_SID'))
    params.set('ContentVariables', JSON.stringify({ '1': body.replace(/\s+/g, ' ').slice(0, 900) }))
  } else params.set('Body', body.slice(0, 1600))
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${required('TWILIO_ACCOUNT_SID')}/Messages.json`, {
    method: 'POST', headers: twilioAuth(), body: params, signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Twilio send failed (${response.status})`)
}

export async function downloadTwilioMedia(mediaUrl: string) {
  const url = new URL(mediaUrl)
  const prefix = `/2010-04-01/Accounts/${required('TWILIO_ACCOUNT_SID')}/Messages/`
  if (url.origin !== 'https://api.twilio.com' || url.username || url.password || !url.pathname.startsWith(prefix)
    || !/^(SM|MM)[a-f0-9]{32}\/Media\/ME[a-f0-9]{32}$/i.test(url.pathname.slice(prefix.length)) || url.search || url.hash) throw new Error('Invalid Twilio media URL')
  // Twilio redirects media to signed storage URLs. Never forward credentials there.
  let response = await fetch(url, { headers: twilioAuth(), redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const target = new URL(response.headers.get('location') ?? '')
    if (target.protocol !== 'https:' || target.username || target.password
      || !/(^|\.)(twilio\.com|twiliocdn\.com|amazonaws\.com)$/.test(target.hostname)) throw new Error('Invalid media redirect')
    response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
  }
  if (!response.ok) throw new Error(`Media download failed (${response.status})`)
  return response
}
