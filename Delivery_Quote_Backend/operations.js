'use strict';
const defaults = require('./policy.json');
const validTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const interval = ([a, b]) => validTime(a) && (validTime(b) || b === '24:00') && a < b;
const validNum = (x) => Number.isFinite(x) && x >= 0 && x <= 100000;
const sizes = (arr, n) =>
  Array.isArray(arr) && arr.length === n && arr.every((x) => validNum(x) && x > 0);

function validate(p) {
  if (
    !p ||
    !Object.keys(defaults).every(
      (k) =>
        Object.hasOwn(p, k) &&
        typeof p[k] === typeof defaults[k] &&
        (typeof defaults[k] !== 'number' || validNum(p[k])),
    ) ||
    !Object.keys(defaults.fees).every((k) => validNum(p.fees[k])) ||
    !sizes(p.van, 3) ||
    !sizes(p.door, 2) ||
    p.payload <= 0 ||
    p.payload > 3500 ||
    p.van.some((x, i) => x > defaults.van[i]) ||
    // The rear opening is wider than the floor between the wheel wells.
    p.door.some((x, i) => x > defaults.door[i]) ||
    p.maxBaseMiles <= 0 ||
    p.maxBaseMiles > 100 ||
    p.quoteMinutes < 1 ||
    p.quoteMinutes > 1440 ||
    p.tiers.length !== 5 ||
    !p.tiers.every(([name, ...row], i) => name === defaults.tiers[i][0] && sizes(row, 7)) ||
    p.serviceMinutes > 180 ||
    p.bufferMinutes > 180 ||
    !Number.isInteger(p.serviceMinutes) ||
    !Number.isInteger(p.bufferMinutes) ||
    !Array.isArray(p.hours) ||
    p.hours.length !== 2 ||
    !interval(p.hours) ||
    !p.blockedDates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) ||
    !p.weekly.every(
      ([day, a, b]) => Number.isInteger(day) && day >= 0 && day <= 6 && interval([a, b]),
    ) ||
    p.boundary.length < 3 ||
    !p.boundary.every(
      ([x, y]) => Number.isFinite(x) && Number.isFinite(y) && x >= -84 && x <= -81 && y >= 26 && y <= 30,
    )
  )
    throw new Error('Invalid pricing, hours, capacity or service boundary.');
}

function windowFor(details, travel, count, p, now = Date.now()) {
  const parse = (date, time) => {
    const d = new Date(date + 'T' + time + ':00');
    if (!validTime(time) || !Number.isFinite(+d) || localDate(d) !== date || clock(d) !== time)
      throw new Error('Choose a valid Eastern date and time.');
    return +d;
  };
  const pickup = parse(details.pickupDate, details.pickupTime);
  const due = parse(details.deliveryDate, details.deliveryTime);
  const start = new Date(pickup - (travel.approach + p.bufferMinutes) * 60000);
  const finish = pickup + (travel.drive + count * p.serviceMinutes) * 60000;
  const end = new Date(finish + (travel.back + p.bufferMinutes) * 60000);
  if (+start <= now) throw new Error('Choose a later pickup to allow travel from dispatch.');
  if (finish > due) throw new Error('Allow more time for driving, loading and unloading.');
  for (let d = new Date(start); d < end; d.setMinutes(d.getMinutes() + 1)) {
    const t = clock(d);
    if (
      p.blockedDates.includes(localDate(d)) ||
      t < p.hours[0] ||
      t >= p.hours[1] ||
      p.weekly.some(([day, a, b]) => day === d.getDay() && a <= t && t < b)
    )
      throw new Error('Van unavailable during this window. Choose another pickup time.');
  }
  return { start: start.toISOString(), end: end.toISOString() };
}
const pad = (x) => String(x).padStart(2, '0');
const clock = (d) => pad(d.getHours()) + ':' + pad(d.getMinutes());
const localDate = (d) => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');

async function init(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS xn_policies (
      version SERIAL PRIMARY KEY, rules JSONB NOT NULL, changed_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS xn_slots (
      quote_id TEXT PRIMARY KEY, window_span TSTZRANGE NOT NULL,
      state TEXT NOT NULL, session_id TEXT UNIQUE, intent TEXT UNIQUE,
      checkout_url TEXT, expires_at TIMESTAMPTZ NOT NULL, amount INTEGER NOT NULL,
      EXCLUDE USING gist (window_span WITH &&) WHERE (state IN ('HELD','PAID'))
    );
    CREATE TABLE IF NOT EXISTS xn_events (
      id TEXT PRIMARY KEY, kind TEXT, ref TEXT, outcome TEXT, observed TIMESTAMPTZ DEFAULT now()
    );
  `);
  await db.query('INSERT INTO xn_policies(version,rules) VALUES(1,$1) ON CONFLICT DO NOTHING', [
    defaults,
  ]);
}
async function current(db) {
  return (await db.query('SELECT * FROM xn_policies ORDER BY version DESC LIMIT 1')).rows[0];
}
function admin(app, db, auth) {
  app.get('/admin/policy', auth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const policy = await current(db);
    const slots = await db.query(
      "SELECT quote_id,lower(window_span) AS start_at,upper(window_span) AS end_at,state FROM xn_slots WHERE upper(window_span)>now() AND state IN ('HELD','PAID') ORDER BY start_at",
    );
    const versions = await db.query(
      'SELECT version,changed_at FROM xn_policies ORDER BY version DESC LIMIT 30',
    );
    res.json({ status: 'success', ...policy, slots: slots.rows, history: versions.rows });
  });
  app.get('/admin/policy/:version', auth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const result = await db.query('SELECT * FROM xn_policies WHERE version=$1', [req.params.version]);
    if (!result.rowCount) return res.status(404).json({ message: 'Version unavailable.' });
    res.json(result.rows[0]);
  });
  app.put('/admin/policy', auth, async (req, res) => {
    try {
      validate(req.body.rules);
    } catch {
      return res
        .status(422)
        .json({ message: 'Invalid configuration. Check dates, hours, capacities and rates.' });
    }
    const result = await db.query(
      'INSERT INTO xn_policies(version,rules) SELECT version+1,$2 FROM xn_policies WHERE version=$1 AND version=(SELECT max(version) FROM xn_policies) ON CONFLICT DO NOTHING RETURNING version',
      [req.body.version, req.body.rules],
    );
    if (!result.rowCount) return res.status(409).json({ message: 'Settings changed. Reload first.' });
    res.json({ status: 'success', version: result.rows[0].version });
  });
}
module.exports = { validate, windowFor, init, current, admin };
