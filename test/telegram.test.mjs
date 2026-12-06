import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReport, sendTelegram, TelegramSendError } from "../src/telegram.mjs";

const env = {
  TELEGRAM_BOT_TOKEN: "123456:" + "fixture_value_for_unit_tests",
  TELEGRAM_CHAT_ID: "-10012345",
};

function summary(overrides = {}) {
  return {
    from: "2025-11-24",
    to: "2025-11-30",
    timezone: "Europe/Moscow",
    mode: "demo",
    syncedAt: null,
    metrics: {
      newDeals: 3, won: 2, lost: 1, open: 7, winRate: 66.67,
      revenue: [{ currency: "RUB", amount: 1500 }, { currency: "USD", amount: 250 }],
    },
    managers: [],
    quality: { reviewed: 0, scored: 0, average: null, checklist: [] },
    ...overrides,
  };
}

test("reports show period, demo state, separate currencies and missing quality data", () => {
  const report = renderReport("weekly", summary());
  assert.match(report, /24\.11\.2025 — 30\.11\.2025 · Europe\/Moscow/);
  assert.match(report, /ДЕМО · учебные данные/);
  assert.match(report, /RUB · 250 USD/);
  assert.match(report, /Разобрано — 0 · есть оценка — 0\nСредний балл пока недоступен/);
  assert.match(report, /Открыто на момент обновления — 7/);
  assert.doesNotMatch(report, /Telegram|телефон/);
});

test("long labels cannot break report lines or Telegram length limit", () => {
  const label = "Проверка\n" + "🧪".repeat(5000);
  const checklist = Array.from({ length: 10 }, (_, index) => ({
    id: String(index), label, passed: 1, missed: 1, unknown: 2,
  }));
  const managers = Array.from({ length: 15 }, () => ({
    name: label, newDeals: 1, won: 1, lost: 0, quality: null,
  }));
  const report = renderReport("monthly", summary({
    mode: "bitrix24", syncedAt: "2025-11-30T06:00:00Z",
    managers, quality: { reviewed: 2, scored: 2, average: 55, checklist },
  }));
  assert.ok(report.length <= 4096);
  assert.match(report, /Последняя синхронизация.*09:00/);
  assert.match(report, /выполнено 1 · пропущено 1 · нет данных 2/);
  assert.doesNotMatch(report, /Проверка\n/);
  assert.equal((report.match(/новые 1/g) ?? []).length, 5);
});

test("sendMessage sends plain text to only the configured destination", async () => {
  let invoked = 0;
  const messageId = await sendTelegram("Сводка", {
    ...env, TELEGRAM_THREAD_ID: "48",
  }, {
    fetchImpl: async (url, init) => {
      invoked += 1;
      assert.equal(url, "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage");
      assert.equal(init.redirect, "error");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), {
        chat_id: Number(env.TELEGRAM_CHAT_ID),
        text: "Сводка",
        link_preview_options: { is_disabled: true },
        message_thread_id: 48,
      });
      return Response.json({ ok: true, result: { message_id: 42 } });
    },
  });
  assert.equal(messageId, 42);
  assert.equal(invoked, 1);
});

test("Telegram flood control exposes a retry only after explicit rejection", async () => {
  await assert.rejects(sendTelegram("test", env, {
    fetchImpl: async () => Response.json({
      ok: false, error_code: 429, parameters: { retry_after: 7 },
    }, { status: 429 }),
  }), (error) => {
    assert.ok(error instanceof TelegramSendError);
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfterSeconds, 7);
    assert.equal(error.deliveryUnknown, false);
    return true;
  });
});

test("explicit Telegram rejection is terminal and provider error content is discarded", async () => {
  await assert.rejects(sendTelegram("test", env, {
    fetchImpl: async () => Response.json({
      ok: false, error_code: 403, description: env.TELEGRAM_BOT_TOKEN,
    }, { status: 403 }),
  }), (error) => {
    assert.equal(error.retryable, false);
    assert.equal(error.deliveryUnknown, false);
    assert.ok(!error.message.includes(env.TELEGRAM_BOT_TOKEN));
    return true;
  });
});

test("network, malformed success, and gateway errors never opt into sending a duplicate", async () => {
  const responses = [
    async () => { throw new Error(env.TELEGRAM_BOT_TOKEN); },
    async () => Response.json({ ok: true, result: {} }),
    async () => Response.json({ ok: false, error_code: 502 }, { status: 502 }),
    async () => new Response("proxy", { status: 429 }),
  ];
  for (const fetchImpl of responses) {
    await assert.rejects(sendTelegram("test", env, { fetchImpl }), (error) => {
      assert.equal(error.deliveryUnknown, true);
      assert.equal(error.retryable, false);
      assert.ok(!error.message.includes(env.TELEGRAM_BOT_TOKEN));
      return true;
    });
  }
});
