// A COIN'S HOURLY BARS ON A GRID WITHOUT GAPS (V11 Stage 4, 7 December 2026): what the ranking model's inputs are read
// from, in the research (Binance's archive, 2019 on) and in the app (its own hourly bars) alike -- one shape and one
// reading of it (features.ts), so that what the study measured is what the app computes.
//
// A bar is told by its OPEN time: the bar of hour H holds the trades from H:00 to H+1:00 and is closed at H+1:00. An hour
// with no bar (an outage, a halt) is FILLED with the price before it and no volume, and marked. A coin whose ticker was
// reused or redenominated is two instruments (splitInstruments): no input and no outcome is read across the break.

export const HOUR = 3600

/** One hourly bar as the archive and the app's REST read give it. */
export interface HourBar {
  /** The open time, in seconds. */
  time: number
  open: number
  high: number
  low: number
  close: number
  /** In the quote currency (USDT). */
  quoteVolume: number
  /** The taker buyers' volume over the volume, 0 to 1; NaN where nothing traded. */
  takerShare: number
  trades: number
}

export interface HourSeries {
  /** The first bar's open time in hours since the epoch. */
  startHour: number
  open: Float32Array
  high: Float32Array
  low: Float32Array
  close: Float32Array
  quoteVolume: Float32Array
  takerShare: Float32Array
  trades: Float32Array
  /** 1 where the hour had no bar and holds the price before it. */
  filled: Uint8Array
}

export const RANK_SERIES_LINES = {
  /** Bars further apart than this are two instruments: a ticker delisted and listed again is another coin, or the same
   * one after a halt long enough that nothing before it says anything of what follows. */
  breakGapHours: 7 * 24,
  /** An open this many times the close before it, or under one part in this many of it, is no market move (a crash is
   * inside a bar): a redenomination or a ticker given to another coin. */
  breakJump: 3
} as const

export const seriesLength = (series: HourSeries): number => series.close.length

/** The index of the bar that opens at `hour`, in or out of the series. */
export const indexOfHour = (series: HourSeries, hour: number): number => hour - series.startHour

/** Bars in time order split where a ticker became another instrument: a gap over the line, or a jump between one bar's
 * close and the next bar's open beyond it. Bars out of order or twice are dropped (the later kept out). */
export function splitInstruments(bars: readonly HourBar[]): HourBar[][] {
  const out: HourBar[][] = []
  let current: HourBar[] = []
  let last: HourBar | null = null
  for (const bar of bars) {
    if (!(bar.close > 0) || !(bar.open > 0) || !Number.isFinite(bar.time)) continue
    if (last !== null) {
      if (bar.time <= last.time) continue
      const ratio = bar.open / last.close
      const broke = bar.time - last.time > RANK_SERIES_LINES.breakGapHours * HOUR || ratio > RANK_SERIES_LINES.breakJump || ratio < 1 / RANK_SERIES_LINES.breakJump
      if (broke) {
        out.push(current)
        current = []
      }
    }
    current.push(bar)
    last = bar
  }
  if (current.length > 0) out.push(current)
  return out
}

/** One instrument's bars, in time order, as a series on the hourly grid: an hour without a bar holds the close before it
 * as its four prices, no volume and no trades, and is marked filled. Null from no bars. */
export function seriesOf(bars: readonly HourBar[]): HourSeries | null {
  if (bars.length === 0) return null
  const startHour = Math.floor(bars[0].time / HOUR)
  const endHour = Math.floor(bars[bars.length - 1].time / HOUR)
  const length = endHour - startHour + 1
  const series: HourSeries = {
    startHour,
    open: new Float32Array(length),
    high: new Float32Array(length),
    low: new Float32Array(length),
    close: new Float32Array(length),
    quoteVolume: new Float32Array(length),
    takerShare: new Float32Array(length).fill(Number.NaN),
    trades: new Float32Array(length),
    filled: new Uint8Array(length).fill(1)
  }
  for (const bar of bars) {
    const at = Math.floor(bar.time / HOUR) - startHour
    series.open[at] = bar.open
    series.high[at] = bar.high
    series.low[at] = bar.low
    series.close[at] = bar.close
    series.quoteVolume[at] = bar.quoteVolume
    series.takerShare[at] = bar.takerShare
    series.trades[at] = bar.trades
    series.filled[at] = 0
  }
  for (let at = 1; at < length; at++) {
    if (series.filled[at] === 0) continue
    const before = series.close[at - 1]
    series.open[at] = before
    series.high[at] = before
    series.low[at] = before
    series.close[at] = before
  }
  return series
}
