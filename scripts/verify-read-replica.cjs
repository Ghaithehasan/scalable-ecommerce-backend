'use strict';
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { ConfigService } = require('@nestjs/config');
const source = require('../dist/data-source.js').default;
const {
  ReplicaReadService,
} = require('../dist/common/database/replica-read.service.js');
const { OrderEntity } = require('../dist/orders/entities/order.entity.js');

function replicaClient() {
  return new Client({
    host: process.env.DB_REPLICA_HOST,
    port: 5432,
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE,
    connectionTimeoutMillis: 1000,
    statement_timeout: 5000,
  });
}
async function login() {
  const response = await fetch('http://127.0.0.1:3000/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'perf.v1.manager@example.com',
      password: process.env.REPLICA_DEMO_PASSWORD,
    }),
  });
  assert.equal(response.status, 200, `Login HTTP ${response.status}`);
  return { Authorization: `Bearer ${(await response.json()).accessToken}` };
}
async function api(path, headers, options = {}) {
  const response = await fetch(`http://127.0.0.1:3000${path}`, {
    ...options,
    headers: { ...headers, ...options.headers },
  });
  assert(
    response.ok,
    `${options.method || 'GET'} ${path}: HTTP ${response.status}`,
  );
  return response.status === 204 ? null : response.json();
}
async function main() {
  assert.equal(process.env.DB_HOST, 'postgres', 'Local Docker only');
  assert.equal(
    process.env.DB_REPLICA_HOST,
    'postgres-replica',
    'Local Docker only',
  );
  await source.initialize();
  const router = new ReplicaReadService(source, new ConfigService(process.env));
  const repository = source.getRepository(OrderEntity);
  const role = () =>
    router.read(repository, async (repo) => {
      const [state] = await repo.manager.query(
        'SELECT pg_is_in_recovery() AS standby, inet_server_addr()::text AS address',
      );
      return state;
    });
  try {
    const mode = process.env.REPLICA_CHECK_MODE || 'normal';
    if (mode === 'normal') {
      let selected;
      for (let attempt = 0; attempt < 40; attempt++) {
        selected = await role();
        if (selected.standby) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(
        selected.standby,
        true,
        'Read did not reach a caught-up replica',
      );
      const [{ count: primaryCount }] = await source.query(
        'SELECT count(*)::int FROM orders',
      );
      const replicaCount = await router.read(repository, (repo) =>
        repo.count(),
      );
      assert(primaryCount >= 500000);
      assert.equal(replicaCount, primaryCount);
      const client = replicaClient();
      await client.connect();
      let readOnlyCode;
      try {
        await client.query('BEGIN');
        try {
          await client.query('UPDATE categories SET name = name WHERE false');
        } catch (error) {
          readOnlyCode = error.code;
        }
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
      assert.equal(readOnlyCode, '25006');
      console.log(
        JSON.stringify({
          mode,
          valid: true,
          selectedServerIsReplica: selected.standby,
          address: selected.address,
          primaryOrders: primaryCount,
          replicaOrders: replicaCount,
          rejectedWriteSqlState: readOnlyCode,
        }),
      );
    } else if (mode === 'lagged') {
      const headers = await login();
      let fixture;
      try {
        fixture = await api('/categories', headers, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `000 Replica probe ${randomUUID()}` }),
        });
        const client = replicaClient();
        await client.connect();
        let replicaRows;
        try {
          replicaRows = (
            await client.query('SELECT id FROM categories WHERE id = $1', [
              fixture.id,
            ])
          ).rows.length;
        } finally {
          await client.end();
        }
        assert.equal(
          replicaRows,
          0,
          'The replica is not paused behind the write',
        );
        const selected = await role();
        assert.equal(selected.standby, false);
        const list = await api('/categories?limit=100', headers);
        assert(
          list.data.some((category) => category.id === fixture.id),
          'New category was not immediately visible',
        );
        const orders = await api('/orders?page=1&limit=20', headers);
        assert(orders.meta.total >= 500000 && orders.data.length === 20);
        console.log(
          JSON.stringify({
            mode,
            valid: true,
            newCategoryId: fixture.id,
            rowExistsOnPausedReplica: false,
            selectedServerIsReplica: false,
            immediateHttpReadSawOwnWrite: true,
            ordersRouteStatus: 200,
          }),
        );
      } finally {
        if (fixture)
          await api(`/categories/${fixture.id}`, headers, { method: 'DELETE' });
      }
    } else if (mode === 'outage') {
      const selected = await role();
      assert.equal(selected.standby, false);
      const headers = await login();
      const list = await api('/categories', headers);
      const orders = await api('/orders?page=1&limit=20', headers);
      assert(Array.isArray(list.data));
      assert(orders.meta.total >= 500000 && orders.data.length === 20);
      console.log(
        JSON.stringify({
          mode,
          valid: true,
          selectedServerIsReplica: false,
          categoriesHttp: 200,
          ordersHttp: 200,
        }),
      );
    } else throw new Error('Unexpected check mode');
  } finally {
    await router.onModuleDestroy();
    await source.destroy();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
