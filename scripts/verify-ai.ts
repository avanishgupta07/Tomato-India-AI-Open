import {
  createHmac,
  randomUUID
} from 'node:crypto';


// =====================================================
// 1. CONFIGURATION
// =====================================================

const base = (

  process.env.BASE_URL ??
  'http://localhost:3000'

).replace(/\/+$/, '');


const secret =

  process.env.PAYMENT_WEBHOOK_SECRET ??
  'whsec_aiopen_r2_test';


const requireLLM =

  process.env.REQUIRE_LLM === 'true';


// =====================================================
// 2. HTTP REQUEST HELPER
// =====================================================

async function request(

  path: string,

  body: unknown,

  token?: string,

  extra: Record<string, string> = {}

) {

  const response = await fetch(

    base + path,

    {

      method: 'POST',

      headers: {

        'Content-Type': 'application/json',

        ...(token
          ? {
              Authorization: 'Bearer ' + token
            }
          : {}),

        ...extra

      },

      body:

        typeof body === 'string'

          ? body

          : JSON.stringify(body),

      signal: AbortSignal.timeout(20000)

    }

  );

  const data = await response.json() as any;

  return {

    status: response.status,

    ok: response.ok,

    data

  };

}


async function api(

  path: string,

  body: unknown,

  token?: string,

  extra: Record<string, string> = {}

) {

  const result = await request(
    path,
    body,
    token,
    extra
  );

  if (!result.ok) {

    throw new Error(

      path + ' HTTP ' +

      result.status + ' ' +

      JSON.stringify(result.data)

    );

  }

  return result.data;

}


// =====================================================
// 3. CREATE EVALUATION ACTORS
// =====================================================

const actors = await api(

  '/api/eval/actors',

  {

    riders: 0,

    restaurants: 1,

    customers: 2,

    near: {

      lat: 12.9716,

      lng: 77.5946

    },

    rider_capacity: 2

  }

);


const customer = actors.customers[0];

const otherCustomer = actors.customers[1];

const restaurant = actors.restaurants[0];


// =====================================================
// 4. CREATE TEST ORDER
// =====================================================

const order = await api(

  '/api/orders',

  {

    restaurant_id: restaurant.id,

    delivery: {

      lat: 12.98,

      lng: 77.61

    },

    total: 350

  },

  customer.token,

  {

    'Idempotency-Key': randomUUID()

  }

);


const observations: unknown[] = [];


// =====================================================
// 5. VERIFY GROUNDED AI RESPONSE
// =====================================================

async function ask(

  question: string,

  expectedStatus: string,

  expectedReason: string

) {

  const result = await api(

    '/api/support/ask',

    {

      order_id: order.id,

      question

    },

    customer.token

  );


  // Validate actual response against database lifecycle.
  if (

    result.order_id !== order.id ||

    result.status !== expectedStatus ||

    result.delay_reason !== expectedReason ||

    result.eta_minutes !== null ||

    typeof result.answer !== 'string' ||

    !result.answer.includes(expectedStatus) ||

    !Array.isArray(result.tools_used) ||

    !result.tools_used.includes(
      'get_order_status'
    ) ||

    !result.tools_used.includes(
      'classify_delay_reason'
    )

  ) {

    throw new Error(

      'Unexpected AI response: ' +

      JSON.stringify(result)

    );

  }


  observations.push({

    expected_status: expectedStatus,

    actual_status: result.status,

    delay_reason: result.delay_reason,

    mode: result.mode,

    tools_used: result.tools_used,

    answer: result.answer

  });


  // Strict mode requires successful model-selected tools.
  if (

    requireLLM &&

    result.mode !== 'llm_tool_calling'

  ) {

    throw new Error(

      'Live LLM tool calling was required ' +

      'but deterministic fallback was used'

    );

  }

}


// =====================================================
// 6. EXECUTE AI VERIFICATION SCENARIOS
// =====================================================

try {

  console.log(
    'Testing unpaid order support...'
  );

  await ask(

    'Where is my order and why is it late?',

    'PLACED',

    'PAYMENT_PENDING'

  );


// =====================================================
// 7. SIMULATE SUCCESSFUL PAYMENT
// =====================================================

  const raw = JSON.stringify({

    id: randomUUID(),

    type: 'payment.succeeded',

    data: {

      order_id: order.id,

      amount: 350

    }

  });


  const timestamp = Math.floor(
    Date.now() / 1000
  );


  const signature = createHmac(

    'sha256',

    secret

  )

    .update(timestamp + '.' + raw)

    .digest('hex');


  await api(

    '/api/payments/webhook',

    raw,

    undefined,

    {

      'X-Signature':

        't=' + timestamp +

        ',v1=' + signature

    }

  );


  console.log(
    'Testing paid order support...'
  );


  await ask(

    'Where is my order?',

    'PLACED',

    'RESTAURANT_ACCEPTANCE_PENDING'

  );


// =====================================================
// 8. RESTAURANT ACCEPTS ORDER
// =====================================================

  await api(

    '/api/orders/' +
      order.id +
      '/status',

    {
      status: 'ACCEPTED'
    },

    restaurant.token

  );


  console.log(
    'Testing preparing order support...'
  );


  await ask(

    'Why is my order late?',

    'ACCEPTED',

    'PREPARING'

  );


// =====================================================
// 9. VERIFY CUSTOMER DATA ISOLATION
// =====================================================

  const unauthorized = await request(

    '/api/support/ask',

    {

      order_id: order.id,

      question: 'Tell me where this order is'

    },

    otherCustomer.token

  );


  if (unauthorized.status !== 403) {

    throw new Error(

      'Unauthorized customer access ' +

      'was not rejected'

    );

  }


  observations.push({

    test: 'Cross-customer order access',

    passed: true,

    status: unauthorized.status

  });


// =====================================================
// 10. FINAL VERIFICATION REPORT
// =====================================================

  console.log(

    JSON.stringify(

      {

        passed: true,

        require_llm: requireLLM,

        observations

      },

      null,

      2

    )

  );

} catch (error) {

  console.error(

    JSON.stringify(

      {

        passed: false,

        message: (error as Error).message,

        observations

      },

      null,

      2

    )

  );

  process.exitCode = 1;

} finally {


// =====================================================
// 11. CLEAN UP SIMULATED ORDER
// =====================================================

  try {

    await api(

      '/api/orders/' +
        order.id +
        '/status',

      {
        status: 'CANCELLED'
      },

      restaurant.token

    );

    console.log(
      'Test order cancelled'
    );

  } catch (error) {

    console.error(

      'Test order cleanup failed:',

      error

    );

    process.exitCode = 1;

  }

}