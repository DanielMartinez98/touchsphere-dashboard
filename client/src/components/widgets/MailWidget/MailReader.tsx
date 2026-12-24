// One message, open.
//
// Read top to bottom: subject, who it is from (the round initials, the name,
// when), the files, the message itself. Who else it went to and the exact
// time are one tap away under the sender rather than three grey lines on
// every message.
//
// The things you do with a message — Reply, star, mark unread — sit in a bar
// pinned to the bottom of the screen, the Draw panel's sticky button: on the
// phone and the kiosk they used to be a row at the very top, under the round
// X that closes the panel, and scrolled away with the first swipe. The bar
// sits on the on-screen keyboard's top edge while that is up.
//
// A message keeps its formatting: the HTML is rendered in a sandboxed frame
// whose content-security policy allows no scripts and, until "Show them" is
// tapped, nothing from the web; the pictures embedded in the mail itself
// (cid: parts) come through this server and show at once. Attachments open in
// the browser window; pictures preview inline.

import { useMemo, useState } from 'react'
import {
  ArrowLeft, Reply, Star, MailOpen, Loader2, AlertTriangle, Send, Paperclip, FileText,
  ImageIcon, Eye, EyeOff, ChevronDown, ChevronUp,
} from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import { attachmentUrl, type MailBody } from '../../../hooks/useMail'
import { openBrowseFromPayload } from '../../../hooks/useBrowse'
import { Avatar } from './MailSheets'
import { fmtSize, fullDate, when } from './mailFormat'

/**
 * The HTML body, in a frame that can run nothing.
 *
 * `sandbox` without allow-scripts means no script in the mail executes, and
 * the policy inside the document decides what may load: nothing from the web
 * until asked (a marketing mail is a page of tracking pixels), inline
 * pictures always, since they come from this server. allow-same-origin is
 * what lets the parent read the document's height to size the frame; the
 * document has no scripts to abuse the origin with.
 */
function HtmlBody({ html, allowRemote }: { html: string; allowRemote: boolean }) {
  const [height, setHeight] = useState(240)
  const doc = useMemo(() => {
    const csp = allowRemote
      ? "default-src 'none'; img-src * data: blob:; style-src 'unsafe-inline'; font-src data:"
      : "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'"
    return `<!doctype html><html><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
      `<base target="_blank">` +
      `<style>html,body{margin:0;padding:16px;background:#fff;color:#111;font:16px/1.55 -apple-system,Segoe UI,Roboto,sans-serif;word-break:break-word}` +
      `img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}</style></head>` +
      `<body>${html}</body></html>`
  }, [html, allowRemote])
  return (
    <iframe
      title="Message"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      srcDoc={doc}
      onLoad={e => {
        const d = e.currentTarget.contentDocument
        if (d) setHeight(Math.min(20_000, Math.max(120, d.documentElement.scrollHeight + 8)))
      }}
      style={{ height }}
      className="w-full rounded-2xl bg-white border-0 block"
    />
  )
}

export function MailReader({ b, account, canSend, onReply, setFlag, onBack, backLabel, wide }: {
  b: MailBody
  account: string
  canSend: boolean
  onReply: (id: string, text: string) => Promise<string>
  setFlag: (id: string, flags: { read?: boolean; starred?: boolean }) => Promise<void>
  onBack: () => void
  /** Where the back pill goes: the tab the list is on. */
  backLabel: string
  wide: boolean
}) {
  const [remote, setRemote] = useState(false)
  const [details, setDetails] = useState(false)
  const [replying, setReplying] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sentNote, setSentNote] = useState('')
  const [sendError, setSendError] = useState('')

  // A new message means a new reader (keyed by id by the panel), so images are
  // off again and the reply box is closed without an effect having to say so.

  const cidMap = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of b.attachments) if (a.cid) m.set(a.cid, attachmentUrl(account, b.id, a))
    return m
  }, [b, account])
  const html = useMemo(() => {
    if (!b.html) return ''
    return b.html.replace(/(src|background)=(["'])cid:([^"']+)\2/gi, (all, attr: string, q: string, cid: string) => {
      const url = cidMap.get(cid.trim())
      return url ? `${attr}=${q}${url}${q}` : all
    })
  }, [b.html, cidMap])
  const hasRemote = useMemo(() => /(src|background)=["']https?:\/\//i.test(html), [html])
  // Files on the end of the mail: everything the HTML does not place itself.
  const files = b.attachments.filter(a => !a.cid || !html.includes(cidMap.get(a.cid) ?? ' '))
  const pictures = files.filter(a => /^image\//i.test(a.mimeType))
  const others = files.filter(a => !/^image\//i.test(a.mimeType))

  const openAttachment = (a: MailBody['attachments'][number]) => {
    openBrowseFromPayload({ kind: 'web', url: attachmentUrl(account, b.id, a), title: a.filename, site: 'attachment', embeddable: true })
  }

  const send = async () => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true); setSendError('')
    const err = await onReply(b.id, text)
    setSending(false)
    if (err) { setSendError(err); return }
    setDraft(''); setReplying(false); setSentNote('Reply sent.')
    setTimeout(() => setSentNote(''), 4000)
  }

  const sender = b.fromName || b.from
  const recipients = [b.to ? `to ${b.to}` : 'to you', b.cc ? `cc ${b.cc}` : ''].filter(Boolean).join(' · ')

  return (
    <div className="flex flex-col gap-4 min-w-0">
      {!wide && (
        <button
          type="button"
          onClick={onBack}
          className="self-start h-12 pl-3 pr-4 rounded-2xl bg-white/10 border border-hairline text-white/80
                     text-[15px] font-semibold flex items-center gap-2 active:scale-95"
        >
          <ArrowLeft size={18} /> {backLabel}
        </button>
      )}

      <h2 className="selectable-text text-[20px] font-semibold text-white leading-snug break-words">
        {b.subject || '(no subject)'}
      </h2>

      {/* Who it is from. The rest of the envelope folds under it. */}
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={() => setDetails(v => !v)}
          aria-expanded={details}
          className="flex items-center gap-3 text-left min-w-0 -mx-1 px-1 py-1 rounded-xl active:bg-white/5"
        >
          <Avatar name={sender} email={b.from} size={44} />
          <span className="min-w-0 flex-1">
            <span className="block text-[16px] font-semibold text-white truncate">{sender}</span>
            <span className="block text-[13px] text-white/50 truncate">
              {b.fromName && b.fromName !== b.from ? b.from : recipients}
            </span>
          </span>
          <span className="shrink-0 text-[13px] text-white/45 tabular-nums">{when(b.date)}</span>
          {details ? <ChevronUp size={16} className="text-white/40 shrink-0" /> : <ChevronDown size={16} className="text-white/40 shrink-0" />}
        </button>
        {details && (
          <div className="selectable-text rounded-xl bg-white/[0.03] border border-hairline p-3 text-[13px] text-white/60 leading-relaxed break-words">
            <div><span className="text-white/40">From </span>{b.fromName ? `${b.fromName} <${b.from}>` : b.from}</div>
            <div><span className="text-white/40">To </span>{b.to || 'you'}</div>
            {b.cc && <div><span className="text-white/40">Cc </span>{b.cc}</div>}
            {b.replyTo && b.replyTo !== b.from && <div><span className="text-white/40">Reply to </span>{b.replyTo}</div>}
            <div><span className="text-white/40">Date </span>{fullDate(b.date)}</div>
          </div>
        )}
      </div>

      {/* The reply box sits above the message, where the keyboard cannot cover it. */}
      {replying && (
        <div className="flex flex-col gap-2.5 rounded-2xl bg-sky-500/[0.07] border border-sky-400/25 p-3 kb-room">
          <p className="text-[13px] text-white/55">
            Reply to <span className="text-white/85">{b.replyTo || b.fromName || b.from}</span>
            {' '}· the message is quoted under it
          </p>
          {!canSend && (
            <div className="flex items-start gap-2 rounded-xl bg-amber-500/10 border border-amber-400/30 p-2.5">
              <AlertTriangle size={15} className="text-amber-300 shrink-0 mt-0.5" />
              <span className="text-[13px] text-amber-100/85 leading-snug">
                This account was signed in before replying was allowed. Settings → Mail → Add an account,
                sign in as the same address, and replies work from then on.
              </span>
            </div>
          )}
          <TouchInput
            value={draft}
            onChange={setDraft}
            multiline
            rows={4}
            placeholder="Your reply…"
            ariaLabel="Reply text"
            className="w-full bg-white/10 text-white rounded-xl px-3 py-2.5 text-[16px] leading-relaxed
                       placeholder:text-white/30 border border-hairline"
          />
          {sendError && <p className="text-[13px] text-amber-200/90 leading-snug">{sendError}</p>}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void send()}
              disabled={!draft.trim() || sending || !canSend}
              className="flex-1 h-12 px-4 rounded-2xl bg-sky-500/30 border border-sky-400/45 text-white text-[15px]
                         font-semibold flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-40"
            >
              {sending ? <Loader2 size={17} className="animate-spin" /> : <Send size={17} />} Send
            </button>
            <button
              type="button"
              onClick={() => { setReplying(false); setSendError('') }}
              className="h-12 px-4 rounded-2xl bg-white/5 border border-hairline text-white/60 text-[15px] font-semibold active:scale-95"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {sentNote && <p className="text-[14px] text-emerald-300/90">{sentNote}</p>}

      {/* Files, then pictures previewed, then the body. */}
      {(others.length > 0 || pictures.length > 0) && (
        <div className="flex flex-col gap-2">
          <span className="text-[12px] uppercase tracking-widest text-white/45 font-semibold flex items-center gap-1.5">
            <Paperclip size={13} />{files.length} attachment{files.length === 1 ? '' : 's'}
          </span>
          {others.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {others.map(a => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => openAttachment(a)}
                  className="h-12 max-w-full text-[14px] text-white/80 bg-white/5 border border-hairline rounded-xl
                             px-3 flex items-center gap-2 active:scale-95"
                >
                  {/pdf/i.test(a.mimeType) ? <FileText size={16} className="text-sky-300 shrink-0" /> : <Paperclip size={16} className="text-sky-300 shrink-0" />}
                  <span className="min-w-0 truncate">{a.filename}</span>
                  <span className="text-white/35 shrink-0">{fmtSize(a.size)}</span>
                </button>
              ))}
            </div>
          )}
          {pictures.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {pictures.map(a => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => openAttachment(a)}
                  className="relative aspect-[4/3] rounded-xl overflow-hidden bg-white/5 border border-hairline active:scale-[0.98]"
                >
                  <img src={attachmentUrl(account, b.id, a)} alt={a.filename} className="w-full h-full object-cover" loading="lazy" />
                  <span className="absolute bottom-0 inset-x-0 px-2 py-1.5 text-[12px] text-white/90 bg-black/55 truncate text-left flex items-center gap-1">
                    <ImageIcon size={12} className="shrink-0" /> <span className="truncate">{a.filename}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {html ? (
        <div className="flex flex-col gap-2">
          {/* A sentence and a button rather than a bare toggle: "why are the
              pictures missing" is the question this answers. */}
          {hasRemote && (
            <div className="flex items-center gap-3 rounded-xl bg-white/[0.04] border border-hairline pl-3 pr-1.5 py-1.5">
              {remote ? <Eye size={15} className="text-white/45 shrink-0" /> : <EyeOff size={15} className="text-white/45 shrink-0" />}
              <span className="flex-1 min-w-0 text-[13px] text-white/55 leading-snug">
                {remote ? 'Pictures from the web are showing.' : 'Pictures from the web are blocked, so the sender can\'t tell you opened it.'}
              </span>
              <button
                type="button"
                onClick={() => setRemote(v => !v)}
                className="shrink-0 h-10 px-3 rounded-lg bg-white/10 text-white/80 text-[13px] font-semibold active:scale-95"
              >
                {remote ? 'Block them' : 'Show them'}
              </button>
            </div>
          )}
          <HtmlBody html={html} allowRemote={remote} />
        </div>
      ) : (
        <p className="selectable-text whitespace-pre-wrap break-words text-[16px] leading-relaxed
                      text-white/85 bg-white/[0.03] border border-hairline rounded-2xl p-4">
          {b.text || '(no text in this message)'}
        </p>
      )}

      {/* What you do with it, in reach. Hidden while the reply box is open,
          which has its own Send. */}
      {!replying && (
        <div
          className="sticky z-10 -mx-1 px-1 pt-3 pb-1 mt-auto bg-gradient-to-t from-black via-black/90 to-transparent"
          style={{ bottom: 'var(--ts-keyboard-h, 0px)' }}
        >
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => { setReplying(true); setSendError('') }}
              className="flex-1 h-14 rounded-2xl bg-[#12324a] border border-sky-400/45 text-white text-[16px] font-semibold
                         flex items-center justify-center gap-2 active:scale-[0.98] active:bg-[#17405e]"
            >
              <Reply size={19} /> Reply
            </button>
            <button
              type="button"
              onClick={() => void setFlag(b.id, { starred: !b.starred })}
              aria-label={b.starred ? 'Unstar' : 'Star'}
              aria-pressed={b.starred}
              className={`w-14 h-14 rounded-2xl border flex items-center justify-center active:scale-90 ${
                b.starred ? 'bg-[#3a2e10] border-amber-400/45 text-amber-300' : 'bg-[#141418] border-hairline text-white/60'}`}
            >
              <Star size={20} fill={b.starred ? 'currentColor' : 'none'} />
            </button>
            <button
              type="button"
              onClick={() => { void setFlag(b.id, { read: b.unread }); if (!b.unread) onBack() }}
              className="h-14 px-4 rounded-2xl bg-[#141418] border border-hairline text-white/70 text-[14px] font-semibold
                         flex items-center gap-2 active:scale-95"
            >
              <MailOpen size={18} /> <span className="hidden min-[380px]:inline">{b.unread ? 'Mark read' : 'Mark unread'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
