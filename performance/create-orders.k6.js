import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { header } from './orders-contract.mjs';
import { isStockRejection, validRaceCounts } from './stock-race-contract.mjs';

const vus = Number(__ENV.CREATE_VUS);
const iterations = Number(__ENV.CREATE_ITERATIONS);
const products = JSON.parse(__ENV.CREATE_PRODUCT_IDS);
const runId = __ENV.CREATE_RUN_ID;
const stockRace = __ENV.CREATE_STOCK_RACE === '1';
const duration = new Trend('create_duration_ms', true);
const requests = new Counter('create_requests');
const errors = new Rate('create_failed');
const limited = new Counter('create_429');
const created = new Counter('create_success');
const rejected = new Counter('create_stock_rejected');
export const options = {
  scenarios: {
    create: {
      executor: 'per-vu-iterations',
      vus,
      iterations,
      maxDuration: '90s',
      gracefulStop: '10s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'p(50)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    create_failed: ['rate==0'],
    create_429: ['count==0'],
    create_requests: [`count==${vus * iterations}`],
    ...(stockRace
      ? {
          create_success: ['count==10'],
          create_stock_rejected: [`count==${vus * iterations - 10}`],
        }
      : {}),
  },
};
function body(response) {
  try {
    return response.json();
  } catch {
    return null;
  }
}
function valid(response, id, userId) {
  const result = body(response);
  return (
    response.status === 201 &&
    Number.isInteger(result?.id) &&
    typeof result.inventoryReservationId === 'string' &&
    result.userId === userId &&
    result.status === 'PENDING' &&
    result.totalAmount === 19.99 &&
    result.items?.length === 1 &&
    result.items[0].productId === id &&
    result.items[0].quantity === 1 &&
    result.items[0].unitPrice === 19.99 &&
    result.items[0].lineTotal === 19.99 &&
    typeof result.items[0].productName === 'string'
  );
}
function create(token, productId, key, phase) {
  return http.post(
    'http://api:3000/orders',
    JSON.stringify({ items: [{ productId, quantity: 1 }] }),
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      tags: { name: 'POST /orders', phase },
      timeout: '15s',
      redirects: 0,
      responseCallback: http.expectedStatuses(
        ...(stockRace ? [201, 409] : [201]),
      ),
    },
  );
}
export function setup() {
  const login = http.post(
    'http://api:3000/auth/login',
    JSON.stringify({
      email: __ENV.K6_CREATE_EMAIL,
      password: __ENV.K6_CREATE_PASSWORD,
    }),
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: '10s',
      tags: { phase: 'setup' },
    },
  );
  const session = body(login);
  if (
    login.status !== 200 ||
    !session?.accessToken ||
    session.user?.role !== 'CUSTOMER' ||
    session.expiresIn < 120
  )
    fail(`Customer login failed: HTTP ${login.status}`);
  if (stockRace) {
    if (products.length !== 1) fail('Stock race requires exactly one product');
    const probe = http.get(`http://api:3000/products/${products[0]}`, {
      headers: { Authorization: `Bearer ${session.accessToken}` },
      tags: { phase: 'setup' },
      timeout: '10s',
    });
    if (
      probe.status !== 200 ||
      Number(header(probe.headers, 'x-ratelimit-limit')) !== 20000
    )
      fail('Local API/rate limit preflight failed');
  }
  for (let i = 0; i < (stockRace ? 0 : 2); i++) {
    const response = create(
      session.accessToken,
      products[i],
      `${runId}:warm:${i}`,
      'warmup',
    );
    if (
      !valid(response, products[i], session.user.id) ||
      Number(header(response.headers, 'x-ratelimit-limit')) !== 20000
    )
      fail(
        `Warmup failed: HTTP ${response.status}; check stock and local rate-limit image`,
      );
  }
  return { token: session.accessToken, userId: session.user.id };
}
export default function (session) {
  const productId = products[(__VU + __ITER) % products.length];
  const response = create(
    session.token,
    productId,
    `${runId}:vu:${__VU}:iteration:${__ITER}`,
    'measure',
  );
  const success = valid(response, productId, session.userId);
  const stockRejected =
    stockRace && isStockRejection(response.status, body(response), productId);
  const ok = success || stockRejected;
  requests.add(1);
  duration.add(response.timings.duration);
  errors.add(!ok);
  limited.add(response.status === 429 ? 1 : 0);
  created.add(success ? 1 : 0);
  rejected.add(stockRejected ? 1 : 0);
  check(response, {
    'valid order or expected stock exhaustion': () => ok,
  });
  sleep(0.1);
}
export function handleSummary(data) {
  const metrics =
    data.metrics ||
    Object.fromEntries((data.results?.metrics || []).map((m) => [m.name, m]));
  const values = (name) => metrics[name]?.values || {};
  const time = values('create_duration_ms');
  const latencyMs = {
    p50: time['p(50)'] ?? null,
    p95: time['p(95)'] ?? null,
    p99: time['p(99)'] ?? null,
    avg: time.avg ?? null,
  };
  const measured = {
    requests: values('create_requests').count || 0,
    failedRate: values('create_failed').rate ?? null,
    rateLimited: values('create_429').count || 0,
    created: values('create_success').count || 0,
    rejectedInsufficientStock: values('create_stock_rejected').count || 0,
    latencyMs,
  };
  const valid =
    (!stockRace ||
      validRaceCounts(
        measured.requests,
        measured.created,
        measured.rejectedInsufficientStock,
        measured.failedRate,
        measured.rateLimited,
        vus * iterations,
      )) &&
    measured.requests === vus * iterations &&
    measured.failedRate === 0 &&
    measured.rateLimited === 0 &&
    Object.values(latencyMs).every(Number.isFinite);
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    valid,
    workload: {
      label: __ENV.K6_LABEL,
      path: '/orders',
      method: 'POST',
      vus,
      iterationsPerVu: iterations,
      expectedRequests: vus * iterations,
      warmupRequests: stockRace ? 0 : 2,
      mode: stockRace ? 'stock-race' : 'ample-stock',
      ...(stockRace
        ? {
            productId: products[0],
            initialStock: 10,
            expectedCreated: 10,
            expectedRejected: vus * iterations - 10,
          }
        : {}),
      thinkSeconds: 0.1,
      accountModel:
        'One authenticated CUSTOMER shared by virtual clients; login excluded',
    },
    measured,
  };
  return {
    stdout: `Create orders: ${__ENV.K6_LABEL} | ${vus} VUs x ${iterations} requests${stockRace ? ` | Product ${products[0]}, initial stock=10` : ''}\nMeasured: ${measured.requests} | Created: ${measured.created} | Stock rejected (409): ${measured.rejectedInsufficientStock}\nUnexpected error rate: ${measured.failedRate} | HTTP 429: ${measured.rateLimited}\np50=${Number(latencyMs.p50).toFixed(2)}ms p95=${Number(latencyMs.p95).toFixed(2)}ms p99=${Number(latencyMs.p99).toFixed(2)}ms\nK6_REPORT_JSON=${JSON.stringify(report)}\n`,
  };
}
