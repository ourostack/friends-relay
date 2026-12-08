// In-memory real SQLite D1 harness powered by Node 22's built-in node:sqlite.
// Reproduces Cloudflare D1's prepared statement + transactional batch semantics
// so every SQL statement in src/store/d1/ executes against real SQLite in tests.
import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"

import type { D1BatchResultLike, D1DatabaseLike, D1PreparedStatementLike } from "../store/d1/schema"

interface BoundStatement extends D1PreparedStatementLike {
  readonly sql: string
  readonly params: SQLInputValue[]
}

function returnsRows(sql: string): boolean {
  const normalized = sql.trim().toLowerCase()
  return normalized.startsWith("select") || /\breturning\b/.test(normalized)
}

export function createSqliteD1(): { db: D1DatabaseLike; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:")

  function makeStatement(sql: string, params: SQLInputValue[] = []): BoundStatement {
    return {
      sql,
      params,
      bind(...values: unknown[]) {
        return makeStatement(sql, values as SQLInputValue[])
      },
      async all<T = Record<string, unknown>>() {
        const rows = raw.prepare(sql).all(...params) as unknown as T[]
        return { results: rows }
      },
      async first<T = Record<string, unknown>>() {
        const row = raw.prepare(sql).get(...params) as unknown as T | undefined
        return row ?? null
      },
      async run() {
        const info = raw.prepare(sql).run(...params)
        return { meta: { changes: Number(info.changes) } }
      },
    }
  }

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return makeStatement(query)
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1BatchResultLike<T>[]> {
      raw.exec("begin")
      try {
        const out: D1BatchResultLike<T>[] = []
        for (const stmt of statements as BoundStatement[]) {
          if (returnsRows(stmt.sql)) {
            const rows = raw.prepare(stmt.sql).all(...stmt.params) as unknown as T[]
            out.push({ results: rows })
          } else {
            const info = raw.prepare(stmt.sql).run(...stmt.params)
            out.push({ results: [], meta: { changes: Number(info.changes) } })
          }
        }
        raw.exec("commit")
        return out
      } catch (err) {
        raw.exec("rollback")
        throw err
      }
    },
  }

  return { db, raw }
}
