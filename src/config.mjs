import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

function integer(value, fallback, min, max, name) {
  const number = Number(value || fallback)
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} должен быть целым числом от ${min} до ${max}.`)
  }
  return number
}

export function loadChecklist(path) {
  const items = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    throw new Error('В чек-листе должно быть от 1 до 20 пунктов.')
  }
  const clean = items.map(({ id, label, instruction }) => {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(id)
      || typeof label !== 'string' || !label.trim() || label.length > 90
      || typeof instruction !== 'string' || !instruction.trim() || instruction.length > 700) {
      throw new Error('Проверьте id, label и instruction каждого пункта чек-листа.')
    }
    return { id, label, instruction }
  })
  if (new Set(clean.map(item => item.id)).size !== clean.length) {
    throw new Error('Идентификаторы пунктов чек-листа должны быть уникальными.')
  }
  return clean
}

export function configFrom(env) {
  const mode = env.CRM_PROVIDER || 'demo'
  if (!['demo', 'bitrix24', 'amocrm'].includes(mode)) throw new Error('Выберите demo, bitrix24 или amocrm в CRM_PROVIDER.')
  const timezone = env.APP_TIMEZONE || 'Europe/Moscow'
  try {
    new Intl.DateTimeFormat('ru', { timeZone: timezone })
  } catch {
    throw new Error('Укажите часовой пояс IANA в APP_TIMEZONE.')
  }
  const reportTime = env.REPORT_TIME || '09:00'
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(reportTime)) throw new Error('Укажите REPORT_TIME в формате ЧЧ:ММ.')
  if (env.REPORTS_ENABLED && !['true', 'false'].includes(env.REPORTS_ENABLED)) {
    throw new Error('REPORTS_ENABLED принимает true или false.')
  }
  let realm = 'demo'
  if (mode !== 'demo') {
    const endpoint = mode === 'bitrix24' ? env.BITRIX_WEBHOOK_URL : env.AMO_BASE_URL
    try {
      const url = new URL(endpoint)
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error()
      realm = createHash('sha256').update(`${mode}|${url.origin}`).digest('hex')
    } catch {
      throw new Error('Укажите HTTPS-адрес вебхука Bitrix24 или аккаунта amoCRM для выбранной CRM.')
    }
  }
  const checklist = loadChecklist(env.CHECKLIST_PATH || 'config/checklist.json')
  return {
    mode,
    realm,
    timezone,
    port: integer(env.PORT, 8787, 1, 65535, 'PORT'),
    user: env.DASHBOARD_USER || 'owner',
    password: env.DASHBOARD_PASSWORD || '',
    database: env.DATABASE_PATH || `data/${mode}.sqlite`,
    syncInterval: integer(env.SYNC_INTERVAL_MINUTES, 0, 0, 1440, 'SYNC_INTERVAL_MINUTES'),
    staleDays: integer(env.STALE_DEAL_DAYS, 3, 1, 365, 'STALE_DEAL_DAYS'),
    reportMaxAge: integer(env.REPORT_MAX_DATA_AGE_MINUTES, 120, 1, 1440, 'REPORT_MAX_DATA_AGE_MINUTES'),
    reportsEnabled: env.REPORTS_ENABLED === 'true',
    reportTime,
    checklist,
    checklistVersion: createHash('sha256').update(JSON.stringify(checklist)).digest('hex')
  }
}
