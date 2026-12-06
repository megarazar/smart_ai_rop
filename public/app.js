const byId = (id) => document.getElementById(id);
const form = byId("date-form");
const fromInput = byId("from");
const toInput = byId("to");
const submit = byId("submit");
const retry = byId("retry");
const loading = byId("loading");
const dashboard = byId("dashboard");

const formatNumber = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const dateOptions = { day: "numeric", month: "short", year: "numeric" };
const formatDate = new Intl.DateTimeFormat("ru-RU", { ...dateOptions, timeZone: "UTC" });
const sourceNames = { demo: "Демо-данные", bitrix24: "Битрикс24", amocrm: "amoCRM" };
const dash = "—";

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function number(value) {
  return Number.isFinite(value) ? formatNumber.format(value) : dash;
}

function percent(value) {
  return value == null ? dash : number(value) + " %";
}

function currencyList(revenue) {
  return revenue.length ? revenue.map(({ currency, amount }) =>
    new Intl.NumberFormat("ru-RU", { style: "currency", currency, minimumFractionDigits: 0 }).format(amount)
  ) : [dash];
}

function date(value) {
  return formatDate.format(new Date(value + "T12:00:00Z"));
}

function timestamp(value, timeZone, withTime = false) {
  const timestampOptions = withTime ? { hour: "2-digit", minute: "2-digit" } : {};
  return new Intl.DateTimeFormat("ru-RU", { ...dateOptions, ...timestampOptions, timeZone }).format(new Date(value));
}

function empty(container, message, table = false) {
  container.replaceChildren(element("p", message, table ? "empty table-empty" : "empty"));
}

function renderMetrics(metrics) {
  const items = [
    ["Сумма выигранных сделок", currencyList(metrics.revenue)],
    ["Новые сделки", [number(metrics.newDeals)]],
    ["Выиграно", [number(metrics.won)]],
    ["Проиграно", [number(metrics.lost)]],
    ["Доля выигранных", [percent(metrics.winRate)]],
  ];
  const entries = items.map(([label, values], index) => {
    const group = element("div", undefined, index === 0 ? "metric metric--amount" : "metric");
    const title = element("dt", label);
    if (index === 4) title.title = "Доля выигранных среди сделок с исходом за период";
    const value = element("dd");
    value.append(...values.map((entry) => element("span", entry)));
    group.append(title, value);
    return group;
  });
  byId("metrics").replaceChildren(...entries);
}

function renderPipeline(stages) {
  const container = byId("stages");
  if (!stages.length) return empty(container, "Открытых сделок пока нет.");
  const groups = new Map();
  const max = stages.reduce((largest, stage) => Math.max(largest, stage.open), 1);
  for (const stage of stages) {
    if (!groups.has(stage.pipeline)) groups.set(stage.pipeline, []);
    groups.get(stage.pipeline).push(stage);
  }
  const pipelines = element("ul", undefined, "groups");
  for (const [pipeline, rows] of groups) {
    const group = element("li");
    const list = element("ul", undefined, "rows");
    for (const row of rows) {
      const item = element("li");
      const label = element("div", undefined, "meter-label");
      label.append(element("span", row.stage), element("strong", number(row.open)));
      const bar = element("progress");
      bar.max = max;
      bar.value = row.open;
      bar.setAttribute("aria-hidden", "true");
      item.append(label, bar);
      list.append(item);
    }
    group.append(element("h3", pipeline, "group-title"), list);
    pipelines.append(group);
  }
  container.replaceChildren(pipelines);
}

function renderQuality(quality) {
  const container = byId("quality-content");
  if (!quality.reviewed) return empty(container, "Разборов за этот период пока нет.");
  const summary = element("div", undefined, "quality-summary");
  if (quality.average != null) {
    summary.append(element("strong", percent(quality.average)));
    summary.append(element("span", "средний балл", "compact"));
  }
  summary.append(element("span", "Разобрано " + number(quality.reviewed) + " · С баллом " + number(quality.scored), "compact"));
  container.replaceChildren(summary);
  if (!quality.checklist.length) return;
  const list = element("ul", undefined, "rows");
  for (const check of quality.checklist) {
    const item = element("li");
    const counts = [
      "Выполнено " + number(check.passed),
      "Пропущено " + number(check.missed),
      "Нет данных " + number(check.unknown),
    ];
    item.append(element("p", check.label, "check-label"), element("p", counts.join(" · "), "check-counts"));
    list.append(item);
  }
  container.append(list);
}

function table(container, name, headers, rows) {
  const wrap = element("div", undefined, "table-wrap");
  wrap.tabIndex = 0;
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", name);
  const grid = element("table", undefined, "table");
  const heading = grid.createTHead().insertRow();
  for (const [label, numeric] of headers) {
    const cell = element("th", label, numeric ? "numeric" : "");
    cell.scope = "col";
    heading.append(cell);
  }
  const body = grid.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    values.forEach((value, index) => {
      const cell = element(index === 0 ? "th" : "td", undefined, headers[index][1] ? "numeric" : "");
      if (index === 0) cell.scope = "row";
      cell.append(value);
      row.append(cell);
    });
  }
  wrap.append(grid);
  container.replaceChildren(wrap, element("p", "Прокрутите таблицу вправо, чтобы увидеть все столбцы.", "table-hint"));
}

function renderManagers(managers) {
  const container = byId("manager-content");
  if (!managers.length) return empty(container, "По менеджерам за этот период пока нет данных.", true);
  const headers = [
    ["Менеджер", false], ["Новые", true], ["Выиграно", true], ["Проиграно", true],
    ["Открытые сейчас", true], ["Сумма выигрышей", true], ["Разборы", true], ["Средний балл", true],
  ];
  const rows = managers.map((manager) => [
    manager.name, number(manager.newDeals), number(manager.won), number(manager.lost), number(manager.open),
    currencyList(manager.revenue).join(" · "), number(manager.reviewed), percent(manager.quality),
  ]);
  table(container, "Показатели менеджеров", headers, rows);
}

function dealLink(item, demo) {
  const label = "Сделка №" + item.id;
  if (demo || !item.url) return label;
  let url;
  try {
    url = new URL(item.url);
  } catch {
    return label;
  }
  if (url.protocol !== "https:" || url.username || url.password) return label;
  const anchor = element("a", label + " ↗");
  anchor.href = url.href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.setAttribute("aria-label", label + " в CRM, откроется в новой вкладке");
  return anchor;
}

function renderAttention(items, timezone, demo) {
  const container = byId("attention-content");
  if (!items.length) return empty(container, "Открытых сделок без недавних обновлений нет.", true);
  const headers = [
    ["Сделка", false], ["Этап", false], ["Менеджер", false], ["Последнее обновление", false],
  ];
  const rows = items.map((item) => [dealLink(item, demo), item.stage, item.manager, timestamp(item.updatedAt, timezone)]);
  table(container, "Сделки без недавних обновлений", headers, rows);
}

function render(data) {
  const source = byId("source");
  const freshness = byId("freshness");
  const unsynced = data.mode !== "demo" && !data.syncedAt;
  source.textContent = sourceNames[data.mode];
  source.hidden = false;
  freshness.textContent = data.syncedAt
    ? "Обновлено " + timestamp(data.syncedAt, data.timezone, true) + " · " + data.timezone
    : "Часовой пояс отчётов · " + data.timezone;
  freshness.hidden = false;
  fromInput.value = data.from;
  toInput.value = data.to;
  form.hidden = false;
  byId("unsynced").hidden = !unsynced;
  byId("navigation").hidden = unsynced;
  if (unsynced) {
    dashboard.hidden = true;
    return;
  }
  byId("period").textContent = data.from === data.to ? date(data.from) : date(data.from) + " — " + date(data.to);
  renderMetrics(data.metrics);
  const omissions = [];
  if (data.missingCloseDates > 0) omissions.push("Закрытые сделки без даты: " + number(data.missingCloseDates) + ". Они вне итогов за период.");
  if (data.metrics.missingAmount > 0) omissions.push("Выигранные сделки без суммы или валюты: " + number(data.metrics.missingAmount) + ".");
  const coverage = byId("coverage");
  coverage.textContent = omissions.join(" ");
  coverage.hidden = !omissions.length;
  byId("pipeline-note").textContent = "Открыто сейчас: " + number(data.metrics.open) + ". Текущий срез воронки.";
  renderPipeline(data.stages);
  renderQuality(data.quality);
  renderManagers(data.managers);
  byId("attention-note").textContent = Number.isFinite(data.staleDays)
    ? "Открытые сделки без обновлений от " + number(data.staleDays) + " дн. по данным CRM."
    : "Дата показывает последнее обновление карточки CRM.";
  renderAttention(data.attention, data.timezone, data.mode === "demo");
  dashboard.hidden = false;
}

let lastQuery;
let busy = false;

async function load(params) {
  if (busy) return;
  busy = true;
  lastQuery = params;
  submit.setAttribute("aria-disabled", "true");
  retry.disabled = true;
  fromInput.disabled = true;
  toInput.disabled = true;
  byId("error-box").hidden = true;
  loading.hidden = false;
  try {
    const query = params && "?" + new URLSearchParams(params);
    const response = await fetch("/api/summary" + (query || ""), { headers: { Accept: "application/json" } });
    if (!response.ok) {
      const errors = {
        400: "Сервер отклонил период. Проверьте даты.",
        401: "Срок доступа истёк. Обновите страницу для входа.",
        403: "Нет доступа к сводке.",
        503: "Сводка временно недоступна.",
      };
      throw new Error(errors[response.status] || "Не удалось получить сводку от сервера.");
    }
    render(await response.json());
  } catch (error) {
    const message = error.constructor === Error ? error.message : "Не удалось загрузить сводку.";
    byId("error").textContent = message + (dashboard.hidden ? "" : " Ниже осталась последняя загруженная сводка.");
    byId("error-box").hidden = false;
  } finally {
    busy = false;
    loading.hidden = true;
    submit.removeAttribute("aria-disabled");
    retry.disabled = false;
    fromInput.disabled = false;
    toInput.disabled = false;
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (fromInput.value > toInput.value) {
    toInput.setCustomValidity("Конец периода должен быть не раньше начала.");
    toInput.reportValidity();
    return;
  }
  load({ from: fromInput.value, to: toInput.value });
});
form.addEventListener("input", () => toInput.setCustomValidity(""));
retry.addEventListener("click", () => load(lastQuery));
load();
