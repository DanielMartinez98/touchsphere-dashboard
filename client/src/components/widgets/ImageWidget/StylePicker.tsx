// Which model draws the picture: one button that says what is chosen, and a
// sheet that lists the rest.
//
// It used to be a horizontal scroller of every style the GPU box has, which
// grew to twenty chips: the chosen one was usually off screen, so the panel
// opened without saying which model would draw, and the "not installed"
// explanation sat open under it on every visit. The sheet groups the styles by
// what they do (draw / change a picture), keeps the not-installed ones in a
// folded section with their filenames, and is a bottom sheet rather than a
// native <select> because TouchKio renders the OS popup badly.

import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronRight, Download, Layers, Wand2, X } from 'lucide-react'
import { styleUsable, type ImageStyle } from '../../../hooks/useImages'
import { styleName } from './styleName'

export function StylePicker({ styles, model, onModel }: {
  styles: ImageStyle[]
  model: string
  onModel: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const current = styles.find(s => s.id === model)
  const offered = styles.filter(s => !s.upscales && !s.animates)
  if (offered.length <= 1) return null
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-full h-14 rounded-2xl px-4 flex items-center gap-3 bg-white/5 border border-hairline
                   active:bg-white/10 text-left"
      >
        <Layers size={18} className="text-pink-300 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block text-[12px] uppercase tracking-widest text-white/45 font-semibold">Model</span>
          <span className="block text-[15px] text-white font-semibold truncate">
            {current ? styleName(current) : 'Default model'}
            {current?.edits && <span className="ml-2 text-[12px] font-normal text-pink-200/80">changes a picture</span>}
          </span>
        </span>
        <span className="text-[13px] text-white/50 shrink-0">Change</span>
        <ChevronDown size={16} className="text-white/40 shrink-0" />
      </button>
      {open && <StyleSheet styles={offered} model={model} onPick={id => { onModel(id); setOpen(false) }} onClose={() => setOpen(false)} />}
    </>
  )
}

function StyleSheet({ styles, model, onPick, onClose }: {
  styles: ImageStyle[]
  model: string
  onPick: (id: string) => void
  onClose: () => void
}) {
  const [showMissing, setShowMissing] = useState(false)
  const painters = styles.filter(s => !s.edits && styleUsable(s))
  const editors = styles.filter(s => s.edits && styleUsable(s))
  const missing = styles.filter(s => !styleUsable(s))
  const row = (st: ImageStyle) => {
    const on = st.id === model
    return (
      <button
        key={st.id}
        type="button"
        onClick={() => onPick(st.id)}
        className={`w-full min-h-[52px] rounded-xl px-3 py-2 flex items-center gap-3 text-left border active:scale-[0.99] ${
          on ? 'bg-pink-500/20 border-pink-400/40 text-white' : 'bg-white/5 border-transparent text-white/80'}`}
      >
        <span className="min-w-0 flex-1 text-[15px] font-semibold truncate">{styleName(st)}</span>
        {on && <Check size={18} className="text-pink-300 shrink-0" />}
      </button>
    )
  }
  return createPortal(
    <div className="fixed inset-0 z-[9150] flex items-end sm:items-center justify-center bg-black/70" onClick={onClose}>
      <div
        role="dialog"
        aria-label="Pick a model"
        onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-lg max-h-[85vh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-zinc-900 border border-hairline"
        style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-center gap-2 px-4 pt-4 pb-2">
          <Layers size={18} className="text-pink-300" />
          <h3 className="text-[17px] font-semibold text-white flex-1">Pick a model</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="w-11 h-11 rounded-full bg-white/10 flex items-center justify-center text-white/70 active:scale-90">
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto px-4 pb-2 flex flex-col gap-2">
          <span className="text-[12px] uppercase tracking-widest text-white/45 font-semibold mt-1">Draws a new picture</span>
          {painters.map(row)}
          {editors.length > 0 && (
            <>
              <span className="text-[12px] uppercase tracking-widest text-white/45 font-semibold mt-3 flex items-center gap-1.5">
                <Wand2 size={13} />Changes a picture you already have
              </span>
              {editors.map(row)}
            </>
          )}
          {missing.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setShowMissing(v => !v)}
                className="mt-3 h-11 flex items-center gap-2 text-[13px] text-white/55 active:text-white"
              >
                {showMissing ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                <Download size={14} />
                {missing.length} not installed on the image server
              </button>
              {showMissing && (
                <div className="flex flex-col gap-1.5 rounded-xl bg-white/[0.03] border border-hairline p-3">
                  {missing.map(st => (
                    <span key={st.id} className="text-[13px] text-white/50 leading-snug">
                      <span className="text-white/75">{styleName(st)}</span>{' needs '}
                      <span className="font-mono text-[12px] text-white/55 break-all">{st.missing!.join(', ')}</span>
                    </span>
                  ))}
                  <span className="text-[12px] text-white/40 leading-snug mt-1">
                    Put the file in ComfyUI's matching models folder on the GPU box and it shows up here.
                    A <span className="font-mono">nodes/</span> entry is a ComfyUI node: update ComfyUI, then restart it.
                  </span>
                </div>
              )}
            </>
          )}
          <span className="text-[12px] text-white/40 leading-snug mt-2">
            The first picture after switching takes longer while the model loads. Pictures you ask for out loud use this model too.
          </span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
