import { pool } from '../src/infra/db.ts';


// =====================================================
// 1. CONNECT TO POSTGRESQL
// =====================================================

const client = await pool.connect();

try {

  // All queries inspect one consistent snapshot.
  // The audit cannot modify database records.
  await client.query(

    `BEGIN ISOLATION LEVEL
     REPEATABLE READ READ ONLY`

  );


// =====================================================
// 2. VERIFY RIDER CAPACITY AND COUNTERS
// =====================================================

  const violations = (

    await client.query(

      `SELECT
         r.id,
         r.capacity,
         r.active_count,
         r.reserved_count

       FROM riders r

       WHERE

         r.active_count < 0

         OR r.reserved_count < 0

         OR r.active_count + r.reserved_count
            > r.capacity

         OR r.active_count <> (

           SELECT COUNT(*)

           FROM assignments a

           WHERE a.rider_id = r.id

           AND a.released_at IS NULL

         )

         OR r.reserved_count <> (

           SELECT COUNT(*)

           FROM offers o

           WHERE o.rider_id = r.id

           AND o.status = 'PENDING'

         )`

    )

  ).rows;


// =====================================================
// 3. VERIFY UNIQUE ORDER ASSIGNMENTS
// =====================================================

  const duplicates = (

    await client.query(

      `SELECT
         order_id,
         COUNT(*) AS assignment_count

       FROM assignments

       GROUP BY order_id

       HAVING COUNT(*) > 1`

    )

  ).rows;


// =====================================================
// 4. VERIFY UNIQUE PENDING OFFERS
// =====================================================

  const duplicatePendingOffers = (

    await client.query(

      `SELECT
         order_id,
         COUNT(*) AS pending_offer_count

       FROM offers

       WHERE status = 'PENDING'

       GROUP BY order_id

       HAVING COUNT(*) > 1`

    )

  ).rows;


// =====================================================
// 5. VERIFY ASSIGNMENT AND OFFER RELATIONSHIPS
// =====================================================

  const invalidAssignments = (

    await client.query(

      `SELECT
         a.order_id,
         a.rider_id,
         a.offer_id,
         f.status AS offer_status

       FROM assignments a

       LEFT JOIN offers f
         ON f.id = a.offer_id

       WHERE

         f.id IS NULL

         OR f.order_id IS DISTINCT FROM a.order_id

         OR f.rider_id IS DISTINCT FROM a.rider_id

         OR f.status IS DISTINCT FROM 'ACCEPTED'`

    )

  ).rows;


// =====================================================
// 6. VERIFY ASSIGNMENT RELEASE
// =====================================================

  const invalidReleases = (

    await client.query(

      `SELECT
         a.order_id,
         a.rider_id,
         a.released_at,
         o.status AS order_status

       FROM assignments a

       JOIN orders o
         ON o.id = a.order_id

       WHERE (

         a.released_at IS NULL

         AND o.status NOT IN (
           'READY',
           'PICKED_UP'
         )

       )

       OR (

         a.released_at IS NOT NULL

         AND o.status NOT IN (
           'DELIVERED',
           'CANCELLED'
         )

       )`

    )

  ).rows;


// =====================================================
// 7. VERIFY PAYMENT REQUIREMENT
// =====================================================

  const unpaidOrders = (

    await client.query(

      `SELECT
         id,
         status,
         payment_status

       FROM orders

       WHERE status IN (

         'ACCEPTED',

         'READY',

         'PICKED_UP',

         'DELIVERED'

       )

       AND payment_status IS DISTINCT FROM 'PAID'`

    )

  ).rows;


// =====================================================
// 8. VERIFY PENDING OFFER STATE
// =====================================================

  const invalidPendingOffers = (

    await client.query(

      `SELECT
         f.id AS offer_id,
         f.order_id,
         o.status AS order_status

       FROM offers f

       JOIN orders o
         ON o.id = f.order_id

       LEFT JOIN assignments a
         ON a.order_id = o.id

       WHERE f.status = 'PENDING'

       AND (

         o.status <> 'READY'

         OR a.order_id IS NOT NULL

       )`

    )

  ).rows;


// =====================================================
// 9. COLLECT DATABASE STATISTICS
// =====================================================

  const statistics = (

    await client.query(

      `SELECT

         (SELECT COUNT(*) FROM orders)
           AS total_orders,

         (SELECT COUNT(*) FROM orders
          WHERE status = 'DELIVERED')
           AS delivered_orders,

         (SELECT COUNT(*) FROM riders)
           AS total_riders,

         (SELECT COUNT(*) FROM assignments)
           AS total_assignments,

         (SELECT COUNT(*) FROM assignments
          WHERE released_at IS NULL)
           AS active_assignments,

         (SELECT COUNT(*) FROM offers
          WHERE status = 'PENDING')
           AS pending_offers`

    )

  ).rows[0];


// =====================================================
// 10. GENERATE AUDIT RESULT
// =====================================================

  const totalViolations =

    violations.length +

    duplicates.length +

    duplicatePendingOffers.length +

    invalidAssignments.length +

    invalidReleases.length +

    unpaidOrders.length +

    invalidPendingOffers.length;


  const report = {

    passed: totalViolations === 0,

    total_violations: totalViolations,

    statistics: {

      total_orders:
        Number(statistics.total_orders),

      delivered_orders:
        Number(statistics.delivered_orders),

      total_riders:
        Number(statistics.total_riders),

      total_assignments:
        Number(statistics.total_assignments),

      active_assignments:
        Number(statistics.active_assignments),

      pending_offers:
        Number(statistics.pending_offers)

    },

    capacity_or_counter_violations:
      violations,

    duplicate_assignments:
      duplicates,

    duplicate_pending_offers:
      duplicatePendingOffers,

    invalid_assignments:
      invalidAssignments,

    invalid_assignment_releases:
      invalidReleases,

    unpaid_order_violations:
      unpaidOrders,

    invalid_pending_offers:
      invalidPendingOffers

  };


  await client.query('COMMIT');


  console.log(

    JSON.stringify(
      report,
      null,
      2
    )

  );


  if (totalViolations > 0) {

    process.exitCode = 1;

  }

} catch (error) {

  await client.query('ROLLBACK')
    .catch(() => {});

  console.error(
    'Database audit failed:',
    error
  );

  process.exitCode = 1;

} finally {

  client.release();

  await pool.end();

}