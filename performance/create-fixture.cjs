// Invoked inside the selected local application container by run-create.cjs.
const { Client } = require('pg');
const input = globalThis.CREATE_BENCH_INPUT;
if (process.env.DB_HOST !== 'postgres') throw new Error('Local Docker only');
const client = new Client({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
});
async function main() {
  await client.connect();
  try {
    if (input.mode === 'occupied') {
      const result = await client.query(
        'SELECT product_id::text FROM inventory_stock',
      );
      return { occupied: result.rows.map((row) => row.product_id) };
    }
    if (input.mode === 'catalogue') {
      const { rows: users } = await client.query(
        'SELECT id, role FROM users WHERE email=$1',
        [input.email],
      );
      if (users.length !== 1 || users[0].role !== 'CUSTOMER')
        throw new Error('Performance customer account is required');
      await client.query('BEGIN');
      try {
        let categories;
        if (input.stockRace) {
          await client.query(
            "INSERT INTO categories (name,slug,is_active) VALUES ('Stock race demo','local-stock-race-demo',true) ON CONFLICT (slug) DO NOTHING",
          );
          ({ rows: categories } = await client.query(
            "SELECT id FROM categories WHERE slug='local-stock-race-demo'",
          ));
          const { rows: existing } = await client.query(
            "SELECT id,price,is_active FROM products WHERE category_id=$1 AND description='local-stock-race-demo' ORDER BY id",
            [categories[0].id],
          );
          if (existing.length) {
            if (
              existing.length !== 1 ||
              Number(existing[0].price) !== 19.99 ||
              !existing[0].is_active
            )
              throw new Error(
                'Race demo product was changed; inspect it before testing',
              );
            await client.query('COMMIT');
            return { products: [existing[0].id], userId: users[0].id };
          }
        } else {
          ({ rows: categories } = await client.query(
            'INSERT INTO categories (name, slug, is_active) VALUES ($1,$2,true) RETURNING id',
            ['Create benchmark', input.runId],
          ));
        }
        const products = [];
        const occupied = new Set(input.occupied);
        while (products.length < (input.stockRace ? 1 : 8)) {
          const { rows: sequence } = await client.query(
            "SELECT nextval(pg_get_serial_sequence('products','id'))::int AS id",
          );
          const id = sequence[0].id;
          if (occupied.has(String(id))) continue;
          await client.query(
            'INSERT INTO products (id,name,description,price,category_id,is_active) VALUES ($1,$2,$3,19.99,$4,true)',
            [
              id,
              input.stockRace
                ? 'Stock race demo (10 units)'
                : `Write benchmark product ${products.length + 1}`,
              input.stockRace ? 'local-stock-race-demo' : input.runId,
              categories[0].id,
            ],
          );
          products.push(id);
        }
        await client.query('COMMIT');
        return { products, userId: users[0].id };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    if (input.mode === 'stock') {
      if (
        input.stockRace &&
        (input.products.length !== 1 || input.quantity !== 10)
      )
        throw new Error(
          'Race stock reset must target one demo product and 10 units',
        );
      await client.query('BEGIN');
      try {
        for (const id of input.products)
          await client.query(
            'INSERT INTO inventory_stock (product_id,available_quantity) VALUES ($1,$2)' +
              (input.stockRace
                ? ' ON CONFLICT (product_id) DO UPDATE SET available_quantity=EXCLUDED.available_quantity'
                : ''),
            [id, input.quantity],
          );
        await client.query('COMMIT');
        return { initialStock: input.quantity * input.products.length };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    if (input.mode === 'verify-main') {
      const { rows } = await client.query(
        `SELECT op.id, op.order_id, op.status,
        o.user_id, o.total_amount, count(i.id)::int AS lines,
        COALESCE(bool_and(i.quantity=1 AND i.unit_price=19.99 AND i.product_id=ANY($2::int[])),false) AS valid_items
        FROM inventory_order_operations op LEFT JOIN orders o ON o.id=op.order_id
        LEFT JOIN order_items i ON i.order_id=o.id
        WHERE op.idempotency_key LIKE $1 GROUP BY op.id,o.id`,
        [input.runId + ':%', input.products],
      );
      const completed = rows.filter((r) => r.status === 'COMPLETED');
      const cancelled = rows.filter(
        (r) => r.status === 'CANCELLED' && r.order_id === null,
      );
      return {
        operations: rows.length,
        createdOrders: completed.length,
        cancelled: cancelled.length,
        reservationIds: completed.map((r) => r.id),
        orderIds: completed.map((r) => r.order_id),
        valid:
          rows.length === (input.attempts ?? input.expected) &&
          completed.length === input.expected &&
          cancelled.length ===
            (input.attempts ?? input.expected) - input.expected &&
          completed.every(
            (r) =>
              r.status === 'COMPLETED' &&
              r.user_id === input.userId &&
              Number(r.total_amount) === 19.99 &&
              r.lines === 1 &&
              r.valid_items,
          ) &&
          new Set(completed.map((r) => r.order_id)).size === input.expected,
      };
    }
    if (input.mode === 'verify-stock') {
      const { rows: stock } = await client.query(
        'SELECT COALESCE(sum(available_quantity),0)::int AS remaining, COALESCE(bool_and(available_quantity>=0),false) AS nonnegative FROM inventory_stock WHERE product_id=ANY($1::bigint[])',
        [input.products],
      );
      const { rows: reservations } = await client.query(
        "SELECT count(*)::int AS count FROM inventory_reservations WHERE reservation_id=ANY($1::varchar[]) AND status='RESERVED'",
        [input.reservationIds],
      );
      const { rows: items } = await client.query(
        'SELECT count(*)::int AS count FROM inventory_reservation_items WHERE reservation_id=ANY($1::varchar[]) AND quantity=1 AND product_id=ANY($2::bigint[])',
        [input.reservationIds, input.products],
      );
      return {
        remaining: stock[0].remaining,
        consumed: input.initialStock - stock[0].remaining,
        valid:
          stock[0].nonnegative &&
          input.initialStock - stock[0].remaining === input.expected &&
          reservations[0].count === input.expected &&
          items[0].count === input.expected,
      };
    }
    throw new Error('Unknown fixture operation');
  } finally {
    await client.end();
  }
}
main()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
