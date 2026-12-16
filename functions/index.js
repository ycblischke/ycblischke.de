const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret, defineString } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { google } = require('googleapis');
const crypto = require('crypto');

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({ region: 'europe-west3', maxInstances: 3 });

// ── Terminbuchung ─────────────────────────────────────────────────────────────
// Slots Mo–Fr 14:00–15:40 (20 Min.), Buchungen in Firestore + Google Calendar.
// getAvailableSlots({ date: "YYYY-MM-DD" }) → { taken: ["14:00", ...] }
// bookSlot({ date, time, name, email, phone }) → {} | throws
// ─────────────────────────────────────────────────────────────────────────────

const SLOTS = ['14:00','14:20','14:40','15:00','15:20','15:40'];
const OWNER_EMAIL = 'ycblischke@gmail.com';
const GMAIL_SECRET = defineSecret('GMAIL_APP_PASSWORD');
const GMAIL_USER_SECRET = defineSecret('GMAIL_USER');
const GOOGLE_SA_SECRET = defineSecret('GOOGLE_SA_KEY');
const CALENDAR_ID = defineString('CALENDAR_ID', { default: 'primary' });

function berlinToUTC(dateStr, timeStr) {
  // Ermittelt UTC-Offset für Berlin dynamisch (berücksichtigt Sommer-/Winterzeit)
  const noon = new Date(`${dateStr}T12:00:00Z`);
  const berlinHour = parseInt(noon.toLocaleString('en-US', { timeZone: 'Europe/Berlin', hour: 'numeric', hour12: false }));
  const utcOffset = berlinHour - 12;
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, m] = timeStr.split(':').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h - utcOffset, m));
}

async function computeTaken(date) {

  // 1. Bereits gebuchte Slots aus Firestore
  const snap = await db.collection('bookings')
    .where('date', '==', date)
    .where('status', '==', 'confirmed')
    .get();
  const taken = new Set(snap.docs.map(d => d.data().time));

  // 2. Google Kalender prüfen – Slots die mit eigenen Terminen kollidieren blockieren
  try {
    const saKey = GOOGLE_SA_SECRET.value();
    if (saKey && saKey !== 'not-set') {
      const auth = calendarAuth(saKey);
      const calendar = google.calendar({ version: 'v3', auth });
      const dayStart = new Date(`${date}T00:00:00Z`);
      const dayEnd   = new Date(`${date}T23:59:59Z`);
      const res = await calendar.events.list({
        calendarId: CALENDAR_ID.value() || 'primary',
        timeMin: dayStart.toISOString(),
        timeMax: dayEnd.toISOString(),
        singleEvents: true,
      });
      for (const ev of (res.data.items || [])) {
        if (ev.summary && ev.summary.startsWith('Erstgespräch:')) continue; // eigene Buchungen überspringen
        if (!ev.start.dateTime) continue; // Ganztags-Einträge ignorieren
        const evStart = new Date(ev.start.dateTime).getTime();
        const evEnd   = new Date(ev.end.dateTime).getTime();
        for (const slot of SLOTS) {
          const slotStart = berlinToUTC(date, slot).getTime();
          const slotEnd   = slotStart + 20 * 60 * 1000;
          if (evStart < slotEnd && evEnd > slotStart) taken.add(slot);
        }
      }
    }
  } catch (err) {
    console.error('Kalender-Check-Fehler (ignoriert):', err.message);
  }

  return [...taken];
}

exports.getAvailableSlots = onCall({ secrets: [GOOGLE_SA_SECRET] }, async (req) => {
  const date = req.data && req.data.date;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
  }
  return { taken: await computeTaken(date) };
});

function calendarAuth(saKeyJson) {
  const sa = JSON.parse(saKeyJson);
  return new google.auth.GoogleAuth({ credentials: sa, scopes: ['https://www.googleapis.com/auth/calendar.events'] });
}

async function addCalendarEvent(saKeyJson, calendarId, date, time, name, phone) {
  try {
    const auth = calendarAuth(saKeyJson);
    const calendar = google.calendar({ version: 'v3', auth });
    const [h, min] = time.split(':').map(Number);
    const startISO = `${date}T${time}:00+01:00`;
    const endH = Math.floor((h * 60 + min + 20) / 60);
    const endMin = (h * 60 + min + 20) % 60;
    const endISO = `${date}T${String(endH).padStart(2,'0')}:${String(endMin).padStart(2,'0')}:00+01:00`;
    const res = await calendar.events.insert({
      calendarId: calendarId || 'primary',
      requestBody: {
        summary: `Erstgespräch: ${name}`,
        description: `Telefon-Erstgespräch über ycblischke.de/termin/\n${phone ? 'Tel: ' + phone : 'Keine Telefonnummer angegeben'}`,
        start: { dateTime: startISO, timeZone: 'Europe/Berlin' },
        end:   { dateTime: endISO,   timeZone: 'Europe/Berlin' },
        reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 }] },
      },
    });
    return res.data.id; // Google Calendar Event-ID zurückgeben
  } catch (err) {
    console.error('Calendar-Fehler (Buchung trotzdem gespeichert):', err.message);
    return null;
  }
}

async function deleteCalendarEvent(saKeyJson, calendarId, eventId) {
  try {
    const auth = calendarAuth(saKeyJson);
    const calendar = google.calendar({ version: 'v3', auth });
    await calendar.events.delete({ calendarId: calendarId || 'primary', eventId });
  } catch (err) {
    console.error('Calendar-Löschen-Fehler:', err.message);
  }
}

exports.bookSlot = onCall({ secrets: [GMAIL_SECRET, GMAIL_USER_SECRET, GOOGLE_SA_SECRET] }, async (req) => {
  const { date, time, name, email, phone } = req.data || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
  // Frühestens morgen buchbar (Vergleich in Europe/Berlin)
  const todayBerlin = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  if (date <= todayBerlin)
    throw new HttpsError('invalid-argument', 'Bitte wählen Sie einen Termin ab morgen.');
  if (!SLOTS.includes(time))
    throw new HttpsError('invalid-argument', 'Ungültige Uhrzeit.');
  if (!name || name.length < 2)
    throw new HttpsError('invalid-argument', 'Bitte Namen angeben.');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new HttpsError('invalid-argument', 'Ungültige E-Mail.');

  // Doppelbuchung prüfen (atomisch via Transaction)
  const cancelToken = crypto.randomBytes(24).toString('hex');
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
      cancelToken,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });

  // Bestätigungsmail an Kunden + Info an Yves
  const [y, m, d2] = date.split('-');
  const months = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
  const dateDE = `${parseInt(d2)}. ${months[parseInt(m)-1]} ${y}`;

  const cancelUrl = `https://europe-west3-ycblischke-webseite.cloudfunctions.net/cancelBooking?token=${cancelToken}`;
  const mailText = `Hallo ${name.split(' ')[0]},\n\nIhr Erstgespräch am ${dateDE} um ${time} Uhr ist bestätigt.\n\nDauer: 20 Minuten · kostenlos · per Telefon.\n\nIch rufe Sie zum vereinbarten Termin an.\n\nBis dann!\nYves Claudio Blischke\nhttps://ycblischke.de`;
  const ownerText = `Neuer Termin: ${name} · ${dateDE} · ${time} Uhr\nE-Mail: ${email}${phone ? '\nTel: ' + phone : ''}\n\n❌ Stornieren: ${cancelUrl}`;

  try {
    const nodemailer = require('nodemailer');
    const GMAIL_USER = GMAIL_USER_SECRET.value();
    const GMAIL_PASS = GMAIL_SECRET.value();
    const t2 = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_PASS } });
    await Promise.all([
      t2.sendMail({ from: '"Yves Claudio Blischke" <info@ycblischke.de>', to: email, subject: `Termin bestätigt – ${dateDE} ${time} Uhr`, text: mailText }),
      t2.sendMail({ from: '"Terminbuchung" <info@ycblischke.de>', to: OWNER_EMAIL, subject: `📅 Neuer Termin: ${name} · ${dateDE} ${time}`, text: ownerText }),
    ]);
  } catch(mailErr) {
    console.error('Mail-Fehler (Buchung trotzdem gespeichert):', mailErr.message);
  }

  // Google Calendar – Event-ID für späteres Löschen speichern
  const saKey = GOOGLE_SA_SECRET.value();
  if (saKey && saKey !== 'not-set') {
    const eventId = await addCalendarEvent(saKey, CALENDAR_ID.value(), date, time, name, phone);
    if (eventId) await ref.update({ calEventId: eventId });
  }

  return {};
});

// ── Termin stornieren (per Link in der Owner-Mail) ─────────────────────────────
exports.cancelBooking = onRequest({ secrets: [GMAIL_SECRET, GMAIL_USER_SECRET, GOOGLE_SA_SECRET] }, async (req, res) => {
  const token = req.query.token;
  if (!token || typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) {
    return res.status(400).send(cancelPage('Ungültiger Link.', false));
  }

  const snap = await db.collection('bookings').where('cancelToken', '==', token).limit(1).get();
  if (snap.empty) return res.status(404).send(cancelPage('Termin nicht gefunden oder bereits storniert.', false));

  const doc = snap.docs[0];
  const b = doc.data();
  if (b.status === 'cancelled') return res.status(200).send(cancelPage('Dieser Termin wurde bereits storniert.', false));

  const [y, m, d2] = b.date.split('-');
  const months = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
  const dateDE = `${parseInt(d2)}. ${months[parseInt(m)-1]} ${y}`;

  await doc.ref.update({ status: 'cancelled', cancelledAt: admin.firestore.FieldValue.serverTimestamp() });

  // Kalender-Eintrag löschen
  const saKey = GOOGLE_SA_SECRET.value();
  if (saKey && b.calEventId) await deleteCalendarEvent(saKey, CALENDAR_ID.value(), b.calEventId);

  // Storno-Mail an Kunden
  try {
    const nodemailer = require('nodemailer');
    const t2 = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER_SECRET.value(), pass: GMAIL_SECRET.value() } });
    await t2.sendMail({
      from: '"Yves Claudio Blischke" <info@ycblischke.de>',
      to: b.email,
      subject: `Termin storniert – ${dateDE} ${b.time} Uhr`,
      text: `Hallo ${b.name.split(' ')[0]},\n\nIhr Erstgespräch am ${dateDE} um ${b.time} Uhr wurde leider storniert.\n\nSie können jederzeit einen neuen Termin buchen:\nhttps://ycblischke.de/termin/\n\nBis bald!\nYves Claudio Blischke`,
    });
  } catch(e) { console.error('Storno-Mail-Fehler:', e.message); }

  res.status(200).send(cancelPage(`Termin am ${dateDE} um ${b.time} Uhr wurde storniert. Der Kunde wurde per E-Mail informiert.`, true));
});

function cancelPage(msg, ok) {
  const color = ok ? '#2e7d32' : '#b71c1c';
  const icon = ok ? '✅' : 'ℹ️';
  return `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Terminbuchung</title><style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Inter,sans-serif;background:#1B2F5E;color:#e8edf8;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:2rem}.card{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);border-radius:20px;padding:2.5rem;max-width:420px;text-align:center}.icon{font-size:3rem;margin-bottom:1rem}.msg{font-size:1.1rem;line-height:1.6;margin-bottom:1.5rem}a{color:#C8963C;text-decoration:none}</style></head><body><div class="card"><div class="icon">${icon}</div><p class="msg">${msg}</p><a href="https://ycblischke.de/termin/">→ Neue Buchung</a></div></body></html>`;
}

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

// ── Partner-Bereich (Toni / SIT Telemarketing) ───────────────────────────────
// Login per Firebase Auth (E-Mail + Passwort). Zugriff nur für E-Mails in
// PARTNER_EMAILS (.env, kommagetrennt) oder Admin – und nur mit bestätigter E-Mail.
// Daten liegen in Firestore (partnerLeads, dnc); Zugriff ausschließlich über diese Funktionen.
// ─────────────────────────────────────────────────────────────────────────────
const PARTNER_EMAILS = defineString('PARTNER_EMAILS', { default: 'nobody@invalid.example' });
const ADMIN_EMAILS = ['ycblischke@gmail.com'];
const ERGEBNISSE = {
  angerufen:          'Angerufen – weiter versuchen',
  anruf_1:            '1. Anruf erledigt',
  anruf_2:            '2. Anruf erledigt',
  anruf_3:            '3. Anruf erledigt',
  nicht_erreicht:     'nicht erreicht',
  rueckruf:           'Rückruf gewünscht',
  kein_interesse:     'kein Interesse',
  nicht_mehr_anrufen: 'nicht mehr anrufen',
  termin:             'Termin vereinbart',
};

function partnerCheck(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Bitte anmelden.');
  const email = String(req.auth.token.email || '').toLowerCase();
  if (!req.auth.token.email_verified)
    throw new HttpsError('permission-denied', 'E-Mail-Adresse noch nicht bestätigt.');
  const partners = PARTNER_EMAILS.value().split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const isAdmin = ADMIN_EMAILS.includes(email);
  if (!isAdmin && !partners.includes(email))
    throw new HttpsError('permission-denied', 'Kein Zugang.');
  return { uid: req.auth.uid, email, isAdmin };
}

function str(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }
const FIELDS_PUBLIC = ['freigegeben','firma','ort','telefon','webseite','branche','mangel','ansprechpartner','notiz','status','reservedByEmail','terminDate','terminTime','rueckrufDatum','ergebnisText','sperre','erstKontaktBy','argument','rueckrufZeit','rueckrufBy','telefon2','email','herkunft','brief','briefAm','vorschauUrl','briefPdfName','briefPdfBytes','aufgabe','aufgabeBis'];
function leadOut(doc) {
  const d = doc.data(); const o = { id: doc.id };
  for (const k of FIELDS_PUBLIC) if (d[k] !== undefined) o[k] = d[k];
  o.versuche = d.versuche || 0;
  o.updatedMs = d.updatedAt && d.updatedAt.toMillis ? d.updatedAt.toMillis() : 0;
  return o;
}

const TS = () => admin.firestore.FieldValue.serverTimestamp();
// Änderungsverlauf: nur Server schreibt, nie gelöscht/überschrieben (Firestore-Regeln sperren Clients komplett)
function logTx(t, ref, me, aktion, text) { t.set(ref.collection('log').doc(), { ts: TS(), by: me.email, aktion, text: str(text, 1500) }); }
function diffText(d, neu) { return Object.keys(neu).filter(k => String(d[k] || '') !== String(neu[k] || '')).map(k => `${k}: „${str(d[k], 80)}“ → „${str(neu[k], 80)}“`).join(' · '); }

exports.partnerLeads = onCall({}, async (req) => {
  const me = partnerCheck(req);
  const all = me.isAdmin && req.data && req.data.all;
  const q = all ? db.collection('partnerLeads') : db.collection('partnerLeads').where('freigegeben', '==', true);
  const snap = await q.limit(500).get();
  const leads = snap.docs.filter(d => all || d.data().status !== 'gesperrt').map(leadOut);
  if (!me.isAdmin) leads.forEach(l => { delete l.vorschauUrl; delete l.briefPdfName; delete l.briefPdfBytes; delete l.aufgabe; delete l.aufgabeBis; });   // Briefe/Vorschau-Links nur für den Inhaber
  return { me: { email: me.email, isAdmin: me.isAdmin }, leads };
});

exports.partnerClaim = onCall({}, async (req) => {
  const me = partnerCheck(req);
  const id = str(req.data && req.data.leadId, 80);
  const release = !!(req.data && req.data.release);
  if (!id) throw new HttpsError('invalid-argument', 'Adresse fehlt.');
  const ref = db.collection('partnerLeads').doc(id);
  await db.runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists || !s.data().freigegeben || s.data().status === 'gesperrt' || (s.data().sperre && !me.isAdmin))
      throw new HttpsError('not-found', 'Adresse nicht verfügbar.');
    const d = s.data();
    if (release) {
      if (d.reservedBy === me.uid || me.isAdmin) { t.update(ref, { reservedBy: null, reservedByEmail: null, status: d.status === 'in_arbeit' ? 'neu' : d.status }); logTx(t, ref, me, 'zurückgegeben', 'Adresse wieder freigegeben'); }
      return;
    }
    if (d.reservedBy && d.reservedBy !== me.uid)
      throw new HttpsError('already-exists', 'Diese Adresse bearbeitet gerade jemand anderes.');
    const upd = { reservedBy: me.uid, reservedByEmail: me.email, reservedAt: TS(), status: d.status === 'neu' ? 'in_arbeit' : d.status };
    if (!d.erstKontaktBy) { upd.erstKontaktBy = me.email; upd.erstKontaktAt = TS(); }
    t.update(ref, upd);
    logTx(t, ref, me, 'übernommen', 'Adresse zur Bearbeitung übernommen');
  });
  return {};
});


// Prüft, ob im Kalender zur gewünschten Zeit schon etwas liegt. Liefert Liste der Kollisionen.
async function kalenderKonflikte(date, time, minuten, ignoreEventId) {
  const out = [];
  const start = berlinToUTC(date, time).getTime(), end = start + minuten * 60000;
  const saKey = GOOGLE_SA_SECRET.value();
  if (saKey && saKey !== 'not-set') {
    const calendar = google.calendar({ version: 'v3', auth: calendarAuth(saKey) });
    const res = await calendar.events.list({ calendarId: CALENDAR_ID.value() || 'primary', timeMin: new Date(start - 6 * 3600000).toISOString(), timeMax: new Date(end + 6 * 3600000).toISOString(), singleEvents: true });
    const hm = ms => new Date(ms).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
    for (const ev of (res.data.items || [])) {
      if (ev.id === ignoreEventId || ev.status === 'cancelled' || !ev.start || !ev.start.dateTime) continue;
      const a = new Date(ev.start.dateTime).getTime(), b = new Date(ev.end.dateTime).getTime();
      if (a < end && b > start) out.push((ev.summary || 'Termin') + ' (' + hm(a) + '–' + hm(b) + ')');
    }
  }
  return out;
}

// Alten Partner-Termin stornieren (Buchung + Kalendereintrag), wenn für dieselbe Adresse neu gebucht oder ein anderes Ergebnis gesetzt wird
async function cancelOldBooking(bookingId, saKey, keepId) {
  if (!bookingId || bookingId === keepId) return;
  try {
    const bRef = db.collection('bookings').doc(bookingId);
    const b = await bRef.get();
    if (!b.exists) return;
    const x = b.data();
    await bRef.update({ status: 'cancelled', cancelledAt: admin.firestore.FieldValue.serverTimestamp(), cancelledBy: 'partner-umbuchung' });
    if (x.calEventId && saKey && saKey !== 'not-set') {
      const calendar = google.calendar({ version: 'v3', auth: calendarAuth(saKey) });
      try { await calendar.events.delete({ calendarId: CALENDAR_ID.value() || 'primary', eventId: x.calEventId }); } catch (e) { /* schon weg */ }
    }
  } catch (e) { console.error('Alt-Termin-Storno-Fehler:', e.message); }
}

exports.partnerResult = onCall({ secrets: [GOOGLE_SA_SECRET] }, async (req) => {
  const me = partnerCheck(req);
  const { leadId, ergebnis } = req.data || {};
  const id = str(leadId, 80);
  if (!id || !ERGEBNISSE[ergebnis] || ergebnis === 'termin')
    throw new HttpsError('invalid-argument', 'Ungültige Angaben (Termine bitte über „Termin vereinbaren“).');
  const notiz = str(req.data.notiz, 1000);
  const ansprech = str(req.data.ansprechpartner, 120);
  const telefon = str(req.data.telefon, 60);
  const telefon2 = str(req.data.telefon2, 60);
  const email = str(req.data.email, 160).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpsError('invalid-argument', 'Ungültige E-Mail.');
  const rueckruf = /^\d{4}-\d{2}-\d{2}$/.test(String(req.data.rueckrufDatum || '')) ? req.data.rueckrufDatum : null;
  const rzeit = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.data.rueckrufZeit || '')) ? req.data.rueckrufZeit : '10:00';
  const ref = db.collection('partnerLeads').doc(id);
  const info = {};
  if (ergebnis === 'rueckruf' && rueckruf && me.isAdmin && !req.data.ueberschreiben) {
    let k = [];
    try { k = await kalenderKonflikte(rueckruf, rzeit, 15, (await ref.get()).data().rueckrufEventId); }
    catch (e) { console.error('Konflikt-Check-Fehler:', e.message); }
    if (k.length) throw new HttpsError('failed-precondition', 'KONFLIKT: Zu dieser Zeit ist bei dir schon etwas eingetragen: ' + k.join('; '));
  }
  await db.runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists || (!s.data().freigegeben && !me.isAdmin) || (s.data().sperre && !me.isAdmin)) throw new HttpsError('not-found', 'Adresse nicht verfügbar.');
    const d = s.data();
    if (d.reservedBy !== me.uid && !me.isAdmin)
      throw new HttpsError('permission-denied', 'Bitte zuerst die Adresse übernehmen.');
    Object.assign(info, { oldBooking: d.status === 'termin' ? (d.bookingId || null) : null, firma: d.firma || '', tel: telefon || d.telefon || '', ap: ansprech || d.ansprechpartner || '', oldEv: d.rueckrufEventId || null });
    const versuche = ergebnis === 'angerufen' ? (d.versuche || 0) + 1 : (d.versuche || 0);
    const etext = ergebnis === 'angerufen' ? `${versuche}. Anruf – weiter versuchen` : ERGEBNISSE[ergebnis];
    const upd = { versuche, status: ergebnis === 'nicht_mehr_anrufen' ? 'gesperrt' : (ergebnis === 'angerufen' ? 'anruf_' + Math.min(versuche, 3) : ergebnis), ergebnisText: etext, rueckrufDatum: ergebnis === 'rueckruf' ? rueckruf : null, updatedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (ansprech) upd.ansprechpartner = ansprech;
    if (telefon) upd.telefon = telefon;
    if (telefon2) upd.telefon2 = telefon2;
    if (email) upd.email = email;
    if (ergebnis === 'nicht_mehr_anrufen') {
      upd.reservedBy = null; upd.reservedByEmail = null;
      t.set(db.collection('dnc').doc(id), { firma: d.firma || '', telefon: telefon || d.telefon || '', createdAt: admin.firestore.FieldValue.serverTimestamp(), by: me.email });
    }
    const aend = diffText(d, { ansprechpartner: upd.ansprechpartner !== undefined ? upd.ansprechpartner : d.ansprechpartner, telefon: upd.telefon !== undefined ? upd.telefon : d.telefon, telefon2: upd.telefon2 !== undefined ? upd.telefon2 : d.telefon2, email: upd.email !== undefined ? upd.email : d.email });
    if (me.isAdmin && ['rueckruf', 'kein_interesse', 'nicht_mehr_anrufen'].includes(ergebnis)) { upd.sperre = true; upd.freigegeben = false; }   // echtes Gespräch beim Inhaber -> aus Tonis Liste (nicht bei Anrufversuchen)   // vom Inhaber bearbeitet -> aus Tonis Liste
    if (ergebnis === 'rueckruf') {
      upd.rueckrufZeit = rzeit; upd.rueckrufBy = me.email;
      upd.rueckrufTs = rueckruf ? admin.firestore.Timestamp.fromDate(berlinToUTC(rueckruf, rzeit)) : null;
      upd.rueckrufMailSent = false;
    } else { upd.rueckrufBy = null; upd.rueckrufTs = null; upd.rueckrufMailSent = false; upd.rueckrufZeit = null; }
    t.update(ref, upd);
    t.set(ref.collection('calls').doc(), { ts: admin.firestore.FieldValue.serverTimestamp(), by: me.email, ergebnis, ergebnisText: etext, notiz, rueckrufDatum: upd.rueckrufDatum });
    logTx(t, ref, me, 'Ergebnis: ' + etext, [notiz, upd.rueckrufDatum ? 'Rückruf ' + upd.rueckrufDatum + ' ' + rzeit : '', aend, (me.isAdmin && ['rueckruf', 'kein_interesse', 'nicht_mehr_anrufen'].includes(ergebnis)) ? '(Inhaber: Adresse aus Tonis Liste genommen)' : ''].filter(Boolean).join(' · '));
  });

  if (info.oldBooking) await cancelOldBooking(info.oldBooking, GOOGLE_SA_SECRET.value());
  // Rückruf in Yves' Google-Kalender eintragen (alter Eintrag wird ersetzt/entfernt)
  let kalender = 'kein Rückruf';
  const saKey = GOOGLE_SA_SECRET.value();
  if (ergebnis === 'rueckruf' && !me.isAdmin) kalender = 'erinnerung';
  if (ergebnis === 'rueckruf' && me.isAdmin && (!saKey || saKey === 'not-set')) kalender = 'FEHLER: Kalender nicht verbunden';
  if (saKey && saKey !== 'not-set' && (me.isAdmin || info.oldEv)) {
    try {
      const calendar = google.calendar({ version: 'v3', auth: calendarAuth(saKey) });
      const calId = CALENDAR_ID.value() || 'primary';
      if (info.oldEv) { try { await calendar.events.delete({ calendarId: calId, eventId: info.oldEv }); } catch (e) { /* schon weg */ } await ref.update({ rueckrufEventId: null }); }
      if (ergebnis === 'rueckruf' && rueckruf && me.isAdmin) {
        const [h, mi] = rzeit.split(':').map(Number); const endMin = h * 60 + mi + 15;
        const res = await calendar.events.insert({ calendarId: calId, requestBody: {
          summary: `📞 Rückruf: ${info.firma}${info.ap ? ' (' + info.ap + ')' : ''}`,
          description: `Rückruf gewünscht\nFirma: ${info.firma}\nAnsprechpartner: ${info.ap || '–'}\nTel: ${info.tel || '–'}${notiz ? '\n\nNotiz: ' + notiz : ''}\nEingetragen von: ${me.email}\n\nPartner-Bereich: https://ycblischke.de/partner/`,
          start: { dateTime: `${rueckruf}T${rzeit}:00`, timeZone: 'Europe/Berlin' },
          end:   { dateTime: `${rueckruf}T${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}:00`, timeZone: 'Europe/Berlin' },
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 }] },
        } });
        if (res.data.id) { await ref.update({ rueckrufEventId: res.data.id }); kalender = 'ok'; }
      }
    } catch (e) { console.error('Kalender-Fehler (Ergebnis gespeichert):', e.message); kalender = 'FEHLER: ' + e.message; }
  }
  return { kalender };
});


// Erinnerungs-Mail für geplante Rückrufe (Partner und Inhaber ohne Kalendereintrag): 30 Min. vorher
exports.partnerRueckrufMail = onSchedule({ schedule: 'every 10 minutes', timeZone: 'Europe/Berlin', secrets: [GMAIL_SECRET, GMAIL_USER_SECRET] }, async () => {
  const now = Date.now();
  const snap = await db.collection('partnerLeads')
    .where('rueckrufTs', '<=', admin.firestore.Timestamp.fromMillis(now + 30 * 60000))
    .where('rueckrufTs', '>=', admin.firestore.Timestamp.fromMillis(now - 3 * 3600000)).get();
  const due = snap.docs.filter(d => { const x = d.data(); return x.status === 'rueckruf' && x.rueckrufMailSent !== true && x.rueckrufBy; });
  if (!due.length) return;
  const nodemailer = require('nodemailer');
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER_SECRET.value(), pass: GMAIL_SECRET.value() } });
  for (const d of due) {
    const x = d.data();
    try {
      await t.sendMail({
        from: `"Partner-Bereich" <${GMAIL_USER_SECRET.value()}>`, to: x.rueckrufBy,
        subject: `📞 Rückruf um ${x.rueckrufZeit || ''} Uhr: ${x.firma || ''}`,
        text: `Gleich ist ein Rückruf geplant:\n\nFirma: ${x.firma || ''}\nAnsprechpartner: ${x.ansprechpartner || '–'}\nTelefon: ${x.telefon || '–'}\nZeit: ${x.rueckrufDatum || ''} ${x.rueckrufZeit || ''} Uhr\n\nDeine Rückrufe im Partner-Bereich: https://ycblischke.de/partner/\n\n– automatische Erinnerung`,
      });
      await d.ref.update({ rueckrufMailSent: true });
    } catch (e) { console.error('Rückruf-Mail fehlgeschlagen', d.id, e.message); }
  }
});

exports.partnerSlots = onCall({ secrets: [GOOGLE_SA_SECRET] }, async (req) => {
  partnerCheck(req);
  const date = req.data && req.data.date;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
  return { taken: await computeTaken(date) };
});

exports.partnerBook = onCall({ secrets: [GMAIL_SECRET, GMAIL_USER_SECRET, GOOGLE_SA_SECRET] }, async (req) => {
  const me = partnerCheck(req);
  const { leadId, date, time } = req.data || {};
  const id = str(leadId, 80);
  if (!id) throw new HttpsError('invalid-argument', 'Adresse fehlt.');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
  const todayBerlin = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  if (date <= todayBerlin) throw new HttpsError('invalid-argument', 'Bitte einen Termin ab morgen wählen.');
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) throw new HttpsError('invalid-argument', 'Nur Montag bis Freitag.');
  if (!SLOTS.includes(time)) throw new HttpsError('invalid-argument', 'Ungültige Uhrzeit.');
  const ansprech = str(req.data.ansprechpartner, 120);
  const telefon = str(req.data.telefon, 60);
  const email = str(req.data.email, 160).toLowerCase();
  const notiz = str(req.data.notiz, 1000);
  if (ansprech.length < 2) throw new HttpsError('invalid-argument', 'Bitte Ansprechpartner angeben.');
  if (telefon.length < 5) throw new HttpsError('invalid-argument', 'Bitte Telefonnummer angeben.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpsError('invalid-argument', 'Ungültige E-Mail.');

  // Slot muss auch im Google-Kalender frei sein
  if ((await computeTaken(date)).includes(time)) throw new HttpsError('already-exists', 'Dieser Termin ist leider schon belegt.');

  const leadRef = db.collection('partnerLeads').doc(id);
  const bRef = db.collection('bookings').doc(`${date}_${time.replace(':','')}`);
  const cancelToken = crypto.randomBytes(24).toString('hex');
  let firma = '', oldBooking = null;
  await db.runTransaction(async t => {
    const [ls, bs] = await Promise.all([t.get(leadRef), t.get(bRef)]);
    if (!ls.exists || (!ls.data().freigegeben && !me.isAdmin) || ls.data().status === 'gesperrt' || (ls.data().sperre && !me.isAdmin)) throw new HttpsError('not-found', 'Adresse nicht verfügbar.');
    const d = ls.data();
    if (d.reservedBy !== me.uid && !me.isAdmin) throw new HttpsError('permission-denied', 'Bitte zuerst die Adresse übernehmen.');
    if (bs.exists && bs.data().status === 'confirmed') throw new HttpsError('already-exists', 'Dieser Termin ist leider schon vergeben.');
    firma = d.firma || ''; oldBooking = d.status === 'termin' ? (d.bookingId || null) : null;
    t.set(bRef, { date, time, name: `${firma} – ${ansprech}`, email: email || '', phone: telefon, status: 'confirmed', cancelToken, source: 'partner', leadId: id, bookedBy: me.email, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    logTx(t, leadRef, me, 'Termin vereinbart', `${date} ${time} · Ansprechpartner ${ansprech} · Tel ${telefon}${notiz ? ' · ' + notiz : ''}`);
    t.update(leadRef, { status: 'termin', ergebnisText: 'Termin vereinbart', terminDate: date, terminTime: time, ansprechpartner: ansprech, telefon, ...(req.data.telefon2 ? { telefon2: str(req.data.telefon2, 60) } : {}), ...(email ? { email } : {}), bookingId: bRef.id, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    t.set(leadRef.collection('calls').doc(), { ts: admin.firestore.FieldValue.serverTimestamp(), by: me.email, ergebnis: 'termin', ergebnisText: `Termin ${date} ${time}`, notiz, rueckrufDatum: null });
  });

  const [y, m, d2] = date.split('-');
  const months = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];
  const dateDE = `${parseInt(d2)}. ${months[parseInt(m)-1]} ${y}`;
  const cancelUrl = `https://europe-west3-ycblischke-webseite.cloudfunctions.net/cancelBooking?token=${cancelToken}`;
  try {
    const nodemailer = require('nodemailer');
    const t2 = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER_SECRET.value(), pass: GMAIL_SECRET.value() } });
    const jobs = [t2.sendMail({ from: '"Terminbuchung" <info@ycblischke.de>', to: OWNER_EMAIL, subject: `📅 Neuer Termin (über Toni): ${firma} · ${dateDE} ${time}`,
      text: `Termin über den Partner-Bereich:\n${firma} · ${ansprech}\n${dateDE} · ${time} Uhr\nTel: ${telefon}${email ? '\nE-Mail: ' + email : ''}${notiz ? '\n\nNotiz: ' + notiz : ''}\nVereinbart von: ${me.email}\n\n❌ Stornieren: ${cancelUrl}` })];
    if (email) jobs.push(t2.sendMail({ from: '"Yves Claudio Blischke" <info@ycblischke.de>', to: email, subject: `Termin bestätigt – ${dateDE} ${time} Uhr`,
      text: `Hallo ${ansprech.split(' ')[0]},\n\nwie telefonisch besprochen: Ihr kostenloses Erstgespräch am ${dateDE} um ${time} Uhr ist eingetragen.\n\nDauer: 20 Minuten · per Telefon. Ich rufe Sie zum vereinbarten Termin an.\n\nBis dann!\nYves Claudio Blischke\nhttps://ycblischke.de` }));
    await Promise.all(jobs);
  } catch (e) { console.error('Mail-Fehler (Buchung gespeichert):', e.message); }

  const saKey = GOOGLE_SA_SECRET.value();
  await cancelOldBooking(oldBooking, saKey, bRef.id);
  let kalender = 'FEHLER: Kalender nicht verbunden';
  if (saKey && saKey !== 'not-set') {
    const [h, mi] = time.split(':').map(Number);
    try {
      const calendar = google.calendar({ version: 'v3', auth: calendarAuth(saKey) });
      const endMin = h * 60 + mi + 20;
      const res = await calendar.events.insert({
        calendarId: CALENDAR_ID.value() || 'primary',
        requestBody: {
          summary: `Erstgespräch: ${firma} (${ansprech})`,
          description: `Termin über Toni / SIT Telemarketing\nFirma: ${firma}\nAnsprechpartner: ${ansprech}\nTel: ${telefon}${email ? '\nE-Mail: ' + email : ''}${notiz ? '\n\nNotiz: ' + notiz : ''}\nVereinbart von: ${me.email}`,
          start: { dateTime: `${date}T${time}:00`, timeZone: 'Europe/Berlin' },
          end:   { dateTime: `${date}T${String(Math.floor(endMin/60)).padStart(2,'0')}:${String(endMin%60).padStart(2,'0')}:00`, timeZone: 'Europe/Berlin' },
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 }] },
        },
      });
      if (res.data.id) { await bRef.update({ calEventId: res.data.id }); kalender = 'ok'; }
    } catch (e) { console.error('Calendar-Fehler (Buchung gespeichert):', e.message); kalender = 'FEHLER: ' + e.message; }
  }
  return { kalender };
});

// Nur Admin: Adressen importieren / freigeben
exports.adminImportLeads = onCall({}, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const list = Array.isArray(req.data && req.data.leads) ? req.data.leads.slice(0, 500) : [];
  const freigeben = !!(req.data && req.data.freigegeben);
  const brief = !!(req.data && req.data.brief);   // Briefe-Liste: nur Inhaber, nie für Toni
  let n = 0;
  for (const l of list) {
    const firma = str(l.firma, 160); if (!firma) continue;
    const key = crypto.createHash('sha1').update(firma.toLowerCase() + '|' + str(l.ort, 80).toLowerCase()).digest('hex').slice(0, 20);
    const dnc = await db.collection('dnc').doc(key).get();
    if (dnc.exists) continue;
    const exist = await db.collection('partnerLeads').doc(key).get();
    // Briefe-Liste: Rückruf-Termin (Datum/Zeit/Kalender-ID) darf auch bei schon importierten Briefe-Adressen nachgetragen werden
    const rrDat = /^\d{4}-\d{2}-\d{2}$/.test(String(l.rueckrufDatum || '')) ? l.rueckrufDatum : null;
    const rrZeit = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(l.rueckrufZeit || '')) ? l.rueckrufZeit : '10:00';
    const rrFelder = () => ({ status: 'rueckruf', ergebnisText: 'Rückruf (Zusage der Firma)', rueckrufDatum: rrDat, rueckrufZeit: rrZeit, rueckrufBy: me.email,
      rueckrufTs: admin.firestore.Timestamp.fromDate(berlinToUTC(rrDat, rrZeit)), rueckrufMailSent: false, rueckrufEventId: str(l.rueckrufEventId, 120) || null });
    if (exist.exists) {
      if (brief && rrDat && exist.data().brief && exist.data().status !== 'rueckruf') {
        await exist.ref.update({ ...rrFelder(), updatedAt: TS() });
        await exist.ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Rückruf eingetragen', text: `${rrDat} ${rrZeit} (Zusage der Firma, aus Briefe-Liste)` });
        n++;
      } else if (brief && !exist.data().brief && exist.data().status === 'neu' && !exist.data().reservedBy) {
        // Bestehender, noch unbearbeiteter Lead bekommt nachträglich den Brief-Status (nur Inhaber): gesperrt, nicht für Toni
        await exist.ref.update({ brief: true, briefAm: str(l.briefAm, 20), sperre: true, freigegeben: false, updatedAt: TS() });
        await exist.ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Brief eingetragen', text: `Brief geplant/versendet am ${str(l.briefAm, 20)} (nachträglich aus Briefe-Liste, für Toni gesperrt)` });
        n++;
      }
      continue;   // sonst: bestehende Adressen nie überschreiben/zurücksetzen
    }
    await db.collection('partnerLeads').doc(key).set({
      firma, ort: str(l.ort, 80), telefon: str(l.telefon, 60), webseite: str(l.webseite, 200), branche: str(l.branche, 80),
      mangel: str(String(l.mangel || '').split(/\s*Argument:\s*/)[0], 600), argument: str(String(l.mangel || '').split(/\s*Argument:\s*/).slice(1).join(' '), 600), ansprechpartner: str(l.ansprechpartner, 120), notiz: str(l.notiz, 600),
      ...(brief ? { brief: true, briefAm: str(l.briefAm, 20), sperre: true } : {}),
      ...(brief && rrDat ? rrFelder() : {}),
      freigegeben: brief ? false : freigeben, status: (brief && rrDat) ? 'rueckruf' : 'neu', reservedBy: null, reservedByEmail: null, createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await db.collection('partnerLeads').doc(key).collection('log').add({ ts: TS(), by: me.email, aktion: 'importiert', text: brief ? 'Import (Briefe-Liste, nur Inhaber)' : (freigeben ? 'Import (freigegeben)' : 'Import (nicht freigegeben)') });
    n++;
  }
  return { importiert: n };
});

exports.adminFreigabe = onCall({}, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const ids = Array.isArray(req.data && req.data.ids) ? req.data.ids.slice(0, 500) : [];
  const frei = !!(req.data && req.data.freigegeben);
  for (const id of ids) { const r = db.collection('partnerLeads').doc(str(id, 80)); await r.update(frei ? { freigegeben: true, sperre: false } : { freigegeben: false }); await r.collection('log').add({ ts: TS(), by: me.email, aktion: frei ? 'für Toni freigegeben' : 'Freigabe entzogen', text: '' }); }
  return { geaendert: ids.length };
});


// ---- Notiz (anhängen, nie überschreiben) / Verlauf / Inhaber-Werkzeuge ----
exports.partnerNote = onCall({}, async (req) => {
  const me = partnerCheck(req);
  const id = str(req.data && req.data.leadId, 80), notiz = str(req.data && req.data.notiz, 1000);
  const ansprech = str(req.data && req.data.ansprechpartner, 120), telefon = str(req.data && req.data.telefon, 60);
  const telefon2 = str(req.data && req.data.telefon2, 60), email = str(req.data && req.data.email, 160).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpsError('invalid-argument', 'Ungültige E-Mail.');
  if (!id) throw new HttpsError('invalid-argument', 'Adresse fehlt.');
  const ref = db.collection('partnerLeads').doc(id);
  await db.runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists || !s.data().freigegeben && !me.isAdmin || (s.data().sperre && !me.isAdmin)) throw new HttpsError('not-found', 'Adresse nicht verfügbar.');
    if (s.data().reservedBy !== me.uid && !me.isAdmin) throw new HttpsError('permission-denied', 'Bitte zuerst die Adresse übernehmen.');
    const d = s.data(); const upd = {};
    if (ansprech) upd.ansprechpartner = ansprech;
    if (telefon) upd.telefon = telefon;
    if (telefon2) upd.telefon2 = telefon2;
    if (email) upd.email = email;
    const aend = diffText(d, { ansprechpartner: upd.ansprechpartner !== undefined ? upd.ansprechpartner : d.ansprechpartner, telefon: upd.telefon !== undefined ? upd.telefon : d.telefon, telefon2: upd.telefon2 !== undefined ? upd.telefon2 : d.telefon2, email: upd.email !== undefined ? upd.email : d.email });
    if (!notiz && !aend) throw new HttpsError('invalid-argument', 'Bitte eine Notiz eingeben.');
    if (aend) { t.update(ref, upd); logTx(t, ref, me, 'Daten geändert', aend); }
    if (notiz) logTx(t, ref, me, 'Notiz', notiz);
  });
  return {};
});

exports.partnerLog = onCall({}, async (req) => {
  const me = partnerCheck(req);
  const id = str(req.data && req.data.leadId, 80);
  const ref = db.collection('partnerLeads').doc(id);
  const s = await ref.get();
  if (!s.exists || (!me.isAdmin && (!s.data().freigegeben || s.data().sperre))) throw new HttpsError('not-found', 'Adresse nicht verfügbar.');
  const snap = await ref.collection('log').orderBy('ts', 'desc').limit(100).get();
  return { log: snap.docs.map(d => { const x = d.data(); return { id: d.id, edited: !!x.editedAt, ts: x.ts && x.ts.toMillis ? x.ts.toMillis() : 0, by: x.by || '', aktion: x.aktion || '', text: x.text || '' }; }) };
});

exports.adminResetLead = onCall({ secrets: [GOOGLE_SA_SECRET] }, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const id = str(req.data && req.data.leadId, 80);
  const ref = db.collection('partnerLeads').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Adresse nicht gefunden.');
  const d = snap.data();
  const saKey = GOOGLE_SA_SECRET.value();
  if (d.rueckrufEventId && saKey && saKey !== 'not-set') {
    try { const cal = google.calendar({ version: 'v3', auth: calendarAuth(saKey) }); await cal.events.delete({ calendarId: CALENDAR_ID.value() || 'primary', eventId: d.rueckrufEventId }); } catch (e) { /* schon weg */ }
  }
  if (d.status === 'termin' && d.bookingId) await cancelOldBooking(d.bookingId, saKey);
  const D = admin.firestore.FieldValue.delete();
  await ref.update({ status: 'neu', ergebnisText: D, versuche: 0, rueckrufDatum: D, rueckrufZeit: D, rueckrufBy: D, rueckrufTs: D, rueckrufMailSent: D, rueckrufEventId: D,
    terminDate: D, terminTime: D, bookingId: D, updatedAt: TS() });
  await ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Zurückgesetzt', text: 'Inhaber hat Status, Rückruf und Termin zurückgesetzt (Kalendereinträge entfernt).' });
  return {};
});

exports.adminEditNote = onCall({}, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const id = str(req.data && req.data.leadId, 80), logId = str(req.data && req.data.logId, 80), text = str(req.data && req.data.text, 1000);
  if (!id || !logId || !text) throw new HttpsError('invalid-argument', 'Bitte einen Text eingeben.');
  const ref = db.collection('partnerLeads').doc(id), lRef = ref.collection('log').doc(logId);
  await db.runTransaction(async t => {
    const l = await t.get(lRef);
    if (!l.exists || l.data().aktion !== 'Notiz') throw new HttpsError('not-found', 'Notiz nicht gefunden.');
    const alt = l.data().text || '';
    if (alt === text) return;
    t.update(lRef, { text, editedAt: TS(), editedBy: me.email, previous: admin.firestore.FieldValue.arrayUnion(alt) });
    logTx(t, ref, me, 'Notiz geändert', 'vorher: „' + str(alt, 400) + '“');
  });
  return {};
});

exports.adminEditLead = onCall({}, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const id = str(req.data && req.data.leadId, 80);
  const neu = {};
  for (const [k, n] of [['mangel',600],['argument',600],['ansprechpartner',120],['telefon',60],['telefon2',60],['email',160],['herkunft',200],['branche',80],['webseite',200],['ort',80],['notiz',600]])
    if (req.data && req.data[k] !== undefined) neu[k] = str(req.data[k], n);
  const ref = db.collection('partnerLeads').doc(id);
  await db.runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists) throw new HttpsError('not-found', 'Adresse nicht gefunden.');
    const diff = diffText(s.data(), neu);
    if (!diff) return;
    t.update(ref, { ...neu, updatedAt: TS() });
    logTx(t, ref, me, 'Inhaber geändert', diff);
  });
  return {};
});

exports.adminSperre = onCall({}, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const id = str(req.data && req.data.leadId, 80), sperre = !!(req.data && req.data.sperre);
  const ref = db.collection('partnerLeads').doc(id);
  await db.runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists) throw new HttpsError('not-found', 'Adresse nicht gefunden.');
    t.update(ref, sperre ? { sperre: true, freigegeben: false, reservedBy: null, reservedByEmail: null } : { sperre: false });
    logTx(t, ref, me, sperre ? 'Nur Inhaber (für Toni gesperrt)' : 'Sperre aufgehoben', '');
  });
  return {};
});


// Nur Admin: versehentlich importierte Dateinamen (…pdf / …json) als "Firma" wieder entfernen. Echte Firmen bleiben unberührt.
exports.adminLoescheDateinamen = onCall({}, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const dry = !(req.data && req.data.wirklich);
  const snap = await db.collection('partnerLeads').get();
  const treffer = snap.docs.filter(x => { const y = x.data(); return /\.(pdf|json)\s*$/i.test(String(y.firma || '')) && !y.brief && y.status === 'neu' && !y.reservedBy; });
  const namen = treffer.map(x => x.data().firma);
  if (!dry) {
    for (const t of treffer) {
      for (const sub of ['log', 'briefDatei']) { const q = await t.ref.collection(sub).get(); for (const d of q.docs) await d.ref.delete(); }
      await t.ref.delete();
    }
  }
  return { anzahl: treffer.length, geloescht: !dry, beispiele: namen.slice(0, 5) };
});

// ---- Brief-PDF + Vorschau-Link je Adresse (nur Inhaber) ----
// PDF liegt in Stücken (Firestore max. 1 MB je Dokument) unter partnerLeads/{id}/briefDatei – Regeln sperren Clients, nur diese Funktion liest/schreibt.
const normF = v => String(v || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');
async function findBriefLead(d) {
  if (d.leadId) { const s = await db.collection('partnerLeads').doc(str(d.leadId, 80)).get(); return s.exists ? s : null; }
  const key = crypto.createHash('sha1').update(str(d.firma, 160).toLowerCase() + '|' + str(d.ort, 80).toLowerCase()).digest('hex').slice(0, 20);
  const direkt = await db.collection('partnerLeads').doc(key).get();
  if (direkt.exists) return direkt;
  const nf = normF(d.firma), no = normF(d.ort);
  if (!nf) return null;
  const snap = await db.collection('partnerLeads').where('brief', '==', true).limit(500).get();
  const treffer = snap.docs.filter(x => { const y = x.data(), f = normF(y.firma), o = normF(y.ort);
    return f && (f === nf || f.includes(nf) || nf.includes(f)) && (!no || !o || o.includes(no) || no.includes(o)); });
  return treffer.length === 1 ? treffer[0] : null;
}
exports.adminBrief = onCall({ memory: '512MiB' }, async (req) => {
  const me = partnerCheck(req);
  if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.');
  const d = req.data || {}, aktion = str(d.aktion, 20);
  if (aktion === 'pdf_holen') {
    const ref = db.collection('partnerLeads').doc(str(d.leadId, 80));
    const s = await ref.get();
    if (!s.exists || !s.data().briefPdfName) throw new HttpsError('not-found', 'Kein Brief gespeichert.');
    const teile = await ref.collection('briefDatei').orderBy('i').get();
    const buf = Buffer.concat(teile.docs.map(t => Buffer.from(t.data().data)));
    return { name: s.data().briefPdfName, base64: buf.toString('base64') };
  }
  const lead = await findBriefLead(d);
  if (!lead) throw new HttpsError('not-found', 'Keine passende Adresse gefunden: ' + str(d.firma, 80));
  const ref = lead.ref;
  if (aktion === 'pdf_hoch') {
    const buf = Buffer.from(String(d.base64 || ''), 'base64');
    if (buf.length < 1000 || buf.length > 4 * 1024 * 1024 || buf.subarray(0, 4).toString() !== '%PDF') throw new HttpsError('invalid-argument', 'Keine gültige PDF-Datei (max. 4 MB).');
    const alt = await ref.collection('briefDatei').get();
    for (const t of alt.docs) await t.ref.delete();
    const TEIL = 700000;
    for (let i = 0, n = 0; i < buf.length; i += TEIL, n++) await ref.collection('briefDatei').doc(String(n).padStart(3, '0')).set({ i: n, data: buf.subarray(i, i + TEIL) });
    await ref.update({ briefPdfName: str(d.name, 120), briefPdfBytes: buf.length, briefPdfAt: TS() });
    await ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Brief-PDF gespeichert', text: str(d.name, 120) + ' (' + Math.round(buf.length / 1024) + ' KB)' });
    return { leadId: lead.id, firma: lead.data().firma };
  }
  if (aktion === 'link') {
    const url = str(d.vorschauUrl, 300);
    if (!/^https:\/\/[a-z0-9.-]+\/[\w\-./]*$/i.test(url)) throw new HttpsError('invalid-argument', 'Ungültiger Link.');
    await ref.update({ vorschauUrl: url });
    await ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Vorschau-Link gesetzt', text: url });
    return { leadId: lead.id, firma: lead.data().firma };
  }
  if (aktion === 'aufgabe') {
    const bis = String(d.bis || ''), text = str(d.text, 160);
    if (bis && !/^\d{4}-\d{2}-\d{2}$/.test(bis)) throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
    const D = admin.firestore.FieldValue.delete();
    await ref.update(text ? { aufgabe: text, aufgabeBis: bis || D, updatedAt: TS() } : { aufgabe: D, aufgabeBis: D, updatedAt: TS() });
    await ref.collection('log').add({ ts: TS(), by: me.email, aktion: text ? 'Aufgabe gesetzt' : 'Aufgabe erledigt', text: text ? text + (bis ? ' bis ' + bis : '') : '' });
    return { leadId: lead.id, firma: lead.data().firma };
  }
  if (aktion === 'status') {
    const neu = str(d.status, 20), text = str(d.text, 200);
    if (!['in_arbeit', 'neu', 'kein_interesse'].includes(neu)) throw new HttpsError('invalid-argument', 'Status nicht erlaubt.');
    const D = admin.firestore.FieldValue.delete();
    await ref.update({ status: neu, ergebnisText: text, rueckrufDatum: D, rueckrufZeit: D, rueckrufTs: D, rueckrufMailSent: D, rueckrufEventId: D, updatedAt: TS() });
    await ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Status gesetzt', text: neu + (text ? ' – ' + text : '') });
    return { leadId: lead.id, firma: lead.data().firma };
  }
  if (aktion === 'datum') {
    const dat = String(d.briefAm || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dat)) throw new HttpsError('invalid-argument', 'Ungültiges Datum.');
    await ref.update({ briefAm: dat, updatedAt: TS() });
    await ref.collection('log').add({ ts: TS(), by: me.email, aktion: 'Brief-Datum gesetzt', text: dat });
    return { leadId: lead.id, firma: lead.data().firma };
  }
  throw new HttpsError('invalid-argument', 'Unbekannte Aktion.');
});


// ── Automatische Schnittstelle (nur Schreiben, nur Briefe-Liste für den Inhaber) ──
// Geheimer Schlüssel: Firebase-Secret CRM_AUTO_KEY + Mac-Schlüsselbund "ycb-crm-auto". Kann NICHT lesen oder löschen.
const CRM_AUTO_KEY = defineSecret('CRM_AUTO_KEY');
exports.crmAuto = onRequest({ secrets: [CRM_AUTO_KEY], memory: '512MiB', timeoutSeconds: 300, cors: false }, async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ fehler: 'Nur POST.' });
    const got = String(req.headers['x-crm-key'] || '');
    const want = String(CRM_AUTO_KEY.value() || '');
    const a = Buffer.from(got), b = Buffer.from(want);
    if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ fehler: 'Nicht erlaubt.' });
    const d = req.body || {}, aktion = String(d.aktion || '');
    const auth = { uid: 'crm-auto', token: { email: ADMIN_EMAILS[0], email_verified: true } };
    if (aktion === 'import') {
      const r = await exports.adminImportLeads.run({ auth, data: { leads: d.leads, brief: true, freigegeben: false } });
      return res.json(r);
    }
    if (['pdf_hoch', 'link', 'datum', 'aufgabe', 'status'].includes(aktion)) {
      const r = await exports.adminBrief.run({ auth, data: d });
      return res.json(r);
    }
    return res.status(400).json({ fehler: 'Unbekannte Aktion.' });
  } catch (e) {
    return res.status(e && e.httpErrorCode ? e.httpErrorCode.status : 500).json({ fehler: String(e && e.message || e) });
  }
});

// ── Rechnungen (nur Inhaber) ──────────────────────────────────────────────────
// Kleinunternehmer §19 UStG. Ausgestellte Rechnungen sind unveränderlich; Korrektur nur per Storno.
// Daten liegen nur in Firestore (rk_*), Regeln sperren Clients; Steuernummer/IBAN stehen nie im Code.
const rkAdmin = req => { const me = partnerCheck(req); if (!me.isAdmin) throw new HttpsError('permission-denied', 'Nur für den Inhaber.'); return me; };
const isoDate = (v, fb) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : fb;
const heute = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
function rkPositionen(arr) {
  const list = (Array.isArray(arr) ? arr : []).slice(0, 40).map(p => ({
    text: str(p && p.text, 400),
    menge: Math.max(0, Math.round(Number(p && p.menge) * 100) / 100) || 0,
    einzelCent: Math.round(Number(p && p.einzel) * 100) || 0,
  })).filter(p => p.text);
  list.forEach(p => { p.summeCent = Math.round(p.menge * p.einzelCent); });
  return list;
}
const rkSumme = pos => pos.reduce((s, p) => s + p.summeCent, 0);
function rkOut(doc) {
  const d = doc.data(), o = { id: doc.id };
  for (const k of ['nummer','typ','bezug','kundeId','kundeName','status','datum','leistung','zahlungszielTage','positionen','summeCent','notiz','kunde','absender','bezahltAm','stornoNr']) if (d[k] !== undefined) o[k] = d[k];
  o.createdMs = d.createdAt && d.createdAt.toMillis ? d.createdAt.toMillis() : 0;
  return o;
}
exports.adminRechnung = onCall({}, async (req) => {
  const me = rkAdmin(req);
  const a = str(req.data && req.data.aktion, 30), d = (req.data && req.data.daten) || {};
  const K = db.collection('rk_kunden'), R = db.collection('rk_rechnungen'), E = db.collection('rk_einstellungen').doc('main');

  if (a === 'laden') {
    let ks = await K.get();
    if (ks.empty) {   // Startdaten: öffentliche Firmendaten aus dem Impressum
      await K.doc('layer7').set({ firma: 'layer7 GmbH', ansprechpartner: 'Julian Knöbel (Geschäftsführer)', strasse: 'Reutackerstrasse 42', plz: '79591', ort: 'Eimeldingen', land: 'Deutschland',
        email: 'info@layer7-solutions.de', telefon: '+49 7621 91617991', webseite: 'https://layer7-solutions.de', ustid: 'DE272007585', notiz: 'Angelegt aus dem Impressum der Webseite.', createdAt: TS() });
      ks = await K.get();
    }
    const es = await E.get(), rs = await R.orderBy('createdAt', 'desc').limit(300).get();
    return { kunden: ks.docs.map(x => ({ id: x.id, ...x.data(), createdAt: undefined })), rechnungen: rs.docs.map(rkOut), einstellungen: es.exists ? es.data() : {} };
  }
  if (a === 'einstellungenSpeichern') {
    const o = {}; for (const [k, m] of [['name',120],['strasse',120],['plz',10],['ort',80],['email',120],['telefon',40],['web',80],['steuernummer',40],['iban',40],['bic',20],['bank',80],['zahlungszielTage',3],['fussnote',300]]) o[k] = str(d[k], m);
    await E.set(o, { merge: true }); return {};
  }
  if (a === 'kundeSpeichern') {
    const o = {}; for (const [k, m] of [['firma',160],['ansprechpartner',120],['strasse',120],['plz',10],['ort',80],['land',60],['email',120],['telefon',40],['webseite',120],['ustid',20],['notiz',600]]) o[k] = str(d[k], m);
    if (!o.firma) throw new HttpsError('invalid-argument', 'Bitte einen Firmennamen eintragen.');
    const id = str(d.id, 40);
    if (id) await K.doc(id).set(o, { merge: true }); else await K.add({ ...o, createdAt: TS() });
    return {};
  }
  if (a === 'entwurfSpeichern') {
    const k = await K.doc(str(d.kundeId, 40)).get(); if (!k.exists) throw new HttpsError('invalid-argument', 'Bitte einen Kunden wählen.');
    const pos = rkPositionen(d.positionen);
    const o = { typ: 'rechnung', kundeId: k.id, kundeName: k.data().firma, status: 'entwurf', datum: isoDate(d.datum, heute()), leistung: str(d.leistung, 200),
      zahlungszielTage: Math.min(90, Math.max(0, parseInt(d.zahlungszielTage, 10) || 14)), positionen: pos, summeCent: rkSumme(pos), notiz: str(d.notiz, 800) };
    const id = str(d.id, 40);
    if (id) {
      const s = await R.doc(id).get(); if (!s.exists || s.data().status !== 'entwurf') throw new HttpsError('failed-precondition', 'Nur Entwürfe lassen sich ändern.');
      await R.doc(id).update(o); return { id };
    }
    const ref = await R.add({ ...o, createdAt: TS() }); return { id: ref.id };
  }
  if (a === 'entwurfLoeschen') {
    const ref = R.doc(str(d.id, 40)), s = await ref.get();
    if (!s.exists || s.data().status !== 'entwurf') throw new HttpsError('failed-precondition', 'Nur Entwürfe lassen sich löschen.');
    await ref.delete(); return {};
  }
  if (a === 'ausstellen') {
    const ref = R.doc(str(d.id, 40));
    const es = await E.get(); const ein = es.exists ? es.data() : {};
    if (!ein.steuernummer || !ein.name || !ein.strasse) throw new HttpsError('failed-precondition', 'Bitte zuerst unter „Mein Absender“ Name, Anschrift und Steuernummer eintragen.');
    const nr = await db.runTransaction(async t => {
      const s = await t.get(ref); if (!s.exists || s.data().status !== 'entwurf') throw new HttpsError('failed-precondition', 'Nur Entwürfe lassen sich ausstellen.');
      const x = s.data(); if (!x.positionen || !x.positionen.length) throw new HttpsError('failed-precondition', 'Bitte mindestens eine Position eintragen.');
      const ks = await t.get(K.doc(x.kundeId)); if (!ks.exists) throw new HttpsError('failed-precondition', 'Kunde nicht gefunden.');
      const jahr = x.datum.slice(0, 4), cref = db.collection('rk_zaehler').doc(jahr), c = await t.get(cref);
      const n = (c.exists ? c.data().n : 0) + 1; const nummer = jahr + '-' + String(n).padStart(3, '0');
      t.set(cref, { n });
      const kd = ks.data(); delete kd.createdAt;
      t.update(ref, { status: 'gestellt', nummer, kunde: kd, absender: ein, ausgestelltAt: TS(), ausgestelltBy: me.email });
      return nummer;
    });
    return { nummer: nr };
  }
  if (a === 'bezahlt') {
    const ref = R.doc(str(d.id, 40)), s = await ref.get();
    if (!s.exists || s.data().status !== 'gestellt') throw new HttpsError('failed-precondition', 'Nur gestellte Rechnungen lassen sich als bezahlt markieren.');
    await ref.update({ status: 'bezahlt', bezahltAm: isoDate(d.datum, heute()) }); return {};
  }
  if (a === 'stornieren') {
    const ref = R.doc(str(d.id, 40));
    const nr = await db.runTransaction(async t => {
      const s = await t.get(ref); if (!s.exists || !['gestellt', 'bezahlt'].includes(s.data().status) || s.data().typ !== 'rechnung') throw new HttpsError('failed-precondition', 'Nur gestellte Rechnungen lassen sich stornieren.');
      const x = s.data(), jahr = heute().slice(0, 4), cref = db.collection('rk_zaehler').doc(jahr), c = await t.get(cref);
      const n = (c.exists ? c.data().n : 0) + 1; const nummer = jahr + '-' + String(n).padStart(3, '0');
      t.set(cref, { n });
      const pos = x.positionen.map(p => ({ ...p, einzelCent: -p.einzelCent, summeCent: -p.summeCent }));
      t.set(R.doc(), { typ: 'storno', bezug: x.nummer, nummer, kundeId: x.kundeId, kundeName: x.kundeName, status: 'gestellt', datum: heute(), leistung: 'Storno zu Rechnung ' + x.nummer,
        zahlungszielTage: 0, positionen: pos, summeCent: -x.summeCent, kunde: x.kunde, absender: x.absender, notiz: '', createdAt: TS(), ausgestelltAt: TS(), ausgestelltBy: me.email });
      t.update(ref, { status: 'storniert', stornoNr: nummer });
      return nummer;
    });
    return { nummer: nr };
  }
  throw new HttpsError('invalid-argument', 'Unbekannte Aktion.');
});
