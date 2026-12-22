export const config = {

  // Server
  port: Number(process.env.PORT ?? 3000),

  host: process.env.HOST ?? '0.0.0.0',

  // Database
  databaseUrl:

    process.env.DATABASE_URL ??

    'postgres://tomato:tomato_local@localhost:5432/tomato',

  redisUrl:

    process.env.REDIS_URL ??

    'redis://localhost:6379',

  // Authentication and payments
  jwtSecret: process.env.JWT_SECRET ?? '',

  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? '',

  evalEnabled:
    process.env.ENABLE_EVAL_ACTORS === 'true',

  // Dispatch
  radiusKm: Number(
    process.env.DISPATCH_RADIUS_KM ?? 10
  ),

  offerSeconds: 30,

  offlineSeconds: 60,

  retrySeconds: 3,

  // Route-aware batching
  batching: {

    enabled:
      process.env.ENABLE_ROUTE_BATCHING === 'true',

    maxPickupDistanceKm: Number(
      process.env.BATCH_MAX_PICKUP_KM ?? 0.5
    ),

    maxDetourRatio: Number(
      process.env.BATCH_MAX_DETOUR_RATIO ?? 0.2
    ),

    maxExtraEtaMinutes: Number(
      process.env.BATCH_MAX_EXTRA_ETA_MINUTES ?? 3
    )

  },

  // Surge-aware dispatch
  surge: {

    enabled:
      process.env.ENABLE_SURGE_DISPATCH === 'true',

    baseRadiusKm: Number(
      process.env.SURGE_BASE_RADIUS_KM ?? 3
    ),

    highRatio: Number(
      process.env.SURGE_HIGH_RATIO ?? 1
    ),

    criticalRatio: Number(
      process.env.SURGE_CRITICAL_RATIO ?? 2
    ),

    urgentAfterSeconds: Number(
      process.env.SURGE_URGENT_AFTER_SECONDS ?? 30
    )

  },

  // AI provider
  llmProvider: (

    process.env.LLM_PROVIDER ?? 'openai'

  ).trim().toLowerCase(),

  // OpenAI
  openaiKey:
    process.env.OPENAI_API_KEY?.trim() ?? '',

  model:
    process.env.OPENAI_MODEL ?? 'gpt-4o-mini',

  // Groq
  groqKey:
    process.env.GROQ_API_KEY?.trim() ?? '',

  groqModel:
    process.env.GROQ_MODEL ?? 'openai/gpt-oss-20b'

};


// =====================================================
// AI PROVIDER CONNECTION
// =====================================================

export type LlmConnection = {

  provider: 'openai' | 'groq';

  endpoint: string;

  apiKey: string;

  model: string;

};

export function getLlmConfig(): LlmConnection | null {

  if (

    config.llmProvider === 'groq' &&

    config.groqKey

  ) {

    return {

      provider: 'groq',

      endpoint:
        'https://api.groq.com/openai/v1/chat/completions',

      apiKey: config.groqKey,

      model: config.groqModel

    };

  }

  if (

    config.llmProvider === 'openai' &&

    config.openaiKey

  ) {

    return {

      provider: 'openai',

      endpoint:
        'https://api.openai.com/v1/chat/completions',

      apiKey: config.openaiKey,

      model: config.model

    };

  }

  return null;

}


// =====================================================
// VALIDATE APPLICATION CONFIGURATION
// =====================================================

export function validateConfig() {

  if (config.jwtSecret.length < 32) {

    throw new Error(
      'JWT_SECRET must contain at least 32 characters'
    );

  }

  if (!config.webhookSecret) {

    throw new Error(
      'PAYMENT_WEBHOOK_SECRET is required'
    );

  }

  if (

    !Number.isFinite(config.radiusKm) ||

    config.radiusKm <= 0 ||

    config.radiusKm > 100

  ) {

    throw new Error('Invalid DISPATCH_RADIUS_KM');

  }


  // Validate AI provider.

  if (

    !['openai', 'groq', 'none'].includes(
      config.llmProvider
    )

  ) {

    throw new Error(
      'LLM_PROVIDER must be openai, groq or none'
    );

  }


  // Validate batching configuration.

  const batch = config.batching;

  if (

    !Number.isFinite(batch.maxPickupDistanceKm) ||

    batch.maxPickupDistanceKm <= 0 ||

    !Number.isFinite(batch.maxDetourRatio) ||

    batch.maxDetourRatio < 0 ||

    batch.maxDetourRatio > 1 ||

    !Number.isFinite(batch.maxExtraEtaMinutes) ||

    batch.maxExtraEtaMinutes < 0

  ) {

    throw new Error(
      'Invalid batching configuration'
    );

  }


  // Validate surge configuration.

  const surge = config.surge;

  if (

    !Number.isFinite(surge.baseRadiusKm) ||

    surge.baseRadiusKm <= 0 ||

    !Number.isFinite(surge.highRatio) ||

    surge.highRatio <= 0 ||

    !Number.isFinite(surge.criticalRatio) ||

    surge.criticalRatio <= surge.highRatio ||

    !Number.isFinite(surge.urgentAfterSeconds) ||

    surge.urgentAfterSeconds <= 0

  ) {

    throw new Error(
      'Invalid surge configuration'
    );

  }

}