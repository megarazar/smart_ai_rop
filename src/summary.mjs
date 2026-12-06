import { addDays, localDay } from './periods.mjs'

const datePattern = /^\d{4}-\d{2}-\d{2}$/

function validDate(day) {
  if (typeof day !== 'string' || !datePattern.test(day)) return false
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
}

export function summaryDates(from, to, config, now) {
  if (from === null && to === null) {
    const today = localDay(now, config.timezone)
    return { from: addDays(today, -6), to: today }
  }
  if (!validDate(from) || !validDate(to) || from > to || from < '1900-01-01' || to > '2199-12-31') {
    throw new Error('Укажите обе даты в формате ГГГГ-ММ-ДД. Допустимы даты 1900–2199, начало должно быть не позже конца.')
  }
  return { from, to }
}

function counters() {
  return { newDeals: 0, won: 0, lost: 0, open: 0, missingAmount: 0, revenue: new Map() }
}

function addDeal(metrics, isNew, closedInPeriod, deal) {
  if (isNew) metrics.newDeals += 1
  if (deal.status === 'open') metrics.open += 1
  if (!closedInPeriod || deal.status === 'open') return
  metrics[deal.status] += 1
  if (deal.status !== 'won') return
  if (deal.amount === null || !deal.currency) {
    metrics.missingAmount += 1
    return
  }
  metrics.revenue.set(deal.currency, (metrics.revenue.get(deal.currency) || 0) + deal.amount)
}

function displayMetrics(metrics) {
  const closed = metrics.won + metrics.lost
  return {
    ...metrics,
    winRate: closed > 0 ? Math.round(metrics.won * 1000 / closed) / 10 : null,
    revenue: [...metrics.revenue].sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100 }))
  }
}

function average(sum, count) {
  return count ? Math.round(sum * 10 / count) / 10 : null
}

export function buildSummary(snapshot, reviews, dates, config, now) {
  const { from, to } = dates
  const { timezone, mode } = config
  const within = timestamp => {
    const day = localDay(new Date(timestamp), timezone)
    return day >= from && day <= to
  }
  const totals = counters()
  const managers = new Map()
  const stages = new Map()
  const attention = []
  const managerByDeal = new Map()
  const staleBefore = addDays(localDay(now, timezone), -config.staleDays)
  let missingCloseDates = 0

  for (const deal of snapshot.deals) {
    const isNew = within(deal.createdAt)
    const closedInPeriod = deal.closedAt !== null && within(deal.closedAt)
    const open = deal.status === 'open'
    if (!open && deal.closedAt === null) missingCloseDates += 1
    let manager = managers.get(deal.managerId)
    if (manager === undefined) {
      manager = { id: deal.managerId, name: deal.manager, metrics: counters(), reviewed: 0, scored: 0, scoreSum: 0 }
      managers.set(deal.managerId, manager)
    }
    managerByDeal.set(deal.id, manager)
    addDeal(totals, isNew, closedInPeriod, deal)
    addDeal(manager.metrics, isNew, closedInPeriod, deal)
    if (open) {
      const key = JSON.stringify([deal.pipelineId, deal.stageId])
      const stage = stages.get(key) || { pipeline: deal.pipeline, stage: deal.stage, open: 0 }
      stage.open += 1
      stages.set(key, stage)
      if (localDay(new Date(deal.updatedAt), timezone) <= staleBefore) {
        const { id, url, stage, manager, updatedAt } = deal
        attention.push({ id, url, stage, manager, updatedAt })
      }
    }
  }

  const checklist = config.checklist.map(({ id, label }) => ({ id, label, passed: 0, missed: 0, unknown: 0 }))
  let reviewed = 0
  let scored = 0
  let scoreSum = 0
  for (const review of reviews) {
    const manager = managerByDeal.get(review.dealId)
    if (!manager || !within(review.occurredAt)) continue
    reviewed += 1
    manager.reviewed += 1
    let passed = 0
    let missed = 0
    for (const item of checklist) {
      const outcome = review.results[item.id]
      if (outcome === 'passed') passed += 1
      if (outcome === 'missed') missed += 1
      item[outcome === 'passed' || outcome === 'missed' ? outcome : 'unknown'] += 1
    }
    if (passed + missed === 0) continue
    const score = 100 * passed / (passed + missed)
    scored += 1
    scoreSum += score
    manager.scored += 1
    manager.scoreSum += score
  }

  return {
    from, to, mode, timezone, syncedAt: snapshot.syncedAt,
    metrics: displayMetrics(totals),
    managers: [...managers.values()]
      .filter(({ metrics, reviewed }) => metrics.newDeals + metrics.won + metrics.lost + metrics.open + reviewed > 0)
      .map(({ id, name, metrics, reviewed, scored, scoreSum }) => ({
        id, name, ...displayMetrics(metrics), reviewed, quality: average(scoreSum, scored)
      })).sort((a, b) => b.won - a.won || b.newDeals - a.newDeals || a.name.localeCompare(b.name, 'ru')),
    stages: [...stages.values()].sort((a, b) => b.open - a.open),
    attention: attention.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).slice(0, 20),
    quality: { reviewed, scored, average: average(scoreSum, scored), checklist },
    missingCloseDates,
    staleDays: config.staleDays
  }
}

export function readSummary(store, dates, config, now = new Date(), snapshot = store.snapshot()) {
  // Any permitted local timezone lies within one day of UTC. buildSummary filters exactly in local time.
  const reviews = store.reviews(config.checklistVersion,
    `${addDays(dates.from, -1)}T00:00:00Z`, `${addDays(dates.to, 2)}T00:00:00Z`)
  return buildSummary(snapshot, reviews, dates, config, now)
}
