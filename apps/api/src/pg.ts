import pg from 'pg';
import PgBoss from 'pg-boss';

export function createPgPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

// Always scope tenant queries with SET LOCAL app.shop_id so Postgres FORCE RLS applies.
export async function withTenantTx<T>(
  pool: pg.Pool,
  shopId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.shop_id', $1, true)", [shopId]);
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Lean v1 queue engine: pg-boss inside the same Postgres 16 instance (no Redis needed for shops 1-500).
export async function startQueue(connectionString: string): Promise<PgBoss> {
  const boss = new PgBoss({
    connectionString,
    deleteAfterDays: 1, // Keep WAL/table size lean
  });
  await boss.start();
  return boss;
}
