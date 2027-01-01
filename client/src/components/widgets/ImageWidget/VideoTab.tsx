// Draw → Video: a short clip with sound made from words alone, no picture.
//
// The same sheet the viewer's "Animate" uses, with no first frame, so the
// length, the model, its settings and "Improve my prompt" behave the same in
// both. Only the models that can start from nothing are offered (MiniMax H3
// and Kandinsky 6); AniSora always needs a picture.

import { useEffect, useState } from 'react'
import { Clapperboard } from 'lucide-react'
import { textVideoStyles } from '../../../hooks/useImages'
import { openImage } from '../../../hooks/useImageOverlay'
import AnimateSheet from './AnimateSheet'

export default function VideoTab() {
  const [models, setModels] = useState<string[] | null>(null)
  useEffect(() => {
    let on = true
    void textVideoStyles().then(ids => { if (on) setModels(ids) })
    return () => { on = false }
  }, [])

  if (models === null) return <div className="text-[14px] text-white/55 px-1 py-6">Looking for video models…</div>
  if (models.length === 0) {
    return (
      <div className="flex items-start gap-3 rounded-2xl bg-white/[0.03] border border-hairline p-4">
        <Clapperboard size={20} className="text-pink-300 shrink-0 mt-0.5" />
        <p className="text-[14px] text-white/70 leading-relaxed">
          No video model that starts from words is installed on the picture PC yet. MiniMax H3 and
          Kandinsky 6 can; AniSora needs a picture, so use Animate on one in the gallery instead.
        </p>
      </div>
    )
  }
  return (
    <div className="flex flex-col min-h-[70dvh] lg:max-w-[560px] rounded-3xl bg-white/[0.03] border border-hairline pt-4">
      <AnimateSheet open sourceId="" animators={models}
        onStarted={(id, said) => openImage(id, said)} />
    </div>
  )
}
