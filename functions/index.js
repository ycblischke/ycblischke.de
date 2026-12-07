const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { defineSecret, defineString } = require('firebase-functions/params');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({ region: 'europe-west3', maxInstances: 3 });

// ── Terminbuchung ─────────────────────────────────────────────────────────────
// Slots Mo–Fr 14:00–15:40 (20 Min.), Buchungen in Firestore.
// getAvailableSlots({ date: "YYYY-MM-DD" }) → { taken: ["14:00", ...] }
// bookSlot({ date, time, name, email, phone }) → {} | throws
// ─────────────────────────────────────────────────────────────────────────────

const SLOTS = ['14:00','14:20','14:40','15:00','15:20','15:40'];
const OWNER_EMAIL = 'ycblischke@gmail.com';
const GMAIL_SECRET = defineSecret('GMAIL_APP_PASSWORD');
const GMAIL_USER_SECRET = defineSecret('GMAIL_USER');

exports.getAvailableSlots = onCall(async (req) => {
  const date = req.data && req.data.date;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
  }
  const snap = await db.collection('bookings')
    .where('date', '==', date)
    .where('status', '==', 'confirmed')
    .get();
  const taken = snap.docs.map(d => d.data().time);
  return { taken };
});

exports.bookSlot = onCall({ secrets: [GMAIL_SECRET, GMAIL_USER_SECRET] }, async (req) => {
  const { date, time, name, email, phone } = req.data || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
  if (!SLOTS.includes(time))
    throw new HttpsError('invalid-argument', 'Ungültige Uhrzeit.');
  if (!name || name.length < 2)
    throw new HttpsError('invalid-argument', 'Bitte Namen angeben.');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new HttpsError('invalid-argument', 'Ungültige E-Mail.');

  // Doppelbuchung prüfen (atomisch via Transaction)
  const ref = db.collection('bookings').doc(`${date}_${time.replace(':','')}`);
  await db.runTransaction(async t => {
    const snap = await t.get(ref);
    if (snap.exists && snap.data().status === 'confirmed')
      throw new HttpsError('already-exists', 'Dieser Slot ist leider schon vergeben. Bitte wählen Sie eine andere Zeit.');
    t.set(ref, {
      date, time,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      phone: (phone || '').trim(),
      status: 'confirmed',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });

  // Bestätigungsmail an Kunden + Info an Yves
  const [y, m, d2] = date.split('-');
  const months = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
  const dateDE = `${parseInt(d2)}. ${months[parseInt(m)-1]} ${y}`;

  const mailText = `Hallo ${name.split(' ')[0]},\n\nIhr Erstgespräch am ${dateDE} um ${time} Uhr ist bestätigt.\n\nDauer: 20 Minuten · kostenlos · per Telefon oder Video.\n\nIch melde mich kurz vorher mit dem genauen Link oder meiner Nummer.\n\nBis dann!\nYves Claudio Blischke\nhttps://ycblischke.de`;
  const ownerText = `Neuer Termin: ${name} · ${dateDE} · ${time} Uhr\nE-Mail: ${email}${phone ? '\nTel: ' + phone : ''}\n\nhttps://console.firebase.google.com/project/ycblischke-webseite/firestore`;

  try {
    const nodemailer = require('nodemailer');
    const GMAIL_USER = GMAIL_USER_SECRET.value();
    const GMAIL_PASS = GMAIL_SECRET.value();
    const t2 = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_PASS } });
    await Promise.all([
      t2.sendMail({ from: `"Yves Blischke" <${GMAIL_USER}>`, to: email, subject: `Termin bestätigt – ${dateDE} ${time} Uhr`, text: mailText }),
      t2.sendMail({ from: `"Terminbuchung" <${GMAIL_USER}>`, to: OWNER_EMAIL, subject: `📅 Neuer Termin: ${name} · ${dateDE} ${time}`, text: ownerText }),
    ]);
  } catch(mailErr) {
    console.error('Mail-Fehler (Buchung trotzdem gespeichert):', mailErr.message);
  }

  return {};
});

// ── PayPal-Zahlung für die Webshop-Demo auf ycblischke.de/appdesigner/ ────────
//
// Der Preis wird ausschließlich hier auf dem Server berechnet - der Browser
// schickt nur die Produkt-IDs. So kann niemand den Betrag manipulieren.
//
// Einrichtung:
//   PAYPAL_CLIENT_ID  -> functions/.env  (öffentlich, steht auch im Browser)
//   PAYPAL_SECRET     -> firebase functions:secrets:set PAYPAL_SECRET
//   PAYPAL_API        -> Sandbox (Test) oder https://api-m.paypal.com (Live)

// PayPal-Funktionen werden erst deployed wenn PAYPAL_SECRET gesetzt ist.
// firebase functions:secrets:set PAYPAL_SECRET → dann diesen Block aktivieren.
/*
const PAYPAL_CLIENT_ID = defineString('PAYPAL_CLIENT_ID');
const PAYPAL_API = defineString('PAYPAL_API', { default: 'https://api-m.sandbox.paypal.com' });
const PAYPAL_SECRET = defineSecret('PAYPAL_SECRET');

const PRODUCTS = {
  'website-basic': { name: 'Website Basic', price: 490 },
  'webshop-setup': { name: 'Online-Shop Setup', price: 1490 },
  'branding':      { name: 'Icon & Branding', price: 290 },
  'wartung':       { name: 'Wartung & Support (1. Monat)', price: 79 },
};

const isSandbox = () => PAYPAL_API.value().includes('sandbox');

async function paypal(path, body) {
  const auth = Buffer.from(`${PAYPAL_CLIENT_ID.value()}:${PAYPAL_SECRET.value()}`).toString('base64');
  const tokenRes = await fetch(`${PAYPAL_API.value()}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!tokenRes.ok) throw new HttpsError('internal', 'PayPal-Anmeldung fehlgeschlagen');
  const { access_token } = await tokenRes.json();

  const res = await fetch(`${PAYPAL_API.value()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json();
  if (!res.ok) {
    console.error('PayPal-Fehler', path, res.status, JSON.stringify(data));
    throw new HttpsError('internal', 'PayPal hat die Anfrage abgelehnt');
  }
  return data;
}

const eur = n => n.toFixed(2);

exports.createPaypalOrder = onCall({ secrets: [PAYPAL_SECRET] }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Bitte zuerst anmelden.');
  const ids = req.data && req.data.items;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 10 ||
      new Set(ids).size !== ids.length || !ids.every(id => PRODUCTS[id])) {
    throw new HttpsError('invalid-argument', 'Ungültiger Warenkorb.');
  }
  const items = ids.map(id => ({ id, ...PRODUCTS[id] }));
  const total = items.reduce((sum, p) => sum + p.price, 0);

  const order = await paypal('/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{
      description: 'Webshop ycblischke.de',
      amount: {
        currency_code: 'EUR',
        value: eur(total),
        breakdown: { item_total: { currency_code: 'EUR', value: eur(total) } },
      },
      items: items.map(p => ({
        name: p.name,
        quantity: '1',
        unit_amount: { currency_code: 'EUR', value: eur(p.price) },
      })),
    }],
    application_context: {
      brand_name: 'Yves Claudio Blischke',
      locale: 'de-DE',
      shipping_preference: 'NO_SHIPPING',
      user_action: 'PAY_NOW',
    },
  });

  const token = req.auth.token;
  const customer = await db.collection('customers').doc(req.auth.uid).get();
  await db.collection('orders').doc(order.id).set({
    uid: req.auth.uid,
    name: (customer.exists && customer.data().name) || token.name || '',
    email: token.email || '',
    items: items.map(p => ({ id: p.id, name: p.name, price: p.price, unit: '' })),
    total,
    status: 'pending',
    sandbox: isSandbox(),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { paypalOrderId: order.id };
});

exports.capturePaypalOrder = onCall({ secrets: [PAYPAL_SECRET] }, async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Bitte zuerst anmelden.');
  const id = req.data && req.data.paypalOrderId;
  if (typeof id !== 'string' || !/^[A-Z0-9]{5,40}$/.test(id)) {
    throw new HttpsError('invalid-argument', 'Ungültige Zahlung.');
  }
  const ref = db.collection('orders').doc(id);
  const snap = await ref.get();
  if (!snap.exists || snap.data().uid !== req.auth.uid) {
    throw new HttpsError('not-found', 'Bestellung nicht gefunden.');
  }
  if (snap.data().status === 'paid') return { status: 'paid' };

  const result = await paypal(`/v2/checkout/orders/${id}/capture`);
  const capture = result.purchase_units?.[0]?.payments?.captures?.[0];
  const ok = result.status === 'COMPLETED' && capture &&
             capture.status === 'COMPLETED' &&
             capture.amount.currency_code === 'EUR' &&
             capture.amount.value === eur(snap.data().total);
  if (!ok) {
    console.error('Zahlung unvollständig', id, JSON.stringify(result));
    await ref.update({ status: 'failed' });
    throw new HttpsError('failed-precondition', 'Die Zahlung konnte nicht abgeschlossen werden.');
  }

  await ref.update({
    status: 'paid',
    paidAt: admin.firestore.FieldValue.serverTimestamp(),
    paypalCaptureId: capture.id,
    payerEmail: result.payer?.email_address || '',
  });
  return { status: 'paid' };
});
*/
