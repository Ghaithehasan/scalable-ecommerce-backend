// Explicit LOCAL write benchmark. Creates dedicated catalogue/stock fixtures each run.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const dotenv = require('dotenv');
const { dockerExecutable, run, runK6, git } = require('./run.cjs');
const mainRoot = path.resolve(__dirname, '..');
const inventoryRoot = path.resolve(mainRoot, '../inventory-service');
async function main() {
  const args = { vus: 20, iterations: 10, label: 'create-orders' };
  const names = {
    '--vus': 'vus',
    '--iterations': 'iterations',
    '--label': 'label',
  };
  let build = false;
  let stockRace = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--build') build = true;
    else if (argv[i] === '--stock-race') stockRace = true;
    else if (names[argv[i]] && argv[i + 1]) args[names[argv[i]]] = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  args.vus = Number(args.vus);
  args.iterations = Number(args.iterations);
  if (
    !Number.isInteger(args.vus) ||
    args.vus < 1 ||
    args.vus > 40 ||
    !Number.isInteger(args.iterations) ||
    args.iterations < 1 ||
    args.iterations > 50 ||
    args.vus * args.iterations > 2000 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(args.label)
  )
    throw new Error(
      'Use --vus 1..40, --iterations 1..50, total <=2000, and a simple label',
    );
  const local = fs.existsSync(path.join(mainRoot, '.env'))
    ? dotenv.parse(fs.readFileSync(path.join(mainRoot, '.env')))
    : {};
  if (stockRace && args.vus * args.iterations < 10)
    throw new Error('Stock race needs at least 10 requests');
  const env = {
    ...process.env,
    K6_CREATE_EMAIL:
      process.env.K6_CREATE_EMAIL || 'perf.v1.customer001@example.com',
    K6_CREATE_PASSWORD:
      process.env.K6_CREATE_PASSWORD ||
      process.env.K6_MANAGER_PASSWORD ||
      local.K6_CREATE_PASSWORD ||
      local.K6_MANAGER_PASSWORD,
    CREATE_VUS: String(args.vus),
    CREATE_ITERATIONS: String(args.iterations),
    CREATE_STOCK_RACE: stockRace ? '1' : '0',
    K6_LABEL: args.label,
  };
  if (!env.K6_CREATE_PASSWORD)
    throw new Error(
      'Set K6_CREATE_PASSWORD to the performance customer seed password',
    );
  const docker = dockerExecutable();
  const base = [
    'compose',
    '--project-directory',
    inventoryRoot,
    '-f',
    path.join(inventoryRoot, 'compose.local.yaml'),
  ];
  const overlay = [
    ...base,
    '-f',
    path.join(inventoryRoot, 'compose.performance.yaml'),
  ];
  const fixture = (service, input) => {
    const result = spawnSync(
      docker,
      [...base, 'exec', '-T', service, 'node', '-'],
      {
        cwd: mainRoot,
        env,
        encoding: 'utf8',
        windowsHide: true,
        input: `globalThis.CREATE_BENCH_INPUT=${JSON.stringify(input)};\n${fs.readFileSync(path.join(__dirname, 'create-fixture.cjs'), 'utf8')}`,
      },
    );
    if (result.error || result.status !== 0)
      throw new Error(
        `Fixture ${input.mode}: ${result.stderr || result.error?.message}`,
      );
    return JSON.parse(result.stdout.trim());
  };
  const runId = `cbench-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const expected = stockRace ? 10 : args.vus * args.iterations + 2;
  let active = false;
  try {
    run(docker, [...overlay, 'config', '--quiet'], env);
    if (build) run(docker, [...overlay, 'build', 'main-migrate'], env);
    run(
      docker,
      [...base, 'up', '-d', '--wait', 'redis', 'postgres-replica', 'inventory', 'rabbitmq', 'mailpit', 'worker'],
      env,
    );
    active = true;
    run(docker, [...overlay, 'up', '-d', '--no-deps', '--wait', 'api'], env);
    const occupied = fixture('inventory', { mode: 'occupied' }).occupied;
    const catalogue = fixture('api', {
      mode: 'catalogue',
      runId,
      email: env.K6_CREATE_EMAIL,
      occupied,
      stockRace,
    });
    const stock = fixture('inventory', {
      mode: 'stock',
      products: catalogue.products,
      quantity: stockRace ? 10 : expected + 10,
      stockRace,
    });
    env.CREATE_PRODUCT_IDS = JSON.stringify(catalogue.products);
    env.CREATE_RUN_ID = runId;
    console.log(
      `Local write fixtures: product IDs ${catalogue.products.join(', ')}; ${stock.initialStock} stock units. New orders/stock consumption are retained.`,
    );
    const apiId = run(docker, [...base, 'ps', '-q', 'api'], env, true);
    const apiImage = run(
      docker,
      ['inspect', '--format', '{{.Image}}', apiId],
      env,
      true,
    );
    const { code, report } = await runK6(
      docker,
      [
        ...overlay,
        'run',
        '--rm',
        '-T',
        '--no-deps',
        'k6',
        'run',
        '--quiet',
        '--no-color',
        '/scripts/create-orders.k6.js',
      ],
      env,
    );
    const result = report || {
      valid: false,
      error: 'k6 did not produce a report',
    };
    result.valid = code === 0 && result.valid === true;
    const db = fixture('api', {
      mode: 'verify-main',
      runId,
      products: catalogue.products,
      userId: catalogue.userId,
      expected,
      attempts: stockRace ? args.vus * args.iterations : expected,
    });
    const inventory = fixture('inventory', {
      mode: 'verify-stock',
      products: catalogue.products,
      reservationIds: db.reservationIds,
      initialStock: stock.initialStock,
      expected,
    });
    result.valid = result.valid && db.valid && inventory.valid;
    result.verification = {
      expectedOrdersIncludingWarmup: expected,
      createdOrders: db.createdOrders,
      cancelledOperations: db.cancelled,
      mainValid: db.valid,
      stockValid: inventory.valid,
      initialStock: stock.initialStock,
      remainingStock: inventory.remaining,
      consumedStock: inventory.consumed,
    };
    result.fixtures = { runId, productIds: catalogue.products };
    result.environment = {
      apiImage,
      appCommit: git(['rev-parse', 'HEAD']),
      worktreeDirty: !!git(['status', '--porcelain']),
      k6Image: 'grafana/k6:2.3.0',
    };
    result.k6ExitCode = code;
    fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
    const file = path.join(
      __dirname,
      'results',
      `${new Date().toISOString().replace(/[:.]/g, '-')}-create-${args.label}.json`,
    );
    fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n');
    console.log(
      `DB verification: ${db.createdOrders}/${expected} orders; stock consumed=${inventory.consumed}; remaining=${inventory.remaining}; valid=${result.valid}\nReport: ${file}`,
    );
    if (!result.valid)
      throw new Error('Invalid write benchmark; see saved report');
  } finally {
    if (active)
      run(docker, [...base, 'up', '-d', '--no-deps', '--wait', 'api'], env);
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
