// Dedicated, disposable localhost cluster only. No calls to live providers.
'use strict';
const assert = require('node:assert/strict');
const url = process.env.XN_TEST_DB;
assert.equal(url, 'postgres://xn_test@127.0.0.1:54987/postgres');
Object.assign(process.env, {
  DATABASE_URL: url,
  STRIPE_SECRET_KEY: 'sk_test_local',
  STRIPE_WEBHOOK_SECRET: 'local',
  VEHICLE_ADMIN_TOKEN: 'test',
  YOUR_WEBSITE_URL: 'http://localhost:3000',
  DISPATCH_ORIGIN: 'mock',
  ROUTES_SERVER_KEY: 'mock',
  NODE_ENV: 'test',
});
require('./email-domain').emailDomainAcceptsMail = async () => true;
require('./pushover').sendQuoteNotification = async () => ({ sent: true });
require('./pushover').sendBookingNotification = async () => ({ sent: true });
const http = global.fetch;
global.fetch = async (url) => {
  if (url.startsWith('https://maps.googleapis.com/'))
    return Response.json({
      results: [
        {
          place_id: 'test',
          geometry: {
            location_type: 'ROOFTOP',
            location: { lat: 27.95, lng: url.includes('outside') ? -80 : -82.45 },
          },
        },
      ],
    });
  if (url.includes('computeRouteMatrix'))
    return Response.json(
      [0, 1].map((destinationIndex) => ({
        destinationIndex,
        condition: 'ROUTE_EXISTS',
        distanceMeters: 2000,
      })),
    );
  if (url.startsWith('https://routes.googleapis.com/'))
    return Response.json({
      routes: [
        { legs: [2000, 16093, 20000].map((distanceMeters) => ({ distanceMeters, duration: '600s' })) },
      ],
    });
  throw new Error('Unexpected network request');
};
const { app, pool, stripe, reconcileHolds, ensureLeadsTableExists } = require('./server');
const sessions = new Map();
const runId = Date.now().toString();
stripe.checkout.sessions.create = async (data, { idempotencyKey: key }) => {
  if (!sessions.has(key))
    sessions.set(key, {
      ...data,
      id: 'cs_test_' + runId + sessions.size,
      url: 'https://checkout.invalid/' + sessions.size,
      currency: 'usd',
      amount_total: data.line_items[0].price_data.unit_amount,
      payment_intent: 'pi_' + runId + sessions.size,
      payment_status: 'paid',
    });
  return sessions.get(key);
};
const input = {
  contactDetails: { name: 'Test', email: 'test@example.com' },
  stopsData: ['a', 'b'].map((address) => ({ address, loadUnload: 'customer' })),
  packagesData: [
    { length: 72, width: 48, height: 0.5, weight: 10, unit: 'inches', qty: 1, desc: 'sign' },
  ],
  totalMiles: 1234,
  serviceDetails: {
    vehicleType: 'cargo_van_high_roof',
    pickupDate: '2035-01-10',
    pickupTime: '10:00',
    deliveryDate: '2035-01-10',
    deliveryTime: '18:00',
  },
};
let server;
async function call(path, body, headers = {}, method = 'POST') {
  const r = await http('http://127.0.0.1:10000/' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.text();
  if (r.status >= 500) console.error('HTTP', r.status, data.slice(0, 180));
  return { status: r.status, data: data.startsWith('{') ? JSON.parse(data) : data };
}
async function webhook(type, object, id) {
  const payload = { type, id: id + runId, created: Math.floor(Date.now() / 1000), data: { object } };
  return call('stripe-webhook', payload, {
    'stripe-signature': stripe.webhooks.generateTestHeaderString({
      payload: JSON.stringify(payload),
      secret: 'local',
    }),
  });
}
async function run() {
  await ensureLeadsTableExists();
  await ensureLeadsTableExists();
  const db = require('./operations');
  const policy = await db.current(pool);
  const rules = { ...require('./policy.json'), territoryApproved: true, vanApproved: true };
  server = app.listen(10000, '127.0.0.1');
  const auth = { Authorization: 'Bearer test' };
  assert.equal((await call('admin/policy', null, {}, 'GET')).status, 401);
  assert.equal(
    (await call('admin/policy', { version: policy.version, rules }, auth, 'PUT')).status,
    200,
  );
  assert.equal(
    (await call('admin/policy', { version: policy.version, rules }, auth, 'PUT')).status,
    409,
  );
  const date = new Date(Date.UTC(2035, 0, 10 + policy.version));
  input.serviceDetails.pickupDate = input.serviceDetails.deliveryDate = date.toISOString().slice(0, 10);
  let q = (await call('calculate-quote', input)).data.quote;
  assert.equal(q.total, 75);
  assert.equal(q.totalMiles, 10);
  async function save() {
    const body = { ...input, calculatedQuote: q.total, quoteVersion: q.quoteVersion };
    const saved = await call('log-calculated-quote', body);
    assert.equal(saved.status, 200);
    return { ...body, quoteId: saved.data.quoteId };
  }
  const [a, b] = await Promise.all([save(), save()]);
  const pay = (x) => call('create-checkout-session', x);
  assert.equal((await pay({ ...a, packagesData: [{ ...a.packagesData[0], weight: 11 }] })).status, 409);
  const results = await Promise.all([pay(a), pay(b)]);
  assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
  const winner = results[0].status === 200 ? a : b;
  assert.equal((await pay(winner)).status, 200);
  assert.equal(sessions.size, 1);
  const session = [...sessions.values()][0];
  const paid = 'checkout.session.completed';
  assert.equal((await webhook(paid, { ...session, amount_total: 1 }, 'bad')).status, 500);
  for (const id of ['one', 'one', 'two']) assert.equal((await webhook(paid, session, id)).status, 200);
  assert.equal((await pay(winner)).status, 409);
  const status = async () =>
    (await call('booking-status?session_id=' + session.id, null, {}, 'GET')).data;
  assert.equal((await status()).payment_status, 'PAID');
  await webhook(
    'charge.refunded',
    { payment_intent: session.payment_intent, refunded: false },
    'refund1',
  );
  assert.equal((await status()).payment_status, 'PARTIAL_REFUND');
  await webhook('checkout.session.expired', session, 'lateExpiry');
  assert.equal((await status()).payment_status, 'PARTIAL_REFUND');
  assert.equal((await status()).booking_status, 'BOOKED');
  assert.match((await pay(winner === a ? b : a)).data.error, /Van already reserved/);
  await webhook(
    'charge.refunded',
    { payment_intent: session.payment_intent, refunded: true },
    'refund2',
  );
  assert.equal((await status()).payment_status, 'REFUNDED');
  const other = winner === a ? b : a;
  assert.equal((await pay(other)).status, 200);
  assert.equal(
    (await webhook('checkout.session.expired', [...sessions.values()][1], 'expired')).status,
    200,
  );
  assert.equal((await call('calculate-quote', input)).status, 200);
  const cancelled = await save();
  assert.equal((await pay(cancelled)).status, 200);
  const id = [...sessions.values()].at(-1).id;
  stripe.checkout.sessions.expire = async (key) => ({ id: key, status: 'expired' });
  assert.equal((await call('cancel-checkout', { sessionId: id })).status, 200);
  assert.equal((await call('cancel-checkout', { sessionId: id })).status, 409);
  const missed = await save();
  assert.equal((await pay(missed)).status, 200);
  const stale = [...sessions.values()].at(-1);
  stripe.checkout.sessions.retrieve = async () => ({
    ...stale,
    status: 'expired',
    payment_status: 'unpaid',
  });
  await pool.query('UPDATE xn_slots SET expires_at=now() WHERE quote_id=$1', [missed.quoteId]);
  await reconcileHolds();
  assert.equal((await call('calculate-quote', input)).status, 200);
  const timed = await save();
  await pool.query(
    "UPDATE leads SET lead_payload=jsonb_set(lead_payload,'{expiresAt}',to_jsonb('2020-01-01'::text)) WHERE quote_id=$1",
    [timed.quoteId],
  );
  assert.equal((await pay(timed)).status, 409);
  const old = await save();
  assert.equal(
    (await call('admin/policy', { version: policy.version + 1, rules }, auth, 'PUT')).status,
    200,
  );
  assert.equal((await pay(old)).status, 409);
  q = (await call('calculate-quote', input)).data.quote;
  const retry = await save();
  const create = stripe.checkout.sessions.create;
  stripe.checkout.sessions.create = async () => { throw new Error('Simulated outage'); };
  assert.equal((await pay(retry)).status, 500);
  await pool.query('UPDATE xn_slots SET expires_at=now() WHERE quote_id=$1', [retry.quoteId]);
  await reconcileHolds();
  stripe.checkout.sessions.create = create;
  assert.equal((await pay(retry)).status, 200);
  const late = [...sessions.values()].at(-1);
  await webhook('checkout.session.expired', late, 'released');
  assert.equal((await webhook(paid, late, 'latePaid')).status, 200);
  const review = (await call('booking-status?session_id=' + late.id, null, {}, 'GET')).data;
  assert.equal(review.payment_status, 'PAID');
  assert.equal(review.booking_status, 'DISPATCH_REVIEW');
  assert.equal((await call('calculate-quote', input)).status, 200);
  console.log('Integration checks passed');
  if (process.env.XN_BROWSER) await require('./browser-check.cjs')(http, input);
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    server?.close();
    await pool.end();
  });
