import { useEffect, useState, useId } from 'react'
import {
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  ImageIcon,
  Loader2,
  MessageCircle,
  Phone,
  Plus,
  RefreshCw,
  ScanLine,
  Send,
  Shield,
  Smartphone,
  Trash2,
  User,
  WifiOff,
  X,
} from 'lucide-react'
import type { AppState } from '@/domain/model'
import { getSupabaseClient } from '@/sync/supabase-client'

/* ── Types ───────────────────────────────────────────────── */

interface Contact {
  id: string
  member_name: string
  phone_number: string
  notifications_enabled: boolean
  reminder_time: string
  verified_at: string | null
  link_code: string
  link_expires_at: string
}

interface Scan {
  id: string
  created_at: string
  status: string
  reply: string | null
  transaction_id: string | null
}

/* ── Helpers ─────────────────────────────────────────────── */

function formatPhone(raw: string) {
  return '+' + raw.replace(/(\d{3})(\d{3})(\d+)/, '$1 $2 $3')
}

function StatusBadge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className="wa-badge"
      data-ok={ok}
    >
      <span className="wa-badge-dot" />
      {label}
    </span>
  )
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="wa-avatar">
      {name
        .split(' ')
        .slice(0, 2)
        .map((w) => w[0]?.toUpperCase() ?? '')
        .join('')}
    </span>
  )
}

/* ── Main component ──────────────────────────────────────── */

export function WhatsAppSettings({ state }: { state: AppState }) {
  const [contacts, setContacts] = useState<Contact[]>([])
  const [scans, setScans] = useState<Scan[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [available, setAvailable] = useState(false)
  const [showAddForm, setShowAddForm] = useState(false)

  /* form state */
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [account, setAccount] = useState(
    state.accounts.find((a) => !a.archived && a.currency === state.household.currency)?.id ?? '',
  )
  const [category, setCategory] = useState(
    state.categories.find((c) => !c.archived && !['Income', 'Receitas'].includes(c.group))?.id ??
      '',
  )
  const [consent, setConsent] = useState(false)

  const client = getSupabaseClient()
  const timeInputId = useId()

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!client) return
      const result = await client
        .from('whatsapp_contacts')
        .select('*')
        .eq('household_id', state.household.id)
      if (cancelled) return
      if (result.error) {
        setError(
          'WhatsApp setup is pending. Connect the HomeCoin business number to enable this feature.',
        )
        return
      }
      setAvailable(true)
      setContacts(result.data as Contact[])
      const history = await client
        .from('whatsapp_messages')
        .select('id,created_at,status,reply,transaction_id')
        .eq('household_id', state.household.id)
        .eq('message_type', 'image')
        .order('created_at', { ascending: false })
        .limit(10)
      if (!cancelled && !history.error) setScans(history.data as Scan[])
    })()
    return () => {
      cancelled = true
    }
  }, [client, state.household.id])

  /* ── actions ───────────────────────────────────────────── */

  const refresh = async () => {
    if (!client) return
    const result = await client
      .from('whatsapp_contacts')
      .select('*')
      .eq('household_id', state.household.id)
    if (result.error) throw new Error(result.error.message)
    setContacts(result.data as Contact[])
    const history = await client
      .from('whatsapp_messages')
      .select('id,created_at,status,reply,transaction_id')
      .eq('household_id', state.household.id)
      .eq('message_type', 'image')
      .order('created_at', { ascending: false })
      .limit(10)
    if (history.error) throw new Error(history.error.message)
    setScans(history.data as Scan[])
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await action()
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save WhatsApp settings.')
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    const normalized = phone.replace(/[+\s()-]/g, '')
    if (!/^[1-9]\d{7,14}$/.test(normalized))
      throw new Error('Enter an international number, for example +353…')
    if (!name.trim() || !account || !category || !consent)
      throw new Error('Complete all fields and confirm consent.')
    const result = await client!.from('whatsapp_contacts').insert({
      household_id: state.household.id,
      member_name: name.trim(),
      phone_number: normalized,
      account_id: account,
      category_id: category,
    })
    if (result.error)
      throw new Error(
        result.error.code === '23505' ? 'This number is already registered.' : result.error.message,
      )
    setPhone('')
    setName('')
    setConsent(false)
    setShowAddForm(false)
  }

  const toggleReminder = (contact: Contact, enabled: boolean) =>
    run(async () => {
      const result = await client!
        .from('whatsapp_contacts')
        .update({ notifications_enabled: enabled })
        .eq('id', contact.id)
      if (result.error) throw result.error
    })

  const updateTime = (contact: Contact, time: string) =>
    run(async () => {
      const result = await client!
        .from('whatsapp_contacts')
        .update({ reminder_time: time })
        .eq('id', contact.id)
      if (result.error) throw result.error
    })

  const disconnect = (contact: Contact) => {
    if (
      !window.confirm(
        `Disconnect ${contact.member_name}?\n\nWhatsApp message history will be removed but financial transactions are preserved.`,
      )
    )
      return
    void run(async () => {
      const result = await client!.from('whatsapp_contacts').delete().eq('id', contact.id)
      if (result.error) throw result.error
    })
  }

  const sendTest = (contact: Contact) =>
    run(async () => {
      const result = await client!.functions.invoke('whatsapp-test', {
        body: { contactId: contact.id },
      })
      if (result.error)
        throw new Error(
          'Test failed. Send help from WhatsApp first and check server configuration.',
        )
    })

  /* ── counters ──────────────────────────────────────────── */

  const verified = contacts.filter((c) => c.verified_at)
  const remindersOn = verified.filter((c) => c.notifications_enabled)

  /* ── render ────────────────────────────────────────────── */

  return (
    <section className="wa-root" aria-labelledby="whatsapp-title">
      {/* ── Header ─────────────────────────────────── */}
      <div className="wa-header">
        <div className="wa-header-icon">
          <MessageCircle size={24} />
        </div>
        <div className="wa-header-text">
          <h2 id="whatsapp-title">WhatsApp Bot</h2>
          <p>Receipt scanning, expense tracking &amp; bill reminders via WhatsApp.</p>
        </div>
        <button
          type="button"
          className="wa-refresh"
          disabled={busy}
          title="Refresh"
          onClick={() => void run(async () => {})}
        >
          <RefreshCw size={16} className={busy ? 'wa-spin' : ''} />
        </button>
      </div>

      {/* ── Status bar ─────────────────────────────── */}
      {available ? (
        <div className="wa-status-bar">
          <div className="wa-status-item">
            <Smartphone size={14} />
            <span>
              {verified.length} connected{verified.length !== 1 ? '' : ''}
            </span>
          </div>
          <div className="wa-status-item">
            <Bell size={14} />
            <span>
              {remindersOn.length} reminder{remindersOn.length !== 1 ? 's' : ''} active
            </span>
          </div>
          <div className="wa-status-item">
            <ScanLine size={14} />
            <span>{scans.length} recent scan{scans.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
      ) : null}

      {/* ── Errors ─────────────────────────────────── */}
      {!client ? (
        <div className="wa-notice">
          <WifiOff size={16} />
          Sign in to cloud sync to connect WhatsApp.
        </div>
      ) : null}
      {error ? (
        <div className="wa-notice wa-notice-error" role="alert">
          {error}
        </div>
      ) : null}

      {/* ── Contact cards ──────────────────────────── */}
      {available ? (
        <div className="wa-sections">
          {/* ── Connected numbers ────────────────── */}
          <div className="wa-section">
            <div className="wa-section-header">
              <Phone size={16} />
              <h3>Connected numbers</h3>
              <button
                type="button"
                className="wa-add-btn"
                onClick={() => setShowAddForm(!showAddForm)}
                title={showAddForm ? 'Cancel' : 'Add number'}
              >
                {showAddForm ? <X size={16} /> : <Plus size={16} />}
                {showAddForm ? 'Cancel' : 'Add number'}
              </button>
            </div>

            {contacts.length === 0 && !showAddForm ? (
              <div className="wa-empty">
                <Smartphone size={28} />
                <p>No numbers linked yet.</p>
                <button
                  type="button"
                  className="button-primary"
                  style={{ padding: '0.65rem 1.2rem', fontSize: '0.84rem' }}
                  onClick={() => setShowAddForm(true)}
                >
                  <Plus size={15} />
                  Link your first number
                </button>
              </div>
            ) : null}

            {contacts.map((contact) => (
              <article key={contact.id} className="wa-contact-card">
                <div className="wa-contact-top">
                  <Avatar name={contact.member_name} />
                  <div className="wa-contact-info">
                    <strong>{contact.member_name}</strong>
                    <span className="wa-contact-phone">{formatPhone(contact.phone_number)}</span>
                  </div>
                  <StatusBadge
                    ok={!!contact.verified_at}
                    label={contact.verified_at ? 'Connected' : 'Pending'}
                  />
                </div>

                {!contact.verified_at ? (
                  /* ── Verification instructions ── */
                  <div className="wa-verify-box">
                    <Shield size={16} />
                    <div>
                      <p>
                        Send <code className="wa-code">link {contact.link_code}</code> from this
                        number to the HomeCoin WhatsApp number.
                      </p>
                      <p className="wa-verify-expires">
                        Expires:{' '}
                        {new Date(contact.link_expires_at).toLocaleTimeString(
                          state.settings.locale,
                        )}
                        . If expired, disconnect and link again.
                      </p>
                    </div>
                  </div>
                ) : (
                  /* ── Reminder controls ────────── */
                  <div className="wa-controls">
                    <label className="wa-toggle-row">
                      <input
                        type="checkbox"
                        checked={contact.notifications_enabled}
                        disabled={busy}
                        onChange={(e) => toggleReminder(contact, e.target.checked)}
                      />
                      <span className="wa-toggle-track">
                        <span className="wa-toggle-thumb" />
                      </span>
                      <span className="wa-toggle-label">
                        {contact.notifications_enabled ? (
                          <Bell size={14} />
                        ) : (
                          <BellOff size={14} />
                        )}
                        Daily bill reminders
                      </span>
                    </label>

                    {contact.notifications_enabled ? (
                      <label className="wa-time-row" htmlFor={timeInputId + contact.id}>
                        <Clock size={14} />
                        <span>Remind at</span>
                        <input
                          id={timeInputId + contact.id}
                          type="time"
                          className="wa-time-input"
                          value={contact.reminder_time.slice(0, 5)}
                          disabled={busy}
                          onChange={(e) => {
                            if (e.target.value) updateTime(contact, e.target.value)
                          }}
                        />
                        <span className="wa-tz">Europe/Dublin</span>
                      </label>
                    ) : null}

                    <div className="wa-contact-actions">
                      <button
                        type="button"
                        className="button-secondary wa-action-btn"
                        disabled={busy}
                        onClick={() => sendTest(contact)}
                      >
                        <Send size={14} />
                        Test message
                      </button>
                      <button
                        type="button"
                        className="wa-action-btn wa-action-danger"
                        disabled={busy}
                        onClick={() => disconnect(contact)}
                      >
                        <Trash2 size={14} />
                        Disconnect
                      </button>
                    </div>
                  </div>
                )}
              </article>
            ))}

            {/* ── Add number form ──────────────── */}
            {showAddForm ? (
              <form
                className="wa-add-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run(save)
                }}
              >
                <div className="wa-form-row">
                  <label className="wa-form-field">
                    <User size={14} />
                    <span>Name</span>
                    <input
                      className="input"
                      value={name}
                      maxLength={120}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. Camilo"
                      required
                      autoComplete="name"
                    />
                  </label>
                  <label className="wa-form-field">
                    <Phone size={14} />
                    <span>WhatsApp number</span>
                    <input
                      className="input"
                      type="tel"
                      placeholder="+353 83 048 3222"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      required
                      autoComplete="tel"
                    />
                  </label>
                </div>
                <div className="wa-form-row">
                  <label className="wa-form-field">
                    <span>Default account</span>
                    <select
                      className="select"
                      value={account}
                      onChange={(e) => setAccount(e.target.value)}
                      required
                    >
                      {state.accounts
                        .filter((a) => !a.archived && a.currency === state.household.currency)
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} ({a.currency})
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="wa-form-field">
                    <span>Default category</span>
                    <select
                      className="select"
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      required
                    >
                      {state.categories
                        .filter((c) => !c.archived && !['Income', 'Receitas'].includes(c.group))
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </select>
                  </label>
                </div>
                <label className="wa-consent">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(e) => setConsent(e.target.checked)}
                    required
                  />
                  <span>
                    I own this number and agree to send receipt images to Anthropic for AI
                    extraction. HomeCoin will record valid receipts as paid expenses.
                  </span>
                </label>
                <button className="button-primary wa-submit" type="submit" disabled={busy}>
                  {busy ? (
                    <Loader2 size={16} className="wa-spin" />
                  ) : (
                    <Smartphone size={16} />
                  )}
                  {busy ? 'Linking…' : 'Create verification code'}
                </button>
              </form>
            ) : null}
          </div>

          {/* ── Recent scans ─────────────────────── */}
          <div className="wa-section">
            <div className="wa-section-header">
              <ImageIcon size={16} />
              <h3>Recent receipt scans</h3>
              <span className="wa-scan-count">{scans.length}</span>
            </div>

            {scans.length ? (
              <div className="wa-scan-list">
                {scans.map((scan) => (
                  <div key={scan.id} className="wa-scan-item" data-status={scan.status}>
                    <div className="wa-scan-icon">
                      {scan.status === 'completed' ? (
                        <CheckCircle2 size={16} />
                      ) : (
                        <Loader2 size={16} className="wa-spin" />
                      )}
                    </div>
                    <div className="wa-scan-body">
                      <time className="wa-scan-time">
                        {new Date(scan.created_at).toLocaleString(state.settings.locale, {
                          day: 'numeric',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </time>
                      <p className="wa-scan-reply">
                        {scan.reply ?? 'Processing receipt…'}
                      </p>
                    </div>
                    <StatusBadge ok={scan.status === 'completed'} label={scan.status} />
                  </div>
                ))}
              </div>
            ) : (
              <div className="wa-empty wa-empty-sm">
                <ScanLine size={22} />
                <p>Send a receipt photo in WhatsApp — it will appear here.</p>
              </div>
            )}
          </div>

          {/* ── How it works ─────────────────────── */}
          <details className="wa-help">
            <summary>How does it work?</summary>
            <div className="wa-help-content">
              <div className="wa-help-step">
                <span className="wa-step-num">1</span>
                <div>
                  <strong>Link your number</strong>
                  <p>Add your phone and verify it with the code you receive.</p>
                </div>
              </div>
              <div className="wa-help-step">
                <span className="wa-step-num">2</span>
                <div>
                  <strong>Send receipts</strong>
                  <p>
                    Snap a photo of any receipt and send it to HomeCoin on WhatsApp. AI extracts the
                    details and records the expense.
                  </p>
                </div>
              </div>
              <div className="wa-help-step">
                <span className="wa-step-num">3</span>
                <div>
                  <strong>Get daily reminders</strong>
                  <p>
                    Enable reminders to receive a summary of upcoming bills every day at your
                    preferred time.
                  </p>
                </div>
              </div>
              <div className="wa-help-step">
                <span className="wa-step-num">4</span>
                <div>
                  <strong>Quick commands</strong>
                  <p>
                    Send <code>balance</code> to check your accounts, <code>undo</code> to reverse
                    the last expense, or <code>help</code> for all commands.
                  </p>
                </div>
              </div>
            </div>
          </details>
        </div>
      ) : null}
    </section>
  )
}
