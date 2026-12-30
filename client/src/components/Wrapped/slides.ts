// The year as slides: which ones exist, what each says, and what Miku does.
//
// A slide exists only when its section came back with numbers; a year with no
// Plex simply has no watching slides. Every slide carries one spoken line (the
// narration) and one avatar cue, fired as the slide comes up.

import type { Wrapped } from '../../hooks/useWrapped'

export const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
export const MON = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D']

export interface Stat { value: number; label: string; money?: string }
export interface Row { name: string; value: string; thumb?: string }

export interface Slide {
  id: string
  /** Two colours for the background wash. */
  colors: [string, string]
  eyebrow: string
  /** The big number, counted up on entry. */
  big?: Stat
  /** Or a big word instead of a number. */
  headline?: string
  line: string
  stats?: Stat[]
  rows?: Row[]
  months?: number[]
  monthsLabel?: string
  /** A poster or picture beside the headline. */
  image?: string
  posters?: string[]
  say: string
  cue: { kind: 'gesture' | 'face'; name: string }[]
  /** The last slide: everything at once, and the buttons. */
  finale?: boolean
}

export const plexPoster = (path?: string, w = 240) =>
  path ? `/api/plex/img?path=${encodeURIComponent(path)}&w=${w}&h=${Math.round(w * 1.5)}` : undefined

export function niceDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`)
  return `${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`
}

export function money(n: number, currency: string): string {
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: n >= 100 ? 0 : 2 }).format(n) }
  catch { return `${n.toFixed(2)} ${currency}` }
}
const n = (v: number) => v.toLocaleString()
const plural = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`

const COUNTRY = (() => { try { return new Intl.DisplayNames(undefined, { type: 'region' }) } catch { return null } })()
const country = (code: string) => { try { return COUNTRY?.of(code) ?? code } catch { return code } }

export function buildSlides(w: Wrapped): Slide[] {
  const s: Slide[] = []
  const y = w.year

  s.push({
    id: 'intro', colors: ['#7c3aed', '#ec4899'], eyebrow: 'TouchSphere Wrapped', headline: String(y),
    line: 'Your year on this screen: what you watched, played, drew, built and lived through.',
    say: `[wave] Hey! It's time for your ${y} Wrapped. Let's look back at the whole year together!`,
    cue: [{ kind: 'gesture', name: 'wave' }, { kind: 'face', name: 'excited' }],
  })

  const wt = w.watch
  if (wt) {
    s.push({
      id: 'watch', colors: ['#f59e0b', '#ef4444'], eyebrow: 'On Plex',
      big: wt.hours ? { value: wt.hours, label: 'hours watched' } : { value: wt.plays, label: 'things watched' },
      line: `${plural(wt.episodes, 'episode')} of ${plural(wt.shows, 'show')}, and ${plural(wt.movies, 'film')}.`,
      stats: [{ value: wt.episodes, label: 'episodes' }, { value: wt.movies, label: 'films' }, { value: wt.shows, label: 'shows' }],
      months: wt.months, monthsLabel: wt.busiestMonth !== null ? `Busiest in ${MONTH[wt.busiestMonth]}` : undefined,
      say: wt.hours
        ? `You watched about ${n(wt.hours)} hours this year! That's ${plural(wt.episodes, 'episode')} and ${plural(wt.movies, 'film')}.`
        : `You watched ${plural(wt.plays, 'thing')} this year.`,
      cue: [{ kind: 'gesture', name: 'camera' }, { kind: 'face', name: 'surprised' }],
    })
    const top = wt.topShows[0]
    if (top) {
      s.push({
        id: 'top-show', colors: ['#ef4444', '#7c3aed'], eyebrow: 'Your show of the year', headline: top.name,
        line: `${plural(top.episodes, 'episode')}${top.hours ? `, about ${top.hours} hours` : ''}.`,
        image: plexPoster(top.thumb, 360),
        rows: wt.topShows.slice(1).map((t, i) => ({ name: `${i + 2}. ${t.name}`, value: plural(t.episodes, 'ep'), thumb: plexPoster(t.thumb, 80) })),
        say: `[cheer] Your number one show was ${top.name}, with ${plural(top.episodes, 'episode')}!`,
        cue: [{ kind: 'gesture', name: 'cheer' }, { kind: 'face', name: 'love' }],
      })
    }
    if (wt.binge && wt.binge.count >= 3) {
      s.push({
        id: 'binge', colors: ['#0ea5e9', '#7c3aed'], eyebrow: 'Your biggest binge', big: { value: wt.binge.count, label: 'in one day' },
        line: `${niceDate(wt.binge.date)}${wt.binge.show ? `, mostly ${wt.binge.show}` : ''}.${wt.lateNight >= 5 ? ` And ${n(wt.lateNight)} plays started after midnight.` : ''}`,
        say: `On ${niceDate(wt.binge.date)} you watched ${wt.binge.count} in one day${wt.binge.show ? ` — mostly ${wt.binge.show}` : ''}. I'm not judging. Okay, a little.`,
        cue: [{ kind: 'face', name: 'dizzy' }, { kind: 'gesture', name: 'think' }],
      })
    }
    if (wt.movies > 0) {
      s.push({
        id: 'films', colors: ['#14b8a6', '#0ea5e9'], eyebrow: 'Films', big: { value: wt.movies, label: wt.movies === 1 ? 'film' : 'films' },
        line: wt.movieList[0] ? `The most recent: ${wt.movieList[0].name}.` : 'Lights down, phone away.',
        posters: wt.movieList.map(m => plexPoster(m.thumb, 160)).filter((x): x is string => !!x).slice(0, 8),
        say: `And ${plural(wt.movies, 'film')}. Popcorn count unknown.`,
        cue: [{ kind: 'gesture', name: 'pose' }, { kind: 'face', name: 'smug' }],
      })
    }
  }

  const g = w.guides
  if (g) {
    s.push({
      id: 'guides', colors: ['#22c55e', '#0ea5e9'], eyebrow: 'Game guides', big: { value: g.steps, label: 'steps ticked off' },
      line: g.finished.length ? `You finished ${g.finished.join(', ')} to 100%.` : `${plural(g.chapters, 'chapter')} cleared.`,
      rows: g.games.map(x => ({ name: x.name, value: `${x.percent}%` })),
      stats: [{ value: g.chapters, label: 'chapters cleared' }, ...(g.busiestDay ? [{ value: g.busiestDay.steps, label: `steps on ${niceDate(g.busiestDay.date)}` }] : [])],
      say: `[game] In your games you ticked off ${plural(g.steps, 'step')}${g.finished.length ? `, and you finished ${g.finished[0]}` : ''}. Good game!`,
      cue: [{ kind: 'gesture', name: 'game' }],
    })
  }

  const d = w.draw
  if (d && (d.pictures || d.clips || d.renders)) {
    const pic = d.reworked ?? d.favourite
    s.push({
      id: 'draw', colors: ['#ec4899', '#f59e0b'], eyebrow: 'Draw', big: { value: d.pictures || d.renders, label: d.pictures ? 'pictures drawn' : 'renders' },
      line: d.topStyles[0] ? `Your go-to model was ${d.topStyles[0].name}.` : 'The GPU earned its keep.',
      stats: [
        ...(d.clips ? [{ value: d.clips, label: 'clips animated' }] : []),
        ...(d.gpuMinutes ? [{ value: d.gpuMinutes, label: 'GPU minutes' }] : []),
        ...(d.boards ? [{ value: d.boards, label: 'model face-offs' }] : []),
      ],
      image: pic ? `/api/image/file/${pic.id}.png` : undefined,
      rows: d.reworked ? [{ name: 'Most reworked', value: `${d.reworked.versions} versions` }] : undefined,
      say: `[peace] You drew ${plural(d.pictures || d.renders, 'picture')}${d.clips ? ` and animated ${plural(d.clips, 'clip')}` : ''}. Your favourite model was ${d.topStyles[0]?.name ?? 'a mystery'}.`,
      cue: [{ kind: 'gesture', name: 'peace' }, { kind: 'face', name: 'happy' }],
    })
    if (d.picksByStyle[0]) {
      s.push({
        id: 'judge', colors: ['#f59e0b', '#ec4899'], eyebrow: 'You were the judge', headline: d.picksByStyle[0].name,
        line: `Won ${plural(d.picksByStyle[0].count, 'round')} across your model comparisons.`,
        rows: d.picksByStyle.slice(1).map(p => ({ name: p.name, value: plural(p.count, 'win') })),
        say: `In your blind tests, ${d.picksByStyle[0].name} won the most rounds. The judges have spoken!`,
        cue: [{ kind: 'gesture', name: 'show' }],
      })
    }
  }

  const a = w.apps
  if (a) {
    s.push({
      id: 'apps', colors: ['#06b6d4', '#22c55e'], eyebrow: 'Your apps', big: { value: a.downloads, label: 'downloads' },
      line: `They earned ${a.approx ? 'about ' : ''}${money(a.earned, a.currency)}${a.spend ? `, after ${money(a.spend, a.currency)} on ads` : ''}.`,
      stats: [
        { value: a.earned, label: 'earned', money: a.currency },
        ...(a.bestDay ? [{ value: a.bestDay.downloads, label: `downloads on ${niceDate(a.bestDay.date)}` }] : []),
        ...(a.impressions ? [{ value: a.impressions, label: 'App Store views' }] : []),
      ],
      months: a.months, monthsLabel: a.bestMonth ? `Best month: ${MONTH[a.bestMonth.month]}` : undefined,
      rows: [
        ...a.topApps.map(x => ({ name: x.name, value: `${n(x.downloads)} · ${money(x.earned, a.currency)}` })),
        ...(a.topCountries[0] ? [{ name: a.topCountries.length > 1 ? 'Top countries' : 'Top country', value: a.topCountries.map(c => country(c.code)).join(', ') }] : []),
      ],
      say: `[dance] Your apps were downloaded ${n(a.downloads)} times and earned ${money(a.earned, a.currency)}. ${a.topApps[0] ? `${a.topApps[0].name} led the way!` : ''}`,
      cue: [{ kind: 'gesture', name: 'cheer' }, { kind: 'face', name: 'excited' }],
    })
  }

  const c = w.claude
  if (c) {
    s.push({
      id: 'claude', colors: ['#ff7a45', '#7c3aed'], eyebrow: 'Claude', big: { value: c.chats, label: c.chats === 1 ? 'chat sent from this screen' : 'chats sent from this screen' },
      line: c.machines[0] ? `Most of them ran on ${c.machines[0].name}.` : 'Work sent off while you got on with your day.',
      rows: c.machines.map(m => ({ name: m.name, value: plural(m.count, 'chat') })),
      say: `You sent Claude ${plural(c.chats, 'chat')} from right here. Teamwork!`,
      cue: [{ kind: 'gesture', name: 'phone' }],
    })
  }

  const as = w.assistant
  if (as && as.learned) {
    s.push({
      id: 'assistant', colors: ['#a855f7', '#ec4899'], eyebrow: 'What I learned', big: { value: as.learned, label: as.learned === 1 ? 'thing about you' : 'things about you' },
      line: as.topics.length ? `Mostly about ${as.topics.map(t => t.name).join(', ')}.` : 'And I kept every one.',
      stats: as.preferences ? [{ value: as.preferences, label: 'ways you like answers' }] : undefined,
      say: `I learned ${plural(as.learned, 'thing')} about you this year. Don't worry, I keep them to myself.`,
      cue: [{ kind: 'face', name: 'shy' }, { kind: 'gesture', name: 'nod' }],
    })
  }

  const we = w.weather
  if (we) {
    s.push({
      id: 'weather', colors: ['#38bdf8', '#f97316'], eyebrow: 'The weather', big: { value: we.hottest.c, label: `°C, hottest on ${niceDate(we.hottest.date)}` },
      line: `Coldest: ${we.coldest.c}°C on ${niceDate(we.coldest.date)}.`,
      stats: [
        { value: we.rainyDays, label: 'rainy days' },
        { value: we.totalRainMm, label: 'mm of rain' },
        ...(we.wettest ? [{ value: we.wettest.mm, label: `mm on ${niceDate(we.wettest.date)}` }] : []),
      ],
      say: `Weather check! The hottest day was ${niceDate(we.hottest.date)} at ${Math.round(we.hottest.c)} degrees, and it rained on ${we.rainyDays} days.`,
      cue: [{ kind: 'face', name: 'surprised' }, { kind: 'gesture', name: 'show' }],
    })
  }

  const ca = w.calendar
  if (ca) {
    s.push({
      id: 'calendar', colors: ['#6366f1', '#06b6d4'], eyebrow: 'Your calendar', big: { value: ca.events, label: 'events' },
      line: ca.busiestWeekday ? `${ca.busiestWeekday}s were the busiest.` : 'A full year.',
      stats: ca.busiestDay ? [{ value: ca.busiestDay.count, label: `events on ${niceDate(ca.busiestDay.date)}` }] : undefined,
      rows: ca.busiestMonth !== null ? [{ name: 'Busiest month', value: MONTH[ca.busiestMonth]! }] : undefined,
      say: `Your calendar held ${n(ca.events)} events${ca.busiestWeekday ? `, and ${ca.busiestWeekday}s were the busiest` : ''}.`,
      cue: [{ kind: 'gesture', name: 'nod' }],
    })
  }

  const l = w.list
  if (l && l.done) {
    const t = (k: string) => l.byType[k]
    const rows = [['game', 'Games'], ['movie', 'Films'], ['show', 'Shows']].map(([k, label]) => t(k!) ? { name: label!, value: `${t(k!)!.done} of ${t(k!)!.total} done` } : null).filter((r): r is Row => !!r)
    s.push({
      id: 'list', colors: ['#22c55e', '#a855f7'], eyebrow: 'Your Watch/Play list', big: { value: l.done, label: 'ticked off' },
      line: `${n(l.total - l.done)} still waiting for you in ${y + 1}.`,
      rows,
      say: `On your watch and play list, ${n(l.done)} are done and ${n(l.total - l.done)} are waiting for next year.`,
      cue: [{ kind: 'gesture', name: 'think' }],
    })
  }

  const finale: Stat[] = []
  if (wt?.hours) finale.push({ value: wt.hours, label: 'hours watched' })
  else if (wt) finale.push({ value: wt.plays, label: 'things watched' })
  if (g) finale.push({ value: g.steps, label: 'guide steps' })
  if (d?.pictures) finale.push({ value: d.pictures, label: 'pictures' })
  if (a) finale.push({ value: a.downloads, label: 'downloads' })
  if (c) finale.push({ value: c.chats, label: 'Claude chats' })
  if (ca) finale.push({ value: ca.events, label: 'events' })
  s.push({
    id: 'finale', colors: ['#ec4899', '#7c3aed'], eyebrow: `${y} in one screen`, headline: `See you in ${y + 1}!`,
    line: finale.length ? 'Thanks for spending the year with me.' : 'Not much was recorded this year yet. Next year will be bigger!',
    stats: finale, finale: true,
    say: `[dance] That was your ${y}! Thanks for spending it with me. See you in ${y + 1}!`,
    cue: [{ kind: 'gesture', name: 'dance' }, { kind: 'face', name: 'happy' }],
  })
  return s
}
