import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RANK_FEATURES, RANK_FEATURE_COUNT, crossSectionRanks } from '../shared/forecast/rankModel/features'
import { UNCERTAINTY_LINES, bootstrapOverHours, type HourSample, type Statistic } from '../shared/forecast/uncertainty'
import { HORIZON_HOURS, IN_LIVE, IN_TOP, LATE_MOVE_AT, MOVE_AT, ROW_WIDTH, dateOfHour, hourOfDate } from './v11Lib'

// THE RANKING STUDY (V11 Stage 4, 7 December 2026): which coins beat the others over the next 1, 4, 24 and 168 hours,
// asked of a linear model of each coin's places among the coins judged (shared/forecast/rankModel/features.ts), fitted on
// the years before and scored on the year after, beside two rules that need no fitting (four weeks' momentum, a day's
// reversal). Reads <DIR>/rows-<year>.{f32,meta} (research/v11Rows.ts); writes RESULT. Places nothing.
//
//   PHASE=discovery  tests 2021, 2022, 2023 and 2024, each on a model of the years before it: where the model's form is
//                    chosen. Nothing from 2025 on is read.
//   PHASE=heldout    the registered form, fitted on 2019-2024, read once on January-September 2025 (A) and once on
//                    October 2025-October 2026 (B). Only after the registrations are committed.
//
//   DIR=E:/traderspider-research/panel-v11 PHASE=discovery RESULT=research/v11-discovery.json node research/.v11Study.mjs

const DIR = process.env.DIR ?? 'E:/traderspider-research/panel-v11'
const PHASE = process.env.PHASE ?? 'discovery'
const RESULT = process.env.RESULT ?? join('research', PHASE === 'heldout' ? 'v11-heldout.json' : 'v11-discovery.json')
if (PHASE !== 'discovery' && PHASE !== 'heldout') throw new Error('PHASE is discovery or heldout')
const say = (line: string): void => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`)

export const STUDY_LINES = {
  /** How often a call is made, in hours, a horizon: every hour for the hour ahead, every four for four hours and a day
   * (a day's calls then overlap six deep), once a day for the week. */
  stepHours: [1, 4, 4, 24],
  /** The fewest coins with an outcome for an hour to be scored. */
  minCoins: 20,
  /** The shares of the coins called at the top and at the bottom. */
  fifth: 0.2,
  /** The ridge's weights tried in discovery (on the inputs' covariance, whose diagonal is about a twelfth). */
  ridge: [0.0001, 0.001, 0.01, 0.1],
  /** Blocks of consecutive calls resampled together: twice the calls a horizon's outcomes overlap, two at least. */
  blockCalls: [2, 2, 12, 14],
  /** Bitcoin's four weeks before the hour say which market it was: risen or fallen. */
  regimeFeature: 'r672',
  roundTripPct: 0.24,
  /** The hour's move that makes a rebound call (V11-TAILREV), as a share of the price. */
  tailMove: 0.05
} as const

// --- the rows --------------------------------------------------------------------------------------------------------

interface RowSet {
  /** Per hour judged: the hour, and where its rows start. */
  hours: Int32Array
  start: Int32Array
  /** Per row: the coin's places (RANK_FEATURE_COUNT a row), its moves and its moves entered a bar late (four a row), the
   * last hour's own move (for the rebound rule), its instrument. */
  ranks: Float32Array
  moves: Float32Array
  late: Float32Array
  lastHour: Float32Array
  instrument: Int32Array
  /** Per hour: 1 where Bitcoin had risen over the four weeks before, 0 where it had fallen, 2 where that is not known. */
  btcUp: Uint8Array
}

function readYears(years: readonly number[], flag: number): RowSet {
  const index = JSON.parse(readFileSync(join(DIR, 'instruments.json'), 'utf-8')) as { id: number; pair: string; part: number }[]
  const btc = index.find((entry) => entry.pair === 'BTCUSDT' && entry.part === 0)!.id
  const regimeAt = RANK_FEATURES.indexOf(STUDY_LINES.regimeFeature)
  const r1At = RANK_FEATURES.indexOf('r1')
  const parts: { hours: number[]; start: number[]; ranks: Float32Array[]; moves: Float32Array[]; late: Float32Array[]; lastHour: number[]; instrument: number[]; btcUp: number[] } = { hours: [], start: [], ranks: [], moves: [], late: [], lastHour: [], instrument: [], btcUp: [] }
  let total = 0
  for (const year of years) {
    const bytes = readFileSync(join(DIR, `rows-${year}.f32`))
    const figures = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
    const metaBytes = readFileSync(join(DIR, `rows-${year}.meta`))
    const meta = new Int32Array(metaBytes.buffer, metaBytes.byteOffset, metaBytes.byteLength / 4)
    const rows = meta.length / 3
    for (let from = 0; from < rows; ) {
      const hour = meta[from * 3]
      let to = from
      while (to < rows && meta[to * 3] === hour) to++
      const mine: number[] = []
      let btcMove = Number.NaN
      for (let row = from; row < to; row++) {
        if (meta[row * 3 + 1] === btc) btcMove = figures[row * ROW_WIDTH + regimeAt]
        if ((meta[row * 3 + 2] & flag) !== 0) mine.push(row)
      }
      if (mine.length > 0) {
        const raw = mine.map((row) => Float64Array.from(figures.subarray(row * ROW_WIDTH, row * ROW_WIDTH + RANK_FEATURE_COUNT)))
        const places = crossSectionRanks(raw)
        const ranks = new Float32Array(mine.length * RANK_FEATURE_COUNT)
        const moves = new Float32Array(mine.length * HORIZON_HOURS.length)
        const late = new Float32Array(mine.length * HORIZON_HOURS.length)
        for (const [at, row] of mine.entries()) {
          ranks.set(places[at], at * RANK_FEATURE_COUNT)
          moves.set(figures.subarray(row * ROW_WIDTH + MOVE_AT, row * ROW_WIDTH + MOVE_AT + HORIZON_HOURS.length), at * HORIZON_HOURS.length)
          late.set(figures.subarray(row * ROW_WIDTH + LATE_MOVE_AT, row * ROW_WIDTH + LATE_MOVE_AT + HORIZON_HOURS.length), at * HORIZON_HOURS.length)
          parts.lastHour.push(figures[row * ROW_WIDTH + r1At])
          parts.instrument.push(meta[row * 3 + 1])
        }
        parts.hours.push(hour)
        parts.start.push(total)
        parts.ranks.push(ranks)
        parts.moves.push(moves)
        parts.late.push(late)
        parts.btcUp.push(Number.isFinite(btcMove) ? (btcMove > 0 ? 1 : 0) : 2)
        total += mine.length
      }
      from = to
    }
    say(`  ${year}: read`)
  }
  const join32 = (blocks: Float32Array[], width: number): Float32Array => {
    const out = new Float32Array(total * width)
    let at = 0
    for (const block of blocks) {
      out.set(block, at)
      at += block.length
    }
    return out
  }
  return {
    hours: Int32Array.from(parts.hours),
    start: Int32Array.from([...parts.start, total]),
    ranks: join32(parts.ranks, RANK_FEATURE_COUNT),
    moves: join32(parts.moves, HORIZON_HOURS.length),
    late: join32(parts.late, HORIZON_HOURS.length),
    lastHour: Float32Array.from(parts.lastHour),
    instrument: Int32Array.from(parts.instrument),
    btcUp: Uint8Array.from(parts.btcUp)
  }
}

// --- the model -------------------------------------------------------------------------------------------------------

/** Places of the values given among themselves, -0.5 to +0.5, ties sharing; NaN stays NaN (it is not ranked). */
function placesOf(values: Float64Array, out: Float64Array): number {
  const order: number[] = []
  for (let at = 0; at < values.length; at++) {
    if (Number.isFinite(values[at])) order.push(at)
    else out[at] = Number.NaN
  }
  const held = order.length
  order.sort((a, b) => values[a] - values[b])
  for (let from = 0; from < held; ) {
    let to = from
    while (to + 1 < held && values[order[to + 1]] === values[order[from]]) to++
    const shared = held === 1 ? 0 : ((from + to) / 2 + 0.5) / held - 0.5
    for (let at = from; at <= to; at++) out[order[at]] = shared
    from = to + 1
  }
  return held
}

/** Ridge regression of each coin's place by its move on its places by its inputs, over the calls of the hours given: no
 * constant (places are centred), the weight on the inputs' covariance. */
function fitRidge(set: RowSet, horizon: number, fromHour: number, toHour: number, weight: number): Float64Array {
  const F = RANK_FEATURE_COUNT
  const xtx = new Float64Array(F * F)
  const xty = new Float64Array(F)
  const step = STUDY_LINES.stepHours[horizon]
  let n = 0
  const moves = new Float64Array(256)
  const places = new Float64Array(256)
  for (let h = 0; h < set.hours.length; h++) {
    const hour = set.hours[h]
    if (hour < fromHour || hour >= toHour || hour % step !== 0) continue
    const from = set.start[h]
    const coins = set.start[h + 1] - from
    for (let at = 0; at < coins; at++) moves[at] = set.moves[(from + at) * HORIZON_HOURS.length + horizon]
    if (placesOf(moves.subarray(0, coins), places) < STUDY_LINES.minCoins) continue
    for (let at = 0; at < coins; at++) {
      const y = places[at]
      if (!Number.isFinite(y)) continue
      const base = (from + at) * F
      for (let a = 0; a < F; a++) {
        const xa = set.ranks[base + a]
        if (xa === 0) continue
        xty[a] += xa * y
        const rowAt = a * F
        for (let b = a; b < F; b++) xtx[rowAt + b] += xa * set.ranks[base + b]
      }
      n++
    }
  }
  if (n === 0) return new Float64Array(F)
  // The normal equations on the covariance scale, solved by Gaussian elimination with pivoting.
  const a = new Float64Array(F * (F + 1))
  for (let r = 0; r < F; r++) {
    for (let c = 0; c < F; c++) a[r * (F + 1) + c] = (r <= c ? xtx[r * F + c] : xtx[c * F + r]) / n + (r === c ? weight : 0)
    a[r * (F + 1) + F] = xty[r] / n
  }
  for (let col = 0; col < F; col++) {
    let pivot = col
    for (let r = col + 1; r < F; r++) if (Math.abs(a[r * (F + 1) + col]) > Math.abs(a[pivot * (F + 1) + col])) pivot = r
    if (pivot !== col) for (let c = 0; c <= F; c++) [a[col * (F + 1) + c], a[pivot * (F + 1) + c]] = [a[pivot * (F + 1) + c], a[col * (F + 1) + c]]
    const lead = a[col * (F + 1) + col]
    if (!(Math.abs(lead) > 1e-14)) continue
    for (let r = 0; r < F; r++) {
      if (r === col) continue
      const factor = a[r * (F + 1) + col] / lead
      if (factor === 0) continue
      for (let c = col; c <= F; c++) a[r * (F + 1) + c] -= factor * a[col * (F + 1) + c]
    }
  }
  return Float64Array.from({ length: F }, (_, r) => (Math.abs(a[r * (F + 1) + r]) > 1e-14 ? a[r * (F + 1) + F] / a[r * (F + 1) + r] : 0))
}

type Scorer = (set: RowSet, row: number) => number
const linear =
  (weights: Float64Array): Scorer =>
  (set, row) => {
    let sum = 0
    const base = row * RANK_FEATURE_COUNT
    for (let f = 0; f < RANK_FEATURE_COUNT; f++) sum += weights[f] * set.ranks[base + f]
    return sum
  }
const byFeature = (name: (typeof RANK_FEATURES)[number], sign: 1 | -1): Scorer => {
  const at = RANK_FEATURES.indexOf(name)
  return (set, row) => sign * set.ranks[row * RANK_FEATURE_COUNT + at]
}

// --- the score -------------------------------------------------------------------------------------------------------

/** An hour's sample: the rank correlation and 1; the top fifth's coins that beat the middle one and those that moved
 * against it at all; the bottom fifth's that trailed it, likewise; the top fifth's mean move less the bottom's and 1; then
 * for all calls and for each of the five levels of how far the score is from the middle: the rises, the rises called up,
 * the falls, the falls called down. */
const SAMPLE_WIDTH = 8 + 4 * 6 + 10
const EXTRA = 8 + 4 * 6

/** `swings` holds each coin's place by its thirty days' swings: the rank correlation is also read inside each third of
 * them, where a coin is ranked only among coins that swing as it does. */
function sampleOf(scores: Float64Array, moves: Float64Array, swings: Float64Array, coins: number, scratch: { a: Float64Array; b: Float64Array }): number[] | null {
  const held: number[] = []
  for (let at = 0; at < coins; at++) if (Number.isFinite(moves[at]) && Number.isFinite(scores[at])) held.push(at)
  const n = held.length
  if (n < STUDY_LINES.minCoins) return null
  const sample = new Array<number>(SAMPLE_WIDTH).fill(0)
  const sortedMoves = held.map((at) => moves[at]).sort((x, y) => x - y)
  const median = n % 2 === 1 ? sortedMoves[(n - 1) / 2] : (sortedMoves[n / 2 - 1] + sortedMoves[n / 2]) / 2
  // The rank correlation: Pearson's of the two sets of places.
  const s = scratch.a.subarray(0, n)
  const m = scratch.b.subarray(0, n)
  const sv = Float64Array.from(held, (at) => scores[at])
  const mv = Float64Array.from(held, (at) => moves[at])
  placesOf(sv, s)
  placesOf(mv, m)
  let ss = 0
  let mm = 0
  let sm = 0
  for (let k = 0; k < n; k++) {
    ss += s[k] * s[k]
    mm += m[k] * m[k]
    sm += s[k] * m[k]
  }
  sample[0] = ss > 0 && mm > 0 ? sm / Math.sqrt(ss * mm) : 0
  sample[1] = 1
  const order = held.slice().sort((x, y) => scores[x] - scores[y])
  const fifth = Math.max(1, Math.floor(n * STUDY_LINES.fifth))
  let top = 0
  let bottom = 0
  for (let k = 0; k < fifth; k++) {
    const low = moves[order[k]]
    const high = moves[order[n - 1 - k]]
    bottom += low
    top += high
    if (high !== median) {
      sample[3]++
      if (high > median) sample[2]++
    }
    if (low !== median) {
      sample[5]++
      if (low < median) sample[4]++
    }
  }
  sample[6] = (top - bottom) / fifth
  sample[7] = 1
  // The call on every coin: up where its score is above the middle; scored on what its own price did.
  const byDistance = held.slice().sort((x, y) => Math.abs(scores[x]) - Math.abs(scores[y]))
  for (const [place, at] of byDistance.entries()) {
    if (scores[at] === 0 || moves[at] === 0) continue
    const level = Math.min(4, Math.floor((5 * place) / n))
    const rose = moves[at] > 0
    const right = scores[at] > 0 === rose
    for (const base of [8, 12 + 4 * level]) {
      if (rose) {
        sample[base]++
        if (right) sample[base + 1]++
      } else {
        sample[base + 2]++
        if (right) sample[base + 3]++
      }
    }
    // What the call made, as a share of the price (not its log): the move the way called.
    const made = (scores[at] > 0 ? 1 : -1) * (Math.exp(moves[at]) - 1)
    sample[EXTRA + 4] += made
    sample[EXTRA + 5]++
    if (level === 4) {
      sample[EXTRA + 2] += made
      sample[EXTRA + 3]++
    }
  }
  // The fifths' moves as shares of the price: what a basket of each would have made, one less the other.
  let topSimple = 0
  let bottomSimple = 0
  for (let k = 0; k < fifth; k++) {
    bottomSimple += Math.exp(moves[order[k]]) - 1
    topSimple += Math.exp(moves[order[n - 1 - k]]) - 1
  }
  sample[EXTRA] = (topSimple - bottomSimple) / fifth
  sample[EXTRA + 1] = 1
  sample[EXTRA + 8] = topSimple / fifth - sortedMoves.reduce((sum, move) => sum + Math.exp(move) - 1, 0) / n
  sample[EXTRA + 9] = 1
  // The rank correlation inside each third of the coins by their swings.
  const bySwing = held.slice().sort((x, y) => swings[x] - swings[y])
  let within = 0
  let withinSS = 0
  let withinMM = 0
  for (let third = 0; third < 3; third++) {
    const mine = bySwing.slice(Math.floor((third * n) / 3), Math.floor(((third + 1) * n) / 3))
    if (mine.length < 3) continue
    const a = scratch.a.subarray(0, mine.length)
    const b = scratch.b.subarray(0, mine.length)
    placesOf(Float64Array.from(mine, (at) => scores[at]), a)
    placesOf(Float64Array.from(mine, (at) => moves[at]), b)
    for (let k = 0; k < mine.length; k++) {
      within += a[k] * b[k]
      withinSS += a[k] * a[k]
      withinMM += b[k] * b[k]
    }
  }
  sample[EXTRA + 6] = withinSS > 0 && withinMM > 0 ? within / Math.sqrt(withinSS * withinMM) : 0
  sample[EXTRA + 7] = 1
  return sample
}

const ratio =
  (top: number, bottom: number): Statistic =>
  (sums) =>
    sums[bottom] > 0 ? sums[top] / sums[bottom] : Number.NaN
const balanced =
  (base: number): Statistic =>
  (sums) =>
    sums[base] > 0 && sums[base + 2] > 0 ? (sums[base + 1] / sums[base] + sums[base + 3] / sums[base + 2]) / 2 : Number.NaN
const STATISTICS: readonly Statistic[] = [
  ratio(0, 1),
  // The top and the bottom fifth together: the share that stood on the side called.
  (sums) => (sums[3] + sums[5] > 0 ? (sums[2] + sums[4]) / (sums[3] + sums[5]) : Number.NaN),
  ratio(2, 3),
  ratio(4, 5),
  ratio(6, 7),
  balanced(8),
  balanced(12),
  balanced(16),
  balanced(20),
  balanced(24),
  balanced(28),
  // The share of calls that said up.
  (sums) => (sums[8] + sums[10] > 0 ? (sums[9] + (sums[10] - sums[11])) / (sums[8] + sums[10]) : Number.NaN),
  ratio(EXTRA, EXTRA + 1),
  ratio(EXTRA + 2, EXTRA + 3),
  ratio(EXTRA + 4, EXTRA + 5),
  ratio(EXTRA + 6, EXTRA + 7),
  ratio(EXTRA + 8, EXTRA + 9)
]
const STATISTIC_NAMES = ['ic', 'fifthsRight', 'topBeats', 'bottomTrails', 'spread', 'callBalanced', 'level1', 'level2', 'level3', 'level4', 'level5', 'calledUp', 'simpleSpread', 'level5Made', 'callMade', 'icWithinSwing', 'topOverAll'] as const

interface Scored {
  hours: number
  calls: number
  figures: Record<string, { value: number; low: number; high: number }>
  blocks: number
}

function score(set: RowSet, horizon: number, scorer: Scorer, fromHour: number, toHour: number, lateEntry: boolean, regime: 0 | 1 | null): Scored | null {
  const step = STUDY_LINES.stepHours[horizon]
  const samples: HourSample[] = []
  const scores = new Float64Array(256)
  const moves = new Float64Array(256)
  const swings = new Float64Array(256)
  const swingAt = RANK_FEATURES.indexOf('rv720')
  const scratch = { a: new Float64Array(256), b: new Float64Array(256) }
  const outcome = lateEntry ? set.late : set.moves
  let calls = 0
  for (let h = 0; h < set.hours.length; h++) {
    const hour = set.hours[h]
    if (hour < fromHour || hour >= toHour || hour % step !== 0) continue
    if (regime !== null && set.btcUp[h] !== regime) continue
    const from = set.start[h]
    const coins = set.start[h + 1] - from
    for (let at = 0; at < coins; at++) {
      scores[at] = scorer(set, from + at)
      moves[at] = outcome[(from + at) * HORIZON_HOURS.length + horizon]
      swings[at] = set.ranks[(from + at) * RANK_FEATURE_COUNT + swingAt]
    }
    const sample = sampleOf(scores, moves, swings, coins, scratch)
    if (sample === null) continue
    samples.push({ hour, sample })
    calls += sample[8] + sample[10]
  }
  // The calls of a horizon stand `step` hours apart: resampled as consecutive calls, their hours renumbered so.
  const renumbered = samples.map((entry, at) => ({ hour: at, sample: entry.sample }))
  const made = bootstrapOverHours(renumbered, STATISTICS, STUDY_LINES.blockCalls[horizon], UNCERTAINTY_LINES)
  if (made === null) return null
  return {
    hours: samples.length,
    calls,
    blocks: made.blocks,
    figures: Object.fromEntries(STATISTIC_NAMES.map((name, at) => [name, { value: made.figures[at].value, low: made.figures[at].low, high: made.figures[at].high }]))
  }
}

/** The rebound rule (V11-TAILREV): after an hour's move of STUDY_LINES.tailMove or more, the coin is called the other
 * way over the next day. Per hour: the calls after a fall that rose and their count, the calls after a rise that fell and
 * theirs, the calls' move the way called and their count. */
function scoreTail(set: RowSet, fromHour: number, toHour: number, lateEntry: boolean): Scored | null {
  const horizon = HORIZON_HOURS.indexOf(24)
  const outcome = lateEntry ? set.late : set.moves
  const line = Math.log(1 + STUDY_LINES.tailMove)
  const lineDown = Math.log(1 - STUDY_LINES.tailMove)
  const samples: HourSample[] = []
  let calls = 0
  for (let h = 0; h < set.hours.length; h++) {
    const hour = set.hours[h]
    if (hour < fromHour || hour >= toHour) continue
    const sample = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (let row = set.start[h]; row < set.start[h + 1]; row++) {
      const last = set.lastHour[row]
      const move = outcome[row * HORIZON_HOURS.length + horizon]
      if (!Number.isFinite(last) || !Number.isFinite(move) || move === 0) continue
      if (last > lineDown && last < line) continue
      // After a fall the call is up; after a rise, down.
      const calledUp = last <= lineDown
      if (calledUp) {
        sample[1]++
        if (move > 0) sample[0]++
      } else {
        sample[3]++
        if (move < 0) sample[2]++
      }
      // By what the price then did: the rises, those called up; the falls, those called down.
      if (move > 0) {
        sample[6]++
        if (calledUp) sample[7]++
      } else {
        sample[8]++
        if (!calledUp) sample[9]++
      }
      sample[4] += (calledUp ? 1 : -1) * (Math.exp(move) - 1)
      sample[5]++
    }
    if (sample[5] === 0) continue
    samples.push({ hour, sample })
    calls += sample[5]
  }
  const statistics: Statistic[] = [
    (sums) => (sums[1] + sums[3] > 0 ? (sums[0] + sums[2]) / (sums[1] + sums[3]) : Number.NaN),
    ratio(0, 1),
    ratio(2, 3),
    (sums) => (sums[6] > 0 && sums[8] > 0 ? (sums[7] / sums[6] + sums[9] / sums[8]) / 2 : Number.NaN),
    (sums) => (sums[5] > 0 ? (sums[4] / sums[5]) * 100 - STUDY_LINES.roundTripPct : Number.NaN)
  ]
  // Calls come an hour apart where they come at all; a day's outcomes overlap: blocks of two days of hours.
  const made = bootstrapOverHours(samples, statistics, 48, UNCERTAINTY_LINES)
  if (made === null) return null
  const names = ['right', 'rightAfterFall', 'rightAfterRise', 'balanced', 'netPct']
  return { hours: samples.length, calls, blocks: made.blocks, figures: Object.fromEntries(names.map((name, at) => [name, { value: made.figures[at].value, low: made.figures[at].low, high: made.figures[at].high }])) }
}

// --- the phases ------------------------------------------------------------------------------------------------------

const pct = (value: number): string => (Number.isFinite(value) ? (100 * value).toFixed(1) : '  - ')
const line = (label: string, scored: Scored | null): string => {
  if (scored === null) return `${label.padEnd(34)} too few`
  const f = scored.figures
  const signed = (value: number, digits: number): string => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`
  return `${label.padEnd(30)} ic ${signed(f.ic.value, 3)} [${f.ic.low.toFixed(3)},${f.ic.high.toFixed(3)}] in thirds ${signed(f.icWithinSwing.value, 3)} [${f.icWithinSwing.low.toFixed(3)},${f.icWithinSwing.high.toFixed(3)}] | fifths ${pct(f.fifthsRight.value)} [${pct(f.fifthsRight.low)},${pct(f.fifthsRight.high)}] | made: top-bottom ${signed(100 * f.simpleSpread.value, 3)}% [${(100 * f.simpleSpread.low).toFixed(3)},${(100 * f.simpleSpread.high).toFixed(3)}] top-all ${signed(100 * f.topOverAll.value, 3)}% [${(100 * f.topOverAll.low).toFixed(3)},${(100 * f.topOverAll.high).toFixed(3)}] | call ${pct(f.callBalanced.value)} L5 ${pct(f.level5.value)} [${pct(f.level5.low)},${pct(f.level5.high)}] L5 made ${signed(100 * f.level5Made.value, 3)}% | n ${scored.hours}`
}

/** The ridge's weight: the first discovery pass (7 December 2026) read 0.0001 to 0.1 and found the scores the same to
 * the third figure at every horizon and year; the middle of them is kept. */
const RIDGE = 0.01

const result: Record<string, unknown> = { phase: PHASE, readAt: new Date().toISOString(), lines: STUDY_LINES, features: RANK_FEATURES, horizons: HORIZON_HOURS }

if (PHASE === 'discovery') {
  const years = [2019, 2020, 2021, 2022, 2023, 2024]
  say('reading the rows of 2019 to 2024 (the sixty most traded)')
  const set = readYears(years, IN_TOP)
  say(`${set.hours.length} hours, ${set.instrument.length} rows`)
  const out: Record<string, unknown>[] = []
  for (const [horizon, hours] of HORIZON_HOURS.entries()) {
    console.log(`\n=== ${hours} hours ahead ===`)
    for (const testYear of [2021, 2022, 2023, 2024]) {
      const from = hourOfDate(`${testYear}-01-01T00:00:00Z`)
      const to = hourOfDate(`${testYear + 1}-01-01T00:00:00Z`)
      // Fitted on the hours whose outcomes ended a horizon before the test year opens.
      const fitTo = from - 2 * hours
      const fitted = fitRidge(set, horizon, 0, fitTo, RIDGE)
      // The same model without the inputs that say how much a coin swings, trades or how old it is: what is left when it
      // cannot simply set the calm, large, old coins above the wild, small, new ones.
      const models: [string, Scorer, boolean][] = [
        ['momentum 4 weeks', byFeature('r672', 1), false],
        ['reversal 1 day', byFeature('r24', -1), false],
        ['reversal 1 hour', byFeature('r1', -1), false],
        ['calm (30-day swings)', byFeature('rv720', -1), false],
        ['large (30-day volume)', byFeature('size', 1), false],
        [`ridge ${RIDGE}`, linear(fitted), true]
      ]
      for (const [name, scorer, detail] of models) {
        const whole = score(set, horizon, scorer, from, to, false, null)
        const late = detail ? score(set, horizon, scorer, from, to, true, null) : null
        const rising = detail ? score(set, horizon, scorer, from, to, false, 1) : null
        const falling = detail ? score(set, horizon, scorer, from, to, false, 0) : null
        console.log(line(`${testYear} ${name}`, whole))
        if (detail) {
          console.log(line(`     entered a bar late`, late))
          console.log(line(`     Bitcoin risen`, rising))
          console.log(line(`     Bitcoin fallen`, falling))
          const ordered = [...fitted].map((weight, at) => ({ name: RANK_FEATURES[at], weight })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
          console.log(`     weights: ${ordered.slice(0, 12).map((entry) => `${entry.name} ${entry.weight >= 0 ? '+' : ''}${entry.weight.toFixed(3)}`).join('  ')}`)
        }
        out.push({ horizon: hours, testYear, model: name, whole, late, rising, falling, ...(detail ? { weights: Object.fromEntries([...fitted].map((weight, at) => [RANK_FEATURES[at], weight])) } : {}) })
      }
    }
  }
  console.log('\n=== the rebound rule: a day after an hour of 5% or more ===')
  const tail: Record<string, unknown>[] = []
  for (const testYear of [2020, 2021, 2022, 2023, 2024]) {
    const from = hourOfDate(`${testYear}-01-01T00:00:00Z`)
    const to = hourOfDate(`${testYear + 1}-01-01T00:00:00Z`)
    const whole = scoreTail(set, from, to, false)
    const late = scoreTail(set, from, to, true)
    tail.push({ testYear, whole, late })
    if (whole !== null) console.log(`${testYear}: ${whole.calls} calls on ${whole.hours} hours; right ${pct(whole.figures.right.value)} [${pct(whole.figures.right.low)},${pct(whole.figures.right.high)}], after a fall ${pct(whole.figures.rightAfterFall.value)}, after a rise ${pct(whole.figures.rightAfterRise.value)}, balanced ${pct(whole.figures.balanced.value)} [${pct(whole.figures.balanced.low)},${pct(whole.figures.balanced.high)}], net ${whole.figures.netPct.value.toFixed(3)}% [${whole.figures.netPct.low.toFixed(3)},${whole.figures.netPct.high.toFixed(3)}]; entered a bar late: right ${pct(late?.figures.right.value ?? Number.NaN)}, net ${late?.figures.netPct.value.toFixed(3)}%`)
  }
  result.models = out
  result.tail = tail
  result.read = { from: dateOfHour(set.hours[0]), to: dateOfHour(set.hours[set.hours.length - 1]) }
} else {
  // THE HELD-OUT READING, once: the form registered (the ridge of weight RIDGE on every input, fitted on the calls of
  // 2019 to 2024 whose outcomes ended two horizons before 2025 opens), read on part A (January to September 2025) and
  // on part B (October 2025 to October 2026), on the sixty most traded and on the coins the app's own rule would hold.
  const years = [2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026]
  say('reading the rows of 2019 to 2026: the sixty most traded')
  const top = readYears(years, IN_TOP)
  say("reading the rows of 2019 to 2026: the app's own universe")
  const live = readYears(years, IN_LIVE)
  const parts: [string, number, number][] = [
    ['A', hourOfDate('2025-01-01T00:00:00Z'), hourOfDate('2025-10-01T00:00:00Z')],
    ['B', hourOfDate('2025-10-01T00:00:00Z'), hourOfDate('2026-11-01T00:00:00Z')]
  ]
  const out: Record<string, unknown>[] = []
  const weightsOut: Record<string, unknown> = {}
  for (const [horizon, hours] of HORIZON_HOURS.entries()) {
    console.log(`\n=== ${hours} hours ahead ===`)
    const fitted = fitRidge(top, horizon, 0, parts[0][1] - 2 * hours, RIDGE)
    weightsOut[String(hours)] = Object.fromEntries([...fitted].map((weight, at) => [RANK_FEATURES[at], weight]))
    for (const [part, from, to] of parts) {
      for (const [universe, set] of [['top', top], ['live', live]] as const) {
        const model = linear(fitted)
        const whole = score(set, horizon, model, from, to, false, null)
        const late = score(set, horizon, model, from, to, true, null)
        const rising = score(set, horizon, model, from, to, false, 1)
        const falling = score(set, horizon, model, from, to, false, 0)
        const lateRising = score(set, horizon, model, from, to, true, 1)
        const lateFalling = score(set, horizon, model, from, to, true, 0)
        const momentum = score(set, horizon, byFeature('r672', 1), from, to, false, null)
        const calm = score(set, horizon, byFeature('rv720', -1), from, to, false, null)
        console.log(line(`${part} ${universe} model`, whole))
        console.log(line(`     entered a bar late`, late))
        console.log(line(`     Bitcoin risen`, rising))
        console.log(line(`     Bitcoin fallen`, falling))
        console.log(line(`     momentum 4 weeks`, momentum))
        console.log(line(`     calm (30-day swings)`, calm))
        out.push({ horizon: hours, part, universe, whole, late, rising, falling, lateRising, lateFalling, momentum, calm })
      }
    }
  }
  console.log('\n=== the rebound rule: a day after an hour of 5% or more ===')
  const tail: Record<string, unknown>[] = []
  for (const [part, from, to] of parts) {
    for (const [universe, set] of [['top', top], ['live', live]] as const) {
      const whole = scoreTail(set, from, to, false)
      const late = scoreTail(set, from, to, true)
      tail.push({ part, universe, whole, late })
      if (whole !== null) console.log(`${part} ${universe}: ${whole.calls} calls on ${whole.hours} hours; right ${pct(whole.figures.right.value)} [${pct(whole.figures.right.low)},${pct(whole.figures.right.high)}], after a fall ${pct(whole.figures.rightAfterFall.value)}, after a rise ${pct(whole.figures.rightAfterRise.value)}, balanced ${pct(whole.figures.balanced.value)} [${pct(whole.figures.balanced.low)},${pct(whole.figures.balanced.high)}], net ${whole.figures.netPct.value.toFixed(3)}% [${whole.figures.netPct.low.toFixed(3)},${whole.figures.netPct.high.toFixed(3)}]; entered a bar late: balanced ${pct(late?.figures.balanced.value ?? Number.NaN)}, net ${late?.figures.netPct.value.toFixed(3)}%`)
    }
  }
  result.models = out
  result.tail = tail
  result.weights = weightsOut
  result.ridge = RIDGE
  result.parts = parts.map(([part, from, to]) => ({ part, from: dateOfHour(from), to: dateOfHour(to) }))
}

writeFileSync(RESULT, JSON.stringify(result, null, 1))
say(`written ${RESULT}`)
