// server.js - Backend for Stripe Checkout & PostgreSQL Lead Logging

require('dotenv').config();
const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg'); // PostgreSQL client for Node.js
const { sendBookingNotification, sendQuoteNotification } = require('./pushover');
const { deriveSchedule } = require('./scheduling');
const { normalizeEmail } = require('./email-validation');
const { emailDomainAcceptsMail } = require('./email-domain');

const app = express();

process.env.TZ = 'America/New_York';
const {VAN,classify}=require('./freight');
const {route}=require('./travel');
const ops=require('./operations');
const booking=require('./booking');
const QUOTE_VERSION='xn-v2';

const QUOTE_RULES = Object.freeze({
  vehicleCapacityOrder: [VAN],
  vehicleCapacities: { [VAN]: {label:'RAM ProMaster 2500 High Roof'} },
  maxTotalWeight:3500,
  handlingRules: Object.freeze({
    soloDriverMaxItemWeight: 100,
    assistedHandlingMaxItemWeight: 150,
    stairTeamWeightThreshold: 50,
    stairTeamLengthThreshold: 72,
    stairCustomReviewWeight: 150,
    stairCustomReviewLength: 96,
    hazardousNotesMinLength: 10,
  }),
});

function parseFiniteNumber(value, fieldName) {
  if (value === undefined || value === null || value === '') {
    throw new Error(fieldName + ' is required.');
  }
  if (!['string','number'].includes(typeof value)||String(value).trim()==='') throw new Error(fieldName+' must be numeric.');
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(fieldName + ' must be a valid number.');
  }
  return parsed;
}

function isSelected(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

function generateQuoteId(now = new Date()) {
  const datePart = now.toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `XN-${datePart}-${randomPart}`;
}

async function validateContactEmail(contactDetails, res) {
  const normalizedEmail = normalizeEmail(contactDetails?.email);
  if (!normalizedEmail) {
    res.status(422).json({ status: 'error', message: 'Please enter a valid email address.' });
    return null;
  }
  try {
    if (!await emailDomainAcceptsMail(normalizedEmail)) {
      res.status(422).json({ status: 'error', message: 'That email domain does not appear to have a working mail service.' });
      return null;
    }
  } catch (error) {
    console.error('Email domain lookup failed:', error.message);
    res.status(503).json({ status: 'error', message: 'Email domain verification is temporarily unavailable. Please try again.' });
    return null;
  }
  return { ...(contactDetails || {}), email: normalizedEmail };
}

function buildShipmentProfile(packagesData) {
  if (!Array.isArray(packagesData) || packagesData.length < 1) {
    throw new Error('At least one package is required.');
  }

  let totalWeight = 0;
  let totalVolumeCubicFeet = 0;
  let isPalletized = false;
  const items = [];

  packagesData.forEach((packageData, index) => {
    const packageNumber = index + 1;
    for (const key of ['noStack','equipment','rigid','palletized']) {
      if (packageData?.[key]!==undefined && typeof packageData[key]!=='boolean')
        throw new Error('Invalid package option '+key+'.');
    }
    const quantity = parseFiniteNumber(packageData?.qty, `Package ${packageNumber} quantity`);
    const weightPerItem = parseFiniteNumber(packageData?.weight, `Package ${packageNumber} weight`);
    const length = parseFiniteNumber(packageData?.length, `Package ${packageNumber} length`);
    const width = parseFiniteNumber(packageData?.width, `Package ${packageNumber} width`);
    const height = parseFiniteNumber(packageData?.height, `Package ${packageNumber} height`);
    const unit = packageData?.unit;

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
      throw new Error(`Package ${packageNumber} quantity must be a whole number between 1 and 999.`);
    }
    if (weightPerItem <= 0 || weightPerItem > QUOTE_RULES.maxTotalWeight) {
      throw new Error(`Package ${packageNumber} weight is outside the permitted range.`);
    }
    if (![length, width, height].every(dimension => dimension > 0)) {
      throw new Error(`Package ${packageNumber} dimensions must be greater than zero.`);
    }
    if (unit !== 'inches' && unit !== 'feet') {
      throw new Error(`Package ${packageNumber} dimension unit must be inches or feet.`);
    }

    const multiplier = unit === 'feet' ? 12 : 1;
    const dimensionsInches = [length * multiplier, width * multiplier, height * multiplier].sort((a, b) => a - b);
    if (dimensionsInches.some(dimension => dimension > 1200)) {
      throw new Error(`Package ${packageNumber} dimensions are outside the permitted range.`);
    }

    totalWeight += quantity * weightPerItem;
    totalVolumeCubicFeet += quantity * dimensionsInches.reduce((product, dimension) => product * dimension, 1) / 1728;
    isPalletized = isPalletized || isSelected(packageData?.palletized) || /\b(pallet|pallets|skid|skids)\b/i.test(String(packageData?.desc || ''));
    items.push({ packageNumber, dimensionsInches, weightPerItem });
  });

  if (totalWeight > QUOTE_RULES.maxTotalWeight) {
    throw new Error('Total weight exceeds the maximum limit of 3500 lbs.');
  }

  return {
    totalWeight,
    totalVolumeCubicFeet,
    isPalletized,
    items,
    maxItemWeight: Math.max(...items.map(item => item.weightPerItem)),
    maxItemLongestDimension: Math.max(...items.map(item => item.dimensionsInches[2])),
  };
}


function validateOperationalConsistency(stopsData, serviceDetails, shipmentProfile) {
  const rules = QUOTE_RULES.handlingRules;
  const extraLaborer = isSelected(serviceDetails.extraLaborer);
  const insideDelivery = isSelected(serviceDetails.insideDelivery);

  for (const stop of stopsData) {
    const responsibility = stop?.loadUnload;
    const stairs = isSelected(stop?.stairs);
    const xpediteHandlesFreight =
      responsibility === 'driver' ||
      responsibility === 'driver_assist' ||
      insideDelivery;

    if (shipmentProfile.isPalletized && stairs) {
      throw new Error('Palletized freight with stairs requires a custom dispatch review and cannot be booked through the instant quote.');
    }
    if (shipmentProfile.isPalletized && responsibility === 'driver') {
      throw new Error('Driver-only loading or unloading is not available for palletized freight. Select Customer or Customer with Driver Assist.');
    }
    if (xpediteHandlesFreight && !shipmentProfile.isPalletized &&
        shipmentProfile.maxItemWeight > rules.assistedHandlingMaxItemWeight) {
      throw new Error(`Items over ${rules.assistedHandlingMaxItemWeight} lbs require a custom equipment review when Xpedite Now handles the freight.`);
    }
    if (responsibility === 'driver' &&
        shipmentProfile.maxItemWeight > rules.soloDriverMaxItemWeight &&
        !extraLaborer) {
      throw new Error(`Driver-only handling of items over ${rules.soloDriverMaxItemWeight} lbs requires an Extra Laborer, Customer assistance, or custom dispatch review.`);
    }
    if (stairs && xpediteHandlesFreight && !shipmentProfile.isPalletized) {
      if (shipmentProfile.maxItemWeight > rules.stairCustomReviewWeight ||
          shipmentProfile.maxItemLongestDimension > rules.stairCustomReviewLength) {
        throw new Error(`Large stair carries over ${rules.stairCustomReviewWeight} lbs or ${rules.stairCustomReviewLength} inches require a custom dispatch review.`);
      }
      if ((shipmentProfile.maxItemWeight > rules.stairTeamWeightThreshold ||
           shipmentProfile.maxItemLongestDimension > rules.stairTeamLengthThreshold) &&
          !extraLaborer) {
        throw new Error('The entered stair carry requires an Extra Laborer based on the heaviest or longest item.');
      }
    }
  }

  const hazardousSelected =
    isSelected(serviceDetails.hazardousBio) ||
    isSelected(serviceDetails.hazardous) ||
    isSelected(serviceDetails.bioHazardous);
  const specialNotes = String(serviceDetails.specialNotes || '').trim();
  if (hazardousSelected && specialNotes.length < rules.hazardousNotesMinLength) {
    throw new Error(`Hazardous or bio-hazardous shipments require at least ${rules.hazardousNotesMinLength} characters in Special Notes describing the material and handling needs.`);
  }
}

function getDriverHandlingFee(totalWeight) {
  if (totalWeight <= 0) return 0;
  if (totalWeight <= 50) return 5;
  if (totalWeight <= 250) return 10;
  if (totalWeight <= 500) return 15;
  if (totalWeight <= 1000) return 20;
  if (totalWeight <= 1500) return 30;
  if (totalWeight <= 2000) return 40;
  if (totalWeight <= 2500) return 50;
  return 60;
}

function calculateAuthoritativeQuote(leadData, {version, rules:p}, travel, disabledVehicles=new Set()) {
  if (!leadData || typeof leadData !== 'object') {
    throw new Error('Quote details are required.');
  }

  const {totalMiles}=travel;
  const fees=p.fees;

  const stopsData = leadData.stopsData;
  if (!Array.isArray(stopsData) || stopsData.length < 2) {
    throw new Error('At least two stops are required.');
  }

  const packagesData = leadData.packagesData;
  const shipmentProfile = buildShipmentProfile(packagesData);
  const totalWeight = shipmentProfile.totalWeight;

  const serviceDetails = leadData.serviceDetails || {};
  if(serviceDetails.vehicleType!==VAN || disabledVehicles.has(VAN))
    throw new Error('Only the available ProMaster can be booked.');
  const recommendedVehicle=VAN;
  const [shipmentClass,vehicleMinimum,mileageRate]=classify(packagesData,shipmentProfile,p,isSelected(serviceDetails.fragileHandling));

  validateOperationalConsistency(stopsData, serviceDetails, shipmentProfile);

  let totalLoadUnloadFee = 0;
  let totalStairCost = 0;
  const driverHandlingFee = getDriverHandlingFee(totalWeight);
  const allowedResponsibilities = new Set(['customer', 'driver', 'driver_assist']);

  for (const stop of stopsData) {
    const responsibility = stop?.loadUnload;
    if (!allowedResponsibilities.has(responsibility)) {
      throw new Error('Each stop must specify a valid loading responsibility.');
    }

    if (responsibility === 'driver') {
      totalLoadUnloadFee += driverHandlingFee;
    } else if (responsibility === 'driver_assist') {
      totalLoadUnloadFee += driverHandlingFee / 2;
    }

    if (isSelected(stop?.stairs)) {
      const hasStairFlights = stop?.stairFlights !== undefined && stop?.stairFlights !== null && stop?.stairFlights !== '';
      if (hasStairFlights) {
        const stairFlights = parseFiniteNumber(stop.stairFlights, 'Stair flights');
        if (!Number.isInteger(stairFlights) || stairFlights < 1) {
          throw new Error('Stair flights must be a positive whole number when stairs are selected.');
        }
        totalStairCost += stairFlights * fees.stairFeePerFlight;
      } else {
        // Legacy clients submit a destination floor; floor 2 equals one stair flight.
        const legacyFloor = parseFiniteNumber(stop?.floor, 'Floor number');
        if (!Number.isInteger(legacyFloor) || legacyFloor < 1) {
          throw new Error('Floor number must be a positive whole number when stairs are selected.');
        }
        totalStairCost += Math.max(0, legacyFloor - 1) * fees.stairFeePerFlight;
      }
    }
  }

  const schedule = deriveSchedule(serviceDetails);
  const urgency = schedule.serviceLevel;

  const mileageCost = totalMiles * mileageRate;
  const weightCost = totalWeight * fees.weightRate;

  let servicesMultiplier = 1;
  if (isSelected(serviceDetails.insideDelivery)) servicesMultiplier += fees.inside/100;
  if (isSelected(serviceDetails.hazardousBio) || isSelected(serviceDetails.hazardous) || isSelected(serviceDetails.bioHazardous)) {
    servicesMultiplier += fees.hazardous/100;
  }
  if (isSelected(serviceDetails.fragileHandling)) servicesMultiplier += fees.fragile/100;

  const flatServiceFees = isSelected(serviceDetails.extraLaborer)
    ? fees.extraLaborerFee
    : 0;
  const urgencyPremium = fees[urgency];
  const afterHoursFee = schedule.afterHoursApplied ? fees.lateNightFee : 0;
  const additionalStopFee = Math.max(0, stopsData.length - 2) * fees.additionalStopFee;
  const baseCost = mileageCost + weightCost;
  const costAfterMultiplier = baseCost * servicesMultiplier;
  const subtotalBeforeMinimum =
    costAfterMultiplier +
    totalLoadUnloadFee +
    totalStairCost +
    flatServiceFees +
    urgencyPremium +
    afterHoursFee +
    additionalStopFee;
  const minimumAdjustment=Math.max(0,vehicleMinimum-subtotalBeforeMinimum);
  const pickupFee=+((Math.max(0,travel.pickupMiles-p.includedPickup)*p.pickupRate).toFixed(2));
  const wait=Number(serviceDetails.waitMinutes??0);
  if(!Number.isInteger(wait)||wait<0||wait>480) throw new Error('Invalid wait time.');
  const slot=ops.windowFor(serviceDetails,{...travel,drive:travel.drive+wait},stopsData.length,p);
  const waitingFee=Math.max(0,wait-fees.includedWait)*fees.waitingPerMinute;
  const subtotal=subtotalBeforeMinimum+minimumAdjustment+pickupFee+waitingFee+fees.toll;
  const duration=(Date.parse(slot.end)-Date.parse(slot.start))/3600000;
  const floor=Math.max(duration*fees.minPerHour,travel.driven*fees.minPerDrivenMile);
  const totalCost=Math.max(subtotal,floor);

  return {
    quoteVersion:QUOTE_VERSION+'-'+version, shipmentClass, slot, quoteMinutes:p.quoteMinutes,
    pickupMiles:+travel.pickupMiles.toFixed(2),
    total: Number(Math.max(0, totalCost).toFixed(2)),
    totalMiles: Number(totalMiles.toFixed(2)),
    totalWeight: Number(totalWeight.toFixed(2)),
    totalVolumeCubicFeet: Number(shipmentProfile.totalVolumeCubicFeet.toFixed(2)),
    recommendedVehicle,
    serviceLevel: schedule.serviceLevel,
    serviceLabel: schedule.serviceLabel,
    serviceWindowHours: schedule.windowHours,
    afterHoursApplied: schedule.afterHoursApplied,
    breakdown: {
      pickupFee, waitingFee, toll:fees.toll, operatingMinimum:+(totalCost-subtotal).toFixed(2),
      mileageCost: Number(mileageCost.toFixed(2)),
      weightCost: Number(weightCost.toFixed(2)),
      servicesMultiplier: Number(servicesMultiplier.toFixed(2)),
      serviceAdjustment: Number((costAfterMultiplier - baseCost).toFixed(2)),
      loadUnloadFee: Number(totalLoadUnloadFee.toFixed(2)),
      stairCost: Number(totalStairCost.toFixed(2)),
      flatServiceFees: Number(flatServiceFees.toFixed(2)),
      urgencyPremium: Number(urgencyPremium.toFixed(2)),
      afterHoursFee: Number(afterHoursFee.toFixed(2)),
      additionalStopFee: Number(additionalStopFee.toFixed(2)),
      vehicleMinimum: Number(vehicleMinimum.toFixed(2)),
      minimumAdjustment: Number(minimumAdjustment.toFixed(2)),
    },
  };
}


function customerQuote(quote) {
  const { pickupMiles, breakdown, ...publicDetails } = quote;
  const { pickupFee, mileageCost, minimumAdjustment, ...publicBreakdown } = breakdown;
  return {
    ...publicDetails,
    breakdown: {
      deliveryService: Number((mileageCost + pickupFee + minimumAdjustment).toFixed(2)),
      ...publicBreakdown,
    },
  };
}

// --- Middleware ---
function normalizeOrigin(value) {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return String(value).replace(/\/$/, '');
  }
}

const allowedOrigins = new Set([
  normalizeOrigin(process.env.YOUR_WEBSITE_URL),
  normalizeOrigin(process.env.FRONTEND_URL),
  'https://delivery-quote-frontend.onrender.com',
  'https://quote.xpeditenow.com',
  'https://xpeditenow.com',
  'https://www.xpeditenow.com',
  'http://localhost:3000',
  'http://127.0.0.1:5500',
].filter(Boolean));

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    console.warn('Blocked CORS origin:', origin);
    return callback(new Error('Origin is not allowed by CORS.'));
  },
  methods: 'GET,HEAD,POST,PUT,OPTIONS',
  allowedHeaders: 'Content-Type, Authorization, X-Requested-With',
  optionsSuccessStatus: 204,
}));
console.log('Applied CORS middleware. Allowed origins:', Array.from(allowedOrigins));

// Stripe requires the untouched request bytes to verify webhook signatures.
app.post('/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    console.error('STRIPE_WEBHOOK_SECRET is not configured.');
    return res.status(503).send('Stripe webhook is not configured.');
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret);
  } catch (error) {
    console.warn('Stripe webhook signature verification failed:', error.message);
    return res.status(400).send('Invalid Stripe webhook signature.');
  }
  return processEvent(event,res);
});
async function processEvent(event,res){
  try {await booking.lifecycle(pool,event);}
  catch (err) {console.error('Booking event retry',err.message);return res.sendStatus(500);}
  if (!['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
    return res.status(200).json({ received: true, ignored: true });
  }

  const session = event.data.object;
  if (session.payment_status !== 'paid') {
    return res.status(200).json({ received: true, awaitingPayment: true });
  }

  const quoteId = String(session.client_reference_id || session.metadata?.quote_id || '').trim().toUpperCase();
  if (!/^XN-\d{8}-[A-F0-9]{6}$/.test(quoteId)) {
    console.error(`Paid Stripe session ${session.id} did not contain a valid quote ID.`);
    return res.status(422).send('Paid session is missing a valid quote ID.');
  }

  const client = await pool.connect();
  let bookingLead;
  let duplicate = false;
  let notificationAlreadySent = false;
  const paidAt = new Date((event.created || Math.floor(Date.now() / 1000)) * 1000).toISOString();
  try {
    await client.query('BEGIN');
    const eventInsert = await client.query(
      `INSERT INTO stripe_webhook_events (event_id, event_type)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [event.id, event.type]
    );
    if (eventInsert.rowCount === 0) {
      duplicate = true;
      const eventState = await client.query(
        'SELECT notification_sent_at FROM stripe_webhook_events WHERE event_id = $1',
        [event.id]
      );
      notificationAlreadySent = Boolean(eventState.rows[0]?.notification_sent_at);
      if (!notificationAlreadySent) {
        const leadResult = await client.query(
          `SELECT * FROM leads
           WHERE quote_id = $1 AND log_type = 'CalculatedQuote'
           ORDER BY id DESC LIMIT 1`,
          [quoteId]
        );
        bookingLead = leadResult.rows[0];
      }
      await client.query('COMMIT');
    } else {
      const leadResult = await client.query(
        `SELECT * FROM leads
         WHERE quote_id = $1 AND log_type = 'CalculatedQuote'
         ORDER BY id DESC LIMIT 1
         FOR UPDATE`,
        [quoteId]
      );
      bookingLead = leadResult.rows[0];
      if (!bookingLead) {
        throw new Error(`No calculated quote was found for ${quoteId}.`);
      }

      const outcome=await booking.paid(client,bookingLead,session);
      if(!outcome) {
        await client.query('UPDATE stripe_webhook_events SET notification_sent_at=now() WHERE event_id=$1',[event.id]);
        await client.query('COMMIT');
        return res.json({received:true,duplicate:true});
      }
      // A late payment whose hold was released is kept and flagged for
      // dispatch instead of failing the webhook, so Stripe stops retrying and
      // dispatch is alerted to confirm a time or refund.
      const bookingStatus=outcome==='review'?'DISPATCH_REVIEW':'BOOKED';
      await client.query(
        `UPDATE leads
         SET booking_status = $5, payment_status = 'PAID',
             stripe_session_id = $1, stripe_payment_intent_id = $2, paid_at = $3
         WHERE quote_id = $4`,
        [session.id, session.payment_intent || null, paidAt, quoteId, bookingStatus]
      );
      bookingLead={...bookingLead,booking_status:bookingStatus};
      await client.query('COMMIT');
      if(outcome==='review') console.error('Paid after reservation release; dispatch review needed',quoteId);
    }
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Stripe webhook booking update failed:', error);
    return res.status(500).send('Booking update failed.');
  } finally {
    client.release();
  }

  if (notificationAlreadySent) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  if (!bookingLead) {
    return res.status(500).send('Booking saved, but alert details could not be loaded.');
  }

  if (bookingLead) {
    const notificationLead = {
      ...(bookingLead.lead_payload || {}),
      quoteId,
      calculatedQuote: Number(bookingLead.calculated_quote),
      totalMiles: Number(bookingLead.total_miles),
    };
    try {
      await sendBookingNotification(notificationLead, {
        leadId: bookingLead.id,
        stripeSessionId: session.id,
        paymentIntentId: session.payment_intent || null,
        paidAt,
        needsReview: bookingLead.booking_status === 'DISPATCH_REVIEW',
      });
      await pool.query(
        `UPDATE stripe_webhook_events
         SET notification_sent_at = CURRENT_TIMESTAMP,
             notification_attempts = notification_attempts + 1
         WHERE event_id = $1`,
        [event.id]
      );
    } catch (notificationError) {
      console.error(`Pushover booking notification failed for ${quoteId}:`, notificationError.message);
      await pool.query(
        `UPDATE stripe_webhook_events
         SET notification_attempts = notification_attempts + 1
         WHERE event_id = $1`,
        [event.id]
      ).catch(updateError => console.error('Unable to record notification retry:', updateError.message));
      return res.status(500).send('Booking saved; notification delivery will be retried.');
    }
  }

  return res.status(200).json({ received: true, duplicate });
}

// Stripe can deliver events late. Check the provider before releasing a
// linked slot. Unlinked sessions have never had a URL returned to the user.
async function reconcileHolds(){
  const rows=(await pool.query("SELECT quote_id,session_id FROM xn_slots WHERE state='HELD' AND expires_at<=now() ORDER BY expires_at LIMIT 50")).rows;
  for(const row of rows){
    try{
      if(!row.session_id){
        await pool.query("UPDATE xn_slots SET state='EXPIRED' WHERE quote_id=$1 AND state='HELD' AND session_id IS NULL",[row.quote_id]);
        continue;
      }
      const session=await stripe.checkout.sessions.retrieve(row.session_id);
      if(session.status==='expired'){
        await booking.lifecycle(pool,{type:'checkout.session.expired',id:'expiry-'+session.id,data:{object:session}});
      } else if(session.payment_status==='paid'){
        const event={type:'checkout.session.completed',id:'recovered-'+session.id,data:{object:session}};
        const result={status(code){this.code=code;return this;},json(){},send(){},sendStatus(code){this.code=code;}};
        await processEvent(event,result);
        if(result.code!==200) console.error('Manual reconciliation needed',row.quote_id);
      }
    }catch(e){console.error('Will retry reservation reconciliation',row.quote_id,e.message);}
  }
}


app.use(express.json()); // To parse JSON request bodies

// --- PostgreSQL Configuration ---
// The DATABASE_URL environment variable will be provided by Render's service environment.
// It typically includes the username, password, host, port, and database name.
// Example format: postgres://user:password@host:port/database
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // SSL configuration for Render PostgreSQL (often required for external, good for internal too)
  // Render's free tier might handle SSL internally without this, but it's robust to include.
  // If you encounter SSL errors, you might need to adjust based on Render's specific SSL setup for internal connections.
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

// Test the database connection on startup
if(require.main===module) pool.query('SELECT NOW()', (err, res) => {
  if (err) {
    console.error('Error connecting to PostgreSQL database:', err);
  } else {
    console.log('Successfully connected to PostgreSQL database at:', res.rows[0].now);
  }
});

pool.on('error', (err, client) => {
  console.error('Unexpected error on idle PostgreSQL client', err);
  // Consider how to handle persistent DB connection errors (e.g., exit, retry logic)
  // process.exit(-1); 
});

// Function to ensure the 'leads' table exists in the database
async function ensureLeadsTableExists() {
  const createTableQuery = `
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      timestamp TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      log_type VARCHAR(50),
      contact_name VARCHAR(255),
      contact_email VARCHAR(255),
      contact_phone VARCHAR(50),
      contact_company VARCHAR(255),
      all_stops_details TEXT,
      package_details TEXT,
      vehicle_type VARCHAR(100),
      pickup_date VARCHAR(50),
      pickup_time VARCHAR(50),
      delivery_date VARCHAR(50),
      delivery_time VARCHAR(50),
      urgency VARCHAR(100),
      special_notes TEXT,
      inside_delivery BOOLEAN,
      hazardous BOOLEAN,
      bio_hazardous BOOLEAN,
      extra_laborer BOOLEAN,
      total_miles NUMERIC(10, 2),
      calculated_quote NUMERIC(10, 2),
      quote_id VARCHAR(40),
      booking_status VARCHAR(30),
      payment_status VARCHAR(30),
      stripe_session_id VARCHAR(255),
      stripe_payment_intent_id VARCHAR(255),
      paid_at TIMESTAMPTZ,
      lead_payload JSONB
    );
  `;
  try {
    await ops.init(pool);
    await pool.query(createTableQuery);
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS special_notes TEXT;');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS delivery_date VARCHAR(50);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS delivery_time VARCHAR(50);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS quote_id VARCHAR(40);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS booking_status VARCHAR(30);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS stripe_session_id VARCHAR(255);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS stripe_payment_intent_id VARCHAR(255);');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;');
    await pool.query('ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_payload JSONB;');
    await pool.query('CREATE INDEX IF NOT EXISTS leads_quote_id_idx ON leads (quote_id);');
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS leads_calculated_quote_id_unique ON leads (quote_id) WHERE log_type = 'CalculatedQuote' AND quote_id IS NOT NULL;");
    await pool.query('DROP INDEX IF EXISTS leads_stripe_session_id_idx;');
    await pool.query('CREATE INDEX IF NOT EXISTS leads_stripe_session_id_idx ON leads (stripe_session_id) WHERE stripe_session_id IS NOT NULL;');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS stripe_webhook_events (
        event_id VARCHAR(255) PRIMARY KEY,
        event_type VARCHAR(100) NOT NULL,
        processed_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        notification_sent_at TIMESTAMPTZ,
        notification_attempts INTEGER NOT NULL DEFAULT 0
      );
    `);
    await pool.query('ALTER TABLE stripe_webhook_events ADD COLUMN IF NOT EXISTS notification_sent_at TIMESTAMPTZ;');
    await pool.query('ALTER TABLE stripe_webhook_events ADD COLUMN IF NOT EXISTS notification_attempts INTEGER NOT NULL DEFAULT 0;');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vehicle_availability (
        vehicle_type VARCHAR(100) PRIMARY KEY,
        vehicle_label VARCHAR(150) NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);
    for (const vehicleType of QUOTE_RULES.vehicleCapacityOrder) {
      await pool.query(
        `INSERT INTO vehicle_availability (vehicle_type, vehicle_label)
         VALUES ($1, $2)
         ON CONFLICT (vehicle_type) DO UPDATE SET vehicle_label = EXCLUDED.vehicle_label`,
        [vehicleType, QUOTE_RULES.vehicleCapacities[vehicleType].label]
      );
    }
    console.log("Ensured quote, booking, and Stripe webhook database fields exist.");
  } catch (err) {
    console.error("Error ensuring 'leads' table exists in PostgreSQL:", err);
    throw err;
  }
}

async function getVehicleAvailability() {
  const result = await pool.query(
    `SELECT vehicle_type, vehicle_label, enabled, updated_at
     FROM vehicle_availability
     WHERE vehicle_type=ANY($1::text[]) ORDER BY vehicle_type`,
    [QUOTE_RULES.vehicleCapacityOrder]
  );
  return result.rows.map(row => ({
    vehicleType: row.vehicle_type,
    label: row.vehicle_label,
    enabled: row.enabled,
    updatedAt: row.updated_at,
  }));
}

async function getDisabledVehicles() {
  const availability = await getVehicleAvailability();
  return new Set(availability.some(v=>v.enabled&&v.vehicleType===VAN)?[]:[VAN]);
}

function adminTokenMatches(req) {
  const configuredToken = String(process.env.VEHICLE_ADMIN_TOKEN || '').trim();
  const suppliedToken = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!configuredToken || !suppliedToken) return false;
  const configured = Buffer.from(configuredToken);
  const supplied = Buffer.from(suppliedToken);
  return configured.length === supplied.length && crypto.timingSafeEqual(configured, supplied);
}

function requireVehicleAdmin(req, res, next) {
  if (!process.env.VEHICLE_ADMIN_TOKEN) {
    return res.status(503).json({ status: 'error', message: 'Vehicle administration is not configured.' });
  }
  if (!adminTokenMatches(req)) {
    return res.status(401).json({ status: 'error', message: 'Invalid admin key.' });
  }
  return next();
}

// --- Helper function to log data to PostgreSQL ---
async function logLeadDataToDB(leadData, logType = "CalculatedQuote") {
  console.log(`Attempting to log lead data to PostgreSQL DB (Type: ${logType})...`);
  
  // Prepare data for insertion, using null for missing optional fields
  const contactName = leadData.contactDetails?.name || null;
  const contactEmail = leadData.contactDetails?.email || null;
  const contactPhone = leadData.contactDetails?.phone || null;
  const contactCompany = leadData.contactDetails?.company || null;

  let allStopsString = null; // Default to null if no stop data
  if (leadData.stopsData && leadData.stopsData.length > 0) {
    allStopsString = leadData.stopsData.map(stop => {
      const address = (stop.address || 'N/A').replace(/\|/g, '/').replace(/;/g, ',');
      let loadUnload = stop.loadUnload || 'N/A';
      if (loadUnload === 'driver') loadUnload = 'Driver'; 
      else if (loadUnload === 'customer') loadUnload = 'Customer'; 
      else if (loadUnload === 'driver_assist') loadUnload = 'Driver Assist';
      let stairsInfoString = 'No';
      if (stop.stairs) {
        const stairFlights = stop.stairFlights !== undefined && stop.stairFlights !== null && stop.stairFlights !== ''
          ? stop.stairFlights
          : Math.max(0, Number(stop.floor || 1) - 1);
        stairsInfoString = `Yes, Flights: ${stairFlights}`;
      }
      return `${address}|${loadUnload}|${stairsInfoString}`;
    }).join(';');
  }

  let packagesStr = null; // Default to null if no package data
  if (leadData.packagesData && leadData.packagesData.length > 0) {
    packagesStr = leadData.packagesData.map(p => {
      const cleanDesc = (p.desc || 'N/A').replace(/\|/g, '/').replace(/;/g, ',');
      const palletized = isSelected(p.palletized) || /\b(pallet|pallets|skid|skids)\b/i.test(String(p.desc || ''));
      return `Qty:${p.qty || 'N/A'}, Desc:${cleanDesc}, Wt:${p.weight || 'N/A'}lbs, Dim:${p.length || 'N/A'}x${p.width || 'N/A'}x${p.height || 'N/A'} ${p.unit || 'N/A'}, Palletized:${palletized ? 'Yes' : 'No'}`;
    }).join('; ');
  }

  const vehicleType = leadData.serviceDetails?.vehicleType || null;
  const pickupDate = leadData.serviceDetails?.pickupDate || null;
  const pickupTime = leadData.serviceDetails?.pickupTime || null;
  const deliveryDate = leadData.serviceDetails?.deliveryDate || null;
  const deliveryTime = leadData.serviceDetails?.deliveryTime || null;
  const urgency = leadData.verification?.serviceLevel || leadData.serviceDetails?.urgency || null;
  const specialNotes = leadData.serviceDetails?.specialNotes || null;
  const insideDelivery = leadData.serviceDetails?.insideDelivery || false;
  const hazardous = leadData.serviceDetails?.hazardousBio || leadData.serviceDetails?.hazardous || false;
  const bioHazardous = leadData.serviceDetails?.hazardousBio || leadData.serviceDetails?.bioHazardous || false;
  const extraLaborer = leadData.serviceDetails?.extraLaborer || false;
  
  // Ensure numerical values are correctly parsed or null
  const totalMiles = (leadData.totalMiles !== undefined && leadData.totalMiles !== null) ? parseFloat(leadData.totalMiles) : null;
  const calculatedQuoteValue = (leadData.calculatedQuote !== undefined && leadData.calculatedQuote !== null) ? parseFloat(leadData.calculatedQuote) : null;
  const quoteId = leadData.quoteId || null;
  const bookingStatus = leadData.bookingStatus || (logType === 'CheckoutAttempt' ? 'CHECKOUT_STARTED' : 'QUOTED');
  const paymentStatus = leadData.paymentStatus || (logType === 'CheckoutAttempt' ? 'PENDING' : 'UNPAID');
  const stripeSessionId = leadData.stripeSessionId || null;
  const stripePaymentIntentId = leadData.stripePaymentIntentId || null;
  const paidAt = leadData.paidAt || null;
  const leadPayload = JSON.stringify(leadData);

  const insertQuery = `
    INSERT INTO leads (
      log_type, contact_name, contact_email, contact_phone, contact_company,
      all_stops_details, package_details, vehicle_type, pickup_date, pickup_time, delivery_date, delivery_time,
      urgency, special_notes, inside_delivery, hazardous, bio_hazardous, extra_laborer,
      total_miles, calculated_quote, quote_id, booking_status, payment_status,
      stripe_session_id, stripe_payment_intent_id, paid_at, lead_payload
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
      $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27
    )
    RETURNING id, quote_id;
  `;
  const values = [
    logType, contactName, contactEmail, contactPhone, contactCompany,
    allStopsString, packagesStr, vehicleType, pickupDate, pickupTime, deliveryDate, deliveryTime,
    urgency, specialNotes, insideDelivery, hazardous, bioHazardous, extraLaborer,
    totalMiles, calculatedQuoteValue, quoteId, bookingStatus, paymentStatus,
    stripeSessionId, stripePaymentIntentId, paidAt, leadPayload
  ];

  try {
    const result = await pool.query(insertQuery, values);
    console.log(`Lead data (Type: ${logType}) successfully inserted into PostgreSQL DB with ID: ${result.rows[0].id}`);
    return result.rows[0];
  } catch (dbError) {
    console.error(`Error inserting lead data into PostgreSQL DB (Type: ${logType}):`, dbError);
    throw dbError; // Re-throw the error to be handled by the calling endpoint
  }
}

// --- Public and protected vehicle-availability endpoints ---
app.get('/vehicle-availability', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    return res.status(200).json({ status: 'success', vehicles: await getVehicleAvailability() });
  } catch (error) {
    console.error('Unable to load vehicle availability:', error);
    return res.status(503).json({ status: 'error', message: 'Vehicle availability is temporarily unavailable.' });
  }
});

app.get('/admin/vehicle-availability', requireVehicleAdmin, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    return res.status(200).json({ status: 'success', vehicles: await getVehicleAvailability() });
  } catch (error) {
    console.error('Unable to load admin vehicle availability:', error);
    return res.status(500).json({ status: 'error', message: 'Could not load vehicle availability.' });
  }
});

app.put('/admin/vehicle-availability/:vehicleType', requireVehicleAdmin, async (req, res) => {
  const vehicleType = String(req.params.vehicleType || '').trim();
  if (!QUOTE_RULES.vehicleCapacityOrder.includes(vehicleType)) {
    return res.status(404).json({ status: 'error', message: 'Vehicle type was not found.' });
  }
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(422).json({ status: 'error', message: 'Enabled must be true or false.' });
  }
  try {
    const result = await pool.query(
      `UPDATE vehicle_availability
       SET enabled = $1, updated_at = CURRENT_TIMESTAMP
       WHERE vehicle_type = $2
       RETURNING vehicle_type, vehicle_label, enabled, updated_at`,
      [req.body.enabled, vehicleType]
    );
    const row = result.rows[0];
    return res.status(200).json({
      status: 'success',
      vehicle: { vehicleType: row.vehicle_type, label: row.vehicle_label, enabled: row.enabled, updatedAt: row.updated_at },
    });
  } catch (error) {
    console.error(`Unable to update ${vehicleType} availability:`, error);
    return res.status(500).json({ status: 'error', message: 'Vehicle availability could not be updated.' });
  }
});

ops.admin(app,pool,requireVehicleAdmin);
function quoteInput(body={}) {
  const {contactDetails,packagesData,stopsData,serviceDetails,totalMiles,calculatedQuote,quoteId}=body;
  return {contactDetails,packagesData,stopsData,serviceDetails,totalMiles,calculatedQuote,quoteId};
}
// Reuse only identical server-verified routes during the wizard. Always
// request a fresh route before accepting payment.
const previewTrips=new Map();
async function travelFor(stops,policy,fresh=false){
  if(!Array.isArray(stops)||stops.some(s=>typeof s?.address!=='string'))throw new Error('Check your stop addresses.');
  const key=JSON.stringify([policy.version,stops.map(s=>s.address)]);
  const now=Date.now();
  for(const [k,item] of previewTrips) if(item.until<=now) previewTrips.delete(k);
  if(!fresh && previewTrips.has(key)) return previewTrips.get(key).trip;
  const trip=await route(stops,policy.rules);
  if(previewTrips.size>=200)previewTrips.delete(previewTrips.keys().next().value);
  previewTrips.set(key,{trip,until:now+120000});
  return trip;
}
app.post('/check-route',async(req,res)=>{
  try {
    const policy=await ops.current(pool);
    const trip=await travelFor(req.body.stopsData,policy);
    res.json({miles:+trip.totalMiles.toFixed(2)});
  }catch(e){res.status(422).json({message:e.message});}
});
async function verify(input,exclude=null) {
  const policy=await ops.current(pool);
  const trip=await travelFor(input.stopsData,policy,exclude!==null);
  const quote=calculateAuthoritativeQuote(input,policy,trip,await getDisabledVehicles());
  const busy=await pool.query(`SELECT 1 FROM xn_slots WHERE state IN ('HELD','PAID')
    AND quote_id IS DISTINCT FROM $3 AND window_span && tstzrange($1,$2,'[)')`,
    [quote.slot.start,quote.slot.end,exclude]);
  if(busy.rowCount) throw new Error('Van already reserved. Choose a different pickup time.');
  return quote;
}
app.get('/service-policy',async(req,res)=>{
  const {rules:p}=await ops.current(pool);
  res.json({maxBaseMiles:p.maxBaseMiles});
});
app.get('/booking-status',async(req,res)=>{
  res.set('Cache-Control','no-store');
  const row=(await pool.query("SELECT quote_id,booking_status,payment_status,(SELECT checkout_url FROM xn_slots WHERE session_id=$1 AND state='HELD' AND expires_at>now()) AS resume FROM leads WHERE stripe_session_id=$1 AND log_type='CalculatedQuote'",[String(req.query.session_id||'')])).rows[0];
  res.json(row||{booking_status:'PENDING'});
});
app.post('/cancel-checkout',async(req,res)=>{
  const id=String(req.body.sessionId||'');
  if(!/^cs_(test|live)_[a-zA-Z0-9]+$/.test(id)) return res.sendStatus(400);
  const held=await pool.query("SELECT 1 FROM xn_slots WHERE state='HELD' AND session_id=$1",[id]);
  if(!held.rowCount) return res.sendStatus(409);
  const session=await stripe.checkout.sessions.expire(id);
  if(session.status!=='expired') return res.sendStatus(409);
  await booking.lifecycle(pool,{id:'cancel-'+id,type:'checkout.session.expired',data:{object:session}});
  res.json({cancelled:true});
});
app.post('/calculate-quote', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const quote = await verify(req.body);
    return res.status(200).json({
      status: 'success',
      quote: customerQuote(quote),
    });
  } catch (error) {
    console.warn('Invalid quote details received for calculation:', error.message);
    return res.status(422).json({
      status: 'error',
      message: error.message,
      quoteVersion: QUOTE_VERSION,
    });
  }
});

// --- API Endpoint for Logging Calculated Quotes ---
app.post('/log-calculated-quote', async (req, res) => {
  console.log(`POST /log-calculated-quote received at ${new Date().toISOString()}`);
  const leadData = quoteInput(req.body);

  if (!leadData || !leadData.contactDetails) {
    return res.status(400).json({ status: 'error', message: 'Incomplete lead data received.' });
  }
  const normalizedContact = await validateContactEmail(leadData.contactDetails, res);
  if (!normalizedContact) return;
  leadData.contactDetails = normalizedContact;

  let authoritativeQuote;
  try {
    authoritativeQuote = await verify(leadData);
  } catch (error) {
    console.warn('Invalid quote details received for logging:', error.message);
    return res.status(422).json({ status: 'error', message: error.message });
  }

  if (leadData.calculatedQuote!==authoritativeQuote.total || req.body.quoteVersion!==authoritativeQuote.quoteVersion)
    return res.status(409).json({message:'Quote changed. Please recalculate.'});
  const verifiedLeadData = {
    ...leadData, quoteId:generateQuoteId(), verification:authoritativeQuote,
    expiresAt:new Date(Date.now()+authoritativeQuote.quoteMinutes*60000).toISOString(),
    totalMiles: authoritativeQuote.totalMiles,
    calculatedQuote: authoritativeQuote.total,
  };

  try {
    const savedLead = await logLeadDataToDB(verifiedLeadData, 'CalculatedQuote');

    sendQuoteNotification(verifiedLeadData, savedLead?.id)
      .then(result => {
        if (result.sent) {
          console.log(`Pushover quote notification queued for lead ID: ${savedLead?.id}`);
        }
      })
      .catch(notificationError => {
        console.error(`Pushover quote notification failed for lead ID: ${savedLead?.id}`, notificationError.message);
      });

    return res.status(200).json({
      status: 'success',
      message: 'Quote data verified and logged.',
      calculatedQuote: authoritativeQuote.total,
      quoteVersion: authoritativeQuote.quoteVersion,
      quoteId: verifiedLeadData.quoteId,
    });
  } catch (error) {
    return res.status(500).json({
      status: 'error',
      message: 'Failed to log quote data to DB on server.',
    });
  }
});

// --- API Endpoint for Creating Stripe Checkout Session AND Logging Lead ---
app.post('/create-checkout-session', async (req, res) => {
  console.log(`POST /create-checkout-session received at ${new Date().toISOString()}`);
  const leadData = quoteInput(req.body);

  if (
    !leadData ||
    !leadData.contactDetails ||
    !leadData.contactDetails.email ||
    !leadData.contactDetails.name
  ) {
    return res.status(400).json({ error: 'Incomplete or invalid contact details received.' });
  }
  const normalizedContact = await validateContactEmail(leadData.contactDetails, res);
  if (!normalizedContact) return;
  leadData.contactDetails = normalizedContact;

  let authoritativeQuote;
  try {
    authoritativeQuote = await verify(leadData,leadData.quoteId);
  } catch (error) {
    console.warn('Invalid quote details received for checkout:', error.message);
    return res.status(422).json({ error: error.message });
  }

  if (!/^XN-\d{8}-[A-F0-9]{6}$/.test(leadData.quoteId||'')) return res.status(409).json({error:'Recalculate before payment.'});
  const YOUR_DOMAIN=process.env.YOUR_WEBSITE_URL?.replace(/\/$/,'');
  if(!YOUR_DOMAIN || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).json({error:'Checkout temporarily unavailable.'});
  const quoteId=String(leadData.quoteId||'');
  let hold;
  try {
    hold=await booking.reserve(pool,quoteId,leadData,authoritativeQuote);
    if(hold.checkout_url) return res.json({url:hold.checkout_url,quoteId});
  } catch(err) {
    return res.status(409).json({error:err.code?'Time no longer available. Recalculate.':err.message});
  }
  const verifiedLeadData = {
    ...leadData,
    quoteId,
    serviceDetails: {
      ...(leadData.serviceDetails || {}),
      urgency: authoritativeQuote.serviceLevel,
      urgencyLabel: authoritativeQuote.serviceLabel,
      afterHoursApplied: authoritativeQuote.afterHoursApplied,
      serviceWindowHours: authoritativeQuote.serviceWindowHours,
    },
    totalMiles: authoritativeQuote.totalMiles,
    calculatedQuote: authoritativeQuote.total,
  };

  const amountInCents = Math.round(authoritativeQuote.total * 100);
  if (amountInCents < 50) {
    return res.status(400).json({ error: 'Quote amount below minimum charge.' });
  }

  const customerEmail = verifiedLeadData.contactDetails.email;
  const firstStopAddress = String(verifiedLeadData.stopsData[0]?.address || '');
  const orderSummary = `Delivery Quote: ${verifiedLeadData.stopsData.length} stops (${authoritativeQuote.totalMiles.toFixed(1)} miles). Pickup: ${verifiedLeadData.serviceDetails.pickupDate || 'N/A'} at ${verifiedLeadData.serviceDetails.pickupTime || 'N/A'}. Vehicle: ${verifiedLeadData.serviceDetails.vehicleType || 'N/A'}. First Stop: ${firstStopAddress.substring(0, 50)}${firstStopAddress.length > 50 ? '...' : ''}.`.substring(0, 200);


  const successUrl=YOUR_DOMAIN+'/payment-success.html?session_id={CHECKOUT_SESSION_ID}';
  const cancelUrl=successUrl+'&cancel=1';

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Xpedite Now Delivery Quote',
            description: orderSummary,
          },
          unit_amount: amountInCents,
        },
        quantity: 1,
      }],
      mode: 'payment',
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email:customerEmail,
      payment_intent_data:{description:'Xpedite Now booking '+quoteId,receipt_email:customerEmail,metadata:{quote_id:quoteId}},
      expires_at:Math.floor(+hold.expires_at/1000),
      client_reference_id: quoteId,
      metadata: {
        quote_id: quoteId,
        vehicle_type: String(verifiedLeadData.serviceDetails.vehicleType || '').substring(0, 100),
      },
    },{idempotencyKey:'xn-'+quoteId+'-'+Math.floor(+hold.expires_at/1000)});
    await booking.attach(pool,quoteId,session);
    return res.json({
      url: session.url,
      calculatedQuote: authoritativeQuote.total,
      quoteVersion: authoritativeQuote.quoteVersion,
      quoteId,
    });
  } catch (stripeError) {
    console.error('Checkout failed for', quoteId, stripeError.type || stripeError.code);
    return res.status(500).json({error:'Checkout could not start. Retry the same quote or contact dispatch.'});
  }
});

// Basic Root Route
app.get('/', (req, res) => {
    res.send('Delivery Quote Backend Server (PostgreSQL Logging) is Running!');
});

// Start the server
const PORT = process.env.PORT || 10000;
module.exports={app,pool,stripe,reconcileHolds,ensureLeadsTableExists,calculateAuthoritativeQuote,customerQuote};
if(require.main===module) ensureLeadsTableExists()
  .then(()=>{
    const sweep=()=>reconcileHolds().catch(error=>console.error('Reservation reconciliation failed',error.message));
    sweep();
    setInterval(sweep,60000).unref();
    return app.listen(PORT, () => console.log(`Backend server listening on port ${PORT}`));})
  .catch(error => {
    console.error('Failed to initialize the quote database; backend was not started:', error);
    process.exitCode = 1;
  });
