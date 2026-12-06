import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readCrm } from '../src/crm.mjs'

const since = '2026-03-03T00:00:00.000Z'
const bitrix = {
  CRM_PROVIDER: 'bitrix24',
  BITRIX_WEBHOOK_URL: 'https://portal.example.test/rest/1/synthetic-fixture/',
}
const amo = {
  CRM_PROVIDER: 'amocrm',
  AMO_BASE_URL: 'https://sample.amocrm.ru',
  AMO_ACCESS_TOKEN: 'synthetic-fixture',
  AMO_CURRENCY: 'RUB',
}

test('Bitrix24 loads selected stages, follows next and uses the actual move date', async () => {
  const calls = []
  const base = {
    CATEGORY_ID: '7',
    ASSIGNED_BY_ID: '25',
    DATE_CREATE: '2026-03-01T10:00:00+03:00',
    DATE_MODIFY: '2026-03-03T12:00:00+03:00',
    CLOSEDATE: '2026-04-03T10:00:00+03:00',
    CURRENCY_ID: 'RUB',
    OPPORTUNITY: '2200.51',
  }
  const fetchImpl = async (url, options) => {
    const method = url.pathname.split('/').at(-1)
    const params = JSON.parse(options.body)
    calls.push({ method, params, origin: url.origin, redirect: options.redirect })
    if (method === 'crm.category.list.json') return Response.json({
      result: { categories: [{ id: 0, name: 'Основная' }, { id: 7, name: 'Регион' }] },
    })
    if (method === 'crm.status.list.json') return Response.json({
      result: [
        { STATUS_ID: 'C7:WON', NAME: 'Оплачено', EXTRA: { SEMANTICS: 'success' } },
        { STATUS_ID: 'C7:REJECTED', NAME: 'Отклонено', EXTRA: { SEMANTICS: 'apology' } },
        { STATUS_ID: 'C7:NEW', NAME: 'Новая', EXTRA: { SEMANTICS: 'process' } },
      ],
    })
    if (method === 'user.get.json') return Response.json({
      result: [{ ID: '25', NAME: 'Тестовый', LAST_NAME: 'Менеджер' }],
    })
    if (params.start === 0) return Response.json({
      result: [{
        ...base, ID: '100', STAGE_ID: 'C7:WON', STAGE_SEMANTIC_ID: 'S',
        MOVED_TIME: '2026-03-02T18:24:37+03:00',
      }],
      next: 50,
    })
    return Response.json({
      result: [
        { ...base, ID: '101', STAGE_ID: 'C7:REJECTED', ASSIGNED_BY_ID: '26', MOVED_TIME: null },
        { ...base, ID: '102', STAGE_ID: 'C7:NEW', ASSIGNED_BY_ID: '0',
          MOVED_TIME: '2026-03-02T18:24:37+03:00', OPPORTUNITY: '' },
        { ...base, ID: '103', CATEGORY_ID: '0', STAGE_ID: 'NEW' },
        { ...base, ID: '104', STAGE_ID: 'C7:WON', DATE_MODIFY: '2026-03-01T10:00:00+03:00' },
      ],
    })
  }
  const result = await readCrm({ ...bitrix, CRM_PIPELINE_IDS: '7' }, { since, fetchImpl })
  assert.deepEqual(result.pipelines, [{
    id: '7', name: 'Регион',
    stages: [
      { id: 'C7:WON', name: 'Оплачено' },
      { id: 'C7:REJECTED', name: 'Отклонено' },
      { id: 'C7:NEW', name: 'Новая' },
    ],
  }])
  assert.deepEqual(result.deals[0], {
    id: '100', pipelineId: '7', pipeline: 'Регион', stageId: 'C7:WON', stage: 'Оплачено',
    managerId: '25', manager: 'Тестовый Менеджер', status: 'won',
    amount: 2200.51, currency: 'RUB', createdAt: '2026-03-01T07:00:00.000Z',
    updatedAt: '2026-03-03T09:00:00.000Z', closedAt: '2026-03-02T15:24:37.000Z',
    url: 'https://portal.example.test/crm/deal/details/100/',
  })
  assert.deepEqual(result.deals.slice(1).map(({ id, status, closedAt, manager, amount }) =>
    ({ id, status, closedAt, manager, amount })), [
    { id: '101', status: 'lost', closedAt: null, manager: 'Менеджер №26', amount: 2200.51 },
    { id: '102', status: 'open', closedAt: null, manager: 'Без ответственного', amount: null },
  ])
  assert.equal(calls.find(({ method }) => method === 'crm.status.list.json').params.filter.ENTITY_ID, 'DEAL_STAGE_7')
  assert.deepEqual(calls.filter(({ method }) => method === 'crm.deal.list.json').map(({ params }) => params.start), [0, 50])
  assert.deepEqual(calls.at(-1).params.filter, {
    '@CATEGORY_ID': ['7'], '>=DATE_MODIFY': '2026-03-03T00:00:00+00:00',
  })
  assert.ok(calls.every(({ redirect, origin }) => redirect === 'manual' && origin === 'https://portal.example.test'))
})

test('amoCRM paginates at the configured origin and handles inaccessible user names', async () => {
  const calls = []
  const updated = Date.parse(since) / 1000
  const lead = {
    created_at: updated - 3_600,
    updated_at: updated + 600,
    closed_at: updated + 60,
    pipeline_id: 7,
    price: 2500,
    responsible_user_id: 25,
  }
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    if (url.pathname === '/api/v4/leads/pipelines') return Response.json({
      _embedded: { pipelines: [{
        id: 7, name: 'Демо',
        _embedded: { statuses: [{ id: 142, name: 'Оплачено' }, { id: 143, name: 'Отказ' }] },
      }] },
    })
    if (url.pathname === '/api/v4/users') return Response.json({
      title: 'Forbidden',
    }, { status: 403 })
    if (url.searchParams.get('page') === '1') return Response.json({
      _links: { next: { href: 'https://elsewhere.example.test/page=2' } },
      _embedded: { leads: [{ ...lead, id: 11, status_id: 142 }] },
    })
    return Response.json({
      _embedded: { leads: [
        { ...lead, id: 12, status_id: 143, closed_at: null },
        { ...lead, id: 13, status_id: 142, is_deleted: true },
      ] },
    })
  }

  const result = await readCrm(amo, { since, fetchImpl })
  assert.deepEqual(result.pipelines, [{
    id: '7', name: 'Демо', stages: [{ id: '142', name: 'Оплачено' }, { id: '143', name: 'Отказ' }],
  }])
  assert.deepEqual(result.deals.map(({ id, status, closedAt, currency, manager, url }) =>
    ({ id, status, closedAt, currency, manager, url })), [
    { id: '11', status: 'won', closedAt: '2026-03-03T00:01:00.000Z', currency: 'RUB',
      manager: 'Менеджер №25', url: 'https://sample.amocrm.ru/leads/detail/11' },
    { id: '12', status: 'lost', closedAt: null, currency: 'RUB', manager: 'Менеджер №25',
      url: 'https://sample.amocrm.ru/leads/detail/12' },
  ])
  assert.ok(calls.every(({ url, options }) => url.origin === 'https://sample.amocrm.ru'
    && options.headers.Authorization === 'Bearer synthetic-fixture' && options.redirect === 'manual'))
  const dealCalls = calls.filter(({ url }) => url.pathname === '/api/v4/leads')
  assert.deepEqual(dealCalls.map(({ url }) => url.searchParams.get('page')), ['1', '2'])
  assert.ok(dealCalls.every(({ url }) =>
    [...url.searchParams.keys()].every(key => !key.startsWith('filter['))))
})

test('Adapter redacts remote errors and validates credentials before requests', async () => {
  const fetchImpl = async () => Response.json({
    error: 'invalid_credentials', error_description: 'synthetic-fixture',
  }, { status: 401 })
  await assert.rejects(readCrm(bitrix, { fetchImpl }), (error) =>
    error.message.includes('HTTP 401') && !error.message.includes('synthetic-fixture'))
  const unexpectedFetch = async () => assert.fail('API call for invalid configuration')
  await assert.rejects(readCrm({
    ...bitrix, BITRIX_WEBHOOK_URL: 'https://portal.example.test/rest/1/synthetic-fixture/user.get.json',
  }, { fetchImpl: unexpectedFetch }), /BITRIX_WEBHOOK_URL/)
  await assert.rejects(readCrm({ ...amo, AMO_BASE_URL: 'https://amocrm.ru.example.test' }, {
    fetchImpl: unexpectedFetch,
  }), /AMO_BASE_URL/)
  await assert.rejects(readCrm({ ...amo, CRM_PIPELINE_IDS: 'invalid' }, {
    fetchImpl: unexpectedFetch,
  }), /CRM_PIPELINE_IDS/)
})

test('An amoCRM 204 response is an empty deal page', async () => {
  const result = await readCrm(amo, {
    fetchImpl: async (url) => {
      if (url.pathname === '/api/v4/leads/pipelines') return Response.json({
        _embedded: { pipelines: [{ id: 7, name: 'Демо', _embedded: { statuses: [] } }] },
      })
      return new Response(null, { status: 204 })
    },
  })
  assert.deepEqual(result, { deals: [], pipelines: [{ id: '7', name: 'Демо', stages: [] }] })
})
