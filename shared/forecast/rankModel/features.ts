import type { HourSeries } from './hourSeries'

// THE RANKING MODEL'S INPUTS (V11 Stage 4, 7 December 2026): what a coin's hourly bars say at a moment, read the same
// way by the study (research/v11Rows.ts, Binance's archive since 2019) and by the app. Each is a figure of the coin's own
// bars closed before the moment (and Bitcoin's, for the part of its move Bitcoin explains); then, among the coins judged
// at that moment, each figure becomes the coin's PLACE among them (crossSectionRanks), from -0.5 to +0.5. A place needs no
// scale, is the same in a calm month and a wild one, and cannot say which way the whole market goes -- only which coins
// stand where among the others, which is what the model is asked.
//
// THE MOMENT. `end` counts the series' bars closed at the moment: bars [0, end) are read, the bar at `end` (the one that
// opens at the moment) and every later one are not. tests/rankModelFeatures.test.ts changes every bar from `end` on and
// asks for the same figures.

export const RANK_FEATURES_VERSION = 'rank-features-v1'

export const RANK_FEATURES = [
  // The coin's move over the last 1 hour to 60 days (log).
  'r1',
  'r2',
  'r4',
  'r8',
  'r24',
  'r72',
  'r168',
  'r336',
  'r672',
  'r1440',
  // Its swings: the root mean square of its hourly moves over a day, a week and thirty days; the day's over the month's.
  'rv24',
  'rv168',
  'rv720',
  'volRatio',
  // How much it trades (the log of thirty days' quote volume), the last day's and week's pace against the month's, and
  // how far an hour's volume moves it (Amihud's figure over a week).
  'size',
  'surge24',
  'surge168',
  'amihud168',
  // Where the price stands in its day's, week's and month's range, and under its ninety-day high.
  'pos24',
  'pos168',
  'pos720',
  'fromHigh2160',
  // Its week's hourly moves against Bitcoin's: the slope, and its day's and week's move less what that slope explains.
  'beta168',
  'idio24',
  'idio168',
  // The week's largest hourly rise and fall, and the skew of its hourly moves.
  'max168',
  'min168',
  'skew168',
  // The taker buyers' share of the last day's and week's volume.
  'taker24',
  'taker168',
  // How long it has been listed (the log of its hours).
  'age'
] as const

export type RankFeature = (typeof RANK_FEATURES)[number]
export const RANK_FEATURE_COUNT = RANK_FEATURES.length

export const RANK_FEATURE_LINES = {
  /** A coin is judged once it has this many closed hourly bars (thirty days): its listing days are in no row. */
  minBars: 720
} as const

/** The figures of one coin at a moment (see the head of the file for `end`), in RANK_FEATURES' order; NaN where its bars
 * do not reach. `btc` is Bitcoin's series; its bars are read up to the same moment. */
export function rawFeaturesAt(series: HourSeries, end: number, btc: HourSeries, out: Float64Array = new Float64Array(RANK_FEATURE_COUNT)): Float64Array {
  const { close, high, low, quoteVolume, takerShare } = series
  out.fill(Number.NaN)
  if (end < 2 || end > close.length) return out
  const last = close[end - 1]
  const ret = (bars: number): number => (end - 1 - bars >= 0 ? Math.log(last / close[end - 1 - bars]) : Number.NaN)
  /** The root mean square of the last `bars` hourly moves. */
  const swing = (bars: number): number => {
    if (end - 1 - bars < 0) return Number.NaN
    let sum = 0
    for (let at = end - bars; at < end; at++) {
      const move = Math.log(close[at] / close[at - 1])
      sum += move * move
    }
    return Math.sqrt(sum / bars)
  }
  const volume = (bars: number): number => {
    if (end - bars < 0) return Number.NaN
    let sum = 0
    for (let at = end - bars; at < end; at++) sum += quoteVolume[at]
    return sum
  }
  const place = (bars: number): number => {
    if (end - bars < 0) return Number.NaN
    let top = -Infinity
    let bottom = Infinity
    for (let at = end - bars; at < end; at++) {
      if (high[at] > top) top = high[at]
      if (low[at] < bottom) bottom = low[at]
    }
    return top > bottom ? (last - bottom) / (top - bottom) : 0.5
  }
  const takers = (bars: number): number => {
    if (end - bars < 0) return Number.NaN
    let bought = 0
    let all = 0
    for (let at = end - bars; at < end; at++) {
      if (!Number.isFinite(takerShare[at]) || !(quoteVolume[at] > 0)) continue
      bought += takerShare[at] * quoteVolume[at]
      all += quoteVolume[at]
    }
    return all > 0 ? bought / all : Number.NaN
  }

  let index = 0
  for (const bars of [1, 2, 4, 8, 24, 72, 168, 336, 672, 1440]) out[index++] = ret(bars)
  const rv24 = swing(24)
  const rv168 = swing(168)
  const rv720 = swing(720)
  out[index++] = rv24
  out[index++] = rv168
  out[index++] = rv720
  out[index++] = rv720 > 0 ? rv24 / rv720 : Number.NaN
  const month = volume(720)
  out[index++] = month > 0 ? Math.log(month) : Number.NaN
  out[index++] = month > 0 ? volume(24) / 24 / (month / 720) : Number.NaN
  out[index++] = month > 0 ? volume(168) / 168 / (month / 720) : Number.NaN
  // Amihud's figure: the mean of an hour's move over its volume, over the week's hours that traded.
  if (end - 1 - 168 >= 0) {
    let sum = 0
    let hours = 0
    for (let at = end - 168; at < end; at++) {
      if (!(quoteVolume[at] > 0)) continue
      sum += Math.abs(Math.log(close[at] / close[at - 1])) / quoteVolume[at]
      hours++
    }
    out[index] = hours > 0 ? sum / hours : Number.NaN
  }
  index++
  out[index++] = place(24)
  out[index++] = place(168)
  out[index++] = place(720)
  if (end - 2160 >= 0) {
    let top = -Infinity
    for (let at = end - 2160; at < end; at++) if (high[at] > top) top = high[at]
    out[index] = top > 0 ? last / top - 1 : Number.NaN
  }
  index++
  // The week's hourly moves beside Bitcoin's of the same hours.
  const btcEnd = series.startHour + end - btc.startHour
  let beta = Number.NaN
  let largest = Number.NaN
  let smallest = Number.NaN
  let skew = Number.NaN
  if (end - 1 - 168 >= 0) {
    let n = 0
    let sumX = 0
    let sumY = 0
    let sumXX = 0
    let sumXY = 0
    let sum = 0
    let sum2 = 0
    let sum3 = 0
    largest = -Infinity
    smallest = Infinity
    for (let back = 1; back <= 168; back++) {
      const at = end - back
      const move = Math.log(close[at] / close[at - 1])
      sum += move
      if (move > largest) largest = move
      if (move < smallest) smallest = move
      const beside = btcEnd - back
      if (beside - 1 < 0 || beside >= btc.close.length) continue
      const market = Math.log(btc.close[beside] / btc.close[beside - 1])
      n++
      sumX += market
      sumY += move
      sumXX += market * market
      sumXY += market * move
    }
    const mean = sum / 168
    for (let back = 1; back <= 168; back++) {
      const centred = Math.log(close[end - back] / close[end - back - 1]) - mean
      sum2 += centred * centred
      sum3 += centred * centred * centred
    }
    const variance = sum2 / 168
    skew = variance > 0 ? sum3 / 168 / variance ** 1.5 : Number.NaN
    const spread = sumXX - (sumX * sumX) / Math.max(1, n)
    if (n === 168 && spread > 0) beta = (sumXY - (sumX * sumY) / n) / spread
  }
  const btcRet = (bars: number): number => (btcEnd - 1 - bars >= 0 && btcEnd <= btc.close.length ? Math.log(btc.close[btcEnd - 1] / btc.close[btcEnd - 1 - bars]) : Number.NaN)
  out[index++] = beta
  out[index++] = ret(24) - beta * btcRet(24)
  out[index++] = ret(168) - beta * btcRet(168)
  out[index++] = largest
  out[index++] = smallest
  out[index++] = skew
  out[index++] = takers(24)
  out[index++] = takers(168)
  out[index++] = Math.log(end)
  return out
}

/** Each figure as the coin's place among the coins given, from -0.5 to +0.5: the coins that hold the figure are ranked,
 * ties sharing the mean of their places, and a coin that does not hold it (NaN) stands in the middle, at 0. One coin
 * alone stands at 0 in everything. `rows` holds one coin's figures each; the places are written into `out`. */
export function crossSectionRanks(rows: readonly Float64Array[], out: Float64Array[] = rows.map((row) => new Float64Array(row.length))): Float64Array[] {
  const coins = rows.length
  if (coins === 0) return out
  const width = rows[0].length
  const order: number[] = []
  for (let feature = 0; feature < width; feature++) {
    order.length = 0
    for (let coin = 0; coin < coins; coin++) {
      if (Number.isFinite(rows[coin][feature])) order.push(coin)
      else out[coin][feature] = 0
    }
    const held = order.length
    order.sort((a, b) => rows[a][feature] - rows[b][feature])
    for (let from = 0; from < held; ) {
      let to = from
      while (to + 1 < held && rows[order[to + 1]][feature] === rows[order[from]][feature]) to++
      // The mean place of the tied, of `held` places centred on nought.
      const shared = held === 1 ? 0 : ((from + to) / 2 + 0.5) / held - 0.5
      for (let at = from; at <= to; at++) out[order[at]][feature] = shared
      from = to + 1
    }
  }
  return out
}
