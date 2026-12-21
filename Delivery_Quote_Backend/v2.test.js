'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.STRIPE_SECRET_KEY = 'sk_test_simulated';
const { calculateAuthoritativeQuote: calc, customerQuote } = require('./server');
const { inside, distances, route } = require('./travel');
const { validate } = require('./operations');
const { pack, VAN } = require('./freight');
const rules = { ...require('./policy.json'), vanApproved: true };
const trip = { totalMiles: 10, pickupMiles: 5, approach: 10, drive: 30, back: 20, driven: 30 };
const box = { weight: 10, qty: 1, length: 10, width: 10, height: 10, unit: 'inches' };
const service = {
  vehicleType: VAN,
  pickupDate: '2035-01-10',
  pickupTime: '10:00',
  deliveryDate: '2035-01-10',
  deliveryTime: '18:00',
};
function quote(pkg = {}, details = {}, policy = {}, travel = {}, disabled = new Set()) {
  return calc(
    {
      packagesData: [{ ...box, ...pkg }],
      serviceDetails: { ...service, ...details },
      stopsData: [{ loadUnload: 'customer' }, { loadUnload: 'customer' }],
    },
    { version: 1, rules: { ...rules, ...policy } },
    { ...trip, ...travel },
    disabled,
  );
}
for (const [length, width, height, unit] of [
  [72, 48, 0.5, 'inches'],
  [48, 0.5, 72, 'inches'],
  [6, 4, 1 / 24, 'feet'],
]) {
  test('sign ' + [length, width, height], () => {
    const q = quote({ length, width, height, unit, desc: 'Sign' });
    assert.equal(q.shipmentClass, 'Large Freight');
    assert.equal(q.total, 75);
    assert.equal(q.recommendedVehicle, VAN);
  });
}
test('small and oversized rates, pickup after minimum, wait and hourly floors', () => {
  assert.equal(quote().total, 35);
  assert.equal(quote({ length: 130 }).total, 95);
  assert.equal(quote({}, {}, {}, { pickupMiles: 15 }).total, 50);
  assert.equal(
    quote({}, { waitMinutes: 25 }, { fees: { ...rules.fees, waitingPerMinute: 2 } }).total,
    55,
  );
  assert.equal(quote({}, {}, { fees: { ...rules.fees, minPerHour: 60 } }).total, 110);
});
test('customer quote includes pickup travel and the minimum in delivery service', () => {
  const internal = quote({}, {}, {}, { pickupMiles: 15 });
  const publicResult = customerQuote(internal);
  assert.equal(publicResult.total, internal.total);
  assert.equal(
    publicResult.breakdown.deliveryService,
    Number((internal.breakdown.mileageCost + internal.breakdown.pickupFee + internal.breakdown.minimumAdjustment).toFixed(2)),
  );
  assert.equal(Object.hasOwn(publicResult, 'pickupMiles'), false);
  assert.equal(Object.hasOwn(publicResult.breakdown, 'pickupFee'), false);
  assert.equal(Object.hasOwn(publicResult.breakdown, 'mileageCost'), false);
  assert.equal(Object.hasOwn(publicResult.breakdown, 'minimumAdjustment'), false);
});
test('eligibility and input validation', () => {
  for (const pkg of [
    { weight: 0 },
    { qty: 1.3 },
    { qty: 100 },
    { width: 145 },
    { palletized: true },
    { height: 71, position: 'upright' },
    { position: 'bad' },
  ])
    assert.throws(() => quote(pkg));
  assert.equal(quote({ height: 71 }).recommendedVehicle, VAN);
  assert.throws(() => quote({}, { vehicleType: 'box_truck' }));
  assert.throws(() => quote({}, { vehicleType: 'suv' }));
  assert.throws(() => quote({}, {}, {}, {}, new Set([VAN])));
  assert.throws(() => quote({}, {}, { vanApproved: false }));
  assert.equal(quote({ palletized: true, equipment: true }).shipmentClass, 'Large Freight');
});
test('non-stackable loads and old pair regressions', () => {
  const pkg = { length: 100, width: 45, height: 25, qty: 2, position: 'flat' };
  assert.throws(() => quote({ ...pkg, noStack: true }));
  assert.equal(quote(pkg).recommendedVehicle, VAN);
  for (const [x, y, z, ...space] of [
    [38, 23, 19, 48, 36, 24],
    [50, 31, 25, 72, 48, 36],
    [62, 36, 31, 96, 60, 48],
    [70, 46, 34, 120, 65, 55],
    [121, 40, 37, 144, 72, 70],
    [145, 49, 45, 192, 88, 84],
  ]) {
    const item = {
      options: [
        [x, y, z],
        [x, z, y],
        [y, x, z],
        [y, z, x],
        [z, x, y],
        [z, y, x],
      ],
    };
    assert.ok(pack([item], space));
    assert.ok(!pack([item, item], space));
  }
});
test('Eastern time, calendar and travel buffer', () => {
  assert.equal(quote().slot.start, '2035-01-10T14:40:00.000Z');
  assert.throws(() => quote({}, {}, { blockedDates: [service.pickupDate] }));
  assert.throws(() => quote({}, {}, { weekly: [[3, '09:30', '09:45']] }));
  assert.throws(() => quote({}, { deliveryTime: '10:59' }));
  assert.throws(() => quote({}, {}, { hours: ['10:00', '17:00'] }));
  assert.throws(() => quote({}, { pickupDate: '2020-01-01' }));
});
test('territory and long multi-stop routes', () => {
  const legs = (...miles) => miles.map((x) => ({ distanceMeters: x * 1609.344, duration: '600s' }));
  assert.ok(inside([-82.45, 27.95], rules.boundary));
  assert.ok(!inside([-81.38, 28.54], rules.boundary));
  assert.equal(distances(legs(15, 50, 50, 45), rules).totalMiles, 100);
  assert.equal(distances(legs(10, 80, 80, 20), rules).totalMiles, 160);
  assert.throws(() => distances(legs(100.01, 2, 1), rules));
  assert.throws(() => distances([], rules));
});
test('zero-mile routes accept omitted Google default fields', async () => {
  assert.equal(
    distances([{}, { distanceMeters: 1609.344, duration: '180s' }, {}], rules).totalMiles,
    1,
  );
  process.env.ROUTES_SERVER_KEY = 'test';
  process.env.DISPATCH_ORIGIN = 'test';
  const provider = async (url) => {
    if (url.includes('geocode'))
      return Response.json({
        results: [{
          place_id: 'base',
          geometry: { location_type: 'ROOFTOP', location: { lng: -82.45, lat: 27.95 } },
        }],
      });
    if (url.includes('computeRouteMatrix'))
      return Response.json([
        { destinationIndex: 0, condition: 'ROUTE_EXISTS' },
        { destinationIndex: 1, condition: 'ROUTE_EXISTS', distanceMeters: 1609.344 },
      ]);
    return Response.json({ routes: [{ legs: [{}, { distanceMeters: 1609.344, duration: '180s' }, {}] }] });
  };
  const result = await route([{ address: 'base' }, { address: 'other' }], rules, provider);
  assert.equal(result.pickupMiles, 0);
  assert.equal(result.totalMiles, 1);
  assert.equal(result.driven, 1);
});
test('server geocodes every stop and fails closed on a bad address', async () => {
  process.env.ROUTES_SERVER_KEY = 'test';
  process.env.DISPATCH_ORIGIN = 'test';
  const mock = async (url) => ({
    ok: true,
    json: async () => ({
      results: [
        {
          place_id: 'p',
          geometry: {
            location_type: 'ROOFTOP',
            location: { lng: url.includes('outside') ? -80 : -82.45, lat: 27.95 },
          },
        },
      ],
    }),
  });
  await assert.rejects(
    route([{ address: 'inside' }, { address: 'outside' }, { address: 'inside' }], rules, mock),
    /address is outside our service area.*stop 2/,
  );
  const provider = (meters) => async (url) => {
    if (url.includes('geocode')) return mock(url);
    if (url.includes('computeRouteMatrix'))
      return Response.json(
        [2, 1, 0].map((destinationIndex) => ({
          destinationIndex,
          condition: 'ROUTE_EXISTS',
          distanceMeters: destinationIndex === 1 ? meters : 10000,
        })),
      );
    return Response.json({
      routes: [
        { legs: [5, 80, 80, 20].map((d) => ({ distanceMeters: d * 1609.344, duration: '360s' })) },
      ],
    });
  };
  const stops = ['inside', 'inside', 'inside'].map((address) => ({ address }));
  const allowed = rules;
  assert.equal((await route(stops, allowed, provider(160934))).totalMiles, 160);
  await assert.rejects(route(stops, allowed, provider(160935)), /Stop 2 exceeds/);
  await assert.rejects(
    route([{ address: 'outside' }, { address: 'inside' }], allowed, provider(100)),
    /address is outside our service area.*stop 1/,
  );
});
test('outside addresses share one message across states and countries', async () => {
  process.env.ROUTES_SERVER_KEY = 'test';
  process.env.DISPATCH_ORIGIN = 'test';
  const provider = async (url) => {
    assert.ok(url.includes('/geocode/json?'), 'outside-area stops must fail before routing');
    const query = new URL(url).searchParams;
    assert.equal(query.has('components'), false);
    const address = query.get('address');
    if (address.includes('Missing')) return Response.json({ results: [] });
    const outside = address.includes('Atlanta') || address.includes('Toronto');
    const location = address.includes('Atlanta')
      ? { lng: -84.388, lat: 33.75 }
      : address.includes('Toronto')
        ? { lng: -79.38, lat: 43.65 }
        : { lng: -82.45, lat: 27.95 };
    const result = {
      place_id: outside ? 'outside' : 'tampa',
      geometry: {
        location_type: outside ? 'GEOMETRIC_CENTER' : 'ROOFTOP',
        location,
      },
    };
    return Response.json({
      results: address.includes('Atlanta') ? [result, { ...result, place_id: 'outside-2' }] : [result],
    });
  };
  for (const address of [
    '55 Trinity Avenue SW, Atlanta, GA 30303',
    '100 Queen St W, Toronto, ON M5H 2N2, Canada',
  ]) {
    await assert.rejects(
      route([{ address: 'Tampa, FL' }, { address }], rules, provider),
      /address is outside our service area.*stop 2/,
    );
    await assert.rejects(
      route([{ address }, { address: 'Tampa, FL' }], rules, provider),
      /address is outside our service area.*stop 1/,
    );
  }
  await assert.rejects(
    route([{ address: 'Missing address' }, { address: 'Tampa, FL' }], rules, provider),
    /Confirm the street address for stop 1/,
  );
});
test('policy bounds', () => {
  validate(rules);
  for (const p of [
    { maxBaseMiles: 101 },
    { door: [0, 1] },
    { fees: {} },
    { tiers: [] },
    { weekly: [[9, '09:00', '10:00']] },
  ])
    assert.throws(() => validate({ ...rules, ...p }));
});

test('approved boundary and independent rear opening and wheel-well limits', () => {
  const policy = require('./policy.json');
  assert.equal(policy.territoryApproved, true);
  assert.equal(policy.vanApproved, false);
  validate(policy);
  assert.throws(() => validate({ ...policy, door: [62, 70] }));
  const upright = { length: 80, width: 55.8, height: 70.5, position: 'upright' };
  assert.equal(quote(upright).recommendedVehicle, VAN);
  assert.throws(() => quote({ ...upright, width: 56 }), /cargo or door/);
  assert.throws(() => quote({ ...upright, height: 70.6 }), /cargo or door/);
  assert.throws(() => quote(upright, {}, { door: [54, 70.5] }), /cargo or door/);
});

test('packing search distinguishes fit, no fit and an exhausted search', () => {
  const cube = { options: [[10, 10, 10]], floor: true };
  assert.equal(pack(Array(25).fill(cube), [50, 50, 10]), true);
  assert.equal(pack([cube, cube], [10, 10, 10]), false);
  assert.equal(pack(Array(26).fill(cube), [50, 50, 10]), null);
});

test('an exhausted search on a cheaper class goes to review instead of a higher price', () => {
  const { classify } = require('./freight');
  const tiers = rules.tiers.map((t) => [...t]);
  tiers[0] = ['Small Parcel', 35, 2.5, 3500, 420, 50, 50, 10];
  const pkgs = [{ length: 10, width: 10, height: 10, unit: 'inches', qty: 26, noStack: true, desc: 'box' }];
  assert.throws(
    () => classify(pkgs, { totalWeight: 26, totalVolumeCubicFeet: 15 }, { ...rules, tiers }),
    /Shipment class needs dispatch review/,
  );
});

test('total volume limit comes from the largest configured class', () => {
  const { classify } = require('./freight');
  const tiers = rules.tiers.map((t) => [...t]);
  tiers[4][4] = 300;
  const pkgs = [{ length: 10, width: 10, height: 10, unit: 'inches', qty: 1, desc: 'box' }];
  assert.throws(
    () => classify(pkgs, { totalWeight: 10, totalVolumeCubicFeet: 301 }, { ...rules, tiers }),
    /exceeds the available van capacity/,
  );
});

test('payment after a released hold is kept for dispatch review', async () => {
  const { paid } = require('./booking');
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      return { rowCount: 0, rows: [] };
    },
  };
  const lead = {
    quote_id: 'XN-20350110-ABCDEF',
    calculated_quote: '75',
    stripe_session_id: 'cs_test_1',
    lead_payload: { verification: {} },
  };
  const session = { id: 'cs_test_1', currency: 'usd', amount_total: 7500, payment_intent: 'pi_1' };
  assert.equal(await paid(client, lead, session), 'review');
  assert.match(queries.at(-1), /state NOT IN \('HELD','PAID'\)/);
  client.query = async () => ({ rowCount: 1, rows: [] });
  assert.equal(await paid(client, lead, session), 'booked');
  assert.equal(await paid(client, { ...lead, payment_status: 'PAID' }, session), false);
  await assert.rejects(paid(client, lead, { ...session, amount_total: 1 }), /mismatch/);
});

test('dispatch alert flags a paid booking without a held time', () => {
  const { buildBookingNotification } = require('./pushover');
  const lead = { calculatedQuote: 75, serviceDetails: { vehicleType: VAN } };
  assert.match(buildBookingNotification(lead, { needsReview: true }).title, /^PAID - TIME NOT HELD/);
  assert.match(buildBookingNotification(lead, {}).title, /^LOAD PAID & BOOKED/);
});
