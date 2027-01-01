// The morning server check-up on screen: a toast when the morning report is
// in, the full-screen card it opens, and the same card inside Settings.
//
// The card reads top to bottom as the one question a morning glance asks:
// what needs me? So the headline counts only what needs doing, every section
// is one line when it is fine, and only an item that wants something carries
// buttons. A fix that deletes something or takes a while asks a second tap,
// with the sentence saying what it will do, in place, under the finger.

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle, CheckCircle2, Cpu, Download, HardDrive, Info, PackageCheck, RefreshCw, Stethoscope, Tv, X, XCircle,
  type LucideIcon,
} from 'lucide-react'
import {
  closeCheckup, doCheckupFix, markCheckupSeen, openCheckup, runCheckupNow, saveCheckupSettings, useCheckup, useCheckupOpen,
  type CheckFix, type CheckItem, type CheckLevel, type CheckSection, type CheckupReport,
} from '../hooks/useCheckup'
import { Card, Section, SwitchRow, Hint } from './settings/ui'

const SECTION_ICON: Record<string, LucideIcon> = { disks: HardDrive, downloads: Download, imports: PackageCheck, missing: Tv, pcs: Cpu }

const TONE: Record<CheckLevel, { text: string; chip: string; ring: string; Icon: LucideIcon }> = {
  error: { text: 'text-red-300',     chip: 'bg-red-500/20 text-red-200',         ring: 'border-red-400/35',     Icon: XCircle },
  warn:  { text: 'text-amber-300',   chip: 'bg-amber-500/20 text-amber-100',     ring: 'border-amber-400/30',   Icon: AlertTriangle },
  info:  { text: 'text-sky-300',     chip: 'bg-sky-500/15 text-sky-100',         ring: 'border-white/10',       Icon: Info },
  ok:    { text: 'text-emerald-300', chip: 'bg-emerald-500/15 text-emerald-100', ring: 'border-white/10',       Icon: CheckCircle2 },
}

function when(iso: string): string {
  const d = new Date(iso)
  const today = new Date()
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (d.toDateString() === today.toDateString()) return `today at ${time}`
  const y = new Date(today); y.setDate(today.getDate() - 1)
  if (d.toDateString() === y.toDateString()) return `yesterday at ${time}`
  return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} at ${time}`
}

/** How many things want doing: the number the toast and the headline count. */
export function needsCount(r: CheckupReport | null): number {
  // An item whose every fix is already done is waiting for the re-check, not
  // for the person, so it no longer counts.
  return r ? r.sections.flatMap(s => s.items)
    .filter(i => (i.level === 'error' || i.level === 'warn') && !(i.fixes.length > 0 && i.fixes.every(f => f.done)))
    .length : 0
}

function FixButton({ fix, danger }: { fix: CheckFix; danger: boolean }) {
  const [stage, setStage] = useState<'idle' | 'confirm' | 'busy'>('idle')
  const [result, setResult] = useState<{ ok: boolean; detail: string } | null>(null)
  const done = fix.done ?? (result?.ok ? result.detail : undefined)
  const go = async () => {
    if (fix.confirm && stage !== 'confirm') { setStage('confirm'); return }
    setStage('busy')
    const r = await doCheckupFix(fix)
    setResult(r.detail ? r : null)
    setStage('idle')
  }
  if (done) {
    return <p className="text-[14px] text-emerald-200/90 flex items-start gap-2 py-1"><CheckCircle2 size={18} className="shrink-0 mt-0.5" />{done}</p>
  }
  return (
    <div className="space-y-1.5">
      {stage === 'confirm' && <p className="text-[14px] text-amber-100/90 leading-snug">{fix.confirm}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={go}
          disabled={stage === 'busy'}
          className={`min-h-11 px-4 rounded-xl text-[15px] font-semibold active:scale-95 transition disabled:opacity-50 ${
            stage === 'confirm' ? 'bg-red-500 text-white'
              : fix.open ? 'bg-white/8 text-white/80 border border-white/12'
              : danger ? 'bg-amber-500/85 text-black' : 'bg-cyan-500/80 text-white'
          }`}
        >
          {stage === 'busy' ? 'Working…' : stage === 'confirm' ? `Yes, ${fix.label.charAt(0).toLowerCase()}${fix.label.slice(1)}` : fix.label}
        </button>
        {stage === 'confirm' && (
          <button type="button" onClick={() => setStage('idle')} className="min-h-11 px-4 rounded-xl text-[15px] font-semibold bg-white/10 text-white/75 active:scale-95">Cancel</button>
        )}
      </div>
      {result && !result.ok && <p className="text-[14px] text-red-200/90">{result.detail}</p>}
    </div>
  )
}

function ItemRow({ item, plexHere }: { item: CheckItem; plexHere: boolean }) {
  const t = TONE[item.level]
  const fixes = item.fixes.filter(f => !(f.open === 'downloads' || f.open === 'missing') || plexHere)
  return (
    <li className={`rounded-2xl border ${t.ring} bg-white/[0.03] p-3.5 space-y-2`}>
      <div className="flex items-start gap-2.5">
        <t.Icon size={20} className={`shrink-0 mt-0.5 ${t.text}`} />
        <div className="min-w-0 flex-1">
          <p className="text-[16px] font-semibold text-white/92 leading-snug">{item.title}</p>
          {item.detail && <p className="text-[14px] text-white/60 leading-relaxed mt-0.5">{item.detail}</p>}
          {item.lines && item.lines.length > 0 && (
            <ul className="mt-1.5 space-y-0.5">
              {item.lines.map((l, i) => <li key={i} className="text-[14px] text-white/55 truncate">· {l}</li>)}
            </ul>
          )}
        </div>
      </div>
      {fixes.length > 0 && (
        <div className="pl-[30px] flex flex-col gap-2">
          {fixes.map(f => <FixButton key={f.id} fix={f} danger={!!f.confirm} />)}
        </div>
      )}
    </li>
  )
}

function SectionCard({ section, plexHere }: { section: CheckSection; plexHere: boolean }) {
  const Icon = SECTION_ICON[section.id] ?? Info
  const t = TONE[section.level]
  // Fine items fold away: a section that is all right is its one summary line.
  const shown = section.items.filter(i => i.level === 'error' || i.level === 'warn' || i.level === 'info')
  const [all, setAll] = useState(false)
  const items = all ? section.items : shown
  const hidden = section.items.length - shown.length
  return (
    <div className="rounded-[22px] bg-white/[0.045] border border-white/10 p-4 space-y-3 break-inside-avoid">
      <div className="flex items-center gap-3">
        <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${t.chip}`}><Icon size={20} /></span>
        <div className="min-w-0 flex-1">
          <p className="text-[17px] font-semibold text-white">{section.label}</p>
          <p className={`text-[14px] ${section.level === 'ok' ? 'text-white/55' : t.text}`}>{section.summary}</p>
        </div>
      </div>
      {items.length > 0 && <ul className="space-y-2">{items.map(i => <ItemRow key={i.id} item={i} plexHere={plexHere} />)}</ul>}
      {hidden > 0 && (
        <button type="button" onClick={() => setAll(v => !v)} className="text-[14px] text-white/50 min-h-10 px-1 active:text-white/80">
          {all ? 'Hide the ones that are fine' : `Show ${hidden} that ${hidden === 1 ? 'is' : 'are'} fine`}
        </button>
      )}
    </div>
  )
}

/** The report itself: headline, when, Run again, and the sections. */
export function CheckupView({ wide = false }: { wide?: boolean }) {
  const c = useCheckup()
  const r = c.report
  const n = needsCount(r)
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 flex-wrap">
        <div className="min-w-0 flex-1">
          <p className={`text-[22px] font-semibold leading-tight ${!r ? 'text-white/70' : n ? 'text-amber-100' : 'text-emerald-100'}`}>
            {!r ? (c.loaded ? 'No check-up yet' : 'Loading…') : r.headline}
          </p>
          <p className="text-[14px] text-white/50 mt-1">
            {r ? `${r.kind === 'morning' ? 'Morning check-up' : 'Checked'} ${when(r.at)}` : c.settings.enabled ? `The first one runs at ${c.settings.time}, or tap Check now.` : 'The morning run is off.'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void runCheckupNow()}
          disabled={c.running}
          className="min-h-11 px-4 rounded-xl text-[15px] font-semibold bg-white/10 text-white/85 border border-white/12 active:scale-95 disabled:opacity-50 flex items-center gap-2"
        >
          <RefreshCw size={17} className={c.running ? 'animate-spin' : ''} />{c.running ? 'Checking…' : 'Check now'}
        </button>
      </div>
      {c.error && <p className="text-[14px] text-red-200/90">{c.error}</p>}
      {r && (
        <div className={wide ? 'columns-1 lg:columns-2 gap-4 space-y-4 [&>*]:mb-4' : 'space-y-4'}>
          {/* Sections that want something come first. */}
          {[...r.sections].sort((a, b) => rank(a.level) - rank(b.level)).map(s => <SectionCard key={s.id} section={s} plexHere={c.plexHere} />)}
        </div>
      )}
    </div>
  )
}
const rank = (l: CheckLevel) => ({ error: 0, warn: 1, info: 2, ok: 3 }[l])

/** The full-screen card, opened by the toast or by Settings. */
export function CheckupOverlay() {
  const open = useCheckupOpen()
  const c = useCheckup()
  useEffect(() => { if (open) markCheckupSeen(c.report?.id) }, [open, c.report?.id])
  useEffect(() => {
    if (!open) return
    const on = (e: KeyboardEvent) => { if (e.key === 'Escape') closeCheckup() }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [open])
  if (!open) return null
  return createPortal(
    <div className="fixed inset-0 z-[9050] bg-slate-950/[0.97] overflow-y-auto overscroll-contain kb-room" role="dialog" aria-label="Server check-up">
      <button
        type="button" onClick={closeCheckup} aria-label="Close"
        className="fixed top-4 right-4 z-10 w-12 h-12 rounded-full bg-white/12 border border-white/15 text-white flex items-center justify-center active:scale-95"
      ><X size={22} /></button>
      <div className="max-w-[1100px] mx-auto px-5 pt-6 pb-16">
        <div className="flex items-center gap-3 mb-5 pr-14">
          <span className="w-11 h-11 rounded-xl bg-cyan-500/20 text-cyan-100 flex items-center justify-center"><Stethoscope size={22} /></span>
          <div className="min-w-0">
            <h2 className="text-[24px] font-semibold text-white">Server check-up</h2>
            <p className="text-[13px] text-white/45">Close it any time: whatever is left stays under To do at the bottom of the screen until it is fixed.</p>
          </div>
        </div>
        <CheckupView wide />
      </div>
    </div>,
    document.body,
  )
}

/** "Morning check-up · 2 things need you", once per new morning report. */
export function CheckupToast() {
  const c = useCheckup()
  const open = useCheckupOpen()
  const r = c.report
  // Only a morning report from today, not yet seen here. A fine morning is
  // still said, briefly: "all fine" is the answer the toast exists to give.
  const fresh = r && r.kind === 'morning' && r.id !== c.seen && Date.now() - Date.parse(r.at) < 16 * 3600_000
  if (!fresh || open) return null
  const n = needsCount(r)
  const tone = n ? 'bg-[#3a2a08]/95 border-amber-400/55 text-amber-50' : 'bg-[#0b3326]/95 border-emerald-400/50 text-emerald-50'
  return (
    <div className={`fixed top-4 left-1/2 -translate-x-1/2 z-[9450] max-w-[92%] w-[480px] border backdrop-blur-md rounded-2xl shadow-xl flex items-stretch ${tone}`}>
      <button type="button" onClick={openCheckup} className="flex-1 min-w-0 flex items-center gap-4 text-left px-5 py-4 active:scale-[0.98] transition-transform">
        <span className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center flex-shrink-0"><Stethoscope size={20} /></span>
        <span className="flex-1 min-w-0">
          <span className="block text-[16px] font-semibold truncate">Morning check-up · {r.headline}</span>
          <span className="block text-[13px] opacity-80 mt-0.5 truncate">{n ? 'Tap to see it, each with its fix' : 'Disks, downloads, imports and both PCs are fine'}</span>
        </span>
      </button>
      <button type="button" onClick={() => markCheckupSeen(r.id)} aria-label="Dismiss" className="w-14 flex items-center justify-center opacity-80 text-2xl active:bg-white/10 rounded-r-2xl">×</button>
    </div>
  )
}

/** Settings → Check-up: when it runs, and the latest report. */
export function CheckupTab() {
  const c = useCheckup()
  useEffect(() => { markCheckupSeen(c.report?.id) }, [c.report?.id])
  const times = ['06:00', '07:00', '08:00', '09:00', '10:00']
  return (
    <div className="space-y-6">
      <Section title="Every morning" description="One look at the server: how full each drive is, downloads that are stuck, imports that failed, what is missing, and whether both AI PCs have their models.">
        <SwitchRow
          title="Run the check-up every morning"
          description="A note comes up on the screen when it is in. Nothing is fixed without a tap."
          on={c.settings.enabled}
          onChange={on => void saveCheckupSettings({ enabled: on })}
        >
          {c.settings.enabled && (
            <div className="flex flex-wrap gap-2 mt-3">
              {times.map(t => (
                <button key={t} type="button" onClick={() => void saveCheckupSettings({ time: t })}
                  className={`h-11 px-4 rounded-xl text-[15px] font-semibold border active:scale-95 ${c.settings.time === t ? 'bg-cyan-500/20 text-cyan-50 border-cyan-400/45' : 'bg-white/5 text-white/60 border-transparent'}`}>
                  {Number(t.slice(0, 2))}:00
                </button>
              ))}
            </div>
          )}
        </SwitchRow>
        <Hint>In the check-ins' time zone (Settings → Check-ins).</Hint>
      </Section>
      <Section title="Latest">
        <Card className="p-4"><CheckupView /></Card>
      </Section>
    </div>
  )
}
