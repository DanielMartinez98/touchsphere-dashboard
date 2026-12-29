// Gmail, for the work corner: several accounts, read on the device, marked
// read, and filtered by the labels the user already keeps in Gmail.
//
// OAUTH RATHER THAN A STORED PASSWORD. The alternative was IMAP with app
// passwords, which needs no Google Cloud project at all — but it puts a
// password that unlocks the whole mailbox in a file on the volume, and the
// user chose the sign-in that never stores one. What is stored instead is a
// refresh token per account, scoped to `gmail.modify`: enough to read and to
// flip the UNREAD label, and nothing else. Revoking it is one click in the
// Google account page rather than a password change.
//
// FILTERS ARE GMAIL'S OWN. Nothing here invents a taxonomy: the label list
// comes straight from the API, which is the same set the Gmail web interface
// shows — the system ones (INBOX, STARRED, IMPORTANT, the CATEGORY_* tabs)
// and every label the user made. Selecting one is a `labelIds` filter, and
// the search box takes Gmail's own query syntax, so "from:bank is:unread"
// means there what it means in Gmail.
//
// Tokens live in `mail.json` in $CACHE_DIR, written 0600. The client id and
// secret live beside them rather than in the environment, because the user
// pastes them into Settings on a device with no keyboard-friendly shell.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'

const AUTH_URL  = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const API       = 'https://gmail.googleapis.com/gmail/v1/users/me'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'

/**
 * `gmail.modify` is read plus label changes — which is what "mark as read"
 * is, since read/unread is the UNREAD label — and it cannot delete
 * permanently. Deliberately not `gmail.readonly`: that would make the
 * mark-as-read this feature was asked for impossible. `gmail.send` was added
 * when replying was asked for; it sends and nothing else. An account signed
 * in before it was added carries only the first scope (Google records what
 * was granted in the token answer, kept as `scopes`), and replying from it
 * says to sign in again rather than failing with a bare 403.
 */
const SCOPE_MODIFY = 'https://www.googleapis.com/auth/gmail.modify'
const SCOPE_SEND   = 'https://www.googleapis.com/auth/gmail.send'
const SCOPE = `${SCOPE_MODIFY} ${SCOPE_SEND}`

/** Whether this account's grant allows sending. Unknown (an older grant) counts as no. */
export function canSend(email: string): boolean {
  const a = read().accounts.find(x => x.email === email)
  return !!a?.scopes && (a.scopes.includes(SCOPE_SEND) || a.scopes.includes('https://mail.google.com/'))
}

export interface MailAccount {
  /** The address, from Gmail's own profile — never typed by the user. */
  email:        string
  refreshToken: string
  addedAt:      string
  /** Hidden from the corner without being signed out. */
  muted?:       boolean
  /** The scopes Google says were granted, space-separated. Absent on grants made before it was recorded. */
  scopes?:      string
}

interface Store {
  clientId:     string
  clientSecret: string
  accounts:     MailAccount[]
}

const EMPTY: Store = { clientId: '', clientSecret: '', accounts: [] }

function file(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'mail.json')
}

function read(): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Store>
    return {
      clientId:     typeof raw.clientId === 'string' ? raw.clientId : '',
      clientSecret: typeof raw.clientSecret === 'string' ? raw.clientSecret : '',
      accounts: Array.isArray(raw.accounts)
        ? raw.accounts.filter((a): a is MailAccount =>
            !!a && typeof a.email === 'string' && typeof a.refreshToken === 'string')
        : [],
    }
  } catch {
    return { ...EMPTY, accounts: [] }
  }
}

function write(next: Store): void {
  const dir = path.dirname(file())
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    // 0600 before anything is in it: refresh tokens are credentials, and a
    // world-readable moment between write and chmod is a real one.
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, p)
    fs.chmodSync(p, 0o600)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[mail] failed to save:', err)
  }
}

/** Whether the corner should exist at all: an app registered and at least one account. */
export function mailEnabled(): boolean {
  const s = read()
  return !!(s.clientId && s.clientSecret && s.accounts.length > 0)
}

/** Whether the Google app is registered — the half the user does once. */
export function mailConfigured(): boolean {
  const s = read()
  return !!(s.clientId && s.clientSecret)
}

export function mailAccounts(): { email: string; addedAt: string; muted: boolean; canSend: boolean }[] {
  return read().accounts.map(a => ({ email: a.email, addedAt: a.addedAt, muted: a.muted === true , canSend: canSend(a.email)}))
}

/**
 * Store the Google app, refusing anything that plainly is not one.
 *
 * The three fields on that Settings page are a redirect URI to copy OUT and
 * two to paste IN, and the first thing that happened in the wild was the
 * redirect URI landing in the client id box. Google's answer to that is an
 * error page whose only detail is "flowName=GeneralOAuthFlow", which tells
 * nobody anything — so the shape is checked here, where a real sentence can
 * be said about it. A client id always ends in .apps.googleusercontent.com
 * and a secret never looks like a URL.
 */
export function setClientApp(clientId: string, clientSecret: string): void {
  const id = clientId.trim()
  const secret = clientSecret.trim()
  if (id && !/\.apps\.googleusercontent\.com$/.test(id)) {
    throw new Error(
      /^https?:/i.test(id)
        ? 'That looks like the redirect URI, not the client ID. The redirect URI is the one to ' +
          'copy OUT of here and paste INTO Google. The client ID comes back from Google and ' +
          'ends in .apps.googleusercontent.com'
        : 'That is not a Google client ID — it should end in .apps.googleusercontent.com',
    )
  }
  if (secret && /^https?:/i.test(secret)) {
    throw new Error('That looks like a URL, not the client secret. The secret is the short random string Google shows beside the client ID.')
  }
  const s = read()
  s.clientId = id
  s.clientSecret = secret
  write(s)
  console.log(`[mail] Google app ${s.clientId ? 'set' : 'cleared'}`)
}

export function clientIdOnly(): string {
  return read().clientId
}

/**
 * The registered Google app, for another sign-in on this server that can share
 * it (AdMob, in ads.ts). Server-side only: the secret never goes on the wire.
 */
export function googleClientApp(): { clientId: string; clientSecret: string } | null {
  const s = read()
  return s.clientId && s.clientSecret ? { clientId: s.clientId, clientSecret: s.clientSecret } : null
}

export function setMuted(email: string, muted: boolean): void {
  const s = read()
  const a = s.accounts.find(x => x.email === email)
  if (!a) return
  a.muted = muted
  write(s)
}

/**
 * Forget an account, and tell Google to forget us too.
 *
 * Revoking rather than only deleting the row: a refresh token that is dropped
 * from a file but never revoked keeps working forever, and the point of
 * "remove this account" is that it stops working.
 */
export async function removeAccount(email: string): Promise<boolean> {
  const s = read()
  const a = s.accounts.find(x => x.email === email)
  if (!a) return false
  s.accounts = s.accounts.filter(x => x.email !== email)
  write(s)
  tokens.delete(email)
  try {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: a.refreshToken }),
    })
  } catch (err) {
    console.warn('[mail] revoke failed (the row is gone anyway):', err instanceof Error ? err.message : err)
  }
  console.log(`[mail] removed ${email}`)
  return true
}

// ── The sign-in dance ────────────────────────────────────────────────────────

/**
 * Where to send the browser, and the state to check on the way back.
 *
 * `access_type=offline` with `prompt=consent` is what makes Google return a
 * REFRESH token: without both, a second sign-in for the same account returns
 * an access token only, and the account works until it silently expires an
 * hour later.
 */
export function authUrl(redirectUri: string, state: string): string {
  const s = read()
  if (!s.clientId) throw new Error('no Google app is registered yet')
  const qs = new URLSearchParams({
    client_id: s.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  })
  return `${AUTH_URL}?${qs}`
}

/** Finish the dance: swap the code for tokens, ask who it is, and store it. */
export async function completeSignIn(code: string, redirectUri: string): Promise<string> {
  const s = read()
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: s.clientId, client_secret: s.clientSecret,
      redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
  })
  const j = await res.json() as { access_token?: string; refresh_token?: string; scope?: string; error_description?: string; error?: string }
  if (!res.ok || !j.access_token) {
    throw new Error(j.error_description ?? j.error ?? `Google answered ${res.status}`)
  }
  if (!j.refresh_token) {
    throw new Error(
      'Google returned no refresh token. Remove this app from your account\'s third-party ' +
      'access list and sign in again, so the consent screen is shown afresh.',
    )
  }
  const profile = await fetch(`${API}/profile`, {
    headers: { authorization: `Bearer ${j.access_token}` },
  }).then(r => r.json() as Promise<{ emailAddress?: string }>)
  const email = profile.emailAddress
  if (!email) throw new Error('signed in, but Gmail would not say which address it was')

  const store = read()
  store.accounts = store.accounts.filter(a => a.email !== email)
  store.accounts.push({
    email, refreshToken: j.refresh_token, addedAt: new Date().toISOString(),
    ...(j.scope ? { scopes: j.scope } : {}),
  })
  write(store)
  tokens.set(email, { token: j.access_token, until: Date.now() + 55 * 60_000 })
  console.log(`[mail] signed in ${email} (${store.accounts.length} account(s))`)
  return email
}

// ── Talking to Gmail ─────────────────────────────────────────────────────────

/** Access tokens live an hour; keep them until five minutes before that. */
const tokens = new Map<string, { token: string; until: number }>()

async function accessToken(email: string): Promise<string> {
  const cached = tokens.get(email)
  if (cached && cached.until > Date.now()) return cached.token
  const s = read()
  const acct = s.accounts.find(a => a.email === email)
  if (!acct) throw new Error(`${email} is not signed in`)
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: s.clientId, client_secret: s.clientSecret,
      refresh_token: acct.refreshToken, grant_type: 'refresh_token',
    }),
  })
  const j = await res.json() as { access_token?: string; expires_in?: number; error?: string; error_description?: string }
  if (!res.ok || !j.access_token) {
    // A refresh token that Google has stopped honouring (revoked, password
    // changed, six months idle) is not a transient failure — say which account
    // needs signing in again rather than retrying forever.
    throw new Error(`${email} needs signing in again (${j.error_description ?? j.error ?? res.status})`)
  }
  const until = Date.now() + Math.max(60, (j.expires_in ?? 3600) - 300) * 1000
  tokens.set(email, { token: j.access_token, until })
  return j.access_token
}

async function api<T>(email: string, pathname: string, init?: RequestInit, attempt = 0): Promise<T> {
  const token = await accessToken(email)
  const res = await fetch(`${API}${pathname}`, {
    ...init,
    headers: { ...(init?.headers ?? {}), authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  // Gmail meters per second and a page of the list is a list call plus one
  // metadata call per row, which a fast tap through two tabs can push over.
  // The answer is "wait a moment", which is what this does, once, rather than
  // a 502 on a tab the user just opened.
  if ((res.status === 429 || res.status === 503) && attempt < 2) {
    const wait = Math.min(5000, (Number(res.headers.get('retry-after')) || 1.5) * 1000)
    await res.text().catch(() => '')
    await new Promise<void>(r => setTimeout(r, wait))
    return api<T>(email, pathname, init, attempt + 1)
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    let detail = body.slice(0, 200)
    try {
      const j = JSON.parse(body) as { error?: { message?: string } }
      if (j.error?.message) detail = j.error.message
    } catch { /* not JSON */ }
    throw new Error(`Gmail answered ${res.status}: ${detail}`)
  }
  return res.json() as Promise<T>
}

/**
 * Several GETs in ONE request, through Gmail's batch endpoint.
 *
 * A page of the list used to be a list call plus one call per row, and opening
 * each message one more: thirty-odd round trips to Google for a tab glanced
 * at once. Gmail takes up to 100 requests in a multipart/mixed body and
 * answers them in one; each part still counts against the per-user quota, so
 * the win is round trips and wall-clock time, not quota. A part that failed
 * (a 429 on one item is possible) comes back null and is fetched on its own
 * by the caller, with api()'s retry, so a batch is never worse than before.
 */
const BATCH_URL = 'https://gmail.googleapis.com/batch/gmail/v1'
async function gmailBatch<T>(email: string, paths: string[]): Promise<(T | null)[]> {
  const out: (T | null)[] = paths.map(() => null)
  if (paths.length === 0) return out
  const token = await accessToken(email)
  const boundary = `ts_batch_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const body = paths.map((p, i) =>
    `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <item${i}>\r\n\r\n` +
    `GET /gmail/v1/users/me${p}\r\n\r\n`).join('') + `--${boundary}--\r\n`
  const res = await fetch(BATCH_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/mixed; boundary=${boundary}` },
    body,
  })
  if (!res.ok) {
    // The whole batch refused (auth, a 429 on the batch itself): leave every
    // item null so the caller falls back to one call each.
    await res.text().catch(() => '')
    return out
  }
  const reply = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(res.headers.get('content-type') ?? '')
  const rb = reply?.[1] ?? reply?.[2]
  const text = await res.text()
  if (!rb) return out
  for (const part of text.split(`--${rb}`)) {
    const id = /Content-ID:\s*<response-item(\d+)>/i.exec(part)
    const status = /HTTP\/[\d.]+\s+(\d{3})/.exec(part)
    if (!id || !status || status[1] !== '200') continue
    // The inner response: status line, its headers, a blank line, the JSON.
    const rest = part.slice(status.index)
    const gap = /\r?\n\r?\n/.exec(rest)
    const json = (gap ? rest.slice(gap.index) : rest).trim()
    try { out[Number(id[1])] = JSON.parse(json) as T } catch { /* left null, refetched */ }
  }
  return out
}

/** gmailBatch in chunks Gmail is comfortable with, then one call each for what it dropped. */
async function getMany<T>(email: string, paths: string[]): Promise<T[]> {
  const got: (T | null)[] = []
  for (let i = 0; i < paths.length; i += 25) {
    got.push(...await gmailBatch<T>(email, paths.slice(i, i + 25)).catch(() => paths.slice(i, i + 25).map(() => null)))
  }
  return Promise.all(got.map((g, i) => g ?? api<T>(email, paths[i]!)))
}

export interface MailLabel {
  id:     string
  name:   string
  /** 'system' for INBOX, STARRED, the CATEGORY_* tabs; 'user' for the user's own. */
  type:   string
  unread: number
  total:  number
}

/**
 * The label list, which IS the filter list.
 *
 * Sorted the way Gmail's own sidebar reads rather than alphabetically: the
 * places you go first, then the category tabs, then everything the user made.
 * Names are prettied only for the system ones, whose API ids are shouty
 * (`CATEGORY_PERSONAL`).
 */
const SYSTEM_ORDER = ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH']
const PRETTY: Record<string, string> = {
  INBOX: 'Inbox', UNREAD: 'Unread', STARRED: 'Starred', IMPORTANT: 'Important',
  SENT: 'Sent', DRAFT: 'Drafts', SPAM: 'Spam', TRASH: 'Bin',
  CATEGORY_PERSONAL: 'Primary', CATEGORY_SOCIAL: 'Social', CATEGORY_PROMOTIONS: 'Promotions',
  CATEGORY_UPDATES: 'Updates', CATEGORY_FORUMS: 'Forums',
}

export async function listLabels(email: string): Promise<MailLabel[]> {
  const j = await api<{ labels?: { id: string; name: string; type?: string }[] }>(email, '/labels')
  const labels = j.labels ?? []
  // Counts come one call each, so only for the ones worth a badge: everything
  // except the noisy archives.
  const wanted = labels.filter(l => l.id !== 'CHAT' && l.id !== 'SENT' && l.id !== 'DRAFT' && l.id !== 'TRASH')
  const detailed = await Promise.all(wanted.map(async l => {
    try {
      const d = await api<{ messagesTotal?: number; messagesUnread?: number }>(email, `/labels/${encodeURIComponent(l.id)}`)
      return { ...l, unread: d.messagesUnread ?? 0, total: d.messagesTotal ?? 0 }
    } catch {
      return { ...l, unread: 0, total: 0 }
    }
  }))
  const rank = (l: { id: string; type?: string }) => {
    const sys = SYSTEM_ORDER.indexOf(l.id)
    if (sys >= 0) return sys
    if (l.id.startsWith('CATEGORY_')) return 100 + Object.keys(PRETTY).indexOf(l.id)
    return 1000
  }
  return detailed
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .map(l => ({
      id: l.id,
      name: PRETTY[l.id] ?? l.name,
      type: l.type === 'system' ? 'system' : 'user',
      unread: l.unread,
      total: l.total,
    }))
}

export interface MailSummary {
  id:       string
  threadId: string
  account:  string
  from:     string
  fromName: string
  subject:  string
  snippet:  string
  date:     string
  unread:   boolean
  starred:  boolean
  labels:   string[]
  /**
   * Sent by a machine to a list: it carries a List-Unsubscribe header or a
   * bulk/list Precedence. Gmail's categories catch most marketing, but a
   * measured look at this mailbox's Primary and Updates tabs found sale
   * countdowns and "don't miss out" mail in both, and this header is the one
   * thing every one of them shares that a bank alert or a security warning
   * never has. The panel hides these in the tabs meant for people.
   */
  bulk:     boolean
}

/** Marketing by its own words, for the rows the header test alone leaves through. */
const PROMO_SUBJECT = /(\d+\s*%\s*(off|de descuento)|\bsale\b|\bdeal|\boferta|\bpromo|last call|don'?t miss|ends (tonight|soon|today)|limited time|free shipping|\bcoupon|\bdescuento|hurry|final hours|flash sale|black friday|cyber monday|newsletter)/i

function header(headers: { name?: string; value?: string }[] | undefined, want: string): string {
  return headers?.find(h => (h.name ?? '').toLowerCase() === want)?.value ?? ''
}

/** "Jane Doe <jane@x.com>" → the two halves, without a MIME parser for one line. */
function splitFrom(raw: string): { name: string; address: string } {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(raw)
  if (m) return { name: (m[1] ?? '').replace(/^"|"$/g, '').trim() || m[2]!, address: m[2]! }
  return { name: raw.trim(), address: raw.trim() }
}

type RawMessage = {
  id: string; threadId: string; snippet?: string; internalDate?: string
  labelIds?: string[]; payload?: Part
}

const LIST_HEADERS = ['From', 'Subject', 'Date', 'List-Unsubscribe', 'Precedence']

function toSummary(email: string, m: RawMessage): MailSummary {
  const headers = m.payload?.headers
  const from = splitFrom(header(headers, 'from'))
  const subject = header(headers, 'subject') || '(no subject)'
  const listy = !!header(headers, 'list-unsubscribe')
    || /\b(bulk|list)\b/i.test(header(headers, 'precedence'))
  const labels = m.labelIds ?? []
  return {
    id: m.id,
    threadId: m.threadId,
    account: email,
    from: from.address,
    fromName: from.name,
    subject,
    snippet: (m.snippet ?? '').slice(0, 300),
    date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : '',
    unread: labels.includes('UNREAD'),
    starred: labels.includes('STARRED'),
    labels,
    // Promotions is bulk by definition; elsewhere a list header AND a
    // sales-pitch subject, so a bank's newsletter-shaped statement notice
    // (list header, plain subject) stays in view.
    bulk: labels.includes('CATEGORY_PROMOTIONS') || (listy && PROMO_SUBJECT.test(subject)),
  }
}

/**
 * Bodies ride along with the list only up to this size of HTML. Most mail in
 * the people tabs is a few kilobytes; a newsletter can be half a megabyte, and
 * twenty-five of those on a phone is not a list any more. A message over it is
 * fetched when it is opened, as before.
 */
const LIST_BODY_MAX_HTML = 150_000

export async function listMessages(
  email: string,
  opts: { labelIds?: string[]; q?: string; limit?: number; pageToken?: string; bodies?: boolean } = {},
): Promise<{ messages: MailSummary[]; nextPageToken?: string; bodies?: Record<string, MailBody> }> {
  const qs = new URLSearchParams({ maxResults: String(Math.min(50, Math.max(1, opts.limit ?? 25))) })
  for (const id of opts.labelIds ?? []) qs.append('labelIds', id)
  if (opts.q) qs.set('q', opts.q)
  if (opts.pageToken) qs.set('pageToken', opts.pageToken)

  const list = await api<{ messages?: { id: string }[]; nextPageToken?: string }>(
    email, `/messages?${qs}`)
  const ids = (list.messages ?? []).map(m => m.id)
  const next = list.nextPageToken ? { nextPageToken: list.nextPageToken } : {}

  if (!opts.bodies) {
    // Metadata only, all rows in one batched request.
    const meta = LIST_HEADERS.map(h => `metadataHeaders=${h}`).join('&')
    const raw = await getMany<RawMessage>(email, ids.map(id => `/messages/${id}?format=metadata&${meta}`))
    return { messages: raw.map(m => toSummary(email, m)), ...next }
  }

  // The whole page, bodies included, in one batched request: opening a
  // message from this page then costs Google nothing but the mark-read.
  const raw = await getMany<RawMessage>(email, ids.map(id => `/messages/${id}?format=full`))
  const bodies: Record<string, MailBody> = {}
  for (const m of raw) {
    const b = toBody(email, m)
    if (b.html.length <= LIST_BODY_MAX_HTML) bodies[m.id] = b
  }
  return { messages: raw.map(m => toSummary(email, m)), ...next, bodies }
}

export interface MailAttachment {
  /** Gmail's attachment id, for GET /messages/:id/attachments/:attId. */
  id:       string
  filename: string
  mimeType: string
  size:     number
  /** The Content-ID an HTML body refers to it by (`cid:…`), without the angle brackets. */
  cid?:     string
  /** Disposition inline: a picture placed in the body rather than a file on the end. */
  inline:   boolean
}

export interface MailBody extends MailSummary {
  to:   string
  cc:   string
  /** Plain text if the message has any, else text flattened out of the HTML. */
  text: string
  /**
   * The HTML body as sent, when there is one. The panel renders it in a
   * sandboxed frame with a content-security policy that allows no scripts
   * and, until asked, nothing from the web — so the formatting survives and
   * the tracking pixels do not load.
   */
  html: string
  /** True when the original was HTML and `text` is the flattening of it. */
  fromHtml: boolean
  attachments: MailAttachment[]
  /** Reply headers: the Message-ID to answer, the References chain, and where replies go. */
  messageId:  string
  references: string
  replyTo:    string
}

interface Part {
  mimeType?: string
  filename?: string
  body?: { data?: string; size?: number; attachmentId?: string }
  parts?: Part[]
  headers?: { name?: string; value?: string }[]
}

function decode(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
}

/** Walk the MIME tree for the first part of a type. Gmail nests multipart/alternative inside mixed. */
function findPart(part: Part | undefined, mime: string): Part | undefined {
  if (!part) return undefined
  if (part.mimeType === mime && part.body?.data) return part
  for (const p of part.parts ?? []) {
    const hit = findPart(p, mime)
    if (hit) return hit
  }
  return undefined
}

function collectAttachments(part: Part | undefined, out: MailAttachment[] = []): MailAttachment[] {
  if (!part) return out
  if (part.body?.attachmentId) {
    const cid = header(part.headers, 'content-id').replace(/^<|>$/g, '')
    const disposition = header(part.headers, 'content-disposition')
    const mimeType = part.mimeType ?? 'application/octet-stream'
    // A part with an attachment id and no filename is nearly always an inline
    // picture the HTML refers to by cid; it needs a name to be offered as a file.
    const filename = part.filename || (cid ? `${cid.split('@')[0]}.${(mimeType.split('/')[1] ?? 'bin').replace(/[^a-z0-9]/gi, '')}` : 'attachment')
    out.push({
      id: part.body.attachmentId,
      filename,
      mimeType,
      size: part.body.size ?? 0,
      ...(cid ? { cid } : {}),
      inline: /^inline/i.test(disposition) || (!!cid && !part.filename),
    })
  }
  for (const p of part.parts ?? []) collectAttachments(p, out)
  return out
}

/** One attachment's bytes. Gmail hands them back base64url-encoded. */
export async function getAttachment(email: string, id: string, attachmentId: string): Promise<Buffer> {
  const j = await api<{ data?: string; size?: number }>(
    email, `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`)
  return Buffer.from((j.data ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

/**
 * HTML to something readable on a 7" screen.
 *
 * Not a renderer and not trying to be: marketing mail is tables of tracking
 * pixels, and putting arbitrary remote HTML on a kiosk would load every one of
 * them. Scripts, styles and tags come out, entities are decoded, block edges
 * become line breaks, and what is left is the words.
 */
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .split('\n').map(l => l.trim()).join('\n')
    .trim()
}

export async function getMessage(email: string, id: string): Promise<MailBody> {
  return toBody(email, await api<RawMessage>(email, `/messages/${encodeURIComponent(id)}?format=full`))
}

function toBody(email: string, m: RawMessage): MailBody {
  const headers = m.payload?.headers
  const from = splitFrom(header(headers, 'from'))
  const plain = findPart(m.payload, 'text/plain')
  const htmlPart = findPart(m.payload, 'text/html')
  const html = htmlPart?.body?.data ? decode(htmlPart.body.data) : ''
  const text = plain?.body?.data ? decode(plain.body.data)
    : html ? htmlToText(html)
    : (m.snippet ?? '')

  return {
    id: m.id,
    threadId: m.threadId,
    account: email,
    from: from.address,
    fromName: from.name,
    to: header(headers, 'to'),
    cc: header(headers, 'cc'),
    subject: header(headers, 'subject') || '(no subject)',
    snippet: m.snippet ?? '',
    bulk: (m.labelIds ?? []).includes('CATEGORY_PROMOTIONS')
      || ((!!header(headers, 'list-unsubscribe') || /(bulk|list)/i.test(header(headers, 'precedence')))
          && PROMO_SUBJECT.test(header(headers, 'subject') || '')),
    date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : '',
    unread: (m.labelIds ?? []).includes('UNREAD'),
    starred: (m.labelIds ?? []).includes('STARRED'),
    labels: m.labelIds ?? [],
    text: text.slice(0, 40_000),
    html: html.slice(0, 400_000),
    fromHtml: !plain && !!html,
    attachments: collectAttachments(m.payload),
    messageId:  header(headers, 'message-id'),
    references: header(headers, 'references'),
    replyTo:    header(headers, 'reply-to'),
  }
}

/**
 * Answer a message. Plain text, threaded onto the original with In-Reply-To
 * and References so Gmail and the other end file it under the same
 * conversation, sent to the Reply-To when there is one and the sender
 * otherwise, with the original quoted below the way every mail client does.
 * Needs the send scope; an older grant is told to sign in again.
 */
export async function sendReply(email: string, id: string, text: string): Promise<{ id: string }> {
  if (!canSend(email)) {
    throw new Error('Replying is not allowed for this account yet — sign in again from Settings → Mail to grant it.')
  }
  const orig = await getMessage(email, id)
  const to = orig.replyTo || `${orig.fromName && orig.fromName !== orig.from ? `"${orig.fromName.replace(/"/g, '')}" ` : ''}<${orig.from}>`
  const subject = /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`
  const when = orig.date ? new Date(orig.date).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : ''
  const quoted = orig.text.split('\n').map(l => `> ${l}`).join('\n')
  const body = `${text.trim()}\n\nOn ${when}, ${orig.fromName || orig.from} wrote:\n${quoted}\n`
  const encodedSubject = /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`
  const lines = [
    `From: ${email}`,
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    ...(orig.messageId ? [`In-Reply-To: ${orig.messageId}`, `References: ${[orig.references, orig.messageId].filter(Boolean).join(' ')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body, 'utf8').toString('base64'),
  ]
  const raw = Buffer.from(lines.join('\r\n'), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  try {
    const sent = await api<{ id: string }>(email, '/messages/send', {
      method: 'POST',
      body: JSON.stringify({ raw, threadId: orig.threadId }),
    })
    console.log(`[mail] ${email} replied to ${id} (${sent.id})`)
    broadcast('mail', { account: email, kind: 'sent', threadId: orig.threadId })
    return { id: sent.id }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/403|insufficient|scope/i.test(msg)) {
      throw new Error('Gmail refused to send: this account was signed in before replying was allowed. Sign in again from Settings → Mail.')
    }
    throw err
  }
}

/**
 * Read is marked on the whole CONVERSATION, not on the one message.
 *
 * The list here is messages, but Gmail's own apps show conversations, and a
 * conversation stays bold while any message in it still carries UNREAD. So
 * removing UNREAD from the newest message alone left every thread with an
 * earlier unread message (a reply chain, a second notice from the same
 * sender) unread in the Gmail app, which read as "marking read does nothing".
 * Gmail's own "mark as read" acts on the thread for the same reason.
 *
 * Unread and starred stay per message: Gmail marks a conversation unread by
 * flagging its latest message, and stars a message, not a thread.
 */
async function threadOf(email: string, id: string): Promise<string> {
  const m = await api<{ threadId?: string }>(email, `/messages/${encodeURIComponent(id)}?format=minimal`)
  return m.threadId || ''
}

/** Remove UNREAD from every message of a thread; answers the ids it touched. */
async function readThread(email: string, threadId: string): Promise<string[]> {
  const t = await api<{ messages?: { id: string }[] }>(email, `/threads/${encodeURIComponent(threadId)}/modify`, {
    method: 'POST',
    body: JSON.stringify({ removeLabelIds: ['UNREAD'] }),
  })
  return (t.messages ?? []).map(m => m.id)
}

/** Read/unread and starred are both labels, so both are label calls. */
export async function setFlags(
  email: string, id: string, flags: { read?: boolean; starred?: boolean }, threadId?: string,
): Promise<void> {
  const add: string[] = []
  const remove: string[] = []
  if (flags.read === false) add.push('UNREAD')
  if (flags.starred === true)  add.push('STARRED')
  if (flags.starred === false) remove.push('STARRED')
  let ids = [id]
  if (flags.read === true) {
    const tid = threadId || await threadOf(email, id)
    if (tid) {
      ids = await readThread(email, tid)
      if (!ids.includes(id)) ids.push(id)
    } else {
      remove.push('UNREAD')
    }
  }
  if (add.length || remove.length) {
    await api(email, `/messages/${encodeURIComponent(id)}/modify`, {
      method: 'POST',
      body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }),
    })
  }
  // Every open screen — the kiosk, a phone — gets the same frame, so a message
  // read on one is not still bold on the other. The flags ride along so a
  // list can flip its row without a refetch; the counts refetch regardless.
  broadcast('mail', { account: email, kind: 'flags', ids, ...flags })
}

/**
 * Mark every message a filter matches, for "mark all read" on a label — and,
 * as with one message, the rest of each one's conversation, or the Gmail app
 * keeps those threads bold.
 */
export async function markAllRead(email: string, labelIds: string[]): Promise<number> {
  const { messages } = await listMessages(email, { labelIds, q: 'is:unread', limit: 50 })
  if (messages.length === 0) return 0
  await api(email, '/messages/batchModify', {
    method: 'POST',
    body: JSON.stringify({ ids: messages.map(m => m.id), removeLabelIds: ['UNREAD'] }),
  })
  const ids = new Set(messages.map(m => m.id))
  const threads = [...new Set(messages.map(m => m.threadId).filter(Boolean))]
  // A few at a time: Gmail counts per-user concurrency, and fifty at once is
  // how a 429 happens. A thread that fails keeps its other messages unread,
  // which the next refresh shows; it does not undo the batch above.
  for (let i = 0; i < threads.length; i += 8) {
    const done = await Promise.allSettled(threads.slice(i, i + 8).map(t => readThread(email, t)))
    for (const r of done) if (r.status === 'fulfilled') r.value.forEach(x => ids.add(x))
  }
  broadcast('mail', { account: email, kind: 'flags', ids: [...ids], read: true })
  return messages.length
}

/**
 * One number per account for the collapsed corner. Never throws for one bad
 * account.
 *
 * The number is PRIMARY's unread, not the inbox's. On the mailbox this was
 * built against the inbox stood at 26,540 unread, of which 26,289 were
 * Promotions — a number that answers nothing when glanced at from across the
 * room. Primary said 44, which is the count of things a person might actually
 * open. The inbox total rides along for the panel's "More" row.
 */
export async function unreadCounts(): Promise<{ email: string; unread: number; inbox: number; error?: string }[]> {
  const accounts = read().accounts.filter(a => a.muted !== true)
  return Promise.all(accounts.map(async a => {
    try {
      const [p, i] = await Promise.all([
        api<{ messagesUnread?: number }>(a.email, '/labels/CATEGORY_PERSONAL').catch(() => ({ messagesUnread: 0 })),
        api<{ messagesUnread?: number }>(a.email, '/labels/INBOX'),
      ])
      return { email: a.email, unread: p.messagesUnread ?? 0, inbox: i.messagesUnread ?? 0 }
    } catch (err) {
      return { email: a.email, unread: 0, inbox: 0, error: err instanceof Error ? err.message : String(err) }
    }
  }))
}
