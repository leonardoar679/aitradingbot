import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RANK_FEATURES, RANK_FEATURES_VERSION, RANK_FEATURE_COUNT } from '../shared/forecast/rankModel/features'
import { HORIZON_HOURS, ROW_WIDTH, UNIVERSE_LINES, dateOfHour, hourOfDate, instrumentsOfArchive, judgedAt, panelExists, readPanel, rowAt, volumeSums, writePanel } from './v11Lib'

// THE RANKING STUDY'S ROWS (V11 Stage 4, 7 December 2026): for every hour of a year, the coins judged at it and each
// one's row -- its inputs and what its price then did (research/v11Lib.ts). Read-only on the archive; writes
// <OUT>/series.f32 and instruments.json once (the panel), then <OUT>/rows-<year>.f32 (ROW_WIDTH 32-bit figures a row) and
// <OUT>/rows-<year>.meta (three 32-bit integers a row: the hour, the instrument, the flags), and rows-<year>.json.
//
//   ARCHIVE=E:/traderspider-research/archive-v11 OUT=E:/traderspider-research/panel-v11 YEARS=2019,2020 node research/.v11Rows.mjs
//   STEP=panel builds the panel alone (do it once, before the years are run side by side).

const ARCHIVE = process.env.ARCHIVE ?? 'E:/traderspider-research/archive-v11'
const OUT = process.env.OUT ?? 'E:/traderspider-research/panel-v11'
const STEP = process.env.STEP ?? 'rows'
const YEARS = (process.env.YEARS ?? '').split(',').filter((year) => year !== '').map(Number)
const say = (line: string): void => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`)

mkdirSync(OUT, { recursive: true })
if (!panelExists(OUT)) {
  say(`reading the archive's hourly bars from ${ARCHIVE}`)
  const made = instrumentsOfArchive(ARCHIVE, say)
  writePanel(OUT, made)
  say(`the panel: ${made.length} instruments of ${new Set(made.map((instrument) => instrument.pair)).size} pairs, ${made.reduce((sum, instrument) => sum + instrument.series.close.length, 0)} hours`)
}
if (STEP === 'panel') process.exit(0)

const instruments = readPanel(OUT)
const sums = volumeSums(instruments)
const btc = instruments.find((instrument) => instrument.pair === 'BTCUSDT' && instrument.part === 0)
if (btc === undefined) throw new Error('the panel holds no BTCUSDT')
const majors = new Set(instruments.filter((instrument) => instrument.pair === 'BTCUSDT' || instrument.pair === 'ETHUSDT').map((instrument) => instrument.id))
const archiveEnd = instruments.reduce((most, instrument) => Math.max(most, instrument.series.startHour + instrument.series.close.length - 1), 0)
say(`${instruments.length} instruments; the archive ends ${dateOfHour(archiveEnd)}`)

for (const year of YEARS) {
  const from = hourOfDate(`${year}-01-01T00:00:00Z`)
  const to = Math.min(hourOfDate(`${year + 1}-01-01T00:00:00Z`), archiveEnd + 1)
  const figures: Float32Array[] = []
  const metas: Int32Array[] = []
  const scratch = new Float64Array(RANK_FEATURE_COUNT)
  let rows = 0
  let hours = 0
  for (let hour = from; hour < to; hour++) {
    const judged = judgedAt(instruments, sums, hour, majors)
    if (judged.length === 0) continue
    const block = new Float32Array(judged.length * ROW_WIDTH)
    const meta = new Int32Array(judged.length * 3)
    for (const [index, entry] of judged.entries()) {
      const flags = rowAt(instruments[entry.instrument], btc.series, hour, entry.flags, block, index * ROW_WIDTH, scratch, archiveEnd)
      meta[index * 3] = hour
      meta[index * 3 + 1] = entry.instrument
      meta[index * 3 + 2] = flags
    }
    figures.push(block)
    metas.push(meta)
    rows += judged.length
    hours++
    if (hours % 1000 === 0) say(`  ${year}: ${hours} hours, ${rows} rows`)
  }
  const all = new Float32Array(rows * ROW_WIDTH)
  const allMeta = new Int32Array(rows * 3)
  let at = 0
  for (const [index, block] of figures.entries()) {
    all.set(block, at * ROW_WIDTH)
    allMeta.set(metas[index], at * 3)
    at += block.length / ROW_WIDTH
  }
  writeFileSync(join(OUT, `rows-${year}.f32`), Buffer.from(all.buffer))
  writeFileSync(join(OUT, `rows-${year}.meta`), Buffer.from(allMeta.buffer))
  writeFileSync(join(OUT, `rows-${year}.json`), JSON.stringify({ version: 'v11-rows-v1', features: RANK_FEATURES, featuresVersion: RANK_FEATURES_VERSION, horizons: HORIZON_HOURS, universe: UNIVERSE_LINES, year, hours, rows, from: dateOfHour(from), to: dateOfHour(to), archiveEnd: dateOfHour(archiveEnd) }, null, 1))
  say(`${year}: ${hours} hours, ${rows} rows written`)
}
