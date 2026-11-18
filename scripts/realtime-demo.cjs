/**
 * Proves the real-time half of requirement 4 without a browser.
 *
 * It opens two sockets - one customer, one admin - and checks that:
 *
 *   1. a new order reaches the admin dashboard with no refresh
 *   2. an admin status change reaches the order owner with no refresh
 *   3. a customer cannot receive other customers' dashboard traffic
 *   4. a socket with no token, or a rubbish token, is refused
 *
 *   node scripts/realtime-demo.cjs
 */
const { io } = require('socket.io-client');

const API = process.env.DEMO_BASE_URL || 'http://127.0.0.1:3000';
const WS = `${API}/realtime`;

const CUSTOMER = {
  email: 'maya.customer@example.com',
  password: process.env.DEMO_CUSTOMER_PASSWORD || 'DemoCustomer123!',
};
const ADMIN = {
  email: 'omar.manager@example.com',
  password: process.env.DEMO_MANAGER_PASSWORD || 'DemoManager123!',
};

let failures = 0;
const check = (name, pass, detail = '') => {
  if (!pass) failures += 1;
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` -> ${detail}` : ''}`);
};

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

async function login(creds) {
  const res = await call('POST', '/auth/login', { body: creds });
  if (res.status !== 200) {
    throw new Error(`login ${creds.email} -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.accessToken;
}

/** Connects and resolves once the server has confirmed the handshake. */
function connect(token, label) {
  return new Promise((resolve, reject) => {
    const socket = io(WS, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
    });
    const timer = setTimeout(
      () => reject(new Error(`${label}: no 'connected' event within 10s`)),
      10_000,
    );
    socket.on('connected', (info) => {
      clearTimeout(timer);
      resolve({ socket, info });
    });
    socket.on('unauthorized', (e) => {
      clearTimeout(timer);
      reject(new Error(`${label}: rejected - ${e.message}`));
    });
    socket.on('connect_error', (e) => {
      clearTimeout(timer);
      reject(new Error(`${label}: ${e.message}`));
    });
  });
}

/** Resolves with the first matching event, or null after timeoutMs. */
function waitFor(socket, event, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve(null);
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(payload);
    };
    socket.on(event, handler);
  });
}

async function main() {
  console.log('\n=== 1. authentication on the socket ===');

  // No token at all.
  const anon = await connect('', 'anonymous').then(
    () => 'connected',
    (e) => e.message,
  );
  check('a socket with no token is refused', anon !== 'connected', anon.slice(0, 60));

  // A token that is not ours.
  const junk = await connect('not-a-real-token', 'junk').then(
    () => 'connected',
    (e) => e.message,
  );
  check('a socket with an invalid token is refused', junk !== 'connected', junk.slice(0, 60));

  const customerToken = await login(CUSTOMER);
  const adminToken = await login(ADMIN);

  const customer = await connect(customerToken, 'customer');
  const admin = await connect(adminToken, 'admin');

  check(
    'the customer joins only their own room',
    customer.info.rooms.some((r) => r.startsWith('user:')) &&
      !customer.info.rooms.includes('admins'),
    customer.info.rooms.join(', '),
  );
  check(
    'the admin joins the dashboard room as well',
    admin.info.rooms.includes('admins'),
    admin.info.rooms.join(', '),
  );

  console.log('\n=== 2. a new order appears on the dashboard, with no refresh ===');

  const adminSawOrder = waitFor(admin.socket, 'order.created');
  const customerSawOrder = waitFor(customer.socket, 'order.created', 3000);

  const placed = await call('POST', '/orders', {
    token: customerToken,
    body: { items: [{ productId: 7, quantity: 1 }] },
  });
  check('the order was accepted', placed.status === 201, String(placed.status));

  const onDashboard = await adminSawOrder;
  check(
    'the admin received order.created',
    Boolean(onDashboard) && onDashboard.orderNumber === placed.body.orderNumber,
    onDashboard ? JSON.stringify(onDashboard).slice(0, 110) : 'nothing arrived',
  );
  check(
    'the customer did NOT receive the dashboard feed',
    (await customerSawOrder) === null,
  );

  console.log('\n=== 3. a status change reaches the order owner, with no refresh ===');

  const customerSawStatus = waitFor(customer.socket, 'order.status.changed');

  const changed = await call('PATCH', `/orders/${placed.body.id}/status`, {
    token: adminToken,
    body: { status: 'CONFIRMED' },
  });
  check('the admin changed the status', changed.status === 200, String(changed.status));

  const update = await customerSawStatus;
  check(
    'the customer received order.status.changed',
    Boolean(update) && update.status === 'CONFIRMED',
    update ? JSON.stringify(update) : 'nothing arrived',
  );
  check(
    'the payload carries the previous status too',
    Boolean(update) && update.previousStatus === 'PENDING',
    update ? `${update.previousStatus} -> ${update.status}` : '',
  );

  customer.socket.close();
  admin.socket.close();

  console.log(
    `\n================  ${failures === 0 ? 'ALL REAL-TIME CHECKS PASSED' : `${failures} CHECK(S) FAILED`}  ================\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('\nREAL-TIME DEMO FAILED:', error.message);
  process.exit(1);
});
