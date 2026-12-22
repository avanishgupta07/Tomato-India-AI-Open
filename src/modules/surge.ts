export type SurgeLevel =
  'NORMAL' |
  'HIGH' |
  'CRITICAL';

export type SurgeInput = {

  waitingOrders: number;

  availableRiderSlots: number;

  waitedSeconds: number;

};

export type SurgeOptions = {

  baseRadiusKm: number;

  maxRadiusKm: number;

  highRatio: number;

  criticalRatio: number;

  urgentAfterSeconds: number;

  baseRetrySeconds: number;

};

export type SurgeDecision = {

  level: SurgeLevel;

  demandSupplyRatio: number | null;

  waitingOrders: number;

  availableRiderSlots: number;

  preferredRadiusKm: number;

  retryDelaySeconds: number;

  reason: string;

};

export const defaultSurgeOptions: SurgeOptions = {

  baseRadiusKm: 3,

  maxRadiusKm: 10,

  highRatio: 1,

  criticalRatio: 2,

  urgentAfterSeconds: 30,

  baseRetrySeconds: 3

};


// =====================================================
// CALCULATE DEMAND-AWARE DISPATCH STRATEGY
// =====================================================

export function evaluateSurge(

  input: SurgeInput,

  options: SurgeOptions = defaultSurgeOptions

): SurgeDecision {

  const {

    waitingOrders,

    availableRiderSlots,

    waitedSeconds

  } = input;

  if (

    !Number.isInteger(waitingOrders) ||

    !Number.isInteger(availableRiderSlots) ||

    waitingOrders < 0 ||

    availableRiderSlots < 0 ||

    !Number.isFinite(waitedSeconds) ||

    waitedSeconds < 0

  ) {

    throw new Error('Invalid surge input');

  }

  if (

    !Object.values(options).every(Number.isFinite) ||

    options.baseRadiusKm <= 0 ||

    options.maxRadiusKm <= 0 ||

    options.highRatio <= 0 ||

    options.criticalRatio <= options.highRatio ||

    options.urgentAfterSeconds <= 0 ||

    options.baseRetrySeconds < 1

  ) {

    throw new Error('Invalid surge options');

  }


  // Avoid division by zero.

  const ratio =

    availableRiderSlots === 0

      ? null

      : waitingOrders / availableRiderSlots;


  let level: SurgeLevel = 'NORMAL';

  let reason = 'NORMAL_DEMAND';

  let preferredRadiusKm = Math.min(

    options.baseRadiusKm,

    options.maxRadiusKm

  );

  let retryDelaySeconds =
    options.baseRetrySeconds;


  // ===================================================
  // CRITICAL DEMAND
  // ===================================================

  if (

    waitingOrders > 0 &&

    (

      availableRiderSlots === 0 ||

      (ratio !== null &&
       ratio >= options.criticalRatio) ||

      waitedSeconds >= options.urgentAfterSeconds

    )

  ) {

    level = 'CRITICAL';

    preferredRadiusKm =
      options.maxRadiusKm;

    if (availableRiderSlots === 0) {

      reason = 'NO_AVAILABLE_RIDER_SLOTS';

      retryDelaySeconds = Math.min(

        10,

        options.baseRetrySeconds * 1.5

      );

    } else {

      reason =

        waitedSeconds >= options.urgentAfterSeconds

          ? 'ORDER_WAITING_TOO_LONG'

          : 'CRITICAL_DEMAND';

      retryDelaySeconds = Math.max(

        1,

        options.baseRetrySeconds / 2

      );

    }

  }


  // ===================================================
  // HIGH DEMAND
  // ===================================================

  else if (

    ratio !== null &&

    ratio >= options.highRatio

  ) {

    level = 'HIGH';

    reason = 'HIGH_DEMAND';

    preferredRadiusKm = Math.min(

      options.baseRadiusKm * 1.5,

      options.maxRadiusKm

    );

    retryDelaySeconds = Math.max(

      1,

      options.baseRetrySeconds / 2

    );

  }


  // ===================================================
  // RETURN DISPATCH DECISION
  // ===================================================

  return {

    level,

    demandSupplyRatio: ratio,

    waitingOrders,

    availableRiderSlots,

    preferredRadiusKm,

    retryDelaySeconds,

    reason

  };

}