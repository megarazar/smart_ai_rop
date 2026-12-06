import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSummary } from '../src/summary.mjs'
import { openStore } from '../src/store.mjs'
import { evidenceResults } from '../src/scoring.mjs'
import { renderReport } from '../src/telegram.mjs'

const now = new Date('2026-03-05T07:00:00Z')
const dates = { from: '2026-03-04', to: '2026-03-04' }
const checklist = [{ id: 'need', label: 'Уточнил потребность' }]
const config = { mode: 'bitrix24', timezone: 'Europe/Moscow', staleDays: 3, checklist }

test('dashboard and report use local dates, separate currencies and expose gaps', () => {
  const base = {
    pipelineId: '0', pipeline: 'Воронка', stageId: 'WON', stage: 'Успешно',
    managerId: '1', manager: 'Тестовый менеджер', currency: 'RUB', amount: 925,
    status: 'won', createdAt: '2026-03-03T22:00:00Z', updatedAt: '2026-03-04T20:59:00Z',
    closedAt: '2026-03-04T20:59:00Z', url: ''
  }
  const deals = [
    { ...base, id: '1' },
    { ...base, id: '2', currency: 'USD', amount: 19, closedAt: '2026-03-03T21:00:00Z' },
    { ...base, id: '3', status: 'lost', closedAt: null },
    { ...base, id: '4', amount: null },
    { ...base, id: '5', status: 'open', closedAt: null, updatedAt: '2026-03-01T10:00:00Z' },
    { ...base, id: '6', status: 'lost', closedAt: '2026-03-04T21:00:00Z' }
  ]
  const reviews = [
    { dealId: '1', occurredAt: base.createdAt, results: { need: 'passed' } },
    { dealId: '1', occurredAt: base.updatedAt, results: { need: 'unknown' } },
    { dealId: '9000', occurredAt: base.updatedAt, results: { need: 'missed' } }
  ]
  const summary = buildSummary({ syncedAt: now.toISOString(), deals }, reviews, dates, config, now)
  assert.deepEqual(summary.metrics, {
    newDeals: 6, won: 3, lost: 0, open: 1, missingAmount: 1, winRate: 100,
    revenue: [{ currency: 'RUB', amount: 925 }, { currency: 'USD', amount: 19 }]
  })
  assert.equal(summary.missingCloseDates, 1)
  assert.equal(summary.attention[0].id, '5')
  assert.deepEqual(summary.quality, {
    reviewed: 2, scored: 1, average: 100,
    checklist: [{ id: 'need', label: 'Уточнил потребность', passed: 1, missed: 0, unknown: 1 }]
  })
  assert.match(renderReport('daily', summary), /В снимке без даты закрытия — 1/)
  assert.match(renderReport('daily', summary), /Успешные сделки без суммы или валюты — 1/)
})

test('SQLite prevents another active report claim and reserves explicit retry', () => {
  const store = openStore(':memory:', 'fixture')
  const iso = now.toISOString()
  const later = delay => new Date(now.getTime() + delay * 1000).toISOString()
  try {
    assert.equal(store.claimDelivery('daily', dates, iso), true)
    assert.equal(store.claimDelivery('daily', dates, iso), false)
    assert.equal(store.reopenDelivery('daily', dates, later(299)), false)
    store.finishDelivery('daily', dates, 'retry', { retryAt: later(60) })
    assert.equal(store.claimDelivery('daily', dates, later(59)), false)
    assert.equal(store.claimDelivery('daily', dates, later(60)), true)
    store.finishDelivery('daily', dates, 'sent', { messageId: 7 })
    assert.equal(store.delivery('daily', dates).message_id, '7')
    assert.equal(store.reopenDelivery('daily', dates, later(400)), false)
    assert.equal(store.claimDelivery('daily', dates, later(500)), false)
  } finally {
    store.close()
  }
})

test('AI result without a verifiable excerpt stays unknown', () => {
  const transcript = 'Менеджер: Уточните, к какой дате нужна доставка?'
  assert.deepEqual(evidenceResults([
    { id: 'need', outcome: 'passed', evidence: 'к какой дате нужна доставка?' }
  ], checklist, transcript), { need: 'passed' })
  assert.deepEqual(evidenceResults([
    { id: 'need', outcome: 'passed', evidence: 'Клиенту нужно срочно' }
  ], checklist, transcript), { need: 'unknown' })
})
