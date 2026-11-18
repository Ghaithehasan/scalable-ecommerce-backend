const { test } = require('node:test');
const assert = require('node:assert/strict');
test('only the exact stock exhaustion conflict counts as an expected rejection', async () => {
  const { isStockRejection } = await import('./stock-race-contract.mjs');
  assert.equal(
    isStockRejection(
      409,
      { statusCode: 409, message: 'Insufficient stock for product 25' },
      25,
    ),
    true,
  );
  assert.equal(
    isStockRejection(
      409,
      { statusCode: 409, message: 'This operation is still processing' },
      25,
    ),
    false,
  );
  assert.equal(
    isStockRejection(
      409,
      { statusCode: 409, message: 'Insufficient stock for product 26' },
      25,
    ),
    false,
  );
  assert.equal(
    isStockRejection(
      429,
      { statusCode: 429, message: 'Too many requests' },
      25,
    ),
    false,
  );
  assert.equal(isStockRejection(500, null, 25), false);
});
test('race passes only with ten creations, all other requests rejected for stock, and no unexpected errors', async () => {
  const { validRaceCounts } = await import('./stock-race-contract.mjs');
  assert.equal(validRaceCounts(200, 10, 190, 0, 0, 200), true);
  assert.equal(validRaceCounts(200, 11, 189, 0, 0, 200), false);
  assert.equal(validRaceCounts(200, 9, 191, 0, 0, 200), false);
  assert.equal(validRaceCounts(199, 10, 189, 0, 0, 200), false);
  assert.equal(validRaceCounts(200, 10, 189, 1, 0, 200), false);
  assert.equal(validRaceCounts(200, 10, 190, 0, 1, 200), false);
});
