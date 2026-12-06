const formatters = new Map();

function localClock(date, timezone) {
  let format = formatters.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, format);
  }
  const parts = Object.fromEntries(
    format.formatToParts(date).map(({ type, value }) => [type, value])
  );

  return {
    day: [parts.year.padStart(4, "0"), parts.month, parts.day].join("-"),
    time: [parts.hour, parts.minute].join(":"),
  };
}

function utcDate(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new RangeError("Ожидается дата ГГГГ-ММ-ДД");
  }

  const date = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new RangeError("Некорректная календарная дата");
  }

  return date;
}

export function localDay(date, timezone) {
  return localClock(date, timezone).day;
}

export function addDays(day, delta) {
  if (!Number.isSafeInteger(delta)) throw new RangeError("Сдвиг должен быть целым числом дней");
  const date = utcDate(day);
  date.setUTCDate(date.getUTCDate() + delta);
  const result = date.toISOString().slice(0, 10);
  utcDate(result);
  return result;
}

export function reportPeriod(period, now, timezone) {
  const today = localDay(now, timezone);
  if (period === "daily") {
    const yesterday = addDays(today, -1);
    return { from: yesterday, to: yesterday };
  }
  if (period === "weekly") {
    const sinceMonday = (utcDate(today).getUTCDay() + 6) % 7;
    const thisMonday = addDays(today, -sinceMonday);
    return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1) };
  }
  if (period === "monthly") {
    const monthStart = today.slice(0, 7) + "-01";
    const previousMonthEnd = addDays(monthStart, -1);
    return { from: previousMonthEnd.slice(0, 7) + "-01", to: previousMonthEnd };
  }
  throw new RangeError("Период должен быть daily, weekly или monthly");
}

export function dueReports(now, timezone, reportTime = "09:00") {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(reportTime)) {
    throw new RangeError("Время отчёта должно быть ЧЧ:ММ");
  }
  const clock = localClock(now, timezone);
  if (clock.time < reportTime) return [];

  const due = ["daily"];
  if (utcDate(clock.day).getUTCDay() === 1) due.push("weekly");
  if (clock.day.endsWith("-01")) due.push("monthly");
  return due;
}
