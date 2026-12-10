import { Database } from 'bun:sqlite';
import type { KnowledgeStorage } from '../../src/knowledge.js';

/**
 * The slice of a SQLite-backed Durable Object's storage the knowledge store
 * uses, over a real in-memory SQLite (FTS5 and JSON1 included). Rolls back
 * on a throw inside transactionSync, as the platform does.
 */
export function sqliteStorage(db = new Database(':memory:')): KnowledgeStorage & { db: Database } {
  const exec = (query: string, ...bindings: unknown[]) => {
    const rows = db.query(query).all(...(bindings as never[])) as Record<string, unknown>[];
    return {
      toArray: () => rows,
      one: () => {
        if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}`);
        return rows[0];
      },
    };
  };
  return {
    db,
    sql: { exec } as unknown as KnowledgeStorage['sql'],
    transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
  };
}
