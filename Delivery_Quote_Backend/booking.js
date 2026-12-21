'use strict';
const { isDeepStrictEqual } = require('node:util');

async function transaction(db, work) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function sameQuote(saved, input, quote) {
  return (
    ['contactDetails', 'packagesData', 'stopsData', 'serviceDetails'].every((k) =>
      isDeepStrictEqual(saved[k], input[k]),
    ) &&
    saved.verification?.quoteVersion === quote.quoteVersion &&
    saved.calculatedQuote === quote.total &&
    saved.verification.shipmentClass === quote.shipmentClass &&
    input.calculatedQuote === quote.total &&
    saved.totalMiles === quote.totalMiles &&
    saved.verification.pickupMiles === quote.pickupMiles
  );
}

async function reserve(db, id, input, quote) {
  return transaction(db, async (c) => {
    const lead = (
      await c.query("SELECT * FROM leads WHERE log_type='CalculatedQuote' AND quote_id=$1 FOR UPDATE", [
        id,
      ])
    ).rows[0];
    if (
      !lead ||
      !['QUOTED', 'CHECKOUT_STARTED'].includes(lead.booking_status) ||
      !sameQuote(lead.lead_payload, input, quote) ||
      Date.now() >= Date.parse(lead.lead_payload.expiresAt)
    )
      throw new Error('Quote changed, already processed or expired. Recalculate before booking.');
    const { start, end } = quote.slot;
    const amount = Math.round(quote.total * 100);
    const active = await c.query(
      "SELECT enabled FROM vehicle_availability WHERE vehicle_type='cargo_van_high_roof' FOR SHARE",
    );
    if (!active.rows[0]?.enabled) throw new Error('Van unavailable.');
    const latest = (await c.query('SELECT max(version) AS version FROM xn_policies')).rows[0].version;
    if (quote.quoteVersion !== 'xn-v2-' + latest)
      throw new Error('Rates changed. Recalculate before booking.');
    // A hold that never reached a customer (no Stripe session attached) is
    // renewed when it is released or too short for Stripe's 30 minute
    // minimum, so a failed checkout start can be retried with the same quote.
    // Reactivating it is still subject to the overlap constraint.
    await c.query(
      `INSERT INTO xn_slots(quote_id,window_span,state,expires_at,amount)
      VALUES ($1,tstzrange($2,$3,'[)'),'HELD',date_trunc('second',now())+interval '32 minutes',$4)
      ON CONFLICT(quote_id) DO UPDATE SET state='HELD',expires_at=EXCLUDED.expires_at,
        window_span=EXCLUDED.window_span,amount=EXCLUDED.amount
      WHERE xn_slots.session_id IS NULL AND (xn_slots.state='EXPIRED'
        OR (xn_slots.state='HELD' AND xn_slots.expires_at<now()+interval '31 minutes'))`,
      [id, start, end, amount],
    );
    const slot = (
      await c.query(
        'SELECT *,lower(window_span) AS from_time,upper(window_span) AS to_time FROM xn_slots WHERE quote_id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0];
    if (
      slot.state !== 'HELD' ||
      slot.amount !== amount ||
      slot.expires_at <= new Date() ||
      slot.from_time.toISOString() !== start ||
      slot.to_time.toISOString() !== end
    )
      throw new Error('Reservation changed. Request a fresh quote.');
    return slot;
  });
}

async function attach(db, id, session) {
  await transaction(db, async (c) => {
    await c.query('SELECT id FROM leads WHERE quote_id=$1 FOR UPDATE', [id]);
    const result = await c.query(
      `UPDATE xn_slots SET session_id=$2,checkout_url=$3
      WHERE quote_id=$1 AND state='HELD' AND (session_id IS NULL OR session_id=$2)
        AND expires_at=to_timestamp($4) AND expires_at>now()`,
      [id, session.id, session.url, session.expires_at],
    );
    if (!result.rowCount) throw new Error('Checkout closed.');
    await c.query(
      "UPDATE leads SET booking_status='CHECKOUT_STARTED',stripe_session_id=$2 WHERE quote_id=$1 AND log_type='CalculatedQuote'",
      [id, session.id],
    );
  });
}

// Caller holds the lead row lock. Never reinstate a released reservation.
// Returns false for an already processed payment, 'booked' when the held
// slot became paid, or 'review' when money arrived after the hold was
// released. A review keeps the payment on record without promising a time.
async function paid(c, lead, session) {
  const id = lead.quote_id;
  if (
    session.currency !== 'usd' ||
    session.amount_total !== Math.round(Number(lead.calculated_quote) * 100) ||
    !session.payment_intent ||
    (lead.stripe_session_id && lead.stripe_session_id !== session.id)
  )
    throw new Error('Payment mismatch for ' + id);
  if (
    lead.payment_status === 'PAID' ||
    lead.payment_status === 'REFUNDED' ||
    lead.payment_status === 'PARTIAL_REFUND'
  )
    return false;
  if (lead.lead_payload?.verification) {
    const result = await c.query(
      `UPDATE xn_slots SET state='PAID',session_id=$2,intent=$3,checkout_url=NULL
      WHERE quote_id=$1 AND state='HELD' AND amount=$4 AND (session_id IS NULL OR session_id=$2)`,
      [id, session.id, session.payment_intent, session.amount_total],
    );
    if (!result.rowCount) {
      await c.query(
        "UPDATE xn_slots SET session_id=COALESCE(session_id,$2),intent=$3,checkout_url=NULL WHERE quote_id=$1 AND state NOT IN ('HELD','PAID')",
        [id, session.id, session.payment_intent],
      );
      return 'review';
    }
  }
  return 'booked';
}

async function lifecycle(db, event) {
  const o = event.data.object;
  const refund = event.type === 'charge.refunded';
  const state = refund
    ? o.refunded
      ? 'REFUNDED'
      : 'PARTIAL_REFUND'
    : {
        'checkout.session.expired': 'EXPIRED',
        'checkout.session.async_payment_failed': 'FAILED',
        'payment_intent.payment_failed': 'RETRYABLE_FAILURE',
      }[event.type];
  if (!state) return;
  return transaction(db, async (c) => {
    const ref = refund ? o.payment_intent : o.id;
    if (state === 'RETRYABLE_FAILURE') {
      await c.query('INSERT INTO xn_events VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [
        event.id,
        event.type,
        ref,
        state,
      ]);
      return;
    }
    const selector = refund ? 'stripe_payment_intent_id' : 'stripe_session_id';
    const lead = (
      await c.query(
        "SELECT * FROM leads WHERE log_type='CalculatedQuote' AND " + selector + '=$1 FOR UPDATE',
        [ref],
      )
    ).rows[0];
    if (!lead) {
      if (refund && o.metadata?.quote_id) throw new Error('Waiting for paid booking.');
      return;
    }
    if (lead.payment_status === 'REFUNDED' ||
        (!refund && ['PAID', 'PARTIAL_REFUND'].includes(lead.payment_status))) return;
    if (refund && lead.payment_status !== 'PAID' && lead.payment_status !== 'PARTIAL_REFUND')
      throw new Error('Waiting for payment.');
    const release = state !== 'PARTIAL_REFUND';
    if (release)
      await c.query('UPDATE xn_slots SET state=$2,checkout_url=NULL WHERE quote_id=$1', [
        lead.quote_id,
        state,
      ]);
    await c.query('UPDATE leads SET payment_status=$2,booking_status=$3 WHERE quote_id=$1', [
      lead.quote_id,
      state,
      release ? (refund ? 'CANCELLED' : state) : lead.booking_status,
    ]);
    await c.query('INSERT INTO xn_events VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [
      event.id,
      event.type,
      ref,
      state,
    ]);
  });
}

module.exports = { reserve, attach, paid, lifecycle, sameQuote, transaction };
