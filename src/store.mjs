import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openStore(file, realm) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS snapshot (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        synced_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS instance (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        realm TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS review (
        id TEXT NOT NULL,
        version TEXT NOT NULL,
        deal_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (id, version)
      );
      CREATE INDEX IF NOT EXISTS review_version_date ON review(version, occurred_at);
      CREATE TABLE IF NOT EXISTS delivery (
        period TEXT NOT NULL,
        date_from TEXT NOT NULL,
        date_to TEXT NOT NULL,
        status TEXT NOT NULL,
        claimed_at TEXT,
        retry_at TEXT,
        message_id TEXT,
        PRIMARY KEY (period, date_from, date_to)
      );
    `)
    db.prepare('INSERT OR IGNORE INTO instance VALUES (1, ?)').run(realm)
    if (db.prepare('SELECT realm FROM instance').get().realm !== realm) {
      throw new Error('Этот файл базы уже привязан к другой CRM. Укажите отдельный DATABASE_PATH.')
    }
  } catch (error) {
    db.close()
    throw error
  }

  return {
    snapshot() {
      const row = db.prepare('SELECT synced_at, payload FROM snapshot').get()
      return row ? { syncedAt: row.synced_at, ...JSON.parse(row.payload) } : { syncedAt: null, deals: [], pipelines: [] }
    },
    saveSnapshot(syncedAt, snapshot) {
      return db.prepare(`
        INSERT INTO snapshot VALUES (1, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET synced_at = excluded.synced_at, payload = excluded.payload
        WHERE excluded.synced_at > snapshot.synced_at
      `).run(syncedAt, JSON.stringify(snapshot)).changes === 1
    },
    hasReview(id, version) {
      return Boolean(db.prepare('SELECT 1 FROM review WHERE id = ? AND version = ?').get(id, version))
    },
    saveReview(version, interaction, results) {
      db.prepare('INSERT OR IGNORE INTO review VALUES (?, ?, ?, ?, ?)')
        .run(interaction.id, version, interaction.dealId, interaction.occurredAt, JSON.stringify(results))
    },
    reviews(version, lower, upper) {
      return db.prepare(`
        SELECT deal_id, occurred_at, payload FROM review
        WHERE version = ? AND occurred_at >= ? AND occurred_at < ?
      `).all(version, lower, upper).map(row => ({
        dealId: row.deal_id, occurredAt: row.occurred_at, results: JSON.parse(row.payload)
      }))
    },
    claimDelivery(period, { from, to }, now) {
      return db.prepare(`
        INSERT INTO delivery VALUES (?, ?, ?, 'sending', ?, NULL, NULL)
        ON CONFLICT(period, date_from, date_to) DO UPDATE
        SET status = 'sending', claimed_at = excluded.claimed_at, retry_at = NULL
        WHERE delivery.status = 'retry' AND delivery.retry_at <= ?
      `).run(period, from, to, now, now).changes === 1
    },
    finishDelivery(period, { from, to }, status, { messageId = null, retryAt = null } = {}) {
      db.prepare(`
        UPDATE delivery SET status = ?, message_id = ?, retry_at = ?
        WHERE period = ? AND date_from = ? AND date_to = ? AND status = 'sending'
      `).run(status, messageId === null ? null : String(messageId), retryAt, period, from, to)
    },
    delivery(period, { from, to }) {
      return db.prepare('SELECT status, retry_at, message_id FROM delivery WHERE period = ? AND date_from = ? AND date_to = ?')
        .get(period, from, to)
    },
    reopenDelivery(period, { from, to }, now) {
      const abandonedBefore = new Date(Date.parse(now) - 5 * 60_000).toISOString()
      return db.prepare(`
        UPDATE delivery SET status = 'retry', retry_at = ?
        WHERE period = ? AND date_from = ? AND date_to = ?
          AND (status IN ('rejected', 'unknown') OR (status = 'sending' AND claimed_at <= ?))
      `).run(now, period, from, to, abandonedBefore).changes === 1
    },
    close() {
      db.close()
    }
  }
}
