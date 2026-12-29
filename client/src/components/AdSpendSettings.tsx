// Settings → App Store, the money going OUT: the two networks the apps are
// advertised on, beside the ones they earn from (AdsSettings.tsx).
//
// Apple Ads is a key pair made HERE: the private half never leaves the server,
// the public half is pasted into Apple Ads, and Apple answers with three ids
// that come back here. Meta is one system user token with ads_read, which
// lasts until it is revoked; a personal token runs out in an hour or two
// months, which is a corner that quietly stops counting. Both are proven
// before they are saved, and the browser sees only an id or a token's tail.

import { useState } from 'react'
import { RotateCw } from 'lucide-react'
import type { AppStoreActions, AppStoreView } from '../hooks/useAppStore'
import { TouchInput } from './TouchInput'
import { Card, Hint, Section } from './settings/ui'
import { ago } from './widgets/AppStoreWidget/format'

const FIELD = 'w-full bg-white/10 text-white rounded-xl px-4 py-3 text-[13px] placeholder:text-white/30 border border-hairline'
const BTN = 'h-11 px-4 rounded-xl text-[13px] font-semibold active:scale-95 disabled:opacity-40'

function RunLine({ run, syncing }: { run: { at: string; ok: boolean; detail: string } | null; syncing: boolean }) {
  if (syncing && !run) return <Hint>Reading for the first time: about a minute.</Hint>
  if (!run) return <Hint>Not read yet.</Hint>
  return <Hint tone={run.ok ? 'plain' : 'error'}>{run.ok ? `Read ${ago(run.at)} · ${run.detail}` : `The last read failed ${ago(run.at)}: ${run.detail}`}</Hint>
}

function Forget({ label, onForget }: { label: string; onForget: () => void }) {
  const [sure, setSure] = useState(false)
  return sure ? (
    <div className="flex gap-2 shrink-0">
      <button type="button" onClick={() => setSure(false)} className={`${BTN} bg-white/10 text-white/60`}>Keep</button>
      <button type="button" onClick={() => { setSure(false); onForget() }} className={`${BTN} bg-red-500 text-white`}>{label}</button>
    </div>
  ) : (
    <button type="button" onClick={() => setSure(true)} className={`${BTN} bg-red-500/15 border border-red-400/30 text-red-300 shrink-0`}>Disconnect</button>
  )
}

function Failure({ text }: { text: string | null }) {
  return text ? <p className="text-[13px] text-red-300 rounded-xl bg-red-500/10 border border-red-400/30 px-3 py-2">{text}</p> : null
}

function AppleAdsSection({ view, store }: { view: AppStoreView; store: AppStoreActions }) {
  const a = view.appleAds
  const [clientId, setClientId] = useState('')
  const [teamId, setTeamId] = useState('')
  const [keyId, setKeyId] = useState('')
  const [editing, setEditing] = useState(false)
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const busy = store.busy === 'ads'

  const connect = (adAccountId?: string) => {
    setFailed(false)
    void store.saveAppleAds({ clientId: clientId || a.clientId, teamId: teamId || a.teamId, keyId: keyId || a.keyId, adAccountId })
      .then(ok => { if (ok) setEditing(false); else setFailed(true) })
  }

  if (a.connected && !editing) {
    return (
      <Card className="p-4 space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-white text-sm font-semibold">Connected <span className="text-emerald-300 font-normal">· {a.adAccountName || `account ${a.adAccountId}`}</span></div>
            <div className="text-white/40 text-[11.5px] truncate">spend in {a.currency} · key {a.keyId}</div>
          </div>
          <div className="flex gap-2 shrink-0">
            <button type="button" onClick={() => setEditing(true)} className={`${BTN} bg-white/10 border border-hairline text-white/70`}>Change</button>
            <Forget label="Disconnect Apple Ads" onForget={() => { void store.forgetAppleAds() }} />
          </div>
        </div>
        {a.accounts.length > 1 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {a.accounts.map(x => (
              <button key={x.id} type="button" disabled={busy} onClick={() => connect(x.id)}
                className={`${BTN} border ${x.id === a.adAccountId ? 'bg-cyan-500/20 border-cyan-400/40 text-cyan-100' : 'bg-white/5 border-hairline text-white/60'}`}>
                {x.name || x.id}
              </button>
            ))}
          </div>
        )}
        <RunLine run={a.lastRun} syncing={a.syncing} />
      </Card>
    )
  }
  return (
    <Card className="p-4 space-y-3">
      <ol className="text-[12.5px] text-white/50 leading-relaxed space-y-1.5 list-decimal pl-4">
        <li>At <span className="text-white/75">ads.apple.com</span> → Account Settings → User Management, invite an email you can sign in with, role <span className="text-white/75">API Account Read Only</span>. A read-only user can see reports and cannot change a campaign.</li>
        <li>Make a key here, then copy it.</li>
        <li>Sign in to Apple Ads as that user → Account Settings → <span className="text-white/75">API</span> → paste the key and save.</li>
        <li>Apple then shows a <span className="text-white/75">client ID</span>, <span className="text-white/75">team ID</span> and <span className="text-white/75">key ID</span>. Paste them below.</li>
      </ol>
      {a.publicKey ? (
        <div className="space-y-2">
          <code className="block text-[11px] leading-snug text-cyan-100/90 bg-black/30 rounded-lg px-3 py-2.5 break-all whitespace-pre-wrap selectable-text">{a.publicKey}</code>
          <div className="flex gap-2">
            <button type="button" className={`${BTN} bg-white/10 text-white/75`}
              onClick={() => { navigator.clipboard?.writeText(a.publicKey).then(() => setCopied(true)).catch(() => {}) }}>
              {copied ? 'Copied' : 'Copy the key'}
            </button>
            <button type="button" disabled={busy} className={`${BTN} bg-white/5 border border-hairline text-white/55`} onClick={() => { void store.makeAppleKey() }}>Make a new one</button>
          </div>
        </div>
      ) : (
        <button type="button" disabled={busy} className={`${BTN} bg-cyan-500/20 border border-cyan-400/30 text-cyan-100`} onClick={() => { void store.makeAppleKey() }}>Make a key</button>
      )}
      <TouchInput value={clientId} onChange={setClientId} plain placeholder={a.clientId || 'Client ID: SEARCHADS.…'} ariaLabel="Apple Ads client ID" className={FIELD} />
      <TouchInput value={teamId} onChange={setTeamId} plain placeholder={a.teamId || 'Team ID: SEARCHADS.…'} ariaLabel="Apple Ads team ID" className={FIELD} />
      <TouchInput value={keyId} onChange={setKeyId} plain placeholder={a.keyId || 'Key ID'} ariaLabel="Apple Ads key ID" className={FIELD} />
      <Hint>The private half of the key stays on this server. The ids are tried against Apple before they are saved.</Hint>
      <div className="flex gap-2">
        <button type="button" disabled={busy || !a.publicKey || !(clientId || a.clientId) || !(teamId || a.teamId) || !(keyId || a.keyId)}
          className={`${BTN} bg-cyan-500/20 border border-cyan-400/30 text-cyan-100 flex items-center gap-2`} onClick={() => connect()}>
          {busy && <RotateCw size={14} className="animate-spin" />}
          {busy ? 'Checking with Apple…' : 'Connect Apple Ads'}
        </button>
        {editing && <button type="button" onClick={() => setEditing(false)} className={`${BTN} bg-white/10 text-white/60`}>Cancel</button>}
      </div>
      {failed && <Failure text={store.error} />}
    </Card>
  )
}

function MetaSection({ view, store }: { view: AppStoreView; store: AppStoreActions }) {
  const m = view.metaAds
  const [token, setToken] = useState('')
  const [account, setAccount] = useState('')
  const [editing, setEditing] = useState(false)
  const [failed, setFailed] = useState(false)
  const busy = store.busy === 'ads'
  const connect = (adAccountId: string, t = token) => {
    setFailed(false)
    void store.saveMeta(t, adAccountId).then(ok => { if (ok) { setToken(''); setEditing(false) } else setFailed(true) })
  }

  if (m.connected && !editing) {
    return (
      <Card className="p-4 space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-white text-sm font-semibold">Connected <span className="text-emerald-300 font-normal">· {m.adAccountName || `act_${m.adAccountId}`}</span></div>
            <div className="text-white/40 text-[11.5px] truncate">act_{m.adAccountId} · spend in {m.currency} · token …{m.tokenTail}</div>
          </div>
          <div className="flex gap-2 shrink-0">
            <button type="button" onClick={() => { setAccount(`act_${m.adAccountId}`); setEditing(true) }} className={`${BTN} bg-white/10 border border-hairline text-white/70`}>Change</button>
            <Forget label="Disconnect Meta" onForget={() => { void store.forgetMeta() }} />
          </div>
        </div>
        {m.accounts.length > 1 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {m.accounts.map(x => (
              <button key={x.id} type="button" disabled={busy} onClick={() => connect(x.id, '')}
                className={`${BTN} border ${x.id === m.adAccountId ? 'bg-cyan-500/20 border-cyan-400/40 text-cyan-100' : 'bg-white/5 border-hairline text-white/60'}`}>
                {x.name || x.id}
              </button>
            ))}
          </div>
        )}
        <RunLine run={m.lastRun} syncing={m.syncing} />
        {m.installTypes.length > 0 && <Hint>Installs are counted from Meta’s “{m.installTypes[0]}”, once per install.</Hint>}
        {m.unlinked.length > 0 && (
          <Hint>
            {m.unlinked.length === 1 ? 'One campaign does' : `${m.unlinked.length} campaigns do`} not link to an App Store app
            ({m.unlinked.slice(0, 3).map(c => c.name).join(', ')}), so {m.unlinked.length === 1 ? 'it stands' : 'they stand'} as an app of its own in the list
            above. “Combine…” adds it to the right app.
          </Hint>
        )}
      </Card>
    )
  }
  return (
    <Card className="p-4 space-y-3">
      <ol className="text-[12.5px] text-white/50 leading-relaxed space-y-1.5 list-decimal pl-4">
        <li>At <span className="text-white/75">business.facebook.com</span> → Settings → Users → <span className="text-white/75">System users</span> → Add, role Employee.</li>
        <li>On that user, Assign assets → Ad accounts → the app’s ad account, with <span className="text-white/75">View performance</span> only.</li>
        <li>Generate token: pick the app, tick <span className="text-white/75">ads_read</span>, set it to never expire, and copy it.</li>
      </ol>
      <TouchInput value={token} onChange={setToken} plain placeholder={m.connected ? 'Token: leave empty to keep the saved one' : 'System user access token'} ariaLabel="Meta access token" className={FIELD} />
      <TouchInput value={account} onChange={setAccount} plain placeholder="Ad account ID: act_… (optional when the token sees only one)" ariaLabel="Meta ad account ID" className={FIELD} />
      <Hint>The token is tried against the ad account before it is saved, and stays on this server: the browser only sees its last four characters.</Hint>
      <div className="flex gap-2">
        <button type="button" disabled={busy || (!token.trim() && !m.connected)}
          className={`${BTN} bg-cyan-500/20 border border-cyan-400/30 text-cyan-100 flex items-center gap-2`} onClick={() => connect(account)}>
          {busy && <RotateCw size={14} className="animate-spin" />}
          {busy ? 'Checking with Meta…' : 'Connect Meta Ads'}
        </button>
        {editing && <button type="button" onClick={() => setEditing(false)} className={`${BTN} bg-white/10 text-white/60`}>Cancel</button>}
      </div>
      {failed && <Failure text={store.error} />}
    </Card>
  )
}

export function AdSpendSettings({ view, store }: { view: AppStoreView; store: AppStoreActions }) {
  return (
    <>
      <Section title="Apple Ads" description="What Apple Ads campaigns cost, with their taps, installs and keywords, so the Apps corner can put spend against income. Read-only.">
        <AppleAdsSection view={view} store={store} />
      </Section>
      <Section title="Meta Ads" description="What Facebook and Instagram ads for the apps cost, with their clicks and the installs Meta credits them with. Read-only.">
        <MetaSection view={view} store={store} />
      </Section>
    </>
  )
}
