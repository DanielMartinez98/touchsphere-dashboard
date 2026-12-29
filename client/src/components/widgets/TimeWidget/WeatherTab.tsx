// The Weather tab: today, the next hours, the next days, the numbers, and the
// map.
//
// It used to be only the map — a satellite view filling the screen with a strip
// of three numbers under it and everything else (the forecast trace, the time
// scrubber, air quality) behind a "Details" toggle. Nothing on it answered the
// two questions anyone opens the weather for: will it rain later, and what is
// the rest of the week like. The hourly series behind the scrubber already held
// both (Open-Meteo, two days back to five ahead), so this page reads them out
// the way a phone's weather app does, and keeps the map as one card at the end.
//
// The map goes LAST on a phone and the kiosk, not first: Leaflet takes every
// drag that starts on it, so a map in the middle of a scrolling page is a band
// the finger cannot scroll through. On a wide screen it is the right column.

import { useMemo, type ReactElement } from 'react'
import {
  Sun, Moon, CloudSun, CloudMoon, Cloud, CloudFog, CloudDrizzle, CloudRain, CloudSnow, CloudLightning,
  Droplets, Wind, Gauge, Eye, Thermometer, Umbrella, Leaf, Clock3, CalendarRange, Map as MapIcon, CloudRainWind,
} from 'lucide-react'
import { useWeather } from '../../../hooks/useWeather'
import { useClock } from '../../../hooks/useClock'
import { useAirQuality } from '../../../hooks/useAirQuality'
import { useTimeline, wmoDescription, type TimelineSlot } from '../../../hooks/useTimeline'
import WeatherMap from '../WeatherWidget/WeatherMap'
import { Card, Section } from './parts'

// ── Reading a WMO code ───────────────────────────────────────────────────────

/** A bundled icon for a WMO weather code; day and night differ for clear skies. */
function WxIcon({ code, day = true, size = 22, className = '' }: { code: number; day?: boolean; size?: number; className?: string }) {
  let I: typeof Sun, tone: string
  if (code === 0)                  { I = day ? Sun : Moon;           tone = day ? 'text-amber-300' : 'text-indigo-200' }
  else if (code <= 2)              { I = day ? CloudSun : CloudMoon; tone = day ? 'text-amber-200' : 'text-indigo-200' }
  else if (code === 3)             { I = Cloud;                       tone = 'text-slate-300' }
  else if (code === 45 || code === 48) { I = CloudFog;               tone = 'text-slate-300' }
  else if (code >= 51 && code <= 57)   { I = CloudDrizzle;           tone = 'text-sky-300' }
  else if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) { I = CloudRain; tone = 'text-sky-300' }
  else if ((code >= 71 && code <= 77) || code === 85 || code === 86) { I = CloudSnow; tone = 'text-cyan-100' }
  else if (code >= 95)             { I = CloudLightning;             tone = 'text-yellow-300' }
  else                             { I = Cloud;                       tone = 'text-slate-300' }
  return <I size={size} className={`${tone} ${className}`} aria-hidden />
}

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function windDir(deg: number): string {
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8]
}
function hourLabel(dt: number): string {
  return new Date(dt).toLocaleTimeString([], { hour: 'numeric' })
}
function dayKey(dt: number): string {
  const d = new Date(dt)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

interface Day {
  key: string
  dt: number
  min: number
  max: number
  rain: number
  code: number
}

/** The hourly series folded into days: low, high, wettest hour, and the sky. */
function toDays(slots: TimelineSlot[]): Day[] {
  const today = dayKey(Date.now())
  const out = new Map<string, TimelineSlot[]>()
  let started = false
  for (const s of slots) {
    const k = dayKey(s.dt)
    if (k === today) started = true
    if (!started) continue
    if (!out.has(k)) out.set(k, [])
    out.get(k)!.push(s)
  }
  return [...out.entries()].map(([key, list]) => {
    const wettest = list.reduce((a, b) => (b.rain_chance > a.rain_chance ? b : a))
    // The sky is what most of the daylight hours look like, unless rain is
    // likely, in which case it is the rain — a sunny day with a 70% storm at
    // five is a stormy day to plan around.
    const daylight = list.filter(s => s.is_day)
    const pool = daylight.length ? daylight : list
    const counts = new Map<number, number>()
    for (const s of pool) counts.set(s.weather_code, (counts.get(s.weather_code) ?? 0) + 1)
    const usual = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    return {
      key,
      dt: list[0].dt,
      min: Math.min(...list.map(s => s.temp)),
      max: Math.max(...list.map(s => s.temp)),
      rain: wettest.rain_chance,
      code: wettest.rain_chance >= 0.5 ? wettest.weather_code : usual,
    }
  })
}

/** One line on what the next day holds for rain. */
function rainOutlook(next: TimelineSlot[]): string {
  if (!next.length) return ''
  const wetNow = next[0].precip > 0.1 || next[0].rain_chance >= 0.6
  if (wetNow) {
    const dry = next.find(s => s.precip <= 0.1 && s.rain_chance < 0.3)
    return dry ? `Rain now, easing around ${hourLabel(dry.dt)}.` : 'Rain now, and for most of the day.'
  }
  const wet = next.find(s => s.rain_chance >= 0.5)
  if (wet) return `Rain likely from around ${hourLabel(wet.dt)} (${Math.round(wet.rain_chance * 100)}%).`
  const best = next.reduce((a, b) => (b.rain_chance > a.rain_chance ? b : a))
  return best.rain_chance >= 0.25
    ? `Mostly dry. A ${Math.round(best.rain_chance * 100)}% chance of rain around ${hourLabel(best.dt)}.`
    : 'No rain expected in the next 24 hours.'
}

const AQI_TONE: Record<number, string> = {
  1: 'text-green-300', 2: 'text-lime-300', 3: 'text-yellow-300', 4: 'text-orange-300', 5: 'text-red-300',
}

function Tile({ icon, label, value, sub, tone = 'text-white' }: { icon: ReactElement; label: string; value: string; sub?: string; tone?: string }) {
  return (
    <Card className="p-3.5 flex flex-col gap-1 min-w-0">
      <span className="flex items-center gap-1.5 text-[13px] text-white/55">{icon}{label}</span>
      <span className={`text-[22px] font-semibold leading-tight truncate ${tone}`}>{value}</span>
      {sub && <span className="text-[13px] text-white/45 truncate">{sub}</span>}
    </Card>
  )
}

// ── The tab ──────────────────────────────────────────────────────────────────

export default function WeatherTab() {
  const { weather, error } = useWeather()
  const { aqi } = useAirQuality()
  const { timeline } = useTimeline()

  // The series is anchored to when it was fetched, so "now" is found by clock
  // time rather than by offset 0.
  const minute = Math.floor(useClock().getTime() / 60_000)
  const next24 = useMemo(
    () => timeline.filter(s => s.dt >= (minute - 30) * 60_000).slice(0, 25),
    [timeline, minute],
  )
  const hour = Math.floor(minute / 60)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const days = useMemo(() => toDays(timeline).slice(0, 6), [timeline, hour])
  const today = days[0]
  const nowSlot = next24[0]
  const lo = days.length ? Math.min(...days.map(d => d.min)) : 0
  const hi = days.length ? Math.max(...days.map(d => d.max)) : 1
  const span = Math.max(1, hi - lo)

  if (!weather && !timeline.length) {
    return (
      <Card className="p-6 text-center text-[15px] text-white/60">
        {error ? 'The weather could not be loaded. It will try again in a few minutes.' : 'Loading the weather…'}
      </Card>
    )
  }

  const temp  = weather ? weather.temp : nowSlot?.temp ?? 0
  const feels = weather ? weather.feels_like : nowSlot?.feels_like ?? 0
  const sky   = weather ? weather.description : nowSlot ? wmoDescription(nowSlot.weather_code) : ''
  const code  = nowSlot?.weather_code ?? 3
  const isDay = nowSlot?.is_day ?? true

  return (
    <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:gap-8 lg:items-start">
      <div className="flex flex-col gap-5 min-w-0">
        {/* Now. */}
        <Card className="p-5 flex items-center gap-5">
          <WxIcon code={code} day={isDay} size={72} className="shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] text-white/55 truncate">{weather ? `${weather.city}${weather.country ? `, ${weather.country}` : ''}` : 'Here'}</div>
            <div className="flex items-baseline gap-3 flex-wrap">
              <span className="font-display text-6xl font-bold tabular-nums text-white leading-none">{Math.round(temp)}°</span>
              <span className="text-[18px] text-white/85 capitalize">{sky}</span>
            </div>
            <div className="text-[14px] text-white/55 mt-1.5">
              Feels like {Math.round(feels)}°
              {today && <> · High {Math.round(today.max)}° · Low {Math.round(today.min)}°</>}
            </div>
          </div>
        </Card>
        {next24.length > 0 && (
          <p className="-mt-2 px-1 text-[15px] text-white/75 flex items-center gap-2">
            <Umbrella size={16} className="text-sky-300 shrink-0" />{rainOutlook(next24)}
          </p>
        )}

        {/* The next 24 hours. A row that scrolls sideways on a narrow screen;
            the only horizontal scroller on the page, so it never fights it. */}
        {next24.length > 1 && (
          <Section title="Next 24 hours" icon={<Clock3 size={14} />}>
            <Card className="overflow-x-auto">
              <div className="flex w-max px-1 py-3">
                {next24.map((s, i) => (
                  <div key={s.dt} className="w-[4.25rem] flex flex-col items-center gap-1.5">
                    <span className={`text-[13px] ${i === 0 ? 'text-yellow-200 font-semibold' : 'text-white/55'}`}>{i === 0 ? 'Now' : hourLabel(s.dt)}</span>
                    <WxIcon code={s.weather_code} day={s.is_day} size={24} />
                    <span className="text-[16px] font-semibold tabular-nums text-white">{Math.round(i === 0 && weather ? weather.temp : s.temp)}°</span>
                    <span className={`text-[13px] tabular-nums ${s.rain_chance >= 0.3 ? 'text-sky-300' : 'text-white/25'}`}>
                      {Math.round(s.rain_chance * 100)}%
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          </Section>
        )}

        {/* The days ahead, each with its range drawn against the whole week's,
            so a cold day reads as cold at a glance. */}
        {days.length > 1 && (
          <Section title={`Next ${days.length} days`} icon={<CalendarRange size={14} />}>
            <Card className="flex flex-col divide-y divide-white/5">
              {days.map((d, i) => (
                <div key={d.key} className="flex items-center gap-3 px-4 h-14">
                  <span className="w-[5.5rem] shrink-0 text-[15px] font-semibold text-white">
                    {i === 0 ? 'Today' : new Date(d.dt).toLocaleDateString([], { weekday: 'long' })}
                  </span>
                  <WxIcon code={d.code} size={24} className="shrink-0" />
                  <span className={`w-11 shrink-0 text-[13px] tabular-nums ${d.rain >= 0.3 ? 'text-sky-300' : 'text-white/25'}`}>
                    {Math.round(d.rain * 100)}%
                  </span>
                  <span className="w-9 shrink-0 text-right text-[15px] tabular-nums text-white/55">{Math.round(d.min)}°</span>
                  <span className="relative flex-1 h-1.5 rounded-full bg-white/10 min-w-[3rem]">
                    <span
                      className="absolute inset-y-0 rounded-full bg-gradient-to-r from-sky-400 via-yellow-300 to-orange-400"
                      style={{ left: `${((d.min - lo) / span) * 100}%`, right: `${100 - ((d.max - lo) / span) * 100}%` }}
                    />
                  </span>
                  <span className="w-9 shrink-0 text-[15px] tabular-nums font-semibold text-white">{Math.round(d.max)}°</span>
                </div>
              ))}
            </Card>
          </Section>
        )}

        {/* The numbers, as tiles rather than a strip that scrolled sideways. */}
        {weather && (
          <Section title="Right now" icon={<Thermometer size={14} />}>
            <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2">
              <Tile icon={<Droplets size={14} />} label="Humidity" value={`${weather.humidity}%`} />
              <Tile icon={<Wind size={14} />} label="Wind" value={`${Math.round(weather.wind_speed * 3.6)} km/h`} sub={`From the ${windDir(weather.wind_deg)}`} />
              <Tile icon={<Umbrella size={14} />} label="Rain chance" value={`${Math.round(weather.rain_chance * 100)}%`}
                sub={weather.rain_1h > 0 ? `${weather.rain_1h} mm last hour` : 'None in the last hour'} />
              <Tile icon={<Cloud size={14} />} label="Cloud cover" value={`${weather.clouds}%`} />
              <Tile icon={<Gauge size={14} />} label="Pressure" value={`${weather.pressure} hPa`} />
              <Tile icon={<Eye size={14} />} label="Visibility" value={weather.visibility >= 10_000 ? '10+ km' : `${(weather.visibility / 1000).toFixed(1)} km`} />
              {aqi && (
                <Tile icon={<Leaf size={14} />} label="Air quality" value={sentence(aqi.aqi_label)} tone={AQI_TONE[aqi.aqi] ?? 'text-white'}
                  sub={`AQI ${aqi.aqi} of 5 · PM2.5 ${aqi.pm2_5.toFixed(0)} µg`} />
              )}
              {nowSlot && (
                <Tile icon={<CloudRainWind size={14} />} label="Clouds by height" value={`${nowSlot.cloud_low}% low`}
                  sub={`${nowSlot.cloud_mid}% mid · ${nowSlot.cloud_high}% high`} />
              )}
            </div>
          </Section>
        )}
      </div>

      {/* The map: radar for the last two hours and the next half hour, live
          clouds now, and the scrubber for the whole week of numbers. */}
      <Section title="Map" icon={<MapIcon size={14} />} className="lg:sticky lg:top-0">
        <div className="h-[30rem] lg:h-[calc(100dvh-9rem)] min-h-[24rem] rounded-2xl overflow-hidden border border-hairline">
          <WeatherMap card />
        </div>
      </Section>
    </div>
  )
}
