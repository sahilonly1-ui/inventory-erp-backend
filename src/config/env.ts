import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

// Supabase offers two pooler ports. 6543 (transaction mode) breaks Prisma's prepared
// statements, so a DATABASE_URL copied with that port is moved to 5432 (session mode).
// Traffic to the database is always encrypted.
try {
  const u = new URL(process.env.DATABASE_URL ?? '');
  if (u.hostname.endsWith('.supabase.com') || u.hostname.endsWith('.supabase.co')) {
    if (u.port === '6543') u.port = '5432';
    u.searchParams.delete('pgbouncer');
    if (!u.searchParams.has('sslmode')) u.searchParams.set('sslmode', 'require');
    process.env.DATABASE_URL = u.toString();
  }
} catch { /* missing or malformed: reported by the check below */ }

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  DATABASE_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be >= 32 chars'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be >= 32 chars'),
  PASSWORD_RESET_TTL_MIN: z.coerce.number().int().positive().default(30),
  CORS_ORIGINS: z.string().default('*'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(8).optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast on boot — never start with invalid configuration.
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
