const maxMessageLength = 4096;
const formatNumber = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const reportTitles = {
  daily: "Дневной отчёт отдела продаж",
  weekly: "Недельный отчёт отдела продаж",
  monthly: "Месячный отчёт отдела продаж",
};

function formatPercent(number) {
  return number == null ? "—" : formatNumber.format(number) + "%";
}

function cleanLabel(value, limit) {
  const label = String(value ?? "")
    .replace(/[\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/gu, " ")
    .trim();
  const chars = Array.from(label);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : label;
}

function formatDate(day) {
  return day.split("-").reverse().join(".");
}

function formatSync(syncedAt, timezone) {
  if (!syncedAt) return "Данные CRM ещё не загружены";
  const label = new Intl.DateTimeFormat("ru-RU", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: timezone,
  }).format(new Date(syncedAt));
  return "Последняя синхронизация " + label;
}

export function renderReport(period, summary) {
  if (!Object.hasOwn(reportTitles, period)) throw new RangeError("Неизвестный период отчёта");

  const { metrics, quality } = summary;
  const from = formatDate(summary.from);
  const to = formatDate(summary.to);
  const range = from === to ? from : from + " — " + to;
  const revenue = metrics.revenue.length
    ? metrics.revenue.map(({ currency, amount }) =>
      formatNumber.format(amount) + " " + cleanLabel(currency, 6)
    ).join(" · ")
    : "—";

  const coverage = [];
  if (summary.missingCloseDates > 0) {
    coverage.push("В снимке без даты закрытия — " + summary.missingCloseDates);
  }
  if (metrics.missingAmount > 0) {
    coverage.push("Успешные сделки без суммы или валюты — " + metrics.missingAmount);
  }

  const lines = [
    reportTitles[period],
    range + " · " + summary.timezone,
    summary.mode === "demo" ? "ДЕМО · учебные данные" : formatSync(summary.syncedAt, summary.timezone),
    "",
    "Новые сделки — " + metrics.newDeals,
    "Закрыты успешно — " + metrics.won + " · проиграны — " + metrics.lost,
    "Доля успешных среди закрытых — " + formatPercent(metrics.winRate),
    "Сумма успешных сделок — " + revenue,
    "Открыто на момент обновления — " + metrics.open,
    ...coverage,
    "",
    "Разбор коммуникаций",
    "Разобрано — " + quality.reviewed + " · есть оценка — " + quality.scored,
    quality.average == null
      ? "Средний балл пока недоступен"
      : "Средний балл — " + formatPercent(quality.average),
  ];

  for (const item of quality.checklist.slice(0, 5)) {
    const label = cleanLabel(item.label, 120);
    lines.push(
      label + " · выполнено " + item.passed + " · пропущено " + item.missed
      + " · нет данных " + item.unknown
    );
  }
  if (quality.checklist.length > 5) lines.push("Другие пункты есть в дашборде");

  const managers = summary.managers
    .filter((manager) => manager.newDeals || manager.won || manager.lost || manager.reviewed)
    .slice(0, 5);
  if (managers.length > 0) lines.push("", "Менеджеры за период");
  for (const manager of managers) {
    const name = cleanLabel(manager.name, 90) || "Ответственный не определён";
    lines.push(
      name + " · новые " + manager.newDeals + " · успех " + manager.won
      + " · проигрыш " + manager.lost + " · балл " + formatPercent(manager.quality)
    );
  }

  const message = lines.join("\n");
  if (message.length <= maxMessageLength) return message;
  const truncated = message.slice(0, maxMessageLength - 1).replace(/[\uD800-\uDBFF]$/u, "");
  return truncated + "…";
}

export class TelegramSendError extends Error {
  constructor(message, { status = null, retryable = false, retryAfterSeconds = null, deliveryUnknown = false } = {}) {
    super(message);
    this.name = "TelegramSendError";
    this.status = status;
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
    this.deliveryUnknown = deliveryUnknown;
  }
}

export async function sendTelegram(text, env, { fetchImpl = fetch } = {}) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  const threadId = env.TELEGRAM_THREAD_ID?.trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,128}$/.test(token ?? "")) {
    throw new TelegramSendError("Заполните TELEGRAM_BOT_TOKEN");
  }
  if (!/^(?:-?[1-9]\d{0,15}|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(chatId ?? "")) {
    throw new TelegramSendError("Укажите ID чата или @username в TELEGRAM_CHAT_ID");
  }
  const topic = Number(threadId);
  if (threadId && (!/^\d+$/.test(threadId) || !Number.isSafeInteger(topic) || topic <= 0)) {
    throw new TelegramSendError("TELEGRAM_THREAD_ID должен быть положительным целым числом");
  }
  if (typeof text !== "string" || !text.trim() || text.length > maxMessageLength) {
    throw new TelegramSendError("Длина сообщения Telegram должна быть от 1 до 4096 символов");
  }

  const destination = chatId.startsWith("@") ? chatId : Number(chatId);
  if (typeof destination === "number" && !Number.isSafeInteger(destination)) {
    throw new TelegramSendError("Некорректный числовой ID в TELEGRAM_CHAT_ID");
  }
  const body = { chat_id: destination, text, link_preview_options: { is_disabled: true } };
  if (threadId) body.message_thread_id = topic;

  let response;
  let payload;
  try {
    response = await fetchImpl("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    payload = await response.json();
  } catch {
    throw new TelegramSendError("Подтверждение доставки от Telegram не получено", {
      status: response?.status,
      deliveryUnknown: true,
    });
  }

  const messageId = payload?.result?.message_id;
  if (response.ok && payload?.ok === true && Number.isSafeInteger(messageId) && messageId > 0) {
    return messageId;
  }
  if (response.status >= 400 && response.status < 500 && payload?.ok === false &&
      payload.error_code === response.status) {
    const retryable = response.status === 429;
    const wait = payload.parameters?.retry_after;
    throw new TelegramSendError("Telegram отклонил сообщение (HTTP " + response.status + ")", {
      status: response.status,
      retryable,
      retryAfterSeconds: retryable ? (Number.isSafeInteger(wait) && wait > 0 ? wait : 60) : null,
    });
  }
  throw new TelegramSendError("Telegram не подтвердил доставку (HTTP " + response.status + ")", {
    status: response.status,
    deliveryUnknown: true,
  });
}
