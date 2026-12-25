import { S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from './config.js';
import { buildInternalApp, buildPublicApp } from './app.js';
import { createPgPool, startQueue } from './pg.js';
import { hashPassword } from './passwords.js';
import { PostgresJobStore } from './pgStore.js';
import { MemoryJobStore, MemoryObjectStore, R2ObjectStore, type JobStore, type ObjectStore } from './store.js';

const cfg = loadConfig();

let objects: ObjectStore | undefined;
if (cfg.R2_ACCOUNT_ID && cfg.R2_ACCESS_KEY_ID && cfg.R2_SECRET_ACCESS_KEY) {
  objects = new R2ObjectStore(
    new S3Client({
      region: 'auto',
      endpoint: `https://${cfg.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: cfg.R2_ACCESS_KEY_ID,
        secretAccessKey: cfg.R2_SECRET_ACCESS_KEY,
      },
    }),
    cfg,
  );
} else if (process.env.ALLOW_MEMORY_DEV === 'true' && process.env.NODE_ENV !== 'production') {
  objects = new MemoryObjectStore();
}

let jobs: JobStore | undefined;
let queueActive = false;
if (cfg.DATABASE_URL) {
  const pool = createPgPool(cfg.DATABASE_URL);
  jobs = new PostgresJobStore(pool);
  await startQueue(cfg.DATABASE_URL);
  queueActive = true;
} else if (process.env.ALLOW_MEMORY_DEV === 'true' && process.env.NODE_ENV !== 'production') {
  const mem = new MemoryJobStore();
  if (process.env.DEV_OWNER_EMAIL && process.env.DEV_OWNER_PASSWORD) {
    mem.seedAdminUser({
      id: 'dev-owner-1',
      shopId: 'shop:pilot',
      email: process.env.DEV_OWNER_EMAIL,
      passwordHash: await hashPassword(process.env.DEV_OWNER_PASSWORD),
      role: 'owner',
      active: true,
    });
  }
  jobs = mem;
}

const publicApp = await buildPublicApp(cfg, { jobs, objects });
const internalApp = await buildInternalApp(cfg, { jobs, objects });

await publicApp.listen({ port: cfg.API_PORT, host: '0.0.0.0' });
await internalApp.listen({ port: cfg.INTERNAL_PORT, host: '127.0.0.1' });

console.log(
  JSON.stringify({
    event: 'api_started',
    publicPort: cfg.API_PORT,
    internalPort: cfg.INTERNAL_PORT,
    storageMode: cfg.R2_ACCOUNT_ID ? 'r2' : objects ? 'memory_dev' : 'unconfigured',
    dbMode: cfg.DATABASE_URL ? 'postgres_rls' : jobs ? 'memory_dev' : 'unconfigured',
    queueActive,
    auditLogRegion: cfg.AUDIT_LOG_REGION,
  }),
);
