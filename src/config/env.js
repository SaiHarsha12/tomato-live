const dotenv = require('dotenv');
const { z } = require('zod');

// Load .env into process.env in local development without overriding vars already set by the host.
dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  TIMING_LOGS: z
    .enum(['true', 'false'])
    .optional()
    .default('false')
    .transform((val) => val === 'true'),
  DATABASE_URL: z.string().url().refine(
    (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
    { message: 'DATABASE_URL must start with postgres:// or postgresql://' },
  ),
  REDIS_URL: z.string().url().refine(
    (val) => val.startsWith('redis://') || val.startsWith('rediss://'),
    { message: 'REDIS_URL must start with redis:// or rediss://' },
  ),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('1d'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(16, 'PAYMENT_WEBHOOK_SECRET must be at least 16 characters'),
  DISPATCH_QUEUE_NAME: z.string().min(1).default('order-dispatch'),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  RUN_WORKER_INLINE: z
    .enum(['true', 'false'])
    .optional()
    .default('false')
    .transform((val) => val === 'true'),
  ETA_ROAD_FACTOR: z.coerce.number().positive().default(1.3),
  ETA_SPEED_KMH: z.coerce.number().positive().default(20),
  LLM_API_KEY: z.string().optional(),
  LLM_API_URL: z
    .string()
    .url()
    .default('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'),
  LLM_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_IP_MAX: z.coerce.number().int().min(1).default(2000),
  ENABLE_EVAL: z
    .enum(['true', 'false'])
    .optional()
    .default('false')
    .transform((val) => val === 'true'),
  ADMIN_EMAIL: z.string().email().optional(),
  ADMIN_PASSWORD: z.string().min(8).optional(),
  ADMIN_NAME: z.string().min(1).optional().default('Admin'),
});

/**
 * Validate environment variables once at startup so misconfigurations fail fast
 * instead of surfacing later during a live request.
 */
function loadEnv(source = process.env) {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return Object.freeze(parsed.data);
}

module.exports = { envSchema, loadEnv };
