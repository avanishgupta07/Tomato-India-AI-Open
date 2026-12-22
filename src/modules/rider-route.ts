import { pool } from '../infra/db.ts';

import { config } from '../config.ts';

import type { Point } from '../domain.ts';

import {
  planRemainingRoute,
  defaultBatchOptions
} from './batching.ts';

import type {
  BatchOrder,
  RemainingRoute
} from './batching.ts';


// =====================================================
// LOAD ACTIVE RIDER ASSIGNMENTS
// =====================================================

export async function getActiveRiderRoute(

  riderId: string,

  riderLocation: Point

): Promise<{

  activeOrderCount: number;

  route: RemainingRoute | null;

}> {

  const { rows } = await pool.query(

    `SELECT o.id,
            o.status,
            o.pickup_lat,
            o.pickup_lng,
            o.delivery_lat,
            o.delivery_lng

     FROM assignments a

     JOIN orders o
       ON o.id = a.order_id

     WHERE a.rider_id = $1

       AND a.released_at IS NULL

       AND o.status IN ('READY', 'PICKED_UP')

     ORDER BY o.id`,

    [riderId]

  );

  const orders: BatchOrder[] =
    rows.map(row => ({

      id: row.id,

      status: row.status,

      pickup: {

        lat: Number(row.pickup_lat),

        lng: Number(row.pickup_lng)

      },

      delivery: {

        lat: Number(row.delivery_lat),

        lng: Number(row.delivery_lng)

      }

    }));

  const route = planRemainingRoute(

    riderLocation,

    orders,

    {

      ...defaultBatchOptions,

      maxPickupDistanceKm:
        config.batching.maxPickupDistanceKm,

      maxDetourRatio:
        config.batching.maxDetourRatio,

      maxExtraEtaMinutes:
        config.batching.maxExtraEtaMinutes

    }

  );

  return {

    activeOrderCount: orders.length,

    route

  };

}