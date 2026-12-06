import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { configFrom } from './config.mjs'
import { summaryDates, buildSummary, readSummary } from './summary.mjs'
import { demoSummaryData } from './demo.mjs'
import { readCrm } from './crm.mjs'
import { dueReports, reportPeriod } from './periods.mjs'
import { renderReport, sendTelegram, TelegramSendError } from './telegram.mjs'
import { loadInteractions, scoreInteraction } from './scoring.mjs'

const env = process.env
const log = message => console.log(message)
const errorLog = error => console.error(`Ошибка. ${error.message}`)

function makeSummary(store, dates, config, now) {
  if (config.mode === 'demo') {
    const { snapshot, reviews } = demoSummaryData(config, now)
    return buildSummary(snapshot, reviews, dates, config, now)
  }
  return readSummary(store, dates, config, now)
}

async function synchronize(store, config) {
  if (config.mode === 'demo') throw new Error('Для импорта выберите Bitrix24 или amoCRM в CRM_PROVIDER.')
  const capturedAt = new Date().toISOString()
  const data = await readCrm(env)
  const saved = store.saveSnapshot(capturedAt, data)
  if (saved) {
    log(`Синхронизация завершена. Сделок: ${data.deals.length}. Воронки: ${data.pipelines.map(p => `${p.id} — ${p.name.replace(/[\x00-\x1f\x7f]/gu, ' ')}`).join(', ') || 'нет доступных'}.`)
  } else {
    log('В базе уже есть более свежий снимок CRM.')
  }
}

async function deliver(store, config, period, dates, now, reopen = false) {
  if (config.mode === 'demo') throw new Error('Для режима demo доступен предпросмотр отчёта.')
  const summary = readSummary(store, dates, config, now)
  if (!summary.syncedAt || now.getTime() - Date.parse(summary.syncedAt) > config.reportMaxAge * 60_000) {
    throw new Error('Данные CRM устарели или ещё не загружены. Выполните npm run sync.')
  }
  const iso = now.toISOString()
  if (reopen && !store.reopenDelivery(period, dates, iso)) {
    throw new Error('Повтор доступен после отказа, неизвестного исхода или зависания отправки дольше пяти минут.')
  }
  if (!store.claimDelivery(period, dates, iso)) {
    return store.delivery(period, dates)
  }

  let messageId
  try {
    messageId = await sendTelegram(renderReport(period, summary), env)
  } catch (error) {
    const knownError = error instanceof TelegramSendError
    const status = !knownError || error.deliveryUnknown ? 'unknown' : error.retryable ? 'retry' : 'rejected'
    const retryAt = status === 'retry'
      ? new Date(Math.min(Date.now() + error.retryAfterSeconds * 1000, 8.64e15)).toISOString()
      : null
    store.finishDelivery(period, dates, status, { retryAt })
    throw error
  }
  store.finishDelivery(period, dates, 'sent', { messageId })
  log(`Telegram принял отчёт ${period} за ${dates.from} — ${dates.to}, message_id ${messageId}.`)
  return store.delivery(period, dates)
}

function startJobs(store, config) {
  if (config.mode === 'demo' || (!config.syncInterval && !config.reportsEnabled)) return
  let busy = false
  let lastSyncAttempt = 0
  let nextReportAttempt = 0
  async function tick() {
    if (busy) return
    busy = true
    try {
      if (config.syncInterval && Date.now() - lastSyncAttempt >= config.syncInterval * 60_000) {
        lastSyncAttempt = Date.now()
        try {
          await synchronize(store, config)
        } catch (error) {
          errorLog(error)
        }
      }
      if (!config.reportsEnabled || Date.now() < nextReportAttempt) return
      const now = new Date()
      const periods = dueReports(now, config.timezone, config.reportTime)
      if (!periods.length) return
      nextReportAttempt = Date.now() + 60_000
      for (const period of periods) {
        const dates = reportPeriod(period, now, config.timezone)
        try {
          await deliver(store, config, period, dates, now)
        } catch (error) {
          errorLog(error)
        }
      }
    } finally {
      busy = false
    }
  }
  void tick()
  const timer = setInterval(tick, 15_000)
  timer.unref()
}

function getAssets() {
  const files = [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
    ['/styles.css', 'styles.css', 'text/css; charset=utf-8']
  ]
  return new Map(files.map(([path, file, type]) =>
    [path, { type, data: readFileSync(new URL(`../public/${file}`, import.meta.url)) }]))
}

function serve(store, config) {
  if (config.mode !== 'demo' && (config.password.length < 18 || config.user.includes(':'))) {
    throw new Error('Для живой CRM задайте DASHBOARD_PASSWORD длиной от 18 символов и DASHBOARD_USER без двоеточия.')
  }

  const assets = getAssets()
  const digest = value => createHash('sha256').update(value).digest()
  const credential = digest(`Basic ${Buffer.from(`${config.user}:${config.password}`).toString('base64')}`)
  const securityHeaders = {
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
  }
  const server = createServer((request, response) => {
    const reply = (code, body, type = 'application/json; charset=utf-8', headers = {}) => {
      response.writeHead(code, { ...securityHeaders, ...headers, 'content-type': type })
      response.end(body)
    }
    const jsonError = (code, error, headers) => reply(code, JSON.stringify({ error }), undefined, headers)

    if (config.mode !== 'demo' && !timingSafeEqual(credential, digest(request.headers.authorization || ''))) {
      return jsonError(401, 'Для входа нужен пароль дашборда.', {
        'www-authenticate': 'Basic realm="Smart AI ROP", charset="UTF-8"'
      })
    }
    if (request.method !== 'GET') return jsonError(405, 'Допустим метод GET.', { allow: 'GET' })
    let url
    try {
      url = new URL(request.url, 'http://localhost')
    } catch {
      return jsonError(400, 'Не удалось прочитать адрес запроса.')
    }
    const asset = assets.get(url.pathname)
    if (asset) return reply(200, asset.data, asset.type)
    if (url.pathname !== '/api/summary') return jsonError(404, 'Страница не найдена.')

    const now = new Date()
    let dates
    try {
      dates = summaryDates(url.searchParams.get('from'), url.searchParams.get('to'), config, now)
    } catch (error) {
      return jsonError(400, error.message)
    }
    try {
      return reply(200, JSON.stringify(makeSummary(store, dates, config, now)))
    } catch {
      return jsonError(500, 'Сводку не удалось загрузить. Проверьте базу и даты запроса.')
    }
  })
  server.on('error', error => {
    errorLog(error)
    process.exitCode = 1
    store?.close()
  })
  server.listen(config.port, '127.0.0.1', () => {
    log(`Дашборд запущен. http://127.0.0.1:${config.port}/ · ${config.mode}`)
    startJobs(store, config)
  })
}

async function telegramChats() {
  const token = env.TELEGRAM_BOT_TOKEN?.trim()
  if (!/^\d+:[A-Za-z0-9_-]{20,128}$/.test(token ?? '')) throw new Error('Заполните TELEGRAM_BOT_TOKEN.')
  let payload
  let status
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
      redirect: 'error', signal: AbortSignal.timeout(10_000)
    })
    status = response.status
    payload = await response.json()
  } catch {
    throw new Error('Не удалось прочитать обновления Telegram.')
  }
  if (!payload?.ok || !Array.isArray(payload.result)) {
    throw new Error(`Telegram вернул HTTP ${status}. Для команды используйте бота мастер-класса без webhook.`)
  }
  const known = new Map()
  for (const update of payload.result) {
    const message = update.message || update.channel_post || update.my_chat_member
    if (!message?.chat?.id) continue
    const item = { chatId: message.chat.id, type: message.chat.type, threadId: message.message_thread_id || null }
    known.set(`${item.chatId}/${item.threadId}`, item)
  }
  log(JSON.stringify(Array.from(known.values()), null, 2))
}

function help() {
  log([
    'npm start',
    'npm run sync',
    'npm run report -- daily|weekly|monthly [--from ГГГГ-ММ-ДД --to ГГГГ-ММ-ДД] [--send | --status]',
    'npm run telegram:chats',
    'npm run score -- data/interactions.json [--send-to-model]'
  ].join('\n'))
}

async function report(store, config, args) {
  const [period, ...options] = args
  const flags = new Set()
  const dateValues = { from: null, to: null }
  for (let index = 0; index < options.length; index += 1) {
    const flag = options[index]
    if (flags.has(flag)) throw new Error('Каждый параметр отчёта указывается один раз.')
    flags.add(flag)
    if (flag === '--from' || flag === '--to') {
      dateValues[flag.slice(2)] = options[++index] || ''
    } else if (!['--send', '--status', '--retry-verified'].includes(flag)) {
      throw new Error('Неизвестный параметр. См. npm run report -- --help.')
    }
  }
  const now = new Date()
  const defaultDates = reportPeriod(period, now, config.timezone)
  const dates = flags.has('--from') || flags.has('--to')
    ? summaryDates(dateValues.from, dateValues.to, config, now)
    : defaultDates
  if (flags.has('--retry-verified') && !flags.has('--send')) {
    throw new Error('--retry-verified используется вместе с --send после сверки доставки.')
  }
  if (flags.has('--status')) {
    if (flags.has('--send')) throw new Error('--status и --send запускаются отдельно.')
    return log(JSON.stringify(store?.delivery(period, dates) || { status: 'none' }))
  }
  if (flags.has('--send')) {
    const result = await deliver(store, config, period, dates, now, flags.has('--retry-verified'))
    if (result?.status !== 'sent') throw new Error(`Отчёт не отправлен. Статус ${result?.status || 'none'}.`)
    return log(JSON.stringify(result))
  }
  log(renderReport(period, makeSummary(store, dates, config, now)))
}

async function score(store, config, args) {
  if (!args[0] || args.length > 2 || (args[1] && args[1] !== '--send-to-model')) {
    throw new Error('Укажите путь к JSON и добавьте --send-to-model для отправки в DeepSeek.')
  }
  const interactions = loadInteractions(args[0])
  if (!args[1]) return log(`Проверен формат ${interactions.length} записей. Запросов к модели: 0.`)
  if (config.mode === 'demo') throw new Error('Для оценки ваших коммуникаций сначала импортируйте живую CRM.')
  const dealIds = new Set(store.snapshot().deals.map(deal => deal.id))
  const unlinked = interactions.filter(item => !dealIds.has(item.dealId)).length
  if (unlinked) throw new Error(`Сделки для ${unlinked} записей отсутствуют в текущем импорте. Проверьте CRM и воронки.`)
  let saved = 0
  try {
    for (const interaction of interactions) {
      if (store.hasReview(interaction.id, config.checklistVersion)) continue
      const results = await scoreInteraction(interaction, config.checklist, env)
      store.saveReview(config.checklistVersion, interaction, results)
      saved += 1
    }
  } finally {
    log(`Новых разборов сохранено: ${saved} из ${interactions.length} во входном файле.`)
  }
}

async function main() {
  process.umask(0o077)
  const [command, ...args] = process.argv.slice(2)
  if (command === undefined || command === '--help' || args[0] === '--help') return help()
  if (command === 'telegram-chats') return telegramChats()
  const config = configFrom(env)
  const store = config.mode === 'demo' ? null
    : (await import('./store.mjs')).openStore(config.database, config.realm)
  if (command === 'serve') {
    try {
      return serve(store, config)
    } catch (error) {
      store?.close()
      throw error
    }
  }
  try {
    if (command === 'sync') return await synchronize(store, config)
    if (command === 'report') return await report(store, config, args)
    if (command === 'score') return await score(store, config, args)
    throw new Error('Неизвестная команда.')
  } finally {
    store?.close()
  }
}

main().catch(error => {
  errorLog(error)
  process.exitCode = 1
})
