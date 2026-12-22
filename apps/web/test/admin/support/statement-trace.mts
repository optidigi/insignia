import type { Pool } from 'pg';

/** Records each SQL statement the pool sends as `sql <verb> <table> <row lock>`, in the order sent. */
export function traceStatements(pool: Pool, trace: string[]) {
  pool.on('connect', (connection) => {
    const query = connection.query.bind(connection);
    connection.query = ((...args: unknown[]) => {
      const input = args[0] as string | { text: string };
      const text = (typeof input === 'string' ? input : input.text).replaceAll('"', '').replace(/\s+/g, ' ').trim();
      // The setup of a new connection (createDatabase), not the work's: which step opens one depends on timing.
      if (text === 'SET jit=off') return Reflect.apply(query, connection, args);
      const table = /(?:from|into|update)\s+(?:public\.)?(\w+)/i.exec(text)?.[1];
      const lock = /for (update|share)\b/i.exec(text)?.[0];
      trace.push(['sql', text.split(' ')[0], table, lock].filter(Boolean).join(' ').toLowerCase());
      return Reflect.apply(query, connection, args);
    }) as typeof connection.query;
  });
}
