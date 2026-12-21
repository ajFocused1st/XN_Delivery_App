'use strict';
const mile = 1609.344;
function inside([x, y], ring) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i],
      [c, d] = ring[j];
    if (b > y !== d > y && x < a + ((c - a) * (y - b)) / (d - b)) hit = !hit;
  }
  return hit;
}
function outsideAreaError(index) {
  const kind = index === 0 ? 'pickup' : 'delivery';
  return new Error(
    'We\u2019re sorry, this ' + kind + ' address is outside our service area. Please check stop ' +
      (index + 1) + '.',
  );
}

function distances(legs, p) {
  if (!Array.isArray(legs) || legs.length < 3)
    throw new Error('Route unavailable. Verify addresses and retry.');
  // Routes API omits fields whose value is the protobuf default (zero).
  const normalized = legs.map((leg) => ({
    distanceMeters: leg?.distanceMeters === undefined ? 0 : leg.distanceMeters,
    duration: leg?.duration === undefined ? '0s' : leg.duration,
  }));
  if (
    legs.some((leg) => !leg || typeof leg !== 'object') ||
    normalized.some(
      (l) =>
        !Number.isFinite(l.distanceMeters) || l.distanceMeters < 0 || !/^\d+(\.\d+)?s$/.test(l.duration),
    )
  )
    throw new Error('Route unavailable. Verify addresses and retry.');
  const sum = (list) => list.reduce((n, l) => n + l.distanceMeters, 0);
  const delivery = normalized.slice(1, -1);
  const pickupMiles = normalized[0].distanceMeters / mile;
  if (pickupMiles > p.maxBaseMiles) throw new Error('Pickup exceeds the dispatch travel limit.');
  const minutes = (leg) => Math.ceil(parseFloat(leg.duration) / 60);
  return {
    pickupMiles,
    totalMiles: sum(delivery) / mile,
    driven: sum(normalized) / mile,
    approach: minutes(normalized[0]),
    drive: delivery.reduce((n, l) => n + minutes(l), 0),
    back: minutes(normalized.at(-1)),
  };
}

async function route(stops, p, request = fetch) {
  if (!p.territoryApproved) throw new Error('Service boundary awaiting verification. Contact dispatch.');
  const key = process.env.ROUTES_SERVER_KEY,
    base = process.env.DISPATCH_ORIGIN;
  if (!key || !base) throw new Error('Routing unavailable. Contact dispatch.');
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > 25)
    throw new Error('Enter 2 to 25 stops.');
  async function json(url, options) {
    try {
      const response = await request(url, { ...options, signal: AbortSignal.timeout(8000) });
      if (response.ok) return await response.json();
    } catch {}
    throw new Error('Routing unavailable. Retry shortly.');
  }
  const points = await Promise.all(
    stops.map(async (stop, i) => {
      const address = stop?.address;
      if (typeof address !== 'string' || !address.trim() || address.length > 400)
        throw new Error('Enter complete stop addresses.');
      const query = new URLSearchParams({
        address,
        key,
      });
      const data = await json('https://maps.googleapis.com/maps/api/geocode/json?' + query);
      const results = Array.isArray(data.results) ? data.results : [];
      const outside = (result) => {
        const { lng, lat } = result?.geometry?.location || {};
        return Number.isFinite(lng) && Number.isFinite(lat) && !inside([lng, lat], p.boundary);
      };
      // A location outside the polygon can be rejected before demanding street-level
      // precision. Google may return several results or a coarse result for a valid
      // address in another state or country.
      if (results.length && results.every(outside)) throw outsideAreaError(i);
      const result = results[0];
      if (
        !result ||
        result.partial_match ||
        results.length !== 1 ||
        !['ROOFTOP', 'RANGE_INTERPOLATED'].includes(result.geometry.location_type)
      )
        throw new Error('Confirm the street address for stop ' + (i + 1) + '.');
      const { lng, lat } = result.geometry.location;
      if (!inside([lng, lat], p.boundary)) throw outsideAreaError(i);
      if (!result.place_id) throw new Error('Confirm stop ' + (i + 1) + ' address.');
      return { placeId: result.place_id };
    }),
  );
  const endpoint = { address: base };
  const [matrix, data] = await Promise.all([
    json('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'destinationIndex,status,condition,distanceMeters',
      },
      body: JSON.stringify({
        origins: [{ waypoint: endpoint }],
        destinations: points.map((waypoint) => ({ waypoint })),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
      }),
    }),
    json('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.legs.distanceMeters,routes.legs.duration',
      },
      body: JSON.stringify({
        origin: endpoint,
        destination: endpoint,
        intermediates: points,
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_UNAWARE',
      }),
    }),
  ]);
  for (let i = 0; i < points.length; i++) {
    const row = Array.isArray(matrix) && matrix.find((m) => m.destinationIndex === i);
    const distanceMeters = row?.distanceMeters === undefined ? 0 : row.distanceMeters;
    if (
      !row ||
      row.condition !== 'ROUTE_EXISTS' ||
      row.status?.code ||
      !Number.isFinite(distanceMeters) ||
      distanceMeters < 0
    )
      throw new Error('Could not verify distance from dispatch to stop ' + (i + 1) + '.');
    if (distanceMeters > p.maxBaseMiles * mile)
      throw new Error(
        'Stop ' + (i + 1) + ' exceeds ' + p.maxBaseMiles + ' driving miles from dispatch.',
      );
  }
  const legs = data.routes?.[0]?.legs;
  if (legs?.length !== points.length + 1)
    throw new Error('No complete route available. Please check every stop.');
  return distances(legs, p);
}
module.exports = { route, distances, inside };
