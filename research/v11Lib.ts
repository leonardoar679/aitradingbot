import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { PEG_RANGE } from '../shared/forecast/features'
import { RANK_FEATURE_COUNT, RANK_FEATURE_LINES, rawFeaturesAt } from '../shared/forecast/rankModel/features'
import { HOUR, seriesOf, splitInstruments, type HourBar, type HourSeries } from '../shared/forecast/rankModel/hourSeries'

// THE RANKING STUDY'S PANEL (V11 Stage 4, 7 December 2026): every USDT pair's hourly bars from Binance's archive
// (research/fetch-forecast-archive.mjs, INTERVAL=1h ALL_PAIRS=1 LEVERAGED_RULE=v2) as instruments on the hourly grid, the
// coins judged at each hour, and each judged coin's row -- its inputs (shared/forecast/rankModel/features.ts, the code the
// app reads its own bars with) and what its price then did. Reads the archive, writes its own folder; places nothing.

export interface Instrument {
  id: number
  pair: string
  /** 0 for a ticker's first life, 1 after its first break (a ticker reused or redenominated), and so on. */
  part: number
  series: HourSeries
}

const SERIES_FIELDS = ['open', 'high', 'low', 'close', 'quoteVolume', 'takerShare', 'trades'] as const

/** The archive's hourly bar lines of every pair, each pair's months in order, as instruments. */
export function instrumentsOfArchive(archive: string, say: (line: string) => void = () => undefined): Instrument[] {
  const dir = join(archive, 'bars-1h')
  const byPair = new Map<string, string[]>()
  for (const name of readdirSync(dir)) {
    const match = /^([A-Z0-9]+)-(\d{4}-\d{2})\.jsonl$/.exec(name)
    if (match === null) continue
    const files = byPair.get(match[1]) ?? []
    files.push(name)
    byPair.set(match[1], files)
  }
  const out: Instrument[] = []
  let pairs = 0
  for (const pair of [...byPair.keys()].sort()) {
    const bars: HourBar[] = []
    for (const name of byPair.get(pair)!.sort()) {
      for (const line of readFileSync(join(dir, name), 'utf-8').split('\n')) {
        if (line === '') continue
        const row = JSON.parse(line) as number[]
        bars.push({ time: row[0], open: row[1], high: row[2], low: row[3], close: row[4], quoteVolume: row[6], takerShare: row[5] > 0 ? row[7] / row[5] : Number.NaN, trades: row[8] })
      }
    }
    for (const [part, mine] of splitInstruments(bars).entries()) {
      const series = seriesOf(mine)
      if (series !== null) out.push({ id: out.length, pair, part, series })
    }
    if (++pairs % 100 === 0) say(`  ${pairs} of ${byPair.size} pairs read`)
  }
  return out
}

/** The instruments written as one file of 32-bit figures and an index: read back in seconds, where the archive's lines
 * take minutes. */
export function writePanel(dir: string, instruments: readonly Instrument[]): void {
  mkdirSync(dir, { recursive: true })
  const file = openSync(join(dir, 'series.f32'), 'w')
  const index: { id: number; pair: string; part: number; startHour: number; length: number; offset: number }[] = []
  let offset = 0
  for (const instrument of instruments) {
    const length = instrument.series.close.length
    index.push({ id: instrument.id, pair: instrument.pair, part: instrument.part, startHour: instrument.series.startHour, length, offset })
    for (const field of SERIES_FIELDS) writeSync(file, Buffer.from(instrument.series[field].buffer, instrument.series[field].byteOffset, length * 4))
    writeSync(file, Buffer.from(Float32Array.from(instrument.series.filled).buffer))
    offset += length * (SERIES_FIELDS.length + 1)
  }
  closeSync(file)
  writeFileSync(join(dir, 'instruments.json'), JSON.stringify(index))
}

export function readPanel(dir: string): Instrument[] {
  const index = JSON.parse(readFileSync(join(dir, 'instruments.json'), 'utf-8')) as { id: number; pair: string; part: number; startHour: number; length: number; offset: number }[]
  const bytes = readFileSync(join(dir, 'series.f32'))
  const all = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
  return index.map((entry) => {
    const at = (field: number): Float32Array => all.subarray(entry.offset + field * entry.length, entry.offset + (field + 1) * entry.length)
    return {
      id: entry.id,
      pair: entry.pair,
      part: entry.part,
      series: { startHour: entry.startHour, open: at(0), high: at(1), low: at(2), close: at(3), quoteVolume: at(4), takerShare: at(5), trades: at(6), filled: Uint8Array.from(at(7)) }
    }
  })
}

export const panelExists = (dir: string): boolean => existsSync(join(dir, 'instruments.json')) && existsSync(join(dir, 'series.f32'))

// --- the coins judged at an hour -------------------------------------------------------------------------------------

export const UNIVERSE_LINES = {
  /** The most-traded coins judged, by the quote volume of the thirty days before the hour. */
  top: 60,
  volumeHours: 720,
  /** The app's own rule, as near as hourly bars tell it (shared/forecast/universe.ts: the fifty USDT pairs most traded
   * over a day with at least twenty million dollars of it, Bitcoin and ether always): the second universe a result
   * must also hold on. */
  liveTop: 50,
  liveVolumeHours: 24,
  liveMinQuote: 20_000_000,
  /** A coin whose last week stayed within the app's peg range is pegged to something and is not judged. */
  pegHours: 168
} as const

/** Row flags. */
export const IN_TOP = 1
export const IN_LIVE = 2
/** The instrument's bars end inside the horizon (it was delisted): the move is settled at its last close. One bit a
 * horizon, in HORIZON_HOURS' order, from this one up. */
export const ENDED_FIRST = 4

export const HORIZON_HOURS = [1, 4, 24, 168] as const

/** Per instrument, the running sum of its quote volume: a window's volume is one subtraction. */
export function volumeSums(instruments: readonly Instrument[]): Float64Array[] {
  return instruments.map((instrument) => {
    const volume = instrument.series.quoteVolume
    const sums = new Float64Array(volume.length + 1)
    for (let at = 0; at < volume.length; at++) sums[at + 1] = sums[at] + volume[at]
    return sums
  })
}

function pegged(series: HourSeries, end: number): boolean {
  let high = -Infinity
  let low = Infinity
  for (let at = end - UNIVERSE_LINES.pegHours; at < end; at++) {
    if (series.high[at] > high) high = series.high[at]
    if (series.low[at] < low) low = series.low[at]
  }
  return low > 0 && high / low - 1 < PEG_RANGE
}

export interface Judged {
  instrument: number
  flags: number
}

/** The coins judged at an hour: those whose bar of the hour is there and real, with thirty days of bars closed before
 * it and not pegged; of them the UNIVERSE_LINES.top most traded over the thirty days before (IN_TOP), and those the
 * app's own rule would hold (IN_LIVE). One instrument a pair: a ticker's two lives never overlap. */
export function judgedAt(instruments: readonly Instrument[], sums: readonly Float64Array[], hour: number, majors: ReadonlySet<number>): Judged[] {
  const month: { instrument: number; volume: number }[] = []
  const day: { instrument: number; volume: number }[] = []
  for (const instrument of instruments) {
    const end = hour - instrument.series.startHour
    if (end < RANK_FEATURE_LINES.minBars || end >= instrument.series.close.length || instrument.series.filled[end] === 1) continue
    const mine = sums[instrument.id]
    month.push({ instrument: instrument.id, volume: mine[end] - mine[end - UNIVERSE_LINES.volumeHours] })
    day.push({ instrument: instrument.id, volume: mine[end] - mine[end - UNIVERSE_LINES.liveVolumeHours] })
  }
  const flags = new Map<number, number>()
  const take = (ranked: { instrument: number; volume: number }[], most: number, least: number, flag: number): void => {
    ranked.sort((a, b) => b.volume - a.volume || a.instrument - b.instrument)
    let taken = 0
    for (const entry of ranked) {
      if (taken >= most || !(entry.volume > least)) break
      const instrument = instruments[entry.instrument]
      if (pegged(instrument.series, hour - instrument.series.startHour)) continue
      flags.set(entry.instrument, (flags.get(entry.instrument) ?? 0) | flag)
      taken++
    }
  }
  take(month, UNIVERSE_LINES.top, 0, IN_TOP)
  take(day, UNIVERSE_LINES.liveTop, UNIVERSE_LINES.liveMinQuote, IN_LIVE)
  // Bitcoin and ether are in the app's universe whatever they traded.
  for (const entry of day) if (majors.has(entry.instrument)) flags.set(entry.instrument, (flags.get(entry.instrument) ?? 0) | IN_LIVE)
  return [...flags].map(([instrument, value]) => ({ instrument, flags: value })).sort((a, b) => a.instrument - b.instrument)
}

// --- a judged coin's row ---------------------------------------------------------------------------------------------

/** A row's figures: the inputs, then each horizon's move from the hour's open, then each horizon's move from the next
 * hour's open (the same call entered a bar late: what is left of a result that was only the bounce between bid and ask). */
export const ROW_WIDTH = RANK_FEATURE_COUNT + 2 * HORIZON_HOURS.length
export const MOVE_AT = RANK_FEATURE_COUNT
export const LATE_MOVE_AT = RANK_FEATURE_COUNT + HORIZON_HOURS.length

/** The move from the open of the bar at `from` over `hours`, in log terms; where the bars end first, to the last close,
 * and `ended` says so. NaN where the bar at `from` is not there. */
export function moveFrom(series: HourSeries, from: number, hours: number): { move: number; ended: boolean } {
  const length = series.close.length
  if (from < 0 || from >= length) return { move: Number.NaN, ended: true }
  const entry = series.open[from]
  if (from + hours < length) return { move: Math.log(series.open[from + hours] / entry), ended: false }
  return { move: Math.log(series.close[length - 1] / entry), ended: true }
}

/** One judged coin's row at an hour, written into `out` at `at`; its flags with the ended bits. `archiveEnd` is the
 * archive's last hour: an instrument whose bars reach its last day was not delisted, the archive ended, and a move the
 * archive does not hold is not known (NaN) rather than settled. */
export function rowAt(instrument: Instrument, btc: HourSeries, hour: number, flags: number, out: Float32Array, at: number, scratch: Float64Array, archiveEnd: number): number {
  const end = hour - instrument.series.startHour
  rawFeaturesAt(instrument.series, end, btc, scratch)
  for (let feature = 0; feature < RANK_FEATURE_COUNT; feature++) out[at + feature] = scratch[feature]
  const length = instrument.series.close.length
  const alive = instrument.series.startHour + length - 1 >= archiveEnd - 24
  let withEnded = flags
  for (const [index, hours] of HORIZON_HOURS.entries()) {
    const now = moveFrom(instrument.series, end, hours)
    const late = moveFrom(instrument.series, end + 1, hours)
    out[at + MOVE_AT + index] = now.ended && alive ? Number.NaN : now.move
    out[at + LATE_MOVE_AT + index] = late.ended && alive ? Number.NaN : late.move
    if (now.ended && !alive) withEnded |= ENDED_FIRST << index
  }
  return withEnded
}

export const hourOfDate = (iso: string): number => Math.floor(Date.parse(iso) / 1000 / HOUR)
export const dateOfHour = (hour: number): string => new Date(hour * HOUR * 1000).toISOString()
