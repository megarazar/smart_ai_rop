import { addDays, localDay } from './periods.mjs'

const people = ['Анна Орлова', 'Михаил Соколов', 'Лена Волкова']
const openStages = ['Новая заявка', 'Уточнение задачи', 'Предложение', 'Переговоры']

export function demoSummaryData(config, now) {
  const today = localDay(now, config.timezone)
  const date = offset => `${addDays(today, -offset)}T10:00:00.000Z`
  const deals = Array.from({ length: 132 }, (_, index) => {
    const offset = Math.floor(index / 2)
    const person = (index + Math.floor(index / 5)) % people.length
    const manager = people[person]
    const status = ['won', 'lost', 'open', 'won', 'open', 'won', 'lost'][index % 7]
    const stage = status === 'won' ? 'Успешно' : status === 'lost' ? 'Закрыто без продажи' : openStages[index % 4]
    const closedAt = status === 'open' ? null : date(Math.max(0, offset - (index % 4)))
    return {
      id: String(800 + index), pipelineId: 'demo', pipeline: 'Основная воронка', stageId: stage,
      stage, managerId: String(person + 1), manager, status, amount: 19000 + (index * 7100) % 68000,
      currency: 'RUB', createdAt: date(offset), updatedAt: closedAt || date(offset), closedAt, url: ''
    }
  })
  const reviews = deals.filter((_, index) => index % 4 !== 2).map((deal, index) => ({
    dealId: deal.id, occurredAt: deal.createdAt, results: Object.fromEntries(config.checklist.map(({ id }, itemIndex) => {
      const choice = (index + itemIndex * 3) % 9
      return [id, choice < 5 ? 'passed' : choice < 8 ? 'missed' : 'unknown']
    }))
  }))
  return { snapshot: { syncedAt: now.toISOString(), deals }, reviews }
}
