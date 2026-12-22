import { haversine } from '../domain.ts';
import type { Point } from '../domain.ts';

export type BatchOrder = {
  id: string;
  status: 'READY' | 'PICKED_UP';
  pickup: Point;
  delivery: Point;
};

export type BatchOptions = {
  maxPickupDistanceKm: number;
  maxDetourRatio: number;
  maxExtraEtaMinutes: number;
  averageSpeedKmph: number;
  roadMultiplier: number;
};

export type RouteStop = {
  orderId: string;
  kind: 'PICKUP' | 'DELIVERY';
  point: Point;
  distanceFromStartKm: number;
  etaMinutes: number;
};

export type BatchPlan = {
  orderIds: string[];
  stops: RouteStop[];
  totalDistanceKm: number;
  separateDistanceKm: number;
  savedDistanceKm: number;
  additionalEtaMinutes: Record<string, number>;
};

export const defaultBatchOptions: BatchOptions = {
  maxPickupDistanceKm: 0.5,
  maxDetourRatio: 0.2,
  maxExtraEtaMinutes: 3,
  averageSpeedKmph: 20,
  roadMultiplier: 1.25
};

type Stop = {
  orderId: string;
  kind: 'PICKUP' | 'DELIVERY';
  point: Point;
};

const EPSILON = 0.000001;


// =====================================================
// 1. DISTANCE CALCULATIONS
// =====================================================

function directDistance(
  rider: Point,
  order: BatchOrder
): number {

  if (order.status === 'PICKED_UP') {
    return haversine(rider, order.delivery);
  }

  return (
    haversine(rider, order.pickup) +
    haversine(order.pickup, order.delivery)
  );
}

function travelMinutes(
  distanceKm: number,
  options: BatchOptions
): number {

  return (
    distanceKm *
    options.roadMultiplier /
    options.averageSpeedKmph
  ) * 60;

}


// =====================================================
// 2. GENERATE VALID ROUTE SEQUENCES
// =====================================================

function pickupStop(order: BatchOrder): Stop {

  return {
    orderId: order.id,
    kind: 'PICKUP',
    point: order.pickup
  };

}

function deliveryStop(order: BatchOrder): Stop {

  return {
    orderId: order.id,
    kind: 'DELIVERY',
    point: order.delivery
  };

}

function generateRoutes(
  existing: BatchOrder,
  incoming: BatchOrder
): Stop[][] {

  // The rider must carry both orders before
  // completing the first delivery.

  const pickupSequences: Stop[][] =
    existing.status === 'PICKED_UP'

      ? [
          [pickupStop(incoming)]
        ]

      : [
          [
            pickupStop(existing),
            pickupStop(incoming)
          ],
          [
            pickupStop(incoming),
            pickupStop(existing)
          ]
        ];

  const deliverySequences: Stop[][] = [
    [
      deliveryStop(existing),
      deliveryStop(incoming)
    ],
    [
      deliveryStop(incoming),
      deliveryStop(existing)
    ]
  ];

  const routes: Stop[][] = [];

  for (const pickups of pickupSequences) {

    for (const deliveries of deliverySequences) {

      routes.push([
        ...pickups,
        ...deliveries
      ]);

    }

  }

  return routes;

}


// =====================================================
// 3. EVALUATE A ROUTE
// =====================================================

function evaluateRoute(
  rider: Point,
  route: Stop[],
  orders: BatchOrder[],
  options: BatchOptions
): BatchPlan | null {

  let current = rider;

  let distance = 0;

  const stops: RouteStop[] = [];

  const additionalEtaMinutes:
    Record<string, number> = {};

  for (const stop of route) {

    distance += haversine(
      current,
      stop.point
    );

    current = stop.point;

    stops.push({

      ...stop,

      distanceFromStartKm: distance,

      etaMinutes: travelMinutes(
        distance,
        options
      )

    });

    if (stop.kind !== 'DELIVERY') {
      continue;
    }

    const order = orders.find(
      item => item.id === stop.orderId
    );

    if (!order) {
      return null;
    }

    const baseline =
      directDistance(rider, order);

    const extraDistance = Math.max(
      0,
      distance - baseline
    );

    const extraMinutes =
      travelMinutes(extraDistance, options);

    // Reject excessive detours.
    if (
      extraDistance >
      baseline * options.maxDetourRatio +
      EPSILON
    ) {
      return null;
    }

    // Protect both customers' delivery ETA.
    if (
      extraMinutes >
      options.maxExtraEtaMinutes + EPSILON
    ) {
      return null;
    }

    additionalEtaMinutes[order.id] =
      extraMinutes;

  }

  const separateDistance = orders.reduce(

    (sum, order) =>
      sum + directDistance(rider, order),

    0

  );

  // A combined route should not travel farther
  // than serving both orders independently.

  if (
    distance >
    separateDistance + EPSILON
  ) {
    return null;
  }

  return {

    orderIds: orders.map(order => order.id),

    stops,

    totalDistanceKm: distance,

    separateDistanceKm: separateDistance,

    savedDistanceKm: Math.max(
      0,
      separateDistance - distance
    ),

    additionalEtaMinutes

  };

}


// =====================================================
// 4. SELECT THE BEST COMPATIBLE BATCH
// =====================================================

export function planBatch(
  rider: Point,
  existing: BatchOrder,
  incoming: BatchOrder,
  options: BatchOptions = defaultBatchOptions
): BatchPlan | null {

  if (
    ![
      options.maxPickupDistanceKm,
      options.maxDetourRatio,
      options.maxExtraEtaMinutes,
      options.averageSpeedKmph,
      options.roadMultiplier
    ].every(Number.isFinite) ||

    options.maxPickupDistanceKm < 0 ||

    options.maxDetourRatio < 0 ||

    options.maxExtraEtaMinutes < 0 ||

    options.averageSpeedKmph <= 0 ||

    options.roadMultiplier <= 0
  ) {
    throw new Error('Invalid batching options');
  }

  if (
    existing.id === incoming.id ||
    incoming.status !== 'READY'
  ) {
    return null;
  }

  // If neither order has been picked up,
  // their pickup locations must be close.

  if (existing.status === 'READY') {

    const pickupDistance = haversine(
      existing.pickup,
      incoming.pickup
    );

    if (
      pickupDistance >
      options.maxPickupDistanceKm
    ) {
      return null;
    }

  }

  const routes = generateRoutes(
    existing,
    incoming
  );

  let best: BatchPlan | null = null;

  for (const route of routes) {

    const plan = evaluateRoute(

      rider,

      route,

      [existing, incoming],

      options

    );

    if (!plan) {
      continue;
    }

    if (
      !best ||
      plan.totalDistanceKm <
      best.totalDistanceKm
    ) {

      best = plan;

    }

  }

  return best;

}

export type RemainingRoute = {
  stops: RouteStop[];
  totalDistanceKm: number;
};


// =====================================================
// CALCULATE THE BEST REMAINING DELIVERY ROUTE
// =====================================================

export function planRemainingRoute(

  rider: Point,

  orders: BatchOrder[],

  options: BatchOptions = defaultBatchOptions

): RemainingRoute | null {

  if (
    orders.length === 0 ||
    orders.length > 2
  ) {
    return null;
  }

  // Reject duplicate orders.
  if (
    new Set(
      orders.map(order => order.id)
    ).size !== orders.length
  ) {
    return null;
  }

  const sortedOrders = [...orders].sort(

    (a, b) => a.id.localeCompare(b.id)

  );

  // Preserve a compatible combined route
  // whenever possible.

  if (sortedOrders.length === 2) {

    const incoming = sortedOrders.find(
      order => order.status === 'READY'
    );

    if (incoming) {

      const existing = sortedOrders.find(
        order => order.id !== incoming.id
      )!;

      const batch = planBatch(
        rider,
        existing,
        incoming,
        options
      );

      if (batch) {

        return {

          stops: batch.stops,

          totalDistanceKm:
            batch.totalDistanceKm

        };

      }

    }

  }

  // Recalculate a legal route if the original
  // batching constraints are no longer satisfied.

  const remaining: Stop[] = [];

  for (const order of sortedOrders) {

    if (order.status === 'READY') {

      remaining.push(
        pickupStop(order)
      );

    }

    remaining.push(
      deliveryStop(order)
    );

  }

  let best: RemainingRoute | null = null;

  function explore(
    pending: Stop[],
    route: Stop[]
  ) {

    if (pending.length === 0) {

      let current = rider;

      let distance = 0;

      const stops: RouteStop[] = [];

      for (const stop of route) {

        distance += haversine(
          current,
          stop.point
        );

        current = stop.point;

        stops.push({

          ...stop,

          distanceFromStartKm: distance,

          etaMinutes: travelMinutes(
            distance,
            options
          )

        });

      }

      if (
        !best ||
        distance < best.totalDistanceKm
      ) {

        best = {

          stops,

          totalDistanceKm: distance

        };

      }

      return;

    }

    for (let i = 0; i < pending.length; i++) {

      const stop = pending[i];

      // A delivery is illegal while its
      // pickup remains unfinished.

      if (

        stop.kind === 'DELIVERY' &&

        pending.some(item =>
          item.orderId === stop.orderId &&
          item.kind === 'PICKUP'
        )

      ) {

        continue;

      }

      explore(

        pending.filter(
          (_, index) => index !== i
        ),

        [...route, stop]

      );

    }

  }

  explore(remaining, []);

  return best;

}