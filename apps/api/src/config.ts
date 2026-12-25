import { z } from 'zod';
import { MAX_UPLOAD_BYTES_DEFAULT } from '@docprint/shared-public';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1).optional(),
  CUSTOMER_ORIGIN: z.string().url().default('http://localhost:5173'),
  ADMIN_ORIGIN: z.string().url().default('http://localhost:5174'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  INTERNAL_PORT: z.coerce.number().int().positive().default(4001),
  INTERNAL_HMAC_SECRET: z.string().min(16).default('dev-only-change-before-prod-secret'),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().default('docprint-ephemeral-private'),
  R2_MAX_UPLOAD_BYTES: z.coerce.number().int().positive().max(100 * 1024 * 1024).default(MAX_UPLOAD_BYTES_DEFAULT),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  AUDIT_LOG_REGION: z.string().default('ap-south-1'),
  AUDIT_LOG_RETENTION_DAYS: z.coerce.number().int().min(180).default(180),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return EnvSchema.parse(env);
}
