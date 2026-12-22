import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  planBatch,
  planRemainingRoute,
  defaultBatchOptions
} from '../src/modules/batching.ts';

import type {
  BatchOrder
} from '../src/modules/batching.ts';

const rider = {
  lat: 12.9716,
  lng: 77.5946
};

const firstOrder: BatchOrder = {
  id: 'order-1',
  status: 'READY',
  pickup: rider,
  delivery: {
    lat: 12.9916,
    lng: 77.5946
  }
};

const secondOrder: BatchOrder = {
  id: 'order-2',
  status: 'READY',
  pickup: {
    lat: 12.9719,
    lng: 77.5946
  },
  delivery: {
    lat: 12.9926,
    lng: 77.5946
  }
};


// =====================================================
// 1. Compatible routes can be batched
// =====================================================

test('Compatible orders produce a combined route', () => {

  const plan = planBatch(
    rider,
    firstOrder,
    secondOrder
  );

  assert.ok(plan);

  assert.equal(plan.orderIds.length, 2);

  assert.equal(plan.stops.length, 4);

  assert.ok(plan.savedDistanceKm > 0);

  assert.ok(
    plan.totalDistanceKm <
    plan.separateDistanceKm
  );

});


// =====================================================
// 2. Pickup must happen before delivery
// =====================================================

test('Both pickups occur before either delivery', () => {

  const plan = planBatch(
    rider,
    firstOrder,
    secondOrder
  );

  assert.ok(plan);

  assert.equal(plan.stops[0].kind, 'PICKUP');

  assert.equal(plan.stops[1].kind, 'PICKUP');

  assert.equal(plan.stops[2].kind, 'DELIVERY');

  assert.equal(plan.stops[3].kind, 'DELIVERY');

});


// =====================================================
// 3. Reject distant pickup locations
// =====================================================

test('Distant pickup locations cannot be batched', () => {

  const distantOrder: BatchOrder = {
    ...secondOrder,
    pickup: {
      lat: 13.0016,
      lng: 77.5946
    }
  };

  const plan = planBatch(
    rider,
    firstOrder,
    distantOrder
  );

  assert.equal(plan, null);

});


// =====================================================
// 4. Reject opposite delivery directions
// =====================================================

test('Opposite delivery directions are incompatible', () => {

  const oppositeOrder: BatchOrder = {
    ...secondOrder,
    pickup: rider,
    delivery: {
      lat: 12.9516,
      lng: 77.5946
    }
  };

  const plan = planBatch(
    rider,
    firstOrder,
    oppositeOrder
  );

  assert.equal(plan, null);

});


// =====================================================
// 5. Already picked-up orders remain eligible
// =====================================================

test('Picked-up order does not require another pickup', () => {

  const existingOrder: BatchOrder = {
    ...firstOrder,
    status: 'PICKED_UP'
  };

  const plan = planBatch(
    rider,
    existingOrder,
    secondOrder
  );

  assert.ok(plan);

  assert.equal(plan.stops.length, 3);

  const pickups = plan.stops.filter(
    stop => stop.kind === 'PICKUP'
  );

  assert.equal(pickups.length, 1);

  assert.equal(
    pickups[0].orderId,
    secondOrder.id
  );

});


// =====================================================
// 6. Prevent duplicate-order batching
// =====================================================

test('An order cannot be batched with itself', () => {

  assert.equal(

    planBatch(
      rider,
      firstOrder,
      firstOrder
    ),

    null

  );

});


// =====================================================
// 7. Protect customer delivery ETA
// =====================================================

test('Additional ETA remains within configured limits', () => {

  const plan = planBatch(
    rider,
    firstOrder,
    secondOrder
  );

  assert.ok(plan);

  for (
    const delay of
    Object.values(plan.additionalEtaMinutes)
  ) {

    assert.ok(
      delay <=
      defaultBatchOptions.maxExtraEtaMinutes
    );

  }

});


// =====================================================
// 8. Reject invalid configuration
// =====================================================

test('Invalid batching configuration is rejected', () => {

  assert.throws(() => {

    planBatch(
      rider,
      firstOrder,
      secondOrder,
      {
        ...defaultBatchOptions,
        averageSpeedKmph: 0
      }
    );

  }, /Invalid batching options/);

});

test('Route planning supports one active order', () => {

  const route = planRemainingRoute(
    rider,
    [firstOrder]
  );

  assert.ok(route);

  assert.equal(route.stops.length, 2);

  assert.equal(route.stops[0].kind, 'PICKUP');

  assert.equal(route.stops[1].kind, 'DELIVERY');

});


test('Two picked-up orders require delivery stops only', () => {

  const route = planRemainingRoute(

    rider,

    [
      {
        ...firstOrder,
        status: 'PICKED_UP'
      },
      {
        ...secondOrder,
        status: 'PICKED_UP'
      }
    ]

  );

  assert.ok(route);

  assert.equal(route.stops.length, 2);

  assert.ok(
    route.stops.every(
      stop => stop.kind === 'DELIVERY'
    )
  );

});


test('Remaining route is recalculated as rider moves', () => {

  const order: BatchOrder = {
    ...firstOrder,
    status: 'PICKED_UP'
  };

  const original = planRemainingRoute(
    rider,
    [order]
  );

  const closer = planRemainingRoute(

    {
      lat: 12.9866,
      lng: 77.5946
    },

    [order]

  );

  assert.ok(original);
  assert.ok(closer);

  assert.ok(

    closer.totalDistanceKm <
    original.totalDistanceKm

  );

});