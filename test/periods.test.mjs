import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, dueReports, localDay, reportPeriod } from "../src/periods.mjs";

test("local calendar date differs from UTC at midnight", () => {
  const instant = new Date("2026-01-01T04:30:00Z");
  assert.equal(localDay(instant, "America/New_York"), "2025-12-31");
  assert.equal(localDay(instant, "Asia/Shanghai"), "2026-01-01");
});

test("periods end with the previous complete day, Monday-based week, and month", () => {
  const instant = new Date("2025-12-01T01:00:00Z");
  assert.deepEqual(reportPeriod("daily", instant, "Asia/Shanghai"), {
    from: "2025-11-30", to: "2025-11-30",
  });
  assert.deepEqual(reportPeriod("weekly", instant, "Asia/Shanghai"), {
    from: "2025-11-24", to: "2025-11-30",
  });
  assert.deepEqual(reportPeriod("monthly", instant, "Asia/Shanghai"), {
    from: "2025-11-01", to: "2025-11-30",
  });
  assert.deepEqual(reportPeriod("weekly", instant, "America/New_York"), {
    from: "2025-11-17", to: "2025-11-23",
  });
});

test("calendar calculations cross leap days, year boundaries, and DST", () => {
  assert.equal(addDays("2024-03-01", -1), "2024-02-29");
  assert.equal(addDays("2025-12-31", 1), "2026-01-01");
  assert.throws(() => addDays("2025-02-29", 1), RangeError);
  const instant = new Date("2026-03-08T07:30:00Z");
  assert.deepEqual(reportPeriod("daily", instant, "America/New_York"), {
    from: "2026-03-07", to: "2026-03-07",
  });
  assert.deepEqual(dueReports(instant, "America/New_York", "03:00"), ["daily"]);
});

test("reports are due at local send time and stay due through the end of the day", () => {
  const timezone = "America/New_York";
  assert.deepEqual(dueReports(new Date("2025-12-01T13:59:00Z"), timezone), []);
  assert.deepEqual(dueReports(new Date("2025-12-01T14:00:00Z"), timezone), [
    "daily", "weekly", "monthly",
  ]);
  assert.deepEqual(dueReports(new Date("2025-12-02T04:59:00Z"), timezone), [
    "daily", "weekly", "monthly",
  ]);
  assert.deepEqual(dueReports(new Date("2025-12-02T14:00:00Z"), timezone), ["daily"]);
  assert.throws(() => dueReports(new Date(), timezone, "24:00"), RangeError);
});
