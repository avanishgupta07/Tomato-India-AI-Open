import { test } from 'node:test';

import assert from 'node:assert/strict';

import { createHmac } from 'node:crypto';

import {

  cents,

  eta,

  haversine,

  hashBody,

  legalTransition,

  point,

  verifySignature

} from '../src/domain.ts';

import {
  classify
} from '../src/modules/support-reason.ts';


// =====================================================
// TEST 1 — IDEMPOTENCY HASH
// =====================================================

test(
  'Idempotency hash ignores property order but detects payload changes',

  () => {

    assert.equal(

      hashBody({
        a: 1,
        b: {
          c: 2,
          d: 3
        }
      }),

      hashBody({
        b: {
          d: 3,
          c: 2
        },
        a: 1
      })

    );

    assert.notEqual(

      hashBody({ total: 350 }),

      hashBody({ total: 400 })

    );

    assert.notEqual(

      hashBody({ items: ['A', 'B'] }),

      hashBody({ items: ['B', 'A'] })

    );

  }

);


// =====================================================
// TEST 2 — PAYMENT AND STATE TRANSITIONS
// =====================================================

test(
  'State machine enforces payment, roles and assignment',

  () => {

    // Unpaid order cannot be accepted.
    assert.equal(

      legalTransition(
        'PLACED',
        'ACCEPTED',
        'restaurant',
        false,
        false
      ),

      false

    );


    // Paid order can be accepted.
    assert.equal(

      legalTransition(
        'PLACED',
        'ACCEPTED',
        'restaurant',
        true,
        false
      ),

      true

    );


    // Customer cannot accept restaurant orders.
    assert.equal(

      legalTransition(
        'PLACED',
        'ACCEPTED',
        'customer',
        true,
        false
      ),

      false

    );


    // Restaurant prepares the order.
    assert.equal(

      legalTransition(
        'ACCEPTED',
        'READY',
        'restaurant',
        true,
        false
      ),

      true

    );


    // Direct delivery is illegal.
    assert.equal(

      legalTransition(
        'PLACED',
        'DELIVERED',
        'admin',
        true,
        true
      ),

      false

    );


    // Pickup requires an assignment.
    assert.equal(

      legalTransition(
        'READY',
        'PICKED_UP',
        'rider',
        true,
        false
      ),

      false

    );


    // Assigned rider can pick up food.
    assert.equal(

      legalTransition(
        'READY',
        'PICKED_UP',
        'rider',
        true,
        true
      ),

      true

    );


    // Assigned rider can complete delivery.
    assert.equal(

      legalTransition(
        'PICKED_UP',
        'DELIVERED',
        'rider',
        true,
        true
      ),

      true

    );

  }

);


// =====================================================
// TEST 3 — CANCELLATION RULES
// =====================================================

test(
  'Cancellation rules prevent invalid cancellations',

  () => {

    assert.equal(

      legalTransition(
        'PLACED',
        'CANCELLED',
        'customer',
        false,
        false
      ),

      true

    );


    assert.equal(

      legalTransition(
        'READY',
        'CANCELLED',
        'customer',
        true,
        false
      ),

      false

    );


    assert.equal(

      legalTransition(
        'PICKED_UP',
        'CANCELLED',
        'admin',
        true,
        true
      ),

      false

    );


    assert.equal(

      legalTransition(
        'DELIVERED',
        'CANCELLED',
        'admin',
        true,
        true
      ),

      false

    );

  }

);


// =====================================================
// TEST 4 — PAYMENT SIGNATURE INTEGRITY
// =====================================================

test(
  'Webhook signature binds exact raw request bytes',

  () => {

    const raw = Buffer.from('{"x":1}');

    const secret = 'test';

    const timestamp = 1000;


    const signature = createHmac(

      'sha256',

      secret

    )

      .update(timestamp + '.')

      .update(raw)

      .digest('hex');


    const header =

      't=' + timestamp +

      ',v1=' + signature;


    // Correct signature.
    assert.doesNotThrow(() =>

      verifySignature(
        raw,
        header,
        secret,
        timestamp
      )

    );


    // Modified whitespace invalidates signature.
    assert.throws(() =>

      verifySignature(

        Buffer.from('{"x": 1}'),

        header,

        secret,

        timestamp

      ),

      /signature/i

    );


    // Incorrect secret.
    assert.throws(() =>

      verifySignature(

        raw,

        header,

        'wrong-secret',

        timestamp

      ),

      /signature/i

    );


    // Missing signature.
    assert.throws(() =>

      verifySignature(

        raw,

        undefined,

        secret,

        timestamp

      )

    );

  }

);


// =====================================================
// TEST 5 — WEBHOOK TIMESTAMP VALIDATION
// =====================================================

test(
  'Webhook rejects stale and excessively future timestamps',

  () => {

    const raw = Buffer.from('{"amount":350}');

    const secret = 'test';

    const timestamp = 1000;


    const signature = createHmac(

      'sha256',

      secret

    )

      .update(timestamp + '.')

      .update(raw)

      .digest('hex');


    const header =

      't=' + timestamp +

      ',v1=' + signature;


    // Still inside the five-minute window.
    assert.doesNotThrow(() =>

      verifySignature(

        raw,

        header,

        secret,

        timestamp + 299

      )

    );


    // Stale signature.
    assert.throws(() =>

      verifySignature(

        raw,

        header,

        secret,

        timestamp + 301

      ),

      /stale/i

    );


    // Timestamp too far in the future.
    assert.throws(() =>

      verifySignature(

        raw,

        header,

        secret,

        timestamp - 301

      )

    );

  }

);


// =====================================================
// TEST 6 — MONEY VALIDATION
// =====================================================

test(
  'Money conversion rejects invalid amounts',

  () => {

    assert.equal(cents(350.12), 35012);

    assert.equal(cents(350), 35000);

    assert.equal(cents(0.01), 1);


    assert.throws(() => cents(1.001));

    assert.throws(() => cents(-1));

    assert.throws(() => cents(0));

    assert.throws(() => cents('350'));

    assert.throws(() => cents(Infinity));

    assert.throws(() => cents(NaN));

  }

);


// =====================================================
// TEST 7 — LOCATION VALIDATION
// =====================================================

test(
  'Coordinates must be finite and within Redis GEO bounds',

  () => {

    assert.deepEqual(

      point({
        lat: 12.9,
        lng: 77.5
      }),

      {
        lat: 12.9,
        lng: 77.5
      }

    );


    assert.throws(() =>

      point({
        lat: 90,
        lng: 0
      })

    );


    assert.throws(() =>

      point({
        lat: 12.9,
        lng: 181
      })

    );


    assert.throws(() =>

      point({
        lat: NaN,
        lng: 77.5
      })

    );


    assert.throws(() =>

      point({
        lat: '12.9',
        lng: 77.5
      })

    );

  }

);


// =====================================================
// TEST 8 — DISTANCE AND ETA
// =====================================================

test(
  'ETA decreases as the rider approaches the destination',

  () => {

    const start = {

      lat: 12.9,

      lng: 77.5

    };


    const destination = {

      lat: 12.9,

      lng: 77.6

    };


    const nearby = {

      lat: 12.9,

      lng: 77.59

    };


    assert.ok(
      haversine(start, destination) > 10
    );

    assert.equal(
      haversine(start, start),
      0
    );


    assert.ok(

      eta(
        'PICKED_UP',
        start,
        start,
        destination
      )!

      >

      eta(
        'PICKED_UP',
        nearby,
        start,
        destination
      )!

    );


    // No reliable location means no invented ETA.
    assert.equal(

      eta(
        'READY',
        null,
        start,
        destination
      ),

      null

    );


    assert.equal(

      eta(
        'DELIVERED',
        null,
        start,
        destination
      ),

      0

    );

  }

);


// =====================================================
// TEST FIXTURES FOR AI SUPPORT
// =====================================================

const now = 1700000000000;


const orderFacts = {

  status: 'READY' as const,

  payment_status: 'PAID',

  promised_at: new Date(now + 60000),

  accepted_at: new Date(now - 60000),

  rider_id: 'rider-1',

  dispatch_reason: null

};


const freshLocation = {

  rider_location: {

    lat: 12.97,

    lng: 77.59,

    timestamp: new Date(now).toISOString()

  }

};


// =====================================================
// TEST 9 — AI PAYMENT AND RESTAURANT CLASSIFICATION
// =====================================================

test(
  'AI classifier identifies payment and restaurant states',

  () => {

    assert.equal(

      classify(

        {

          ...orderFacts,

          status: 'PLACED',

          payment_status: 'PENDING'

        },

        freshLocation,

        now

      ).code,

      'PAYMENT_PENDING'

    );


    assert.equal(

      classify(

        {

          ...orderFacts,

          status: 'PLACED'

        },

        freshLocation,

        now

      ).code,

      'RESTAURANT_ACCEPTANCE_PENDING'

    );


    assert.equal(

      classify(

        {

          ...orderFacts,

          status: 'ACCEPTED'

        },

        freshLocation,

        now

      ).code,

      'PREPARING'

    );


    assert.equal(

      classify(

        {

          ...orderFacts,

          status: 'ACCEPTED',

          accepted_at:
            new Date(now - 21 * 60000)

        },

        freshLocation,

        now

      ).code,

      'RESTAURANT_DELAY'

    );

  }

);


// =====================================================
// TEST 10 — AI DISPATCH AND RIDER CLASSIFICATION
// =====================================================

test(
  'AI classifier distinguishes dispatch, pickup and offline riders',

  () => {

    assert.equal(

      classify(

        {

          ...orderFacts,

          rider_id: null,

          dispatch_reason: null

        },

        {
          rider_location: null
        },

        now

      ).code,

      'DISPATCH_PENDING'

    );


    assert.equal(

      classify(

        {

          ...orderFacts,

          rider_id: null,

          dispatch_reason: 'OFFER_TIMEOUT'

        },

        {
          rider_location: null
        },

        now

      ).code,

      'OFFER_TIMEOUT'

    );


    assert.equal(

      classify(

        orderFacts,

        {
          rider_location: null
        },

        now

      ).code,

      'RIDER_OFFLINE'

    );


    assert.equal(

      classify(

        orderFacts,

        freshLocation,

        now

      ).code,

      'AWAITING_PICKUP'

    );

  }

);


// =====================================================
// TEST 11 — DELIVERY DELAY AND TERMINAL STATES
// =====================================================

test(
  'AI classifier distinguishes in-transit and late deliveries',

  () => {

    const inTransit = classify(

      {

        ...orderFacts,

        status: 'PICKED_UP'

      },

      freshLocation,

      now

    );

    assert.equal(
      inTransit.code,
      'IN_TRANSIT'
    );

    assert.equal(
      inTransit.late,
      false
    );


    const delayed = classify(

      {

        ...orderFacts,

        status: 'PICKED_UP',

        promised_at: new Date(now - 1)

      },

      freshLocation,

      now

    );

    assert.equal(
      delayed.code,
      'DELIVERY_DELAY'
    );

    assert.equal(
      delayed.late,
      true
    );


    assert.equal(

      classify(

        {

          ...orderFacts,

          status: 'DELIVERED'

        },

        freshLocation,

        now

      ).code,

      'NONE'

    );


    assert.equal(

      classify(

        {

          ...orderFacts,

          status: 'CANCELLED'

        },

        {
          rider_location: null
        },

        now

      ).code,

      'NONE'

    );

  }

);