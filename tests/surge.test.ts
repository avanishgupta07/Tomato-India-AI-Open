import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateSurge,
  defaultSurgeOptions
} from '../src/modules/surge.ts';


test('Normal demand uses base search radius', () => {

  const result = evaluateSurge({

    waitingOrders: 5,

    availableRiderSlots: 20,

    waitedSeconds: 0

  });

  assert.equal(result.level, 'NORMAL');

  assert.equal(result.demandSupplyRatio, 0.25);

  assert.equal(result.preferredRadiusKm, 3);

});


test('High demand expands preferred search radius', () => {

  const result = evaluateSurge({

    waitingOrders: 15,

    availableRiderSlots: 10,

    waitedSeconds: 0

  });

  assert.equal(result.level, 'HIGH');

  assert.equal(result.preferredRadiusKm, 4.5);

});


test('Critical demand uses maximum radius', () => {

  const result = evaluateSurge({

    waitingOrders: 30,

    availableRiderSlots: 10,

    waitedSeconds: 0

  });

  assert.equal(result.level, 'CRITICAL');

  assert.equal(result.preferredRadiusKm, 10);

});


test('Zero available capacity is handled safely', () => {

  const result = evaluateSurge({

    waitingOrders: 10,

    availableRiderSlots: 0,

    waitedSeconds: 0

  });

  assert.equal(result.level, 'CRITICAL');

  assert.equal(result.demandSupplyRatio, null);

  assert.equal(

    result.reason,

    'NO_AVAILABLE_RIDER_SLOTS'

  );

});


test('Older waiting orders expand their search', () => {

  const result = evaluateSurge({

    waitingOrders: 1,

    availableRiderSlots: 20,

    waitedSeconds: 45

  });

  assert.equal(result.level, 'CRITICAL');

  assert.equal(

    result.reason,

    'ORDER_WAITING_TOO_LONG'

  );

});


test('Surge never exceeds configured maximum radius', () => {

  const result = evaluateSurge(

    {

      waitingOrders: 100,

      availableRiderSlots: 1,

      waitedSeconds: 0

    },

    {

      ...defaultSurgeOptions,

      maxRadiusKm: 5

    }

  );

  assert.equal(result.preferredRadiusKm, 5);

});


test('Invalid demand inputs are rejected', () => {

  assert.throws(() => evaluateSurge({

    waitingOrders: -1,

    availableRiderSlots: 5,

    waitedSeconds: 0

  }));

});