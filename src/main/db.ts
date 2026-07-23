import { app } from 'electron'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type {
  HistoryDay,
  HistoryDetail,
  InputSource,
  InteractionRecord
} from '../shared/types'
import { decryptField, encryptField, encryptionAvailable, isEncrypted } from './crypto'

let db: Database.Database | null = null

/**
 * Open the history database. Any failure (locked file, native-module ABI
 * mismatch, disk full) is swallowed and logged — history simply stays
 * disabled and the rest of OSKAR runs normally.
 *
 * The two sensitive columns (user_message, assistant_reply) are encrypted at
 * rest with the OS credential store (safeStorage/DPAPI). Existing plaintext
 * rows are migrated in place on open.
 */
export function initHistoryDb(): void {
  try {
    const path = join(app.getPath('userData'), 'oskar.db')
    db = new Database(path)
    db.pragma('journal_mode = WAL') // concurrent reads while writing
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp      TEXT    NOT NULL,
        user_message   TEXT    NOT NULL,
        assistant_reply TEXT   NOT NULL,
        app_context    TEXT,
        language       TEXT,
        session_id     TEXT    NOT NULL,
        screen_private INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_timestamp
        ON conversations (timestamp DESC);
    `)
    // Migrations: add columns to databases created before they existed.
    const cols = db.prepare('PRAGMA table_info(conversations)').all() as { name: string }[]
    if (!cols.some((c) => c.name === 'screen_private')) {
      db.exec('ALTER TABLE conversations ADD COLUMN screen_private INTEGER NOT NULL DEFAULT 0')
    }
    if (!cols.some((c) => c.name === 'input_source')) {
      db.exec("ALTER TABLE conversations ADD COLUMN input_source TEXT NOT NULL DEFAULT 'voice'")
    }
    migrateEncryption()
    console.log(`[history] database ready at ${path}`)
  } catch (err) {
    db = null
    console.error('[history] disabled — failed to open database:', err)
  }
}

/** Encrypt any legacy plaintext rows in place (one-time, on open). */
function migrateEncryption(): void {
  if (!db || !encryptionAvailable()) return
  try {
    const legacy = db
      .prepare(
        `SELECT id, user_message, assistant_reply FROM conversations
          WHERE user_message NOT LIKE 'SB1:%' OR assistant_reply NOT LIKE 'SB1:%'`
      )
      .all() as { id: number; user_message: string; assistant_reply: string }[]
    if (legacy.length === 0) return
    const upd = db.prepare(
      'UPDATE conversations SET user_message = ?, assistant_reply = ? WHERE id = ?'
    )
    const tx = db.transaction((rows: typeof legacy) => {
      for (const r of rows) {
        upd.run(
          isEncrypted(r.user_message) ? r.user_message : encryptField(r.user_message),
          isEncrypted(r.assistant_reply) ? r.assistant_reply : encryptField(r.assistant_reply),
          r.id
        )
      }
    })
    tx(legacy)
    console.log(`[history] encrypted ${legacy.length} legacy row(s) at rest`)
  } catch (err) {
    console.error('[history] encryption migration failed:', err)
  }
}

export function isHistoryAvailable(): boolean {
  return db !== null
}

export function dbEncryptionOn(): boolean {
  return db !== null && encryptionAvailable()
}

export function saveInteraction(record: InteractionRecord): void {
  if (!db) return
  try {
    db.prepare(
      `INSERT INTO conversations
         (timestamp, user_message, assistant_reply, app_context, language, session_id, screen_private, input_source)
       VALUES (@timestamp, @user_message, @assistant_reply, @app_context, @language, @session_id, @screen_private, @input_source)`
    ).run({
      timestamp: record.timestamp,
      user_message: encryptField(record.userMessage),
      assistant_reply: encryptField(record.assistantReply),
      app_context: record.appContext ?? null,
      language: record.language ?? null,
      session_id: record.sessionId,
      screen_private: record.screenPrivate ? 1 : 0,
      input_source: record.inputSource
    })
  } catch (err) {
    console.error('[history] failed to save interaction:', err)
  }
}

interface RawRow {
  id: number
  timestamp: string
  user_message: string
  assistant_reply: string
  app_context: string | null
  language: string | null
  screen_private: number
  input_source: string
}

function asSource(s: string): InputSource {
  return s === 'text' ? 'text' : 'voice'
}

/** Decrypt the sensitive columns on read. */
function decryptRow(row: RawRow): RawRow {
  return {
    ...row,
    user_message: decryptField(row.user_message),
    assistant_reply: decryptField(row.assistant_reply)
  }
}

/** Group rows into Today / Yesterday / date buckets (newest first). */
function groupByDay(rows: RawRow[]): HistoryDay[] {
  const startOfDay = (d: Date): number =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const now = new Date()
  const todayStart = startOfDay(now)
  const dayMs = 86_400_000

  const labelFor = (iso: string): string => {
    const d = new Date(iso)
    const dayStart = startOfDay(d)
    if (dayStart === todayStart) return 'Today'
    if (dayStart === todayStart - dayMs) return 'Yesterday'
    return d.toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: dayStart < todayStart - 300 * dayMs ? 'numeric' : undefined
    })
  }

  const days: HistoryDay[] = []
  let current: HistoryDay | null = null
  for (const row of rows) {
    const label = labelFor(row.timestamp)
    if (!current || current.label !== label) {
      current = { label, rows: [] }
      days.push(current)
    }
    const firstLine = (s: string): string => s.split('\n')[0]?.trim() ?? ''
    current.rows.push({
      id: row.id,
      timestamp: row.timestamp,
      time: new Date(row.timestamp).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit'
      }),
      questionPreview: firstLine(row.user_message),
      answerPreview: firstLine(row.assistant_reply),
      appContext: row.app_context,
      screenPrivate: row.screen_private === 1,
      inputSource: asSource(row.input_source)
    })
  }
  return days
}

const LIST_LIMIT = 500

export function getHistory(): HistoryDay[] {
  if (!db) return []
  try {
    const rows = db
      .prepare(
        `SELECT id, timestamp, user_message, assistant_reply, app_context, language, screen_private, input_source
           FROM conversations ORDER BY timestamp DESC LIMIT @limit`
      )
      .all({ limit: LIST_LIMIT }) as RawRow[]
    return groupByDay(rows.map(decryptRow))
  } catch (err) {
    console.error('[history] failed to read history:', err)
    return []
  }
}

export function searchHistory(query: string): HistoryDay[] {
  if (!db) return []
  const needle = query.trim().toLowerCase()
  if (!needle) return getHistory()
  try {
    // Encrypted columns can't be searched in SQL — decrypt in memory and
    // filter. Local, single-user history stays small enough for this.
    const rows = (
      db
        .prepare(
          `SELECT id, timestamp, user_message, assistant_reply, app_context, language, screen_private, input_source
             FROM conversations ORDER BY timestamp DESC`
        )
        .all() as RawRow[]
    ).map(decryptRow)
    const matched = rows
      .filter(
        (r) =>
          r.user_message.toLowerCase().includes(needle) ||
          r.assistant_reply.toLowerCase().includes(needle)
      )
      .slice(0, LIST_LIMIT)
    return groupByDay(matched)
  } catch (err) {
    console.error('[history] failed to search history:', err)
    return []
  }
}

export function getInteraction(id: number): HistoryDetail | null {
  if (!db) return null
  try {
    const raw = db
      .prepare(
        `SELECT id, timestamp, user_message, assistant_reply, app_context, language, screen_private, input_source
           FROM conversations WHERE id = ?`
      )
      .get(id) as RawRow | undefined
    if (!raw) return null
    const row = decryptRow(raw)
    return {
      id: row.id,
      timestamp: row.timestamp,
      userMessage: row.user_message,
      assistantReply: row.assistant_reply,
      appContext: row.app_context,
      language: row.language,
      screenPrivate: row.screen_private === 1,
      inputSource: asSource(row.input_source)
    }
  } catch (err) {
    console.error('[history] failed to read interaction:', err)
    return null
  }
}

export function deleteInteractions(ids: number[]): boolean {
  if (!db || ids.length === 0) return false
  try {
    const stmt = db.prepare('DELETE FROM conversations WHERE id = ?')
    const tx = db.transaction((list: number[]) => {
      for (const id of list) stmt.run(id)
    })
    tx(ids)
    return true
  } catch (err) {
    console.error('[history] failed to delete interactions:', err)
    return false
  }
}

export function clearHistory(): boolean {
  if (!db) return false
  try {
    db.exec('DELETE FROM conversations')
    return true
  } catch (err) {
    console.error('[history] failed to clear history:', err)
    return false
  }
}
