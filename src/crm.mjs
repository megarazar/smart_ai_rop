import { setTimeout as delay } from 'node:timers/promises'

const MAX_PAGES = 300
const AMO_PAGE_SIZE = 250
const ACCESS_ERRORS = new Set(['access_denied', 'insufficient_scope', 'user_access_error'])
const RETRY_ERRORS = new Set(['query_limit_exceeded', 'operation_time_limit'])

function httpsUrl(value, variable) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Укажите HTTPS-адрес в ${variable}`)
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`Укажите HTTPS-адрес без логина, пароля и параметров в ${variable}`)
  }
  return url
}

function requestClient(fetchImpl, interval) {
  let lastCall = -Infinity
  return async (url, name, options) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = lastCall + interval - performance.now()
      if (remaining > 0) await delay(Math.ceil(remaining))
      lastCall = performance.now()

      let response
      try {
        response = await fetchImpl(url, {
          ...options,
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        })
      } catch {
        if (attempt === 2) throw new Error(`${name}: сетевая ошибка или тайм-аут`)
        await delay(500 * (attempt + 1))
        continue
      }

      if (response.status === 204) return null
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw new Error(`${name}: получено перенаправление. Проверьте адрес CRM`)
      }

      const data = await response.json().catch(() => undefined)
      const code = typeof data?.error === 'string' ? data.error.toLowerCase() : ''
      if (response.ok && !code && !data?.error_description) {
        if (data === undefined) throw new Error(`${name}: CRM вернула некорректный JSON`)
        return data
      }

      const retryable = response.status === 429 || response.status >= 500 || RETRY_ERRORS.has(code)
      const header = response.headers.get('retry-after')
      const retryAfter = header && /^\d+$/.test(header)
        ? Number(header) * 1000
        : Math.max(0, Date.parse(header) - Date.now()) || 0
      if (retryable && attempt < 2 && retryAfter <= 30_000) {
        await delay(Math.max(retryAfter, 750 * (attempt + 1)))
        continue
      }

      const detail = response.status === 401 ? ' Проверьте срок действия и значение ключа.'
        : response.status === 403 || ACCESS_ERRORS.has(code) ? ' Проверьте права на чтение.'
        : retryable ? ' Повторите синхронизацию после восстановления API или снятия лимита.'
        : ''
      const error = new Error(`${name}: ошибка API (HTTP ${response.status}).${detail}`)
      error.status = response.status
      error.accessDenied = ACCESS_ERRORS.has(code) || /^access denied\.?$/i.test(data?.error_description ?? '')
      throw error
    }
  }
}

function list(value, name) {
  if (!Array.isArray(value)) throw new Error(`${name}: в ответе API отсутствует список`)
  return value
}

const id = (value) => String(value ?? '')
const label = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim() : fallback

function isoDate(value) {
  // Дату без часового пояса нельзя однозначно привязать к интервалу отчёта.
  if (typeof value !== 'string' || !/T.+(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return null
  const milliseconds = Date.parse(value)
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null
}

function unixDate(value) {
  const seconds = Number(value)
  const date = new Date(seconds * 1000)
  return seconds > 0 && Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function money(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim())) return null
  const amount = Number(value)
  return Number.isFinite(amount) ? amount : null
}

function selectPipelines(pipelines, requested) {
  const allowed = new Set(pipelines.map((pipeline) => pipeline.id))
  if (requested.some((pipelineId) => !allowed.has(pipelineId))) {
    throw new Error('В CRM_PIPELINE_IDS указана воронка, недоступная в аккаунте CRM')
  }
  if (pipelines.length === 0) {
    throw new Error('В аккаунте CRM нет доступных воронок. Проверьте права на чтение сделок')
  }
  return requested.length ? pipelines.filter((pipeline) => requested.includes(pipeline.id)) : pipelines
}

async function optionalDirectory(load) {
  try {
    return await load()
  } catch (error) {
    if (error.accessDenied || [401, 403, 404].includes(error.status)) return []
    throw error
  }
}

function dealRecord(fields, stages, pipelines, managers) {
  if (!/^\d+$/.test(fields.id) || !fields.createdAt || !fields.updatedAt) {
    throw new Error('Ответ CRM не содержит идентификатор или корректные даты создания и изменения сделки')
  }
  const managerId = fields.managerId === '0' ? '' : fields.managerId
  return {
    ...fields,
    managerId,
    pipeline: pipelines.get(fields.pipelineId)?.name ?? `Воронка №${fields.pipelineId}`,
    stage: stages.get(fields.pipelineId)?.get(fields.stageId)?.name ?? fields.stageId,
    manager: managers.get(managerId) ?? (managerId ? `Менеджер №${managerId}` : 'Без ответственного'),
  }
}

function lookup(pipelines) {
  return {
    pipelineMap: new Map(pipelines.map((pipeline) => [pipeline.id, pipeline])),
    stageMap: new Map(pipelines.map((pipeline) => [
      pipeline.id,
      new Map(pipeline.stages.map((stage) => [stage.id, stage])),
    ])),
  }
}

function bitrixStatus(semanticCode, stage) {
  const value = String(semanticCode || stage?.semantic || '').toLowerCase()
  if (['s', 'success', 'won'].includes(value)) return 'won'
  if (['f', 'failure', 'apology', 'lost'].includes(value)) return 'lost'
  return 'open'
}

async function readBitrix(env, since, requested, fetchImpl) {
  const webhook = httpsUrl(env.BITRIX_WEBHOOK_URL, 'BITRIX_WEBHOOK_URL')
  if (!/^\/rest\/\d+\/[A-Za-z0-9_-]+\/?$/.test(webhook.pathname)) {
    throw new Error('BITRIX_WEBHOOK_URL должен заканчиваться на /rest/ID_ПОЛЬЗОВАТЕЛЯ/КЛЮЧ/')
  }
  if (!webhook.pathname.endsWith('/')) webhook.pathname += '/'
  const request = requestClient(fetchImpl, 510)
  const call = (method, body) => request(new URL(`${method}.json`, webhook), `Bitrix24 · ${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  async function pages(method, params, getRows) {
    const rows = []
    let start = 0
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await call(method, { ...params, start })
      const items = list(getRows(response?.result), `Bitrix24 · ${method}`)
      rows.push(...items)
      if (response.next == null) return rows
      const next = Number(response.next)
      if (!Number.isSafeInteger(next) || next <= start || !items.length) {
        throw new Error(`Bitrix24 · ${method}: CRM вернула некорректный номер следующей страницы`)
      }
      start = next
    }
    throw new Error(`Bitrix24 · ${method}: превышен лимит ${MAX_PAGES} страниц за синхронизацию`)
  }

  const categories = await pages('crm.category.list', { entityTypeId: 2 }, (result) => result?.categories)
  const selected = selectPipelines(categories.map((category) => ({
    id: id(category.id),
    name: label(category.name, `Воронка №${category.id}`),
  })), requested)
  for (const pipeline of selected) {
    const entityId = pipeline.id === '0' ? 'DEAL_STAGE' : `DEAL_STAGE_${pipeline.id}`
    const rows = await pages('crm.status.list', {
      filter: { ENTITY_ID: entityId },
      order: { SORT: 'ASC', ID: 'ASC' },
    }, (result) => result)
    pipeline.stages = rows.map((stage) => ({
      id: id(stage.STATUS_ID),
      name: label(stage.NAME, id(stage.STATUS_ID)),
      semantic: stage.EXTRA?.SEMANTICS || stage.SEMANTICS,
    }))
  }
  const people = await optionalDirectory(() => pages(
    'user.get', { select: ['ID', 'NAME', 'LAST_NAME'] }, (result) => result,
  ))
  const managers = new Map(people.map((person) => [
    id(person.ID),
    [person.NAME, person.LAST_NAME].filter(Boolean).join(' ').trim(),
  ]).filter(([, name]) => name))
  const { pipelineMap, stageMap } = lookup(selected)
  const filter = { '@CATEGORY_ID': selected.map((pipeline) => pipeline.id) }
  if (since) filter['>=DATE_MODIFY'] = since.replace(/\.\d{3}Z$/, '+00:00')
  const items = await pages('crm.deal.list', {
    filter,
    order: { ID: 'ASC' },
    select: [
      'ID', 'CATEGORY_ID', 'STAGE_ID', 'STAGE_SEMANTIC_ID', 'ASSIGNED_BY_ID', 'OPPORTUNITY',
      'CURRENCY_ID', 'DATE_CREATE', 'DATE_MODIFY', 'MOVED_TIME',
    ],
  }, (result) => result)
  const deals = []
  for (const row of items) {
    const pipelineId = id(row.CATEGORY_ID)
    if (!pipelineId || !row.STAGE_ID) {
      throw new Error('Bitrix24 не вернул воронку или стадию сделки. Проверьте видимость системных полей')
    }
    if (!pipelineMap.has(pipelineId)) continue
    const stageId = id(row.STAGE_ID)
    const status = bitrixStatus(row.STAGE_SEMANTIC_ID, stageMap.get(pipelineId)?.get(stageId))
    const updatedAt = isoDate(row.DATE_MODIFY)
    if (since && updatedAt && updatedAt < since) continue
    deals.push(dealRecord({
      id: id(row.ID),
      pipelineId,
      stageId,
      managerId: id(row.ASSIGNED_BY_ID),
      status,
      amount: money(row.OPPORTUNITY),
      currency: /^[A-Z]{3}$/.test(row.CURRENCY_ID) ? row.CURRENCY_ID : null,
      createdAt: isoDate(row.DATE_CREATE),
      updatedAt,
      closedAt: status === 'open' ? null : isoDate(row.MOVED_TIME),
      url: new URL(`/crm/deal/details/${encodeURIComponent(id(row.ID))}/`, webhook.origin).href,
    }, stageMap, pipelineMap, managers))
  }
  const pipelines = selected.map(({ id, name, stages }) => ({
    id, name, stages: stages.map(({ id, name }) => ({ id, name })),
  }))
  return { deals: [...new Map(deals.map(deal => [deal.id, deal])).values()], pipelines }
}

async function readAmo(env, since, requested, fetchImpl) {
  const base = httpsUrl(env.AMO_BASE_URL, 'AMO_BASE_URL')
  if (base.pathname !== '/' || !/^[a-z0-9-]+\.amocrm\.ru$/i.test(base.hostname) || base.port) {
    throw new Error('AMO_BASE_URL должен быть адресом аккаунта вида https://company.amocrm.ru')
  }
  const token = env.AMO_ACCESS_TOKEN?.trim()
  if (!token || /\s/.test(token)) {
    throw new Error('Укажите долгосрочный токен приватной интеграции в AMO_ACCESS_TOKEN')
  }
  const currency = env.AMO_CURRENCY?.trim()
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Укажите валюту аккаунта в AMO_CURRENCY, например RUB')
  const request = requestClient(fetchImpl, 170)
  function call(path, params) {
    const url = new URL(`/api/v4/${path}`, base)
    if (params) url.search = new URLSearchParams(params)
    return request(url, `amoCRM · ${path}`, { headers: { Authorization: `Bearer ${token}` } })
  }

  async function pages(path, key, params = {}) {
    const rows = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await call(path, { ...params, page, limit: AMO_PAGE_SIZE })
      if (response === null) return rows
      const items = list(response._embedded?.[key], `amoCRM · ${path}`)
      rows.push(...items)
      const hasMore = Number.isSafeInteger(response._page_count)
        ? response._page_count > page
        : items.length === AMO_PAGE_SIZE
      if (!response._links?.next && !hasMore) return rows
    }
    throw new Error(`amoCRM · ${path}: превышен лимит ${MAX_PAGES} страниц за синхронизацию`)
  }

  const response = await call('leads/pipelines')
  const categories = response === null ? [] : list(response._embedded?.pipelines, 'amoCRM · leads/pipelines')
  const pipelines = selectPipelines(categories.map((category) => ({
    id: id(category.id),
    name: label(category.name, `Воронка №${category.id}`),
    stages: list(category._embedded?.statuses, 'amoCRM · leads/pipelines').map((stage) => ({
      id: id(stage.id),
      name: label(stage.name, id(stage.id)),
    })),
  })), requested)
  const people = await optionalDirectory(() => pages('users', 'users'))
  const managers = new Map(people.map((person) => [id(person.id), label(person.name, '')])
    .filter(([, name]) => name))
  const { pipelineMap, stageMap } = lookup(pipelines)
  // Фильтры API могут требовать отдельной опции аккаунта. Отбор выполняется локально.
  const items = await pages('leads', 'leads', { 'order[id]': 'asc' })
  const deals = []
  for (const row of items) {
    const pipelineId = id(row.pipeline_id)
    if (row.is_deleted || !pipelineMap.has(pipelineId)) continue
    const stageId = id(row.status_id)
    const status = stageId === '142' ? 'won' : stageId === '143' ? 'lost' : 'open'
    const updatedAt = unixDate(row.updated_at)
    if (since && updatedAt && updatedAt < since) continue
    deals.push(dealRecord({
      id: id(row.id),
      pipelineId,
      stageId,
      managerId: id(row.responsible_user_id),
      status,
      amount: money(row.price),
      currency,
      createdAt: unixDate(row.created_at),
      updatedAt,
      closedAt: status === 'open' ? null : unixDate(row.closed_at),
      url: new URL(`/leads/detail/${encodeURIComponent(id(row.id))}`, base).href,
    }, stageMap, pipelineMap, managers))
  }
  return { deals: [...new Map(deals.map(deal => [deal.id, deal])).values()], pipelines }
}

export async function readCrm(env, { since, fetchImpl = fetch } = {}) {
  const requested = [...new Set(env.CRM_PIPELINE_IDS?.split(',').map((value) => value.trim()).filter(Boolean))]
  if (requested.some((value) => !/^\d+$/.test(value))) {
    throw new Error('CRM_PIPELINE_IDS должен содержать числовые ID воронок через запятую')
  }
  const watermark = since == null ? null : isoDate(since)
  if (since != null && !watermark) throw new Error('Дата синхронизации должна быть в ISO 8601 с часовым поясом')
  if (env.CRM_PROVIDER === 'bitrix24') return readBitrix(env, watermark, requested, fetchImpl)
  if (env.CRM_PROVIDER === 'amocrm') return readAmo(env, watermark, requested, fetchImpl)
  throw new Error('Для синхронизации задайте CRM_PROVIDER=bitrix24 или CRM_PROVIDER=amocrm')
}
