# Tomato Live — Order Dispatch & Live Tracking Backend

India AI Open Hackathon — Final Round / Stage 2 · Software Engineer (Backend)

**Live API:** [tomato-live-5ctd.onrender.com](https://tomato-live-5ctd.onrender.com) · **[Swagger UI](https://tomato-live-5ctd.onrender.com/docs)** · **[Health](https://tomato-live-5ctd.onrender.com/health)** · **[Repository](https://github.com/avanishgupta07/Tomato-India-AI-Open)**

> **Verification status (23 December 2026):** The core backend was deployed publicly and passed the 300-order / 100-rider simulator and live LLM verification. Route-aware batching and surge-aware dispatch were added on the feature branch and tested locally. Enable the feature flags and repeat the public verification after deploying that revision. Benchmarks below are measured development results, not official hackathon scores.

## 1. Project Overview

Tomato Live is an event-driven food delivery backend for the challenge of handling 50,000 orders per day in one city. Its design separates order processing from dispatch, keeps rider locations in Redis, and enforces assignment and capacity invariants in PostgreSQL.

- JWT authentication for customers, restaurants, riders and admins.
- Idempotent order creation, payment-gated lifecycle and signed mock payment webhooks.
- Queue-driven nearest-rider dispatch with 30-second offers, retries and offline detection.
- Atomic capacity reservation and safe concurrent offer acceptance.
- Live SSE tracking with location, status and dynamic ETA.
- Grounded AI support with real-data tool execution and delay classification.
- Bonus: route-aware batching of two compatible orders, surge-aware search and Redis-backed rate limiting.
- Automated unit and integration tests, a load simulator, integrity audit and verification scripts.

The backend exposes the evaluator's required API contract without requiring a frontend. Swagger UI is the interactive API documentation.

## 2. Technology Stack

| Technology | Purpose |
|---|---|
| Node.js | Backend runtime |
| TypeScript | Type-safe implementation |
| Fastify | REST API framework |
| PostgreSQL | Transactional business data |
| Redis GEO | Rider location storage and nearby search |
| Redis Pub/Sub | Realtime event notifications |
| BullMQ | Asynchronous dispatch processing |
| JWT | Authentication and authorization |
| Groq / OpenAI-compatible API | Configurable LLM tool selection |
| SSE | Live order tracking |
| Docker Compose | Local infrastructure |
| GitHub Actions | Continuous integration |

## 3. System Architecture

```mermaid
flowchart TD
    C[Customer] --> API[Fastify API]
    R[Restaurant] --> API
    D[Rider] --> API
    P[Mock Payment Provider] --> API

    API --> DB[(PostgreSQL)]
    API --> GEO[(Redis GEO)]

    DB --> OUTBOX[Transactional Outbox]

    OUTBOX --> RELAY[Outbox Relay]
    RELAY --> QUEUE[BullMQ Queue]

    QUEUE --> WORKER[Dispatch Worker]

    WORKER --> DB
    WORKER --> GEO

    RELAY --> PUB[Redis Pub/Sub]
    API --> PUB

    PUB --> SSE[SSE Tracking Gateway]
    SSE --> C

    API --> AI[AI Support Intent Router]
    AI --> LLM[Groq or OpenAI]
    LLM --> AI
    AI --> TOOLS[Authorized Read-only Tools]
    TOOLS --> DB
    TOOLS --> GEO
```

The API and dispatch worker are separate logical modules sharing PostgreSQL and Redis. Docker Compose runs them as separate processes locally; the combined runtime runs both in a single Render web service. Batching and surge policies affect candidate selection inside the asynchronous dispatch worker, not the HTTP status handler.

Order assignment never runs inside the READY status HTTP request. The request commits the order transition and durable outbox event. The background worker handles rider selection, offers, retries and expiration.

## 4. Project Structure

```text
tomato-live/
├── .github/workflows/           # CI
├── migrations/
│   ├── 001_initial.sql
│   ├── 002_outbox_indexes.sql
│   └── 003_surge_pickup_index.sql
├── scripts/
│   ├── admin.ts
│   ├── migrate.ts
│   ├── simulator.ts
│   ├── audit.ts
│   ├── verify-ai.ts
│   └── verify-batching.ts
├── src/
│   ├── infra/
│   │   ├── db.ts
│   │   └── redis.ts
│   ├── modules/
│   │   ├── auth.ts
│   │   ├── orders.ts
│   │   ├── payments.ts
│   │   ├── dispatch.ts
│   │   ├── batching.ts
│   │   ├── rider-route.ts
│   │   ├── surge.ts
│   │   ├── surge-store.ts
│   │   ├── tracking.ts
│   │   ├── support.ts
│   │   └── support-reason.ts
│   ├── workers/
│   │   └── queue.ts
│   ├── app.ts
│   ├── config.ts
│   ├── domain.ts
│   ├── errors.ts
│   ├── server.ts
│   ├── worker.ts
│   └── combined.ts
├── tests/
│   ├── unit.test.ts
│   ├── integration.test.ts
│   ├── batching.test.ts
│   ├── surge.test.ts
│   └── surge.integration.test.ts
├── docs/
├── Dockerfile
├── compose.yaml
├── .env.example
├── package.json
├── package-lock.json
└── README.md
```

Entry points: `server.ts` starts the HTTP API, `worker.ts` starts background processing, and `combined.ts` starts both for a single-deployable service.

## 5. Local Installation

### Prerequisites

- Node.js 22.18+ or Node.js 24
- npm
- Docker Desktop or Docker Engine with Compose
- Git

Clone the public repository:

```bash
git clone https://github.com/avanishgupta07/Tomato-India-AI-Open.git
cd Tomato-India-AI-Open
npm ci
```

### Environment Configuration

For Windows PowerShell:

```powershell
if (!(Test-Path .env)) {
  Copy-Item .env.example .env
}
```

Configure `.env`:

```env
PORT=3000
HOST=0.0.0.0

DATABASE_URL=postgres://tomato:tomato_local@localhost:5432/tomato
REDIS_URL=redis://localhost:6379

JWT_SECRET=replace-with-a-secure-random-secret-at-least-32-characters

PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
ENABLE_EVAL_ACTORS=true

DISPATCH_RADIUS_KM=10

# Optional dispatch policies (enable to exercise bonuses)
ENABLE_ROUTE_BATCHING=true
BATCH_MAX_PICKUP_KM=0.5
BATCH_MAX_DETOUR_RATIO=0.2
BATCH_MAX_EXTRA_ETA_MINUTES=3

ENABLE_SURGE_DISPATCH=true
SURGE_BASE_RADIUS_KM=3
SURGE_HIGH_RATIO=1
SURGE_CRITICAL_RATIO=2
SURGE_URGENT_AFTER_SECONDS=30

# AI provider: groq, openai, or none
LLM_PROVIDER=groq
GROQ_API_KEY=
GROQ_MODEL=openai/gpt-oss-20b

# Optional OpenAI configuration
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o-mini
```

Generate a random JWT secret:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Do not commit the actual `.env` file, JWT secrets, database credentials or LLM API keys. Only commit `.env.example` with placeholders. The payment secret shown is the mandatory mock evaluation secret, not a production secret.

For live AI support, set `LLM_PROVIDER=groq` and configure a private key from [Groq Console](https://console.groq.com/keys). The default Groq model is `openai/gpt-oss-20b`. Alternatively select `openai` and provide OpenAI credentials, or select `none` to use deterministic tools only. Missing credentials and provider failures fall back to real-data tools. Groq free-tier availability and quotas depend on the account and model.

Both bonus policies default to disabled when their feature flags are absent. Set them to `true` as above to test the complete bonus implementation. Set them to `false` to run the baseline dispatch policy. The required evaluation hooks and mock webhook secret must be enabled on the hackathon deployment.

### Run With Docker

```bash
docker compose up -d --build
docker compose ps
```

Docker Compose starts PostgreSQL, Redis, the migration service, the API service and the dispatch worker.

Alternatively, run only the infrastructure with Docker, then start the combined runtime locally:

```powershell
docker compose up -d --wait postgres redis
npm run migrate
if ($LASTEXITCODE -eq 0) {
  node --env-file-if-exists=.env src/combined.ts
}
```

Use one runtime approach at a time: do not run the combined process on the same port as the Compose API. If a custom Compose project is already using ports 5432 or 6379, stop that project or use isolated host port mappings.

Local endpoints:

- API: http://localhost:3000
- Health: http://localhost:3000/health
- Swagger UI: http://localhost:3000/docs
- OpenAPI JSON: http://localhost:3000/docs/json

## 6. API Endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| POST | /api/auth/register | Register customer |
| POST | /api/auth/login | Authenticate user |
| POST | /api/admin/actors | Provision actors as admin |
| POST | /api/eval/actors | Create evaluation actors |
| POST | /api/orders | Create an idempotent order |
| GET | /api/orders/:id | Retrieve order |
| POST | /api/orders/:id/status | Update order status |
| POST | /api/payments/webhook | Verify and record payment |
| POST | /api/riders/:id/location | Update rider location |
| GET | /api/riders/:id/offers | Retrieve rider offers |
| POST | /api/riders/:id/offers/:offerId/accept | Accept offer |
| GET | /api/riders/:id/route | Authorized rider route recommendation (bonus) |
| GET | /api/orders/:id/track | SSE tracking stream |
| POST | /api/support/ask | AI customer support |
| GET | /health | Backend dependency health |
| GET | /docs | Swagger API documentation |

Protected endpoints use:

```http
Authorization: Bearer YOUR_JWT_TOKEN
```

Standard API error format:

```json
{
  "error": {
    "code": "ORDER_NOT_FOUND",
    "message": "Order not found"
  },
  "request_id": "req-123"
}
```

## 7. Evaluation Hooks

The evaluation hooks are enabled using:

```env
ENABLE_EVAL_ACTORS=true
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
```

### Create Actors

```http
POST /api/eval/actors
Content-Type: application/json
```

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": {
    "lat": 12.9716,
    "lng": 77.5946
  },
  "rider_capacity": 2
}
```

Response shape:

```json
{
  "riders": [{"id":"RIDER_UUID","token":"RIDER_JWT","capacity":2}],
  "restaurants": [{"id":"RESTAURANT_UUID","token":"RESTAURANT_JWT"}],
  "customers": [{"id":"CUSTOMER_UUID","token":"CUSTOMER_JWT"}]
}
```

This example shows one entry per role for readability; the endpoint returns the requested number of actors. Riders are initially placed near the supplied coordinates, then should send their own location pings.

### Create an Order

```http
POST /api/orders
Authorization: Bearer CUSTOMER_TOKEN
Idempotency-Key: unique-request-id
Content-Type: application/json
```

```json
{
  "restaurant_id": "RESTAURANT_UUID",
  "delivery": {
    "lat": 12.98,
    "lng": 77.61
  },
  "total": 350
}
```

The response includes the order ID, status and numeric total.

Repeating the same request with the same idempotency key returns the existing order. Reusing the key with different order data returns HTTP 409.

### Rider Location

```http
POST /api/riders/:id/location
Authorization: Bearer RIDER_TOKEN
```

```json
{
  "lat": 12.9716,
  "lng": 77.5946
}
```

### Retrieve Offers

```http
GET /api/riders/:id/offers
Authorization: Bearer RIDER_TOKEN
```

Response:

```json
{
  "offers": [
    {
      "offer_id": "OFFER_UUID",
      "order_id": "ORDER_UUID"
    }
  ]
}
```

Accept an offer through:

```http
POST /api/riders/:id/offers/:offerId/accept
Authorization: Bearer RIDER_TOKEN
```

## 8. Order State Machine

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: Payment confirmed
    ACCEPTED --> READY: Restaurant
    READY --> PICKED_UP: Assigned rider
    PICKED_UP --> DELIVERED: Assigned rider
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    READY --> CANCELLED
```

Customers can cancel PLACED orders. Restaurants and administrators can cancel eligible orders before pickup.

Paid cancelled orders enter REFUND_PENDING. The payment provider is mocked; real refund execution is outside the project scope.

Order status and rider assignment are separate concepts. Accepting a rider offer creates an assignment while the order remains READY until pickup.

## 9. Concurrency and Dispatch Guarantees

### Double Assignment Prevention

The implementation uses:

- PostgreSQL transactions.
- Order-level row locking with SELECT FOR UPDATE.
- A unique order ID constraint in assignments.
- A partial unique index allowing only one pending offer per order.
- Idempotent offer acceptance.

Concurrent dispatch attempts cannot create two valid permanent assignments for the same order. The lock order is **order row → rider row**. Candidate selection uses `FOR UPDATE SKIP LOCKED` to avoid waiting for a busy candidate when other riders are available; the database, not Redis, is authoritative for capacity.

### Rider Capacity Management

Each rider has:

- capacity
- active_count
- reserved_count

The database enforces:

```text
active_count + reserved_count <= capacity
```

Capacity is reserved when an offer is created.

When a rider accepts, one reserved slot becomes one active slot. When an offer expires, its reservation is released. Delivery or eligible cancellation releases active capacity.

### Offer Expiration

Offers expire after 30 seconds.

The acceptance transaction checks expiry using the database clock after acquiring locks. Late initial acceptance returns HTTP 409, even if the expiry worker has not executed yet.

Expired orders are dispatched again, preferring previously untried eligible riders.

### Transactional Outbox

The READY transition and dispatch event are committed together in PostgreSQL.

The outbox relay publishes pending events to BullMQ using stable job IDs. Duplicate job delivery is handled safely by idempotent business operations.

A periodic recovery scan recreates missing dispatch or expiration work.

The system does not claim exactly-once job delivery. It prevents duplicate business side effects.

### Bonus A — Route-aware batching

When `ENABLE_ROUTE_BATCHING=true`, dispatch can give a second compatible order to a rider with one committed slot (active assignment or unexpired pending offer). Compatibility is checked while holding the rider lock before reserving another slot. A rider with no existing commitments uses normal nearest-rider dispatch.

The planner evaluates pickup/delivery sequences with pickup-before-delivery precedence, considers the current rider position and the other order's status, and rejects inefficient combinations.

Default compatibility thresholds:

| Constraint | Default |
|---|---:|
| Maximum commitments in a batch | 2 |
| Pickup proximity when both orders are READY | 0.5 km |
| Additional route detour ratio | 20% |
| Maximum additional estimated delay per order | 3 minutes |

The planner compares combined travel with independent routes, using approximate distances. It can skip incompatible occupied riders and continue down the candidate list. Once picked up, an order does not require another pickup stop. Remaining routes are recomputed as the rider moves or completes an order.

This feature is more than a capacity-two counter: route compatibility must pass before the second reservation. The route is a recommendation, not an enforced navigation itinerary; it does not change the required order status contract.

### Bonus B — Surge-aware dispatch

When `ENABLE_SURGE_DISPATCH=true`, the worker estimates local dispatch demand (waiting READY orders without an assignment or pending offer) and available supply (online nearby rider capacity). The demand-to-supply ratio selects a preferred search radius and affects retry timing.

| Condition | Preferred search radius (default configuration) |
|---|---:|
| Normal | 3 km |
| High demand (ratio ≥ 1) | 4.5 km |
| Critical demand (ratio ≥ 2), no available capacity with demand, or order waiting ≥ 30 s | 10 km |

If the preferred area cannot supply an eligible rider, the same dispatch attempt can search the full configured radius. Retry timing adapts to supply; a shortage does not cause a tight infinite polling loop. The partial READY-order pickup index supports the local demand lookup. Existing capacity checks, offer expiry and assignment uniqueness remain authoritative.

Demand estimates are snapshots, not transactional reservations. The feature changes dispatch strategy, not customer prices, and does not guarantee a real-time traffic-optimal assignment.

### Bonus C — Rate limiting

Redis-backed request rate limiting protects the API, with tighter limits on authentication and evaluation actor creation. The evaluation configuration allows the simulator's higher request volume.

## 10. Rider Location Management

Redis GEO stores the latest rider coordinates.

A separate Redis sorted set stores the last-seen timestamp.

- Expected ping interval: 5 seconds.
- Offline threshold: 60 seconds.
- Default dispatch radius: 10 km.
- Stale presence cleanup: after 5 minutes.

Location and last-seen updates are grouped atomically.

Redis provides distance-ranked candidates. PostgreSQL makes the authoritative assignment and capacity decision.

Normal location pings do not create individual PostgreSQL location records. Redis stores one latest position and one freshness score per rider. Nearby queries can use a configurable radius bounded by the dispatch maximum, and freshness lookups are chunked. Stale location cleanup is atomic so a fresh ping is not deleted by a competing cleanup job.

## 11. Payment Security

The mock payment endpoint is:

```http
POST /api/payments/webhook
```

Expected event:

```json
{
  "id": "unique-payment-event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "ORDER_UUID",
    "amount": 350
  }
}
```

Required signature format:

```text
X-Signature: t=<unix-seconds>,v1=<hex-HMAC-SHA256>
```

Signature input:

```text
<timestamp>.<raw-request-body>
```

Security checks include:

- Exact raw-body signature verification.
- Constant-time signature comparison.
- Five-minute timestamp tolerance.
- Unique payment event ID.
- Payment amount verification.
- Duplicate payment prevention.
- Transaction-safe payment status update.

An order cannot transition from PLACED to ACCEPTED before successful payment.

The provided webhook secret is evaluation-only, not suitable for a real production payment provider. Forged or stale signatures are rejected. A replay cannot create a second payment.

For a manual signed mock payment using Node.js (replace the order UUID):

```javascript
import { createHmac, randomUUID } from 'node:crypto';

const raw = JSON.stringify({
  id: randomUUID(),
  type: 'payment.succeeded',
  data: { order_id: 'ORDER_UUID', amount: 350 }
});
const t = Math.floor(Date.now() / 1000);
const sig = createHmac('sha256', 'whsec_aiopen_r2_test')
  .update(t + '.' + raw).digest('hex');

const response = await fetch('http://localhost:3000/api/payments/webhook', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Signature': 't=' + t + ',v1=' + sig
  },
  body: raw
});
console.log(response.status, await response.text());
```

Save the example as an `.mjs` file and execute it with Node, or use the simulator which signs the request automatically.

## 12. Live Tracking and ETA

Customers subscribe to:

```http
GET /api/orders/:id/track
Authorization: Bearer CUSTOMER_TOKEN
```

The endpoint streams SSE tracking events containing:

- Current order status.
- Assigned rider ID.
- Latest rider location.
- Estimated arrival time.
- Dispatch reason.

Example:

```text
event: tracking
data: {"order_id":"ORDER_UUID","status":"PICKED_UP","eta_minutes":8}
```

For Windows PowerShell:

```powershell
curl.exe -N -H "Authorization: Bearer CUSTOMER_TOKEN" http://localhost:3000/api/orders/ORDER_UUID/track
```

The ETA uses Haversine distance, a road-distance multiplier and an assumed average travel speed.

Unknown or stale rider location returns a null ETA instead of fabricating an estimate.

ETA is approximate and does not use a real-time traffic provider. Tracking includes an immediate snapshot, Redis Pub/Sub-triggered updates and periodic reconciliation/heartbeats. Reconnect to obtain the latest snapshot.

With route batching enabled, the ETA accounts for the remaining recommended stops. The tracking contract retains `rider_location`, `location`, `eta_minutes` and `eta_seconds`; additional fields include `eta_method`, `batch_size`, and `remaining_stops`. Customers receive their own order information, not the other customer's identity or delivery address.

The rider or an administrator can retrieve the remaining route:

```http
GET /api/riders/:id/route
Authorization: Bearer RIDER_TOKEN
```

The route response includes rider availability, active order count, recommended pickup/delivery stops, approximate segment/cumulative route information and total distance. An offline rider or unsupported route returns an explanatory reason rather than a fabricated route.

## 13. Grounded AI Support

Endpoint:

```http
POST /api/support/ask
Authorization: Bearer CUSTOMER_TOKEN
```

Request:

```json
{
  "order_id": "ORDER_UUID",
  "question": "Where is my order and why is it late?"
}
```

### Provider configuration

The support API uses a configurable, OpenAI-compatible client. `LLM_PROVIDER=groq` selects Groq with `GROQ_API_KEY` and `GROQ_MODEL`; `LLM_PROVIDER=openai` selects OpenAI with `OPENAI_API_KEY` and `OPENAI_MODEL`; `LLM_PROVIDER=none` disables model selection. The application's backward-compatible default is OpenAI when the provider variable is unset.

No order ownership, rider location or order status can be supplied by the model as an authoritative tool argument. The tools are scoped to the already-authorized order.

### Tool execution

The model selects authorized read-only tools:

- get_order_status
- classify_delay_reason

The application executes these tools against actual PostgreSQL and Redis data.

Final answers are rendered from factual tool results rather than unrestricted model-generated text.

The API identifies its execution mode:

- llm_tool_calling: Successful model-selected tool execution.
- deterministic_tools: Safe fallback without successful model selection.

The `llm_provider` response field identifies the provider when model-selected tool execution succeeds, and is null in deterministic mode. Both modes execute the necessary tools and produce answers from verified business data. The model serves as an intent router; it does not generate unrestricted final customer-facing text. The provider request times out after 8 seconds, and provider errors or unsupported tool selections trigger the fallback.

The AI endpoint verifies ownership before invoking the model. It cannot retrieve arbitrary customer orders or modify order records.

Delay classifications include payment pending, restaurant preparation, dispatch waiting, offer timeout, rider unavailable, stale rider location, awaiting pickup and delivery delay.

## 14. Automated Testing

### TypeScript and unit tests

```bash
npm ci
npm run typecheck
npm test
npm audit --omit=dev
```

The expanded unit suite contains **29 tests**: 11 core, 11 batching and 7 surge policy tests. They cover order lifecycle, idempotency, money and location validation, signed payments, ETA, delay classification, route precedence and compatibility, remaining-route calculations, and surge thresholds.

### Integration tests

Use a fresh isolated local PostgreSQL and Redis database. Do not point these tests at deployed or production databases. Stop any API or worker connected to the test database before running the integration suite. Make sure ports 5432 and 6379 are free, or use alternate local ports and set the corresponding environment URLs.

```powershell
# Run from the project root. Stop the correct existing Compose project first.
docker compose down
$verifyProject = "tomato-verify-$(Get-Date -Format yyyyMMddHHmmss)"
docker compose -p $verifyProject up -d --wait postgres redis

$env:DATABASE_URL="postgres://tomato:tomato_local@127.0.0.1:5432/tomato"
$env:REDIS_URL="redis://127.0.0.1:6379"
$env:LLM_PROVIDER="none"
$env:ENABLE_ROUTE_BATCHING="false"
$env:ENABLE_SURGE_DISPATCH="false"
npm run migrate
npm run test:integration
npm run audit

docker compose -p $verifyProject down
```

The core integration suite covers concurrent order creation, concurrent webhook replay, concurrent offer acceptance, nearest-rider selection, stale rider cleanup, capacity and expiry races, SSE and grounded support, OpenAPI and rate limiting. Seven integration tests passed before the bonus extension; rerun the full suite when changing dispatch.

Run the surge integration test separately against another fresh local database, migrated with both bonus flags enabled, without other API/worker processes competing for the test orders:

```powershell
$env:ENABLE_ROUTE_BATCHING="true"
$env:ENABLE_SURGE_DISPATCH="true"
npm run migrate
node --env-file-if-exists=.env --test tests/surge.integration.test.ts
```

Use an independent database / Redis pair for the next test run; avoid test actors left online by other tests. Clear temporary environment variables afterward or use a fresh PowerShell session.

### Verify route-aware batching (HTTP + SSE)

Start the API and dispatch worker with both bonus flags enabled, in an otherwise idle, isolated test environment. The script creates its own actors and orders and checks real HTTP and SSE behavior:

```powershell
$env:BASE_URL="http://localhost:3000"
npm run verify:batching
npm run audit
```

If the test stack uses port 3001 or other mapped ports, adjust BASE_URL, DATABASE_URL and REDIS_URL accordingly.

The local verification returned `passed: true`, including compatible batching, incompatible route rejection, concurrent capacity checks, repeated offer acceptance, route recommendation, customer privacy, realtime SSE and moving-rider ETA updates. Both compatible orders were delivered; remaining active orders: 0.

### Verify AI support

```powershell
$env:BASE_URL="http://localhost:3000"
npm run verify:ai

# Require actual provider-selected tool calls.
$env:REQUIRE_LLM="true"
npm run verify:ai
Remove-Item Env:REQUIRE_LLM
```

The strict check requires the running API's Groq/OpenAI key to be valid and funded/within quota. It passed locally and on the public baseline deployment for unpaid, paid awaiting restaurant acceptance, and preparing orders. Each returned the real status, delay classification and `llm_tool_calling`. An unauthorized cross-customer request returned HTTP 403. Fallback alone does not satisfy the strict check.

### Database integrity audit

```bash
npm run audit
```

The audit checks duplicate assignments and pending offers, active/reserved counters, rider capacity, assignment validity and releases, payment requirements and invalid pending offers. It checks the database named by DATABASE_URL, **not** the remote API named by BASE_URL.

`npm audit --omit=dev` is a separate dependency security check. It reported zero vulnerabilities after the dependency upgrades; repeat it before submission.

## 15. Load Simulator and Benchmark Results

The simulator defaults to 200 orders and 100 moving riders. Configure the evaluator-sized test in PowerShell:

```powershell
$env:BASE_URL="http://localhost:3000"
$env:SIM_ORDERS="300"
$env:SIM_RIDERS="100"
$env:SIM_DURATION_SECONDS="120"
npm run simulate
```

Use an isolated/idle test deployment with evaluation hooks enabled. Wait at least 65 seconds after earlier simulator traffic stops so old riders become offline. The simulator creates actors, places and pays orders, marks food ready, accepts offers, sends locations and completes deliveries.

### Recorded 300-order / 100-rider runs

| Metric | Local core (22 Dec) | Render core (22 Dec) | Local bonus (23 Dec) |
|---|---:|---:|---:|
| Creation window | 120 s | 120 s | 120 s |
| Created / READY / assigned / delivered | 300 / 300 / 300 / 300 | 300 / 300 / 300 / 300 | 300 / 300 / 300 / 300 |
| Double assignments observed | 0 | 0 | 0 |
| Capacity violations observed | 0 | 0 | 0 |
| Maximum simultaneous active orders per rider | 2 | 2 | 2 |
| Simulator errors | 0 | 0 | 0 |
| P95 READY-request-to-accept | 632 ms | 6,107 ms | 696 ms |
| Total wall time | 122 s | 125 s | 122 s |
| Post-run database integrity violations | 0 | Not audited remotely | 0 |

The public deployment also passed a 30-order / 10-rider smoke test with zero errors, zero observed duplicate assignments, zero capacity violations, and P95 928 ms.

### Latest local bonus database audit

| Metric | Result |
|---|---:|
| Overall integrity violations | 0 |
| Total orders | 304 |
| Delivered orders | 302 |
| Total riders | 101 |
| Total assignments | 302 |
| Active assignments | 0 |
| Pending offers | 0 |

This audit follows the batching verification and 300-order simulator in the isolated bonus test environment. The totals include the earlier verification orders (including cancelled test orders).

The simulator accelerates trips to exercise the assignment lifecycle and capacity release. The latency metric is the interval from simulated READY request to offer acceptance, **not** real delivery time. The comparison reflects different environments and workloads; it does not prove an isolated speed improvement from batching or surge. No claim is made that every eligible route was batched or that a specific fuel saving was achieved.

These are observed development test results, not official evaluator scores, real-world delivery times or proof of continuous 50,000-order-per-day capacity.

## 16. Continuous Integration

GitHub Actions runs dependency installation, TypeScript checking, database migrations, unit and core integration tests, and the database integrity audit on pushes and pull requests. PostgreSQL and Redis test services are disposable.

No private LLM key is required: deterministic support tools still use real order data. The strict live-LLM verification, separate surge integration test and HTTP batching verification should also be run before the final deployment.

## 17. Deployment (Render)

The project uses a **single public backend URL**, with the API and asynchronous worker sharing one native Node.js web service. Docker is not required on Render.

| Service | Configuration |
|---|---|
| Web service | Node.js, GitHub repository, main branch |
| Database | Render PostgreSQL |
| Location store and queue | Render Key Value (Redis-compatible) |

Use internal database and Key Value URLs from services in the same region. Configure the Key Value eviction policy as `noeviction` for queue reliability.

Web service settings:

| Setting | Value |
|---|---|
| Build command | `npm ci` |
| Start command | `npm run migrate && node src/combined.ts` |
| Health check path | `/health` |
| Node.js version | `>=22.18.0 <23.0.0` |

The start command runs migrations before the combined runtime. This is a Linux shell command used by Render. For Windows PowerShell 5, run the commands separately as shown in Local Installation.

Configure service environment variables:

- `NODE_VERSION` as above, `HOST=0.0.0.0` (the hosting platform supplies PORT).
- `DATABASE_URL` and `REDIS_URL` from the deployed dependencies.
- `JWT_SECRET`: a privately generated random secret of at least 32 characters.
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` and `ENABLE_EVAL_ACTORS=true` for contest evaluation only.
- `DISPATCH_RADIUS_KM=10`.
- `LLM_PROVIDER=groq`, private `GROQ_API_KEY`, and validated `GROQ_MODEL` for live model tool calling.
- `ENABLE_ROUTE_BATCHING=true` and `ENABLE_SURGE_DISPATCH=true` once the bonus revision is deployed. Other policy thresholds may use the defaults in Local Installation.

Never commit hosting database URLs, actual JWT secrets, or LLM keys.

### Public links

- API: https://tomato-live-5ctd.onrender.com
- Health: https://tomato-live-5ctd.onrender.com/health
- Swagger UI: https://tomato-live-5ctd.onrender.com/docs
- OpenAPI JSON: https://tomato-live-5ctd.onrender.com/docs/json

### Final public verification

```powershell
$env:BASE_URL="https://tomato-live-5ctd.onrender.com"
Invoke-RestMethod "$env:BASE_URL/health" -TimeoutSec 90

$env:SIM_ORDERS="30"
$env:SIM_RIDERS="10"
$env:SIM_DURATION_SECONDS="10"
npm run simulate

$env:REQUIRE_LLM="true"
npm run verify:ai
Remove-Item Env:REQUIRE_LLM

# In an idle contest environment only:
Start-Sleep -Seconds 65
$env:ALLOW_REMOTE_BATCH_TEST="true"
npm run verify:batching
Remove-Item Env:ALLOW_REMOTE_BATCH_TEST

Start-Sleep -Seconds 65
$env:SIM_ORDERS="300"
$env:SIM_RIDERS="100"
$env:SIM_DURATION_SECONDS="120"
npm run simulate
```

The public baseline health, simulator and strict AI check have passed. The bonus features must be included in the deployed commit, enabled in its environment and tested against the public URL before claiming live bonus verification. Do not run the simulator or actor-creation tests on a service handling real customer data.

Free-tier hosting may cold-start after inactivity. Free database resources have retention/lifetime limits, and free Key Value storage may lose data on restart. Keep the evaluation service available through judging, check provider resource expiry, and recheck health before sharing the URL. This deployment is suitable for contest demonstration, not a production availability guarantee.

## 18. Requirements Coverage

| Requirement | Implementation / evidence |
|---|---|
| M1 — Auth and roles | JWT, ownership checks, validation and structured errors |
| M2 — State machine and idempotency | PostgreSQL transactions, legal transitions and idempotency key |
| M3 — Rider locations | Redis GEO, 5-second pings, 60-second offline threshold |
| M4 — Dispatch | BullMQ worker, durable outbox, row locks, capacity and expiry |
| M5 — Live tracking and ETA | SSE, Redis Pub/Sub, dynamic distance/route-based ETA |
| M6 — Payment webhook | HMAC raw-body verification, replay protection, amount and payment gate |
| M7 — AI support | Authorized tool execution, grounded responses, delay classes and fallback |
| G1 — Dispatch race tests | Core integration suite |
| G2 — Simulator | Configurable concurrent rider and order workload |
| Bonus — Route batching | Compatible two-order route selection, route recommendation and per-order ETA; verified locally |
| Bonus — Surge-aware assignment | Local demand/supply-aware search and retry policy; local implementation and tests |
| Bonus — Rate limiting | Redis-backed limits tested in core integration suite |

### Walkthrough answers

**How do you prevent double assignment?** PostgreSQL locks the order first, then the rider. Database uniqueness prevents duplicate assignments and pending offers. Reserving capacity and creating the pending offer share a transaction; accepting the offer atomically converts its reservation into an active assignment.

**What happens when a rider accepts after timeout?** Acceptance checks the actual database clock after locks. A late initial acceptance is rejected with HTTP 409; the expiry job releases capacity and schedules another dispatch. A retry of an already accepted offer returns the existing assignment without consuming another slot.

**How do location writes scale?** Every ping updates Redis GEO and the last-seen sorted set atomically; no PostgreSQL row is written per ping. Redis performs geo search and freshness filtering. PostgreSQL is consulted to authorize capacity and order assignment, not to store each GPS update.

**Why does the queue matter?** The READY HTTP transaction commits an outbox event. A separate background worker receives dispatch work, so rider search and offer expiry do not block the status request. Retries and reconciliation make repeated or recovered jobs safe.

## 19. Engineering Limitations

- Mock payments and refund intent are implemented, not real bank/provider settlement.
- ETA and route recommendations are geometric approximations, without traffic, road-network routing or rider navigation enforcement.
- Compatibility is checked at offer creation. Rider movement and changing commitments can alter the remaining recommended route; the system recomputes it instead of persisting a fixed itinerary.
- Surge estimates are indicative local demand/supply snapshots, not an optimal fleet-wide scheduling or pricing algorithm.
- SSE reconnects return the latest state rather than replaying historical events.
- Live model-selected tools require valid provider credentials and quota; safe deterministic tools remain available if the provider fails.
- Load tests demonstrate the supplied workload; high availability, sustained production throughput, and large-scale failure testing remain future work.
- Public baseline results and local bonus results are deliberately reported separately. Reverify bonuses on the final public deployment.
- Evaluation actor creation and the published mock payment secret are appropriate only for an isolated contest environment.

## 20. AI Assistance Disclosure

AI assistance was used during implementation, code review, testing design and documentation. The implementation and engineering decisions were reviewed during development.

## Author

Avanish Kumar Gupta

GitHub: https://github.com/avanishgupta07

India AI Open — Round 2 Submission
