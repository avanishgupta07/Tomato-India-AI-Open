export const config = {
 port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? '0.0.0.0',
 databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato_local@localhost:5432/tomato',
 redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
 jwtSecret: process.env.JWT_SECRET ?? '',
 webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? '',
 evalEnabled: process.env.ENABLE_EVAL_ACTORS === 'true',
 radiusKm: Number(process.env.DISPATCH_RADIUS_KM ?? 10),
 offerSeconds: 30, offlineSeconds: 60, retrySeconds: 3,
 openaiKey: process.env.OPENAI_API_KEY ?? '', model: process.env.OPENAI_MODEL ?? 'gpt-4o-mini'
};
export function validateConfig() {
 if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters');
 if (!config.webhookSecret) throw new Error('PAYMENT_WEBHOOK_SECRET is required');
 if (!Number.isFinite(config.radiusKm) || config.radiusKm <= 0 || config.radiusKm > 100) throw new Error('Invalid DISPATCH_RADIUS_KM');
}
