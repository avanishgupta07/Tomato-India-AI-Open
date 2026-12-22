import type { OrderRow } from './orders.ts';

import type {
  trackingSnapshot
} from './tracking.ts';

type Snapshot = Awaited<
  ReturnType<typeof trackingSnapshot>
>;

export function classify(

  order: Pick<
    OrderRow,
    | 'status'
    | 'payment_status'
    | 'promised_at'
    | 'accepted_at'
    | 'rider_id'
    | 'dispatch_reason'
  >,

  snapshot: Pick<
    Snapshot,
    'rider_location'
  >,

  now = Date.now()

) {

  const elapsed = (date: Date | null) =>

    date

      ? Math.max(
          0,
          Math.floor(
            (now - new Date(date).getTime()) / 60000
          )
        )

      : 0;


  // Terminal order states.
  if (
    order.status === 'DELIVERED' ||
    order.status === 'CANCELLED'
  ) {

    return {
      code: 'NONE',
      detail: 'The order is terminal.',
      late: false
    };

  }


  // Compare current time with promised delivery time.
  const late =
    now > new Date(order.promised_at).getTime();


  // Payment has not succeeded.
  if (order.payment_status !== 'PAID') {

    return {
      code: 'PAYMENT_PENDING',
      detail: 'Payment has not been confirmed.',
      late
    };

  }


  // Restaurant has not accepted the order.
  if (order.status === 'PLACED') {

    return {
      code: 'RESTAURANT_ACCEPTANCE_PENDING',
      detail:
        'The restaurant has not accepted the order yet.',
      late
    };

  }


  // Restaurant is preparing food.
  if (order.status === 'ACCEPTED') {

    return {

      code:
        elapsed(order.accepted_at) >= 20
          ? 'RESTAURANT_DELAY'
          : 'PREPARING',

      detail:
        'The restaurant has accepted the order ' +
        'but has not marked food ready.',

      late

    };

  }


  // No rider assignment has been confirmed.
  if (!order.rider_id) {

    if (order.dispatch_reason === 'OFFER_TIMEOUT') {

      return {
        code: 'OFFER_TIMEOUT',
        detail:
          'A rider offer timed out; dispatch is retrying.',
        late
      };

    }

    if (order.dispatch_reason === 'OFFER_PENDING') {

      return {
        code: 'OFFER_PENDING',
        detail:
          'A rider offer is awaiting acceptance.',
        late
      };

    }

    if (
      order.dispatch_reason === 'RIDER_UNAVAILABLE'
    ) {

      return {
        code: 'RIDER_UNAVAILABLE',
        detail:
          'Dispatch has not found an eligible rider.',
        late
      };

    }

    return {
      code: 'DISPATCH_PENDING',
      detail:
        'No rider assignment has been confirmed yet.',
      late
    };

  }


  // Rider location has become stale.
  if (!snapshot.rider_location) {

    return {
      code: 'RIDER_OFFLINE',
      detail: 'No fresh rider location is available.',
      late
    };

  }


  // Rider assigned but food not collected.
  if (order.status === 'READY') {

    return {
      code: 'AWAITING_PICKUP',
      detail:
        'The assigned rider has not picked up the food yet.',
      late
    };

  }


  // Rider has collected the order.
  return {

    code: late
      ? 'DELIVERY_DELAY'
      : 'IN_TRANSIT',

    detail: late

      ? 'The rider has picked up the order. ' +
        'The exact cause of the delay is not known.'

      : 'The rider has picked up the order.',

    late

  };

}