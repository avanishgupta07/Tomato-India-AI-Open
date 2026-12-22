# Tomato Live — Order Dispatch & Live Tracking Backend

Backend implementation for the India AI Open Hackathon Round 2, focused on scalable food delivery dispatch, concurrent rider assignment, live tracking, and grounded AI support.

## 1. Project Overview

Tomato Live is an event-driven backend designed to handle food delivery operations while maintaining consistency under concurrent requests.

The system supports:

- JWT-based authentication and role-based authorization.
- Idempotent order creation.
- Validated order lifecycle transitions.
- Signed payment webhook processing.
- Real-time rider location ingestion.
- Asynchronous nearest-rider dispatch.
- Rider capacity management.
- Automatic offer expiration and reassignment.
- Server-Sent Events (SSE) tracking.
- Dynamic delivery ETA estimation.
- Grounded AI customer support using tool calling.
- Redis-backed rate limiting.
- Automated tests and continuous integration.

The project is backend-focused. Swagger provides an interactive interface for testing APIs.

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

The API and dispatch worker run independently while sharing PostgreSQL and Redis.

Order assignment never runs inside the READY status HTTP request. The request commits the order transition and durable outbox event. The background worker handles rider selection, offers, retries and expiration.

## 4. Project Structure

```text
tomato-live/
├── .github/workflows/
│   └── ci.yml
├── migrations/
├── scripts/
│   ├── admin.ts
│   ├── migrate.ts
│   ├── simulator.ts
│   ├── audit.ts
│   └── verify-ai.ts
├── src/
│   ├── infra/
│   │   ├── db.ts
│   │   └── redis.ts
│   ├── modules/
│   │   ├── auth.ts
│   │   ├── orders.ts
│   │   ├── payments.ts
│   │   ├── dispatch.ts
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
│   └── worker.ts
├── tests/
│   ├── unit.test.ts
│   └── integration.test.ts
├── docs/
├── Dockerfile
├── compose.yaml
├── .env.example
├── package.json
└── README.md
```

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

### Run With Docker

```bash
docker compose up -d --build
docker compose ps
```

Docker Compose starts PostgreSQL, Redis, the migration service, the API service and the dispatch worker.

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

Returns riders, restaurants and customers with their IDs and JWT tokens. Rider objects also contain capacity.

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

Concurrent dispatch attempts cannot create two valid permanent assignments for the same order.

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

## 10. Rider Location Management

Redis GEO stores the latest rider coordinates.

A separate Redis sorted set stores the last-seen timestamp.

- Expected ping interval: 5 seconds.
- Offline threshold: 60 seconds.
- Default dispatch radius: 10 km.
- Stale presence cleanup: after 5 minutes.

Location and last-seen updates are grouped atomically.

Redis provides distance-ranked candidates. PostgreSQL makes the authoritative assignment and capacity decision.

Normal location pings do not create individual PostgreSQL location records.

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

The provided webhook secret is evaluation-only, not suitable for a real production payment provider.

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

ETA is approximate and does not use a real-time traffic provider.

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

### TypeScript and Unit Tests

```bash
npm run typecheck
npm test
```

The unit suite covers 11 scenarios, including idempotency hashing, state transitions, cancellation, webhook signatures, money validation, GPS validation, ETA and delay classification.

### Integration Tests

Use a fresh isolated PostgreSQL and Redis database. Stop the currently running local stack without deleting its volumes (if it has a custom Compose project name, use `docker compose -p <project-name> down` instead). Ensure the host-side DATABASE_URL and REDIS_URL point to the isolated local services.

```powershell
docker compose down

$verifyProject = "tomato-verify-$(Get-Date -Format yyyyMMddHHmmss)"
docker compose -p $verifyProject up -d --wait postgres redis

$env:LLM_PROVIDER = "none"
npm run migrate
npm run test:integration
npm run audit
Remove-Item Env:LLM_PROVIDER

docker compose -p $verifyProject down
```

The timestamped name gives each run independent test volumes. Deterministic mode keeps integration tests independent of external LLM quotas.

The integration suite covers seven scenarios, including:

- 25 concurrent idempotent order requests.
- 12 concurrent payment replay attempts.
- 12 concurrent offer acceptances.
- Nearest-rider selection.
- Rider offline detection and stale-location cleanup.
- Capacity-one and capacity-two dispatch contention.
- Late acceptance and reassignment.
- Real SSE location and ETA updates.
- AI ownership validation.
- API documentation and rate limiting.

Resume the normal local project:

```bash
docker compose up -d --build
```

### AI Verification

```bash
npm run verify:ai
```

To require genuine LLM tool selection, configure Groq or OpenAI on the running API service, then rebuild and recreate the API container. For example, using the default local Compose project:

```bash
docker compose up -d --build --force-recreate api
```

Check /health before running the verification.

PowerShell:

```powershell
$env:REQUIRE_LLM="true"
npm run verify:ai
Remove-Item Env:REQUIRE_LLM
```

The strict live-LLM check passed on 22 December 2026: all three tested order states (unpaid, paid awaiting restaurant acceptance, and preparing) returned `llm_tool_calling`, correct statuses and grounded delay classifications. The cross-customer access test also returned HTTP 403. This is a local verification result; repeat it against the deployed URL with `BASE_URL` configured.

### Database Integrity Audit

```bash
npm run audit
```

The audit checks assignment uniqueness, rider capacity, active and reserved counters, pending offers, assignment relationships, released capacity and payment requirements.

## 15. Load Simulator

The simulator supports configurable concurrent workloads.

PowerShell:

```powershell
$env:SIM_ORDERS="300"
$env:SIM_RIDERS="100"
$env:SIM_DURATION_SECONDS="120"

npm run simulate
npm run audit
```

Run on a fresh or idle test deployment. Old orders and riders from previous executions can interfere with results.

### Measured local benchmark (22 December 2026)

The local Docker-based simulation completed the evaluation-sized workload after the runtime dependency security upgrades and before the AI provider migration.

| Metric | Observed result |
|---|---:|
| Requested orders | 300 |
| Moving riders | 100 |
| Creation window | 120 seconds |
| Orders created / READY / assigned / delivered | 300 / 300 / 300 / 300 |
| Maximum simultaneous active orders per rider | 2 |
| Double assignments observed | 0 |
| Capacity violations observed | 0 |
| Simulator errors | 0 |
| P95 READY-request-to-accept latency | 632 ms |
| Total simulation wall time | 122 seconds |
| Post-run database integrity audit violations | 0 |
| Active assignments / pending offers after delivery | 0 / 0 |

The simulator accelerates delivery durations; these are not real-world road travel times. P95 measures the simulated interval from requesting READY status to offer acceptance, not end-to-end delivery. This benchmark is evidence for the local workload, not a claim of production certification or a result from the official evaluator.

The same revision passed TypeScript checking, 11 unit tests, 7 integration tests and the database integrity audit. The production dependency security audit (`npm audit --omit=dev`) reported zero vulnerabilities after the dependency upgrades. Re-run tests after code changes and on the deployed environment.

## 16. Continuous Integration

GitHub Actions automatically performs:

1. Dependency installation.
2. TypeScript compilation checks.
3. Unit tests.
4. Database migrations.
5. PostgreSQL and Redis integration tests.
6. Database integrity audit.

All integration infrastructure is isolated and disposable.

No real Groq/OpenAI API key or production database credentials are required in CI. The deterministic fallback allows automated tests without consuming LLM provider quotas. The strict live-LLM check is a separate local or deployed verification step.

## 17. Deployment

The backend can be deployed on Render using native Node.js services.

Recommended service architecture:

| Service | Configuration |
|---|---|
| Web API | npm start |
| Background worker | npm run worker |
| PostgreSQL | Render Postgres |
| Redis-compatible store | Render Key Value |

Application services use:

```text
Build command: npm ci
```

Apply database migrations against the deployed database:

```text
npm run migrate
```

Use a pre-deploy migration step where supported, or execute the migration through another authorized environment connected to the deployed database.

Both API and worker must share DATABASE_URL and REDIS_URL. Configure the required JWT_SECRET and PAYMENT_WEBHOOK_SECRET in both services and enable evaluation hooks on the contest API. Configure the AI provider on the API service: LLM_PROVIDER=groq, GROQ_API_KEY and GROQ_MODEL=openai/gpt-oss-20b (or the equivalent OpenAI configuration). Use private hosting environment variables for credentials. The worker does not require an LLM API key. Use an isolated contest database and do not use the mock webhook secret or public evaluation hooks for production customers.

The web API uses the hosting provider's PORT and binds to 0.0.0.0.

Only the API service requires a public HTTP URL. The worker must remain running independently.

Verify the deployed service through:

```text
https://YOUR-DEPLOYED-URL/health
https://YOUR-DEPLOYED-URL/docs
https://YOUR-DEPLOYED-URL/docs/json
```

To run the simulator against the deployed API:

```powershell
$env:BASE_URL="https://YOUR-DEPLOYED-URL"

npm run simulate
```

After the simulator, verify live AI support against the same public API if an LLM provider has been configured:

```powershell
$env:BASE_URL="https://YOUR-DEPLOYED-URL"
$env:REQUIRE_LLM="true"
npm run verify:ai
Remove-Item Env:REQUIRE_LLM
Remove-Item Env:BASE_URL
```

Deployment status: public URL verification is pending. Replace the placeholder URL only after deployment and successful smoke tests.

## 18. Requirements Coverage

| Requirement | Implementation |
|---|---|
| M1 - Auth and roles | JWT, authorization, validation, error handling |
| M2 - Order state machine | PostgreSQL transactions and idempotency |
| M3 - Locations | Redis GEO and freshness tracking |
| M4 - Dispatch | BullMQ, reservation, assignment and expiration |
| M5 - Tracking | SSE, Redis Pub/Sub and approximate ETA |
| M6 - Payments | HMAC verification, replay protection and payment gate |
| M7 - AI support | Groq/OpenAI tool selection, authorization, grounded responses and deterministic fallback |
| G1 - Race tests | Automated integration tests |
| G2 - Simulator | Configurable concurrent order and rider workload |
| Bonus | Redis-backed rate limiting |

Multiple simultaneous active orders per rider are supported. Route-optimized batching and surge-aware dispatch are not implemented.

## 19. Engineering Limitations

- Mock payment provider rather than real financial transactions.
- Distance-based ETA instead of live traffic routing.
- SSE reconnects provide current state, not historical event replay.
- Production-level high availability and failure testing remain future work.
- External model tool selection requires valid credentials and available quota for the selected Groq or OpenAI provider; the deterministic fallback remains available.
- Local benchmark results are not production-scale guarantees. Public deployment and end-to-end verification remain pending.
- Evaluation hooks and the mock payment secret must remain restricted to the contest environment.

## 20. AI Assistance Disclosure

AI assistance was used during implementation, code review, testing design and documentation. The implementation and engineering decisions were reviewed during development.

## Author

Avanish Gupta

GitHub: https://github.com/avanishgupta07

India AI Open — Round 2 Submission
