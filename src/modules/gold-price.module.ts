import { load } from 'cheerio'
import { Common, dayjs, TZ_SHANGHAI } from '../common.ts'

import type { RouterMiddleware } from '@oak/oak'

interface MetalPrice {
  name: string
  sell_price: string
  today_price: string
  high_price: string
  low_price: string
  unit: string
}

interface GoldStorePrice {
  brand: string
  product: string
  price: string
  unit: string
  formatted: string
  updated: string
  updated_at: number
}

interface BankGoldPrice {
  bank: string
  product: string
  price: string
  unit: string
  formatted: string
  time: string
  updated: string
  updated_at: number
}

interface RecycleGoldPrice {
  type: string
  price: string
  unit: string
  formatted: string
  purity: string
  updated: string
  updated_at: number
}

interface GoldPriceData {
  date: string
  metals: MetalPrice[]
  stores: GoldStorePrice[]
  banks: BankGoldPrice[]
  recycle: RecycleGoldPrice[]
}

const METAL_CONFIGS = [
  { name: '今日金价', start: 1 },
  { name: '黄金价格', start: 1 },
  { name: '黄金_9999', start: 53 },
  { name: '黄金_T+D', start: 57 },
  { name: '伦敦金(现货黄金)', start: 25 },
  { name: '纽约黄金(美国)', start: 33 },
  { name: '白银价格', start: 5 },
  { name: '铂金价格', start: 9 },
  { name: '钯金价格', start: 13 },
] as const

const UNIT_MAP: Record<string, string> = {
  今日金价: '元/克',
  黄金价格: '元/克',
  黄金_9999: '元/克',
  '黄金_T+D': '元/克',
  '伦敦金(现货黄金)': '美元/盎司',
  '纽约黄金(美国)': '美元/盎司',
  白银价格: '元/克',
  铂金价格: '元/克',
  钯金价格: '元/克',
}

// Current snapshots only. Cache eviction may cause an earlier refresh in another colo.
const GOLD_CACHE_REVISION = '20261212-v2'
const GOLD_HOUR_MS = 3600000
const GOLD_DAY_MS = 86400000
const GOLD_POLICIES = {
  metals: { freshMs: 10000, retainMs: 60000 },
  hourly: { freshMs: GOLD_HOUR_MS, retainMs: 2 * GOLD_HOUR_MS },
  daily: { retainMs: 36 * GOLD_HOUR_MS },
}
type GoldGroup = keyof typeof GOLD_POLICIES
type GoldData = {
  metals: MetalPrice[]
  hourly: Pick<GoldPriceData, 'banks' | 'recycle'>
  daily: Pick<GoldPriceData, 'stores'>
}
type Snapshot<T = unknown> = { schema: number; fetchedAt: number; data: T }
const getEdgeCache = () => (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default
function goldDailyStart(now: number) {
  // 10:30 Asia/Shanghai is 02:30 UTC; no locale/Intl work on the hot path.
  const offset = 2.5 * GOLD_HOUR_MS
  return Math.floor((now - offset) / GOLD_DAY_MS) * GOLD_DAY_MS + offset
}
function goldFresh(name: GoldGroup, snapshot: Snapshot | null, now = Date.now()) {
  if (!snapshot || snapshot.fetchedAt > now) return false
  return name === 'daily'
    ? snapshot.fetchedAt >= goldDailyStart(now)
    : now - snapshot.fetchedAt < GOLD_POLICIES[name].freshMs
}
function goldUsable(name: GoldGroup, snapshot: Snapshot | null, now = Date.now()) {
  return !!snapshot && snapshot.fetchedAt <= now && now - snapshot.fetchedAt < GOLD_POLICIES[name].retainMs
}
function goldCacheKey(name: string) {
  return new globalThis.Request(`https://60s.pixidou.com/__internal/gold-cache/${GOLD_CACHE_REVISION}/${name}`)
}
async function goldRead<K extends GoldGroup>(name: K): Promise<Snapshot<GoldData[K]> | null> {
  const edgeCache = getEdgeCache()
  if (!edgeCache) return null
  try {
    const response = await edgeCache.match(goldCacheKey(name))
    if (!response) return null
    const snapshot = (await response.json()) as Snapshot<GoldData[K]>
    if (snapshot.schema !== 1 || !Number.isFinite(snapshot.fetchedAt) || !snapshot.data) return null
    return goldUsable(name, snapshot) ? snapshot : null
  } catch (error) {
    console.warn('gold-cache-read-failed', name, String(error))
    return null
  }
}
async function goldWrite<K extends GoldGroup>(name: K, data: GoldData[K], fetchedAt = Date.now()) {
  const snapshot = { schema: 1, fetchedAt, data }
  try {
    await getEdgeCache()?.put(
      goldCacheKey(name),
      new globalThis.Response(JSON.stringify(snapshot), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${Math.ceil(GOLD_POLICIES[name].retainMs / 1000)}`,
        },
      }),
    )
  } catch (error) {
    // A cache write failure must not turn a valid upstream result into an API error.
    console.warn('gold-cache-write-failed', name, String(error))
  }
  return snapshot
}
async function goldBackoff(name: string, failed = false) {
  const edgeCache = getEdgeCache()
  if (!edgeCache) return false
  const key = goldCacheKey(`retry-${name}`)
  try {
    if (failed) {
      await edgeCache.put(
        key,
        new globalThis.Response('retry later', {
          headers: { 'Cache-Control': 'public, max-age=60' },
        }),
      )
      return true
    }
    return !!(await edgeCache.match(key))
  } catch {
    return false
  }
}
function goldValidRows(rows: unknown, field = 'price') {
  return (
    Array.isArray(rows) &&
    rows.some((row) => {
      const value = Number(String(row?.[field] ?? '').replace(/,/g, ''))
      return Number.isFinite(value) && value > 0
    })
  )
}
function goldCacheInfo(name: GoldGroup, snapshot: Snapshot) {
  const now = Date.now()
  return {
    fetched_at: snapshot.fetchedAt,
    next_refresh_at:
      name === 'daily'
        ? goldDailyStart(snapshot.fetchedAt) + GOLD_DAY_MS
        : snapshot.fetchedAt + GOLD_POLICIES[name].freshMs,
    stale: !goldFresh(name, snapshot, now),
  }
}

export class GoldPriceService {
  async #fetchMetals(): Promise<MetalPrice[]> {
    const response = await fetch(`http://res.huangjinjiage.com.cn/panjia2.js?t=${Date.now()}`, {
      headers: { 'User-Agent': Common.chromeUA },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error('Gold upstream HTTP ' + response.status)

    const text = await response.text()
    const match = /panjia2\s*=\s*"(?<listStr>[^"]+)"/.exec(text)
    if (!match) throw new Error('金价数据解析失败')

    const list = match.groups?.listStr?.split(',') || []
    const now = dayjs().tz(TZ_SHANGHAI)

    return METAL_CONFIGS.map(({ name, start }) => ({
      name,
      sell_price: list[start] ?? 'N/A',
      today_price: list[start + 1] ?? 'N/A',
      high_price: list[start + 2] ?? 'N/A',
      low_price: list[start + 3] ?? 'N/A',
      unit: UNIT_MAP[name],
      updated: now.format('YYYY-MM-DD HH:mm:ss'),
      updated_at: now.valueOf(),
    }))
  }

  async #fetchHTML(): Promise<{
    stores: GoldStorePrice[]
    banks: BankGoldPrice[]
    recycle: RecycleGoldPrice[]
  }> {
    const response = await fetch('http://www.huangjinjiage.cn/jinrijinjia.html', {
      headers: { 'User-Agent': Common.chromeUA },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error('Gold upstream HTTP ' + response.status)

    const buffer = await response.arrayBuffer()
    let html: string
    try {
      html = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      html = new TextDecoder('gb18030').decode(buffer)
    }
    const $ = load(html)

    // 清理文本：去除多余的空白字符和换行符
    const cleanText = (text: string) => text.replace(/\s+/g, ' ').trim().replace(' 元/克', '元/克')
    const todayDate = dayjs().tz(TZ_SHANGHAI).startOf('day')

    // 解析金店今日金价
    const stores: GoldStorePrice[] = []
    const storeTable = $('h2:contains("各大金店今日金价")').parent().next().find('table tbody tr')

    storeTable.each((_, row) => {
      const tds = $(row).find('td')
      if (tds.length >= 4) {
        stores.push({
          brand: cleanText($(tds[0]).text()),
          product: cleanText($(tds[1]).text()).replace(/价格/, ''),
          price: cleanText($(tds[2]).text()).replace('元/克', '').trim(),
          unit: '元/克',
          formatted: cleanText($(tds[2]).text()),
          updated: todayDate.format('YYYY-MM-DD'),
          updated_at: todayDate.valueOf(),
        })
      }
    })

    // 解析银行金条今日金价
    const banks: BankGoldPrice[] = []
    const bankTable = $('h2:contains("银行金条今日金价")').parent().next().find('table tbody tr')

    bankTable.each((_, row) => {
      const tds = $(row).find('td')

      if (tds.length >= 4) {
        const time = cleanText($(tds[3]).text())
        const date = dayjs().tz(TZ_SHANGHAI)
        const [hour, minute, second] = time.split(':').map(Number)
        const bankTime = date.hour(hour).minute(minute).second(second)

        banks.push({
          bank: cleanText($(tds[0]).text()),
          product: cleanText($(tds[1]).text()).replace(/价格/, ''),
          price: cleanText($(tds[2]).text()).replace('元/克', '').trim(),
          unit: '元/克',
          formatted: cleanText($(tds[2]).text()),
          time,
          updated: bankTime.format('YYYY-MM-DD HH:mm:ss'),
          updated_at: bankTime.valueOf(),
        })
      }
    })

    // 解析黄金回收今日金价
    const recycle: RecycleGoldPrice[] = []
    const recycleTable = $('h2:contains("黄金回收今日金价")').parent().next().find('table tbody tr')

    recycleTable.each((_, row) => {
      const tds = $(row).find('td')

      if (tds.length >= 4) {
        recycle.push({
          type: cleanText($(tds[0]).text()).replace(/价格/, ''),
          price: cleanText($(tds[1]).text()).replace('元/克', '').trim(),
          unit: '元/克',
          formatted: cleanText($(tds[1]).text()),
          purity: cleanText($(tds[2]).text()),
          updated: todayDate.format('YYYY-MM-DD'),
          updated_at: todayDate.valueOf(),
        })
      }
    })

    return {
      stores,
      banks,
      recycle,
    }
  }

  async #cachedMetals() {
    const previous = await goldRead('metals')
    if (previous && goldFresh('metals', previous)) return previous
    if (await goldBackoff('metals')) {
      if (previous) return previous
      throw new Error('Gold metals source temporarily unavailable')
    }
    try {
      const data = await this.#fetchMetals()
      if (!goldValidRows(data, 'today_price')) throw new Error('Invalid gold metals response')
      return await goldWrite('metals', data)
    } catch (error) {
      await goldBackoff('metals', true)
      if (previous && goldUsable('metals', previous)) return previous
      throw error
    }
  }
  async #cachedHTML() {
    let [hourly, daily] = await Promise.all([goldRead('hourly'), goldRead('daily')])
    const hourlyDue = !goldFresh('hourly', hourly)
    const dailyDue = !goldFresh('daily', daily)
    if (!hourlyDue && !dailyDue) return { hourly, daily }
    if (await goldBackoff('html')) {
      if (hourly || daily) return { hourly, daily }
      throw new Error('Gold retail source temporarily unavailable')
    }
    try {
      const data = await this.#fetchHTML()
      // Both groups come from one page; fetch and parse it only once per refresh.
      const writes: Promise<void>[] = []
      let invalid = false
      if (hourlyDue) {
        if (goldValidRows(data.banks) && goldValidRows(data.recycle)) {
          writes.push(
            goldWrite('hourly', { banks: data.banks, recycle: data.recycle }).then((value) => {
              hourly = value
            }),
          )
        } else invalid = true
      }
      if (dailyDue) {
        if (goldValidRows(data.stores)) {
          writes.push(
            goldWrite('daily', { stores: data.stores }).then((value) => {
              daily = value
            }),
          )
        } else invalid = true
      }
      await Promise.all(writes)
      if (invalid) await goldBackoff('html', true)
      if (!hourly && !daily) throw new Error('Invalid gold retail response')
      return { hourly, daily }
    } catch (error) {
      await goldBackoff('html', true)
      if (hourly || daily) return { hourly, daily }
      throw error
    }
  }
  async #fetch() {
    const [mr, hr] = await Promise.allSettled([this.#cachedMetals(), this.#cachedHTML()])
    const metals = mr.status === 'fulfilled' ? mr.value : null
    const html = hr.status === 'fulfilled' ? hr.value : { hourly: null, daily: null }
    if (!metals && !html.hourly && !html.daily) throw new Error('Gold sources unavailable')
    const info = (key: GoldGroup, item: Snapshot | null) =>
      item ? goldCacheInfo(key, item) : { stale: true, unavailable: true }
    const cache = {
      metals: info('metals', metals),
      banks_and_recycle: info('hourly', html.hourly),
      stores: info('daily', html.daily),
    }
    return {
      date: dayjs().tz(TZ_SHANGHAI).format('YYYY-MM-DD'),
      metals: metals?.data ?? [],
      stores: html.daily?.data.stores ?? [],
      banks: html.hourly?.data.banks ?? [],
      recycle: html.hourly?.data.recycle ?? [],
      stale: Object.values(cache).some((value) => value.stale),
      cache,
    }
  }
  handle(): RouterMiddleware<'/gold-price'> {
    return async (ctx) => {
      const data = await this.#fetch()
      const encoding = ctx.state.encoding as string | undefined

      switch (encoding) {
        case 'text': {
          const metalTexts = data.metals
            .map((metal) => `${metal.name}: ${metal.sell_price}${UNIT_MAP[metal.name]}`)
            .join('\n')

          const storeTexts = data.stores.map((store) => `${store.brand}: ${store.price}`).join('\n')
          const bankTexts = data.banks.map((bank) => `${bank.bank}: ${bank.price}`).join('\n')
          const recycleTexts = data.recycle.map((item) => `${item.type}: ${item.price}`).join('\n')

          ctx.response.body = `贵金属价格 (${dayjs().tz(TZ_SHANGHAI).format('YYYY-MM-DD HH:mm:ss')})

〓 实时行情 〓
${metalTexts}

〓 各大金店今日金价 〓
${storeTexts}

〓 银行金条今日金价 〓
${bankTexts}

〓 黄金回收今日金价 〓
${recycleTexts}`
          break
        }

        case 'markdown': {
          const metalRows = data.metals
            .map(
              (metal) =>
                `| ${metal.name} | ${metal.sell_price} | ${metal.today_price} | ${metal.high_price} | ${metal.low_price} |`,
            )
            .join('\n')

          const storeRows = data.stores
            .map((store) => `| ${store.brand} | ${store.product} | ${store.price} | ${store.updated} |`)
            .join('\n')

          const bankRows = data.banks
            .map((bank) => `| ${bank.bank} | ${bank.product} | ${bank.price} | ${bank.updated} |`)
            .join('\n')

          const recycleRows = data.recycle
            .map((item) => `| ${item.type} | ${item.price} | ${item.purity} | ${item.updated} |`)
            .join('\n')

          ctx.response.body = `# 贵金属价格

**更新时间**: ${dayjs().tz(TZ_SHANGHAI).format('YYYY-MM-DD HH:mm:ss')}

## 实时行情

| 品种 | 卖出价 | 今日价 | 最高价 | 最低价 |
|------|--------|--------|--------|--------|
${metalRows}

## 各大金店今日金价

| 黄金品牌 | 黄金品种 | 今日价格 | 报价时间 |
|----------|----------|----------|----------|
${storeRows}

## 银行金条今日金价

| 金条品牌 | 金条品种 | 今日价格 | 报价时间 |
|----------|----------|----------|----------|
${bankRows}

## 黄金回收今日金价

| 黄金种类 | 回收价格 | 黄金纯度 | 报价时间 |
|----------|----------|----------|----------|
${recycleRows}`
          break
        }

        case 'json':
        default: {
          ctx.response.body = Common.buildJson(data)
          break
        }
      }
    }
  }
}
