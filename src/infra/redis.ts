import { Redis } from 'ioredis';
import { config } from '../config.ts';
import type { Point } from '../domain.ts';

// Main Redis connection
export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 2
});

redis.on('error', error => {
  console.error('Redis command error:', error.message);
});

// Redis storage keys
export const geoKey = 'tomato:riders:geo';
export const seenKey = 'tomato:riders:seen';

// Order tracking channel
export const channel = (id: string) =>
  'tomato:track:' + id;

// Dedicated connection for realtime subscriptions
export const makeSubscriber = () =>
  new Redis(config.redisUrl, {
    maxRetriesPerRequest: null
  });

// Store the latest rider location and timestamp
export async function ping(
  id: string,
  p: Point
): Promise<number> {

  const now = Date.now();

  const result = await redis
    .multi()
    .geoadd(geoKey, p.lng, p.lat, id)
    .zadd(seenKey, now, id)
    .exec();

  if (!result || result.some(([error]) => error)) {
    throw new Error('Location update failed');
  }

  return now;
}

// Check whether a rider is online
export async function online(
  id: string
): Promise<boolean> {

  const seen = await redis.zscore(seenKey, id);

  return (
    seen !== null &&
    Date.now() - Number(seen) <
      config.offlineSeconds * 1000
  );
}

// Retrieve a rider's latest valid location
export async function location(
  id: string
): Promise<(Point & { timestamp: string }) | null> {

  const result = await redis
    .multi()
    .geopos(geoKey, id)
    .zscore(seenKey, id)
    .exec();

  if (
    !result ||
    result.some(([error]) => error)
  ) {
    throw new Error('Cannot read location');
  }

  const position = (
    result[0][1] as [string, string][] | null
  )?.[0];

  const seen = result[1][1];

  // Missing or outdated location
  if (
    !position ||
    seen === null ||
    Date.now() - Number(seen) >=
      config.offlineSeconds * 1000
  ) {
    return null;
  }

  return {
    lng: Number(position[0]),
    lat: Number(position[1]),
    timestamp: new Date(Number(seen)).toISOString()
  };
}

// Find nearby online riders in distance order
// Find nearby online riders in distance order
export async function nearby(

  p: Point,

  radiusKm: number = config.radiusKm

): Promise<string[]> {

  if (

    !Number.isFinite(radiusKm) ||

    radiusKm <= 0

  ) {

    throw new Error('Invalid rider search radius');

  }

  // Never exceed the maximum configured radius.
  const radius = Math.min(

    radiusKm,

    config.radiusKm

  );

  const ids = await redis.call(

    'GEOSEARCH',

    geoKey,

    'FROMLONLAT',

    p.lng,

    p.lat,

    'BYRADIUS',

    radius,

    'km',

    'ASC'

  ) as string[];

  if (!ids.length) {

    return [];

  }

  const cutoff =

    Date.now() -

    config.offlineSeconds * 1000;

  const onlineRiders: string[] = [];

  // Bound the number of arguments in each
  // last-seen query.

  const batchSize = 500;

  for (

    let i = 0;

    i < ids.length;

    i += batchSize

  ) {

    const batch = ids.slice(

      i,

      i + batchSize

    );

    const seen = await redis.zmscore(

      seenKey,

      ...batch

    );

    for (

      let index = 0;

      index < batch.length;

      index++

    ) {

      if (

        seen[index] !== null &&

        Number(seen[index]) > cutoff

      ) {

        onlineRiders.push(batch[index]);

      }

    }

  }

  return onlineRiders;

}

// Remove outdated rider locations atomically
export async function pruneOffline(
  maxAgeSeconds = 300,
  limit = 500
): Promise<number> {

  const cutoff =
    Date.now() - maxAgeSeconds * 1000;

  const script = `
    local ids = redis.call(
      'ZRANGEBYSCORE',
      KEYS[2],
      '-inf',
      ARGV[1],
      'LIMIT',
      0,
      ARGV[2]
    )

    if #ids == 0 then
      return 0
    end

    redis.call('ZREM', KEYS[1], unpack(ids))
    redis.call('ZREM', KEYS[2], unpack(ids))

    return #ids
  `;

  return Number(
    await redis.eval(
      script,
      2,
      geoKey,
      seenKey,
      cutoff,
      limit
    )
  );
}