import { pool } from '../infra/db.ts';

import { nearby } from '../infra/redis.ts';

import { config } from '../config.ts';

import type { Point } from '../domain.ts';

import { evaluateSurge } from './surge.ts';

import type { SurgeDecision } from './surge.ts';

type DemandRow = {

  waiting_orders: number;

  available_slots: number;

};


// =====================================================
// READ REAL LOCAL DEMAND AND AVAILABLE CAPACITY
// =====================================================

export async function getSurgeDispatchPlan(

  pickup: Point,

  readyAt: Date | null

): Promise<{

  ranked: string[];

  decision: SurgeDecision;

}> {

  const baseRadius = Math.min(

    config.surge.baseRadiusKm,

    config.radiusKm

  );

  // Redis returns only recently active riders.
  const localRiders = await nearby(

    pickup,

    baseRadius

  );


  // ===================================================
  // COUNT WAITING ORDERS AND AVAILABLE RIDER SLOTS
  // ===================================================

  const { rows } = await pool.query<DemandRow>(

    `SELECT

      (

        SELECT COUNT(*)::integer

        FROM orders o

        WHERE o.status = 'READY'

          AND o.pickup_lat BETWEEN

            ($1::double precision -
              $3::double precision / 110.0)

          AND

            ($1::double precision +
              $3::double precision / 110.0)

          AND (

            POWER(
              SIN(
                RADIANS(
                  o.pickup_lat -
                  $1::double precision
                ) / 2.0
              ),
              2
            )

            +

            COS(
              RADIANS($1::double precision)
            )

            *

            COS(
              RADIANS(o.pickup_lat)
            )

            *

            POWER(
              SIN(
                RADIANS(
                  o.pickup_lng -
                  $2::double precision
                ) / 2.0
              ),
              2
            )

          ) <= POWER(

            SIN(
              $3::double precision /
              (2.0 * 6371.0)
            ),

            2

          )

          AND NOT EXISTS (

            SELECT 1

            FROM assignments a

            WHERE a.order_id = o.id

          )

          AND NOT EXISTS (

            SELECT 1

            FROM offers f

            WHERE f.order_id = o.id

              AND f.status = 'PENDING'

          )

      ) AS waiting_orders,

      (

        SELECT COALESCE(

          SUM(

            GREATEST(

              0,

              CASE

                WHEN $5::boolean

                THEN LEAST(r.capacity, 2)

                ELSE r.capacity

              END

              - r.active_count

              - r.reserved_count

            )

          ),

          0

        )::integer

        FROM riders r

        WHERE r.id = ANY($4::uuid[])

      ) AS available_slots`,

    [

      pickup.lat,

      pickup.lng,

      baseRadius,

      localRiders,

      config.batching.enabled

    ]

  );


  // ===================================================
  // MEASURE ORDER WAITING TIME
  // ===================================================

  const readyTime = readyAt

    ? new Date(readyAt).getTime()

    : Date.now();

  const waitedSeconds = Number.isFinite(readyTime)

    ? Math.max(
        0,
        (Date.now() - readyTime) / 1000
      )

    : 0;


  // ===================================================
  // APPLY SURGE POLICY TO REAL DATA
  // ===================================================

  const decision = evaluateSurge(

    {

      waitingOrders:
        Number(rows[0].waiting_orders),

      availableRiderSlots:
        Number(rows[0].available_slots),

      waitedSeconds

    },

    {

      baseRadiusKm: baseRadius,

      maxRadiusKm: config.radiusKm,

      highRatio: config.surge.highRatio,

      criticalRatio:
        config.surge.criticalRatio,

      urgentAfterSeconds:
        config.surge.urgentAfterSeconds,

      baseRetrySeconds: config.retrySeconds

    }

  );


  // Expand the initial search only when needed.

  const ranked =

    decision.preferredRadiusKm > baseRadius

      ? await nearby(

          pickup,

          decision.preferredRadiusKm

        )

      : localRiders;

  return {

    ranked,

    decision

  };

}