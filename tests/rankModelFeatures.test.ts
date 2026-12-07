import { describe, expect, it } from 'vitest'
import { ENDED_FIRST, HORIZON_HOURS, IN_LIVE, IN_TOP, LATE_MOVE_AT, MOVE_AT, ROW_WIDTH, UNIVERSE_LINES, judgedAt, moveFrom, rowAt, volumeSums, type Instrument } from '../research/v11Lib'
import { RANK_FEATURES, RANK_FEATURE_COUNT, RANK_FEATURE_LINES, crossSectionRanks, rawFeaturesAt, type RankFeature } from '../shared/forecast/rankModel/features'
import { HOUR, seriesOf, splitInstruments, type HourBar, type HourSeries } from '../shared/forecast/rankModel/hourSeries'
import { rng } from './forecastRecords'

// THE RANKING MODEL'S INPUTS AND THE STUDY'S ROWS (shared/forecast/rankModel/, research/v11Lib.ts; V11 Stage 4): a row
// reads nothing from the moment on; each figure is what its name says; a ticker's two lives are two instruments; a coin
// is judged only with a month of bars, a real bar at the hour and no peg; a delisted coin's move is settled at its last
// price, and a move the archive does not hold is not known.

const T0 = Date.UTC(2024, 0, 1) / 1000

/** Bars walking by a seeded rule from `start`, an hour each. */
function walk(seed: number, bars: number, start = T0, price = 100): HourBar[] {
  const random = rng(seed)
  const out: HourBar[] = []
  let last = price
  for (let index = 0; index < bars; index++) {
    const close = last * Math.exp((random() - 0.5) * 0.02)
    out.push({ time: start + index * HOUR, open: last, high: Math.max(last, close) * 1.001, low: Math.min(last, close) * 0.999, close, quoteVolume: 1e6 * (0.5 + random()), takerShare: 0.3 + 0.4 * random(), trades: 100 + Math.floor(random() * 100) })
    last = close
  }
  return out
}
const at = (figures: Float64Array, name: RankFeature): number => figures[RANK_FEATURES.indexOf(name)]

describe('the inputs', () => {
  it('read nothing from the moment on: changing every later bar, the coin\'s and Bitcoin\'s, changes no figure', () => {
    const coin = seriesOf(walk(1, 3000))!
    const btc = seriesOf(walk(2, 3000))!
    const end = 2500
    const before = Float64Array.from(rawFeaturesAt(coin, end, btc))
    expect([...before].every(Number.isFinite)).toBe(true)
    for (const series of [coin, btc]) {
      for (let index = end; index < 3000; index++) {
        series.open[index] *= 7
        series.high[index] *= 7
        series.low[index] *= 7
        series.close[index] *= 7
        series.quoteVolume[index] *= 7
        series.takerShare[index] = 0.99
      }
    }
    const after = rawFeaturesAt(coin, end, btc)
    for (let index = 0; index < RANK_FEATURE_COUNT; index++) expect(Object.is(after[index], before[index]), RANK_FEATURES[index]).toBe(true)
    // And the bar just before the moment is read: changing it changes the last hour's move.
    coin.close[end - 1] *= 1.05
    expect(at(rawFeaturesAt(coin, end, btc), 'r1')).not.toBe(at(before, 'r1'))
  })

  it('are what their names say, on a coin that rises one percent every hour beside itself', () => {
    const bars: HourBar[] = Array.from({ length: 2400 }, (_, index) => {
      const open = 100 * 1.01 ** index
      return { time: T0 + index * HOUR, open, high: open * 1.01, low: open, close: open * 1.01, quoteVolume: 2e6, takerShare: 0.6, trades: 50 }
    })
    const coin = seriesOf(bars)!
    const figures = rawFeaturesAt(coin, 2400, coin)
    const step = Math.log(1.01)
    expect(at(figures, 'r1')).toBeCloseTo(step, 5)
    expect(at(figures, 'r24')).toBeCloseTo(24 * step, 4)
    expect(at(figures, 'r1440')).toBeCloseTo(1440 * step, 2)
    expect(at(figures, 'rv24')).toBeCloseTo(step, 5)
    expect(at(figures, 'volRatio')).toBeCloseTo(1, 4)
    expect(at(figures, 'size')).toBeCloseTo(Math.log(720 * 2e6), 6)
    expect(at(figures, 'surge24')).toBeCloseTo(1, 6)
    expect(at(figures, 'surge168')).toBeCloseTo(1, 6)
    expect(at(figures, 'amihud168')).toBeCloseTo(step / 2e6, 12)
    // The last close is its range's top.
    expect(at(figures, 'pos24')).toBeCloseTo(1, 5)
    expect(at(figures, 'fromHigh2160')).toBeCloseTo(0, 5)
    // Beside itself as Bitcoin: what differs between its hourly moves (the bars' 32-bit rounding) it shares with itself.
    expect(at(figures, 'beta168')).toBeCloseTo(1, 6)
    expect(at(figures, 'idio24')).toBeCloseTo(0, 6)
    expect(at(figures, 'max168')).toBeCloseTo(step, 5)
    expect(at(figures, 'min168')).toBeCloseTo(step, 5)
    expect(at(figures, 'taker24')).toBeCloseTo(0.6, 6)
    expect(at(figures, 'age')).toBeCloseTo(Math.log(2400), 12)
  })

  it('read the slope against Bitcoin, and the move it does not explain', () => {
    const btc = seriesOf(walk(5, 1000))!
    // A coin that moves twice Bitcoin's move each hour.
    const bars: HourBar[] = []
    let last = 50
    for (let index = 0; index < 1000; index++) {
      const market = index === 0 ? 0 : Math.log(btc.close[index] / btc.close[index - 1])
      const close = last * Math.exp(2 * market)
      bars.push({ time: T0 + index * HOUR, open: last, high: Math.max(last, close), low: Math.min(last, close), close, quoteVolume: 1e6, takerShare: 0.5, trades: 10 })
      last = close
    }
    const figures = rawFeaturesAt(seriesOf(bars)!, 900, btc)
    expect(at(figures, 'beta168')).toBeCloseTo(2, 3)
    expect(at(figures, 'idio24')).toBeCloseTo(0, 4)
    expect(at(figures, 'idio168')).toBeCloseTo(0, 4)
  })

  it('hold no figure their bars do not reach', () => {
    const coin = seriesOf(walk(3, 400))!
    const figures = rawFeaturesAt(coin, 100, coin)
    expect(at(figures, 'r24')).not.toBeNaN()
    expect(at(figures, 'r168')).toBeNaN()
    expect(at(figures, 'rv720')).toBeNaN()
    expect(at(figures, 'fromHigh2160')).toBeNaN()
    expect([...rawFeaturesAt(coin, 1, coin)].every(Number.isNaN)).toBe(true)
    expect([...rawFeaturesAt(coin, 401, coin)].every(Number.isNaN)).toBe(true)
  })
})

describe('the places among the coins', () => {
  it('run from -0.5 to +0.5, ties sharing their place, a figure not held in the middle', () => {
    const rows = [Float64Array.of(3, 1, Number.NaN), Float64Array.of(1, 1, 5), Float64Array.of(2, 2, Number.NaN)]
    const ranks = crossSectionRanks(rows)
    expect(ranks.map((row) => row[0])).toEqual([1 / 3, -1 / 3, 0].map((value) => expect.closeTo(value, 12)))
    expect(ranks[0][1]).toBeCloseTo(-1 / 6, 12)
    expect(ranks[1][1]).toBeCloseTo(-1 / 6, 12)
    expect(ranks[2][1]).toBeCloseTo(1 / 3, 12)
    // One coin alone holds the figure: it stands in the middle, as those that do not.
    expect(ranks.map((row) => row[2])).toEqual([0, 0, 0])
    expect(crossSectionRanks([])).toEqual([])
  })

  it('sum to nought over the coins that hold a figure, whatever its scale', () => {
    const random = rng(9)
    const rows = Array.from({ length: 60 }, () => Float64Array.from({ length: 4 }, () => 1e6 * random()))
    const ranks = crossSectionRanks(rows)
    for (let feature = 0; feature < 4; feature++) expect(ranks.reduce((sum, row) => sum + row[feature], 0)).toBeCloseTo(0, 9)
    const scaled = crossSectionRanks(rows.map((row) => row.map((value) => Math.log(value))))
    expect(scaled).toEqual(ranks)
  })
})

describe('the instruments', () => {
  it('are split where a ticker became another coin -- a week\'s gap, or an open three times the close before -- and not at a crash inside a bar', () => {
    const first = walk(11, 100)
    const afterGap = walk(12, 50, first[99].time + 8 * 24 * HOUR, first[99].close)
    const relisted = walk(13, 50, afterGap[49].time + HOUR, afterGap[49].close * 4)
    expect(splitInstruments([...first, ...afterGap, ...relisted]).map((part) => part.length)).toEqual([100, 50, 50])
    // A fall of 80% inside one bar, the next opening where it closed: one instrument.
    const crash = walk(14, 100)
    crash[50] = { ...crash[50], close: crash[50].open * 0.2, low: crash[50].open * 0.2 }
    for (let index = 51; index < 100; index++) crash[index] = { ...crash[index], open: crash[index].open * 0.2, high: crash[index].high * 0.2, low: crash[index].low * 0.2, close: crash[index].close * 0.2 }
    expect(splitInstruments(crash)).toHaveLength(1)
    // A bar out of order or twice is dropped.
    expect(splitInstruments([first[0], first[1], first[1], first[0], first[2]])[0]).toHaveLength(3)
  })

  it('stand on the hourly grid, an hour without a bar filled with the price before it and marked', () => {
    const bars = walk(15, 10)
    const series = seriesOf([...bars.slice(0, 4), ...bars.slice(6)])!
    expect(series.close).toHaveLength(10)
    expect([...series.filled]).toEqual([0, 0, 0, 0, 1, 1, 0, 0, 0, 0])
    expect(series.close[4]).toBe(series.close[3])
    expect(series.open[5]).toBe(series.close[3])
    expect(series.quoteVolume[4]).toBe(0)
    expect(series.takerShare[5]).toBeNaN()
    expect(seriesOf([])).toBeNull()
  })
})

describe('the study\'s rows', () => {
  const instrument = (id: number, bars: HourBar[], pair = `C${id}USDT`): Instrument => ({ id, pair, part: 0, series: seriesOf(bars)! })
  const hourOf = (series: HourSeries, index: number): number => series.startHour + index

  it('settle a delisted coin at its last price, and do not know a move the archive does not hold', () => {
    const coin = instrument(0, walk(21, 1000))
    const length = 1000
    // From 10 bars before its last: the hour's and four hours' moves are whole; the day's and the week's end with it.
    const from = length - 10
    expect(moveFrom(coin.series, from, 4)).toEqual({ move: Math.log(coin.series.open[from + 4] / coin.series.open[from]), ended: false })
    expect(moveFrom(coin.series, from, 24)).toEqual({ move: Math.log(coin.series.close[length - 1] / coin.series.open[from]), ended: true })
    expect(moveFrom(coin.series, length, 1).move).toBeNaN()
    const out = new Float32Array(ROW_WIDTH)
    const scratch = new Float64Array(RANK_FEATURE_COUNT)
    // The archive goes on a year past its last bar: it was delisted, its day's move settled and flagged.
    const delisted = rowAt(coin, coin.series, hourOf(coin.series, from), IN_TOP, out, 0, scratch, hourOf(coin.series, length) + 8760)
    expect(delisted & IN_TOP).toBe(IN_TOP)
    expect(HORIZON_HOURS.map((_, index) => (delisted & (ENDED_FIRST << index)) !== 0)).toEqual([false, false, true, true])
    expect(out[MOVE_AT + 2]).toBeCloseTo(Math.log(coin.series.close[length - 1] / coin.series.open[from]), 5)
    // The entry a bar late.
    expect(out[LATE_MOVE_AT]).toBeCloseTo(Math.log(coin.series.open[from + 2] / coin.series.open[from + 1]), 5)
    // The archive ends with its last bar: it is still listed, and what follows is not known.
    const alive = rowAt(coin, coin.series, hourOf(coin.series, from), IN_TOP, out, 0, scratch, hourOf(coin.series, length - 1))
    expect(alive).toBe(IN_TOP)
    expect(out[MOVE_AT + 1]).not.toBeNaN()
    expect(out[MOVE_AT + 2]).toBeNaN()
    expect(out[MOVE_AT + 3]).toBeNaN()
  })

  it('judge a coin only with a month of bars, a real bar at the hour and no peg: the most traded of them', () => {
    const month = RANK_FEATURE_LINES.minBars
    const bars = 900
    const busy = (id: number, volume: number): Instrument => instrument(id, walk(30 + id, bars).map((bar) => ({ ...bar, quoteVolume: volume })))
    const instruments = [
      busy(0, 5e6),
      busy(1, 4e6),
      // Listed too late: under a month of bars at the hour judged.
      instrument(2, walk(40, 300, T0 + 500 * HOUR).map((bar) => ({ ...bar, quoteVolume: 9e9 }))),
      // Pegged: a week inside one percent.
      instrument(3, Array.from({ length: bars }, (_, index) => ({ time: T0 + index * HOUR, open: 1, high: 1.001, low: 0.999, close: 1, quoteVolume: 8e9, takerShare: 0.5, trades: 10 }))),
      // No bar at the hour judged (a halt): filled.
      instrument(4, walk(41, bars).filter((_, index) => index !== 800).map((bar) => ({ ...bar, quoteVolume: 7e9 }))),
      busy(5, 100)
    ]
    const sums = volumeSums(instruments)
    const hour = hourOf(instruments[0].series, 800)
    const judged = judgedAt(instruments, sums, hour, new Set([5]))
    expect(judged.map((entry) => entry.instrument)).toEqual([0, 1, 5])
    // Both busy coins trade over the app's twenty million a day; the quiet one is in the app's universe as a major alone.
    expect(judged.map((entry) => entry.flags)).toEqual([IN_TOP | IN_LIVE, IN_TOP | IN_LIVE, IN_TOP | IN_LIVE])
    expect(judgedAt(instruments, sums, hour, new Set()).find((entry) => entry.instrument === 5)!.flags).toBe(IN_TOP)
    // Before any coin has its month: none judged.
    expect(judgedAt(instruments, sums, hourOf(instruments[0].series, month - 1), new Set())).toEqual([])
    expect(UNIVERSE_LINES.top).toBe(60)
  })
})
