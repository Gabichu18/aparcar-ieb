// Aparcar IEB: notify a driver when their car is blocking someone.
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const webpush = require('web-push');
const zones = require('./zones');
const Spot = require('./public/spot');
const { openDb } = require('./db');
const { sendMail, mailMode } = require('./mail');
const telegram = require('./telegram');

// ---------- Config (environment variables) ----------
const PORT = Number(process.env.PORT || 3000);
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// Comma-separated list of allowed email domains.
// Emails that can see the usage statistics (totals only, no personal data). Comma separated.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map((e) => e.trim()).filter(Boolean);
const ALLOWED_DOMAINS = (process.env.ALLOWED_EMAIL_DOMAINS || 'ieb.es,alumni-ieb.es')
  .split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
const DEV_MODE = mailMode === 'console'; // no email service set up: codes are printed in the logs

const LIMITS = {
  alertsPerHour: Number(process.env.ALERTS_PER_HOUR || 5),
  samePlateMinutes: 2,     // one alert per plate per 2 minutes (from anyone); reminders repeat every 2 min anyway
  codeMinutes: 10,         // login code validity
  codeRequestsPerHour: 5,  // per email
  maxPlatesPerUser: 3,
  sessionDays: 180,
  spotReportsPerHour: 20,
  remindMinutes: Number(process.env.REMIND_MINUTES || 2),
  escalateMinutes: Number(process.env.ESCALATE_MINUTES || 10),
  confirmMovedMinutes: Number(process.env.CONFIRM_MOVED_MINUTES || 2), // after "on my way", ask "moved it?"
  maxReminders: 6,          // reminders to the owner stop after 6 (about 12 minutes)
  spotReportHours: 3,       // a "free / full" answer is shown for 3 hours
  spotVotesNeeded: 2,       // people who must agree before a zone shows as free / full
  blocksBoardHours: 3,      // "Últimos bloqueos" shows cars still blocking from the last 3 hours
};

// Campus location, to check that people answering "are there free spots?" are really there.
// Set CAMPUS_LAT / CAMPUS_LNG (and optionally CAMPUS_RADIUS_M) to turn the check on.
const CAMPUS = process.env.CAMPUS_LAT && process.env.CAMPUS_LNG
  ? { lat: Number(process.env.CAMPUS_LAT), lng: Number(process.env.CAMPUS_LNG), radius: Number(process.env.CAMPUS_RADIUS_M || 400) }
  : null;
function metersBetween(a, b) {
  const R = 6371e3, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
// Current date, weekday and HH:MM in Madrid (the server itself runs in UTC).
function madridNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: parts.weekday, time: `${parts.hour}:${parts.minute}` };
}
const toMinutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

const now = () => Date.now();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Plates are stored uppercase with no spaces/dashes: "1234 ABC" -> "1234ABC".
const normalizePlate = (p) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Spanish plates: current 0000 AAA, or old provincial M 1234 AB (1-2 letters + 4 numbers + 1-2 letters).
const validPlate = (p) => /^[0-9]{4}[A-Z]{3}$/.test(p) || /^[A-Z]{1,2}[0-9]{4}[A-Z]{1,2}$/.test(p);
const PLATE_FORMAT_ERROR = 'Escribe una matrícula válida: 0000 AAA o, si es antigua, M 1234 AB.';
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
function emailAllowed(e) {
  const domain = e.split('@')[1];
  return ALLOWED_DOMAINS.some((d) => domain === d || domain.endsWith('.' + d));
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
// Wrap async route handlers so errors become a 500 instead of crashing.
const h = (fn) => (req, res, next) => fn(req, res, next).catch((err) => {
  console.error(err);
  res.status(500).json({ error: 'Error del servidor. Inténtalo de nuevo.' });
});

async function main() {
  const db = await openDb();

  // Clean up old data: expired codes/sessions, alerts older than 30 days.
  async function cleanup() {
    const t = now();
    await db.run('DELETE FROM login_codes WHERE expires_at < ?', t - 3600e3);
    await db.run('DELETE FROM sessions WHERE expires_at < ?', t);
    await db.run('DELETE FROM alerts WHERE created_at < ?', t - 30 * 86400e3);
    await db.run('DELETE FROM spot_reports WHERE created_at < ?', t - 7 * 86400e3);
    await db.run('DELETE FROM alert_photos WHERE created_at < ?', t - 86400e3); // photos only kept 24 h
  }
  await cleanup();
  // Pending login codes only live 10 minutes; clearing them on each deploy also resets the
  // per-email code limit if something went wrong (e.g. the email service was misconfigured).
  await db.run('DELETE FROM login_codes');
  setInterval(() => cleanup().catch(console.error), 3600e3).unref();

  // ---------- Push: VAPID keys from env, or generated once and kept in the database ----------
  let vapid;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    const row = await db.get("SELECT value FROM settings WHERE key = 'vapid'");
    if (row) vapid = JSON.parse(row.value);
    else {
      vapid = webpush.generateVAPIDKeys();
      await db.run("INSERT INTO settings (key, value) VALUES ('vapid', ?) ON CONFLICT (key) DO NOTHING", JSON.stringify(vapid));
      vapid = JSON.parse((await db.get("SELECT value FROM settings WHERE key = 'vapid'")).value);
    }
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', vapid.publicKey, vapid.privateKey);

  async function pushToUser(userId, payload) {
    const subs = await db.all('SELECT endpoint, sub_json FROM push_subs WHERE user_id = ?', userId);
    let delivered = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification(JSON.parse(s.sub_json), JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
        delivered++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) {
          await db.run('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
        } else {
          console.error('push failed', err.statusCode || err.message);
        }
      }
    }));
    return delivered;
  }

  // ---------- App ----------
  const app = express();
  app.set('trust proxy', 1);
  // Alerts may carry a compressed photo (~100-300 KB); everything else stays small.
  app.use('/api/alerts', express.json({ limit: '2mb' }));
  app.use(express.json({ limit: '20kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
  // Plate reading from a photo runs in the browser with Tesseract (free); we serve its files ourselves.
  const nm = (p) => path.join(__dirname, 'node_modules', p);
  const ocrCache = { maxAge: '30d', immutable: true };
  app.use('/ocr/js', express.static(nm('tesseract.js/dist'), ocrCache));
  app.use('/ocr/core', express.static(nm('tesseract.js-core'), ocrCache));
  app.use('/ocr/lang', express.static(nm('@tesseract.js-data/eng/4.0.0_best_int'), ocrCache));

  const auth = h(async (req, res, next) => {
    const token = getCookie(req, 'sid');
    const row = token && await db.get(
      'SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
      sha(token), now());
    if (!row) return res.status(401).json({ error: 'No has iniciado sesión' });
    req.user = row;
    next();
  });

  // A free scheduled GitHub Action calls this every 15 minutes on weekdays so the free Render
  // server is awake when the daily "free spots?" questions have to go out.
  app.get('/healthz', (req, res) => { checkinTick().catch(console.error); res.send('ok'); });

  const zoneName = (id) => (zones.find((z) => z.id === id) || {}).name || id;

  app.get('/api/config', (req, res) => {
    res.json({ zones, vapidPublicKey: vapid.publicKey, allowedDomains: ALLOWED_DOMAINS, devMode: DEV_MODE });
  });

  // Step 1 of login: email a 6-digit code.
  app.post('/api/auth/request-code', h(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!validEmail(email)) return res.status(400).json({ error: 'Introduce un email válido.' });
    if (!emailAllowed(email)) {
      return res.status(403).json({ error: `Usa tu email de la universidad (${ALLOWED_DOMAINS.map((d) => '@' + d).join(' o ')}).` });
    }
    const recent = (await db.get('SELECT COUNT(*) AS n FROM login_codes WHERE email = ? AND created_at > ?', email, now() - 3600e3)).n;
    if (Number(recent) >= LIMITS.codeRequestsPerHour) {
      return res.status(429).json({ error: 'Has pedido demasiados códigos. Inténtalo más tarde.' });
    }
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    const codeHash = sha(email + ':' + code);
    await db.run('INSERT INTO login_codes (email, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
      email, codeHash, now() + LIMITS.codeMinutes * 60e3, now());
    const ok = await sendMail(email, `Tu código de Aparcar IEB: ${code}`,
      `Tu código para entrar es ${code}. Caduca en ${LIMITS.codeMinutes} minutos.\n\nSi no lo has pedido tú, ignora este email.`);
    if (!ok) {
      // Don't count a code that never reached the student against their hourly limit.
      await db.run('DELETE FROM login_codes WHERE email = ? AND code_hash = ?', email, codeHash);
      return res.status(502).json({ error: 'No se pudo enviar el email. Inténtalo en unos minutos.' });
    }
    res.json({ ok: true });
  }));

  // Step 2 of login: check the code, create the account if needed, set a session cookie.
  app.post('/api/auth/verify', h(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const row = await db.get(
      'SELECT id, code_hash, attempts FROM login_codes WHERE email = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
      email, now());
    if (!row || row.attempts >= 5) return res.status(400).json({ error: 'El código ha caducado. Pide uno nuevo.' });
    if (row.code_hash !== sha(email + ':' + code)) {
      await db.run('UPDATE login_codes SET attempts = attempts + 1 WHERE id = ?', row.id);
      return res.status(400).json({ error: 'Código incorrecto.' });
    }
    await db.run('DELETE FROM login_codes WHERE email = ?', email);
    await db.run('INSERT INTO users (email, created_at) VALUES (?, ?) ON CONFLICT (email) DO NOTHING', email, now());
    const user = await db.get('SELECT id FROM users WHERE email = ?', email);
    const token = crypto.randomBytes(32).toString('base64url');
    await db.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      sha(token), user.id, now() + LIMITS.sessionDays * 86400e3);
    res.cookie('sid', token, {
      httpOnly: true, sameSite: 'lax', secure: APP_URL.startsWith('https'), maxAge: LIMITS.sessionDays * 86400e3,
    });
    res.json({ ok: true });
  }));

  app.post('/api/auth/logout', auth, h(async (req, res) => {
    await db.run('DELETE FROM sessions WHERE token_hash = ?', sha(getCookie(req, 'sid')));
    res.clearCookie('sid');
    res.json({ ok: true });
  }));

  app.get('/api/me', auth, h(async (req, res) => {
    const plates = await db.all('SELECT plate, label FROM plates WHERE user_id = ? ORDER BY created_at', req.user.id);
    const pushDevices = Number((await db.get('SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?', req.user.id)).n);
    const tg = telegram.enabled && await db.get('SELECT chat_id FROM telegram_chats WHERE user_id = ?', req.user.id);
    res.json({ email: req.user.email, plates, pushDevices, telegram: { enabled: telegram.enabled, linked: Boolean(tg) }, admin: ADMIN_EMAILS.includes(req.user.email) });
  }));

  // GDPR: delete the account and everything linked to it.
  app.delete('/api/me', auth, h(async (req, res) => {
    await db.run('DELETE FROM users WHERE id = ?', req.user.id);
    res.clearCookie('sid');
    res.json({ ok: true });
  }));

  // ---------- Plates ----------
  app.post('/api/plates', auth, h(async (req, res) => {
    const plate = normalizePlate(req.body.plate);
    const label = String(req.body.label || '').slice(0, 40);
    if (!validPlate(plate)) return res.status(400).json({ error: PLATE_FORMAT_ERROR });
    const count = Number((await db.get('SELECT COUNT(*) AS n FROM plates WHERE user_id = ?', req.user.id)).n);
    if (count >= LIMITS.maxPlatesPerUser) {
      return res.status(400).json({ error: `Puedes registrar hasta ${LIMITS.maxPlatesPerUser} matrículas.` });
    }
    const existing = await db.get('SELECT user_id FROM plates WHERE plate = ?', plate);
    if (existing) {
      // Don't reveal whose it is.
      return res.status(409).json({
        error: existing.user_id === req.user.id
          ? 'Ya tienes registrada esta matrícula.'
          : 'Otro estudiante ya ha registrado esta matrícula. Si es tuya, contacta con el administrador de la app.',
      });
    }
    await db.run('INSERT INTO plates (plate, user_id, label, created_at) VALUES (?, ?, ?, ?)', plate, req.user.id, label, now());
    res.json({ ok: true, plate });
  }));

  app.delete('/api/plates/:plate', auth, h(async (req, res) => {
    await db.run('DELETE FROM plates WHERE plate = ? AND user_id = ?', normalizePlate(req.params.plate), req.user.id);
    res.json({ ok: true });
  }));

  // ---------- Push subscriptions ----------
  app.post('/api/push/subscribe', auth, h(async (req, res) => {
    const sub = req.body.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) return res.status(400).json({ error: 'Suscripción no válida' });
    await db.run(
      'INSERT INTO push_subs (endpoint, user_id, sub_json) VALUES (?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, sub_json = excluded.sub_json',
      sub.endpoint, req.user.id, JSON.stringify(sub));
    res.json({ ok: true });
  }));

  app.post('/api/push/test', auth, h(async (req, res) => {
    const delivered = await pushToUser(req.user.id, { title: 'Aparcar IEB', body: 'Las notificaciones funcionan correctamente.', url: '/' });
    res.json({ ok: true, delivered });
  }));

  // ---------- Alerts ----------
  app.post('/api/alerts', auth, h(async (req, res) => {
    const plate = normalizePlate(req.body.plate);
    const zone = String(req.body.zone || '');
    const note = String(req.body.note || '').trim().slice(0, 140);
    const car = String(req.body.car || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!validPlate(plate)) return res.status(400).json({ error: PLATE_FORMAT_ERROR });
    const zoneDef = zones.find((z) => z.id === zone);
    if (!zoneDef) return res.status(400).json({ error: 'Elige una zona.' });
    const spot = req.body.spot ? Spot.snap(zoneDef, req.body.spot.x, req.body.spot.y) : null;
    // Optional photo: a JPEG re-encoded in the browser (which also strips GPS/EXIF data).
    let photo = null;
    if (req.body.photo) {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.photo));
      const bytes = m ? Buffer.from(m[1], 'base64') : null;
      if (!bytes || bytes.length > 1.2e6 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        return res.status(400).json({ error: 'La foto no es válida o es demasiado grande.' });
      }
      photo = m[1];
    }

    const sentLastHour = Number((await db.get('SELECT COUNT(*) AS n FROM alerts WHERE reporter_id = ? AND created_at > ?',
      req.user.id, now() - 3600e3)).n);
    if (sentLastHour >= LIMITS.alertsPerHour) {
      return res.status(429).json({ error: `Puedes enviar como máximo ${LIMITS.alertsPerHour} avisos por hora.` });
    }

    const owner = await db.get('SELECT p.user_id, u.email FROM plates p JOIN users u ON u.id = p.user_id WHERE p.plate = ?', plate);
    if (owner && owner.user_id === req.user.id) return res.status(400).json({ error: 'Ese es tu propio coche.' });

    const recentForPlate = await db.get(
      "SELECT id, status FROM alerts WHERE plate = ? AND status IN ('notified','coming') AND created_at > ?",
      plate, now() - LIMITS.samePlateMinutes * 60e3);
    if (recentForPlate) {
      return res.status(429).json({
        error: recentForPlate.status === 'coming'
          ? 'Ya se avisó al dueño y ha dicho que va de camino.'
          : 'Se avisó al dueño hace unos minutos. Dale un momento, por favor.',
      });
    }

    const status = owner ? 'notified' : 'not_registered';
    const inserted = await db.get(
      'INSERT INTO alerts (reporter_id, owner_id, plate, zone, note, status, created_at, updated_at, spot_x, spot_y, spot, car) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
      req.user.id, owner ? owner.user_id : null, plate, zone, note, status, now(), now(),
      spot ? spot.x : null, spot ? spot.y : null, spot ? spot.label : null, car || null);
    const alertId = Number(inserted.id);
    if (photo) await db.run('INSERT INTO alert_photos (alert_id, data, created_at) VALUES (?, ?, ?)', alertId, photo, now());

    if (owner) {
      const body = `Tu coche ${plate}${car ? ' (' + car + ')' : ''} está bloqueando a alguien en ${zoneName(zone)}${spot ? ' (' + spot.label + ')' : ''}.${note ? ' Nota: ' + note : ''}${photo ? ' 📷 Con foto: ábrela en la app.' : ''}`;
      await Promise.all([
        pushToUser(owner.user_id, { title: '🚗 Por favor, mueve tu coche', body, url: '/#incoming', alertId, requireInteraction: true }),
        sendMail(owner.email, `Tu coche ${plate} está bloqueando a alguien`,
          `${body}\n\nAbre la app para avisar de que vas de camino: ${APP_URL}/#incoming`),
        telegramToUser(owner.user_id, (chat) => telegram.sendAlert(chat, alertId, `🚗 ${body}`)),
      ]);
    }
    res.json({ ok: true, status, alertId });
  }));

  // Alerts I sent and alerts about my cars (last 24h). Reporter and owner never see each other's identity.
  app.get('/api/alerts', auth, h(async (req, res) => {
    const since = now() - 86400e3;
    const sent = await db.all(
      'SELECT id, plate, car, zone, note, status, created_at, updated_at, spot_x, spot_y, spot, escalated, (SELECT COUNT(*) FROM alert_photos p WHERE p.alert_id = alerts.id) AS photo FROM alerts WHERE reporter_id = ? AND created_at > ? ORDER BY created_at DESC',
      req.user.id, since);
    const incoming = await db.all(
      "SELECT id, plate, car, zone, note, status, created_at, updated_at, spot_x, spot_y, spot, (SELECT COUNT(*) FROM alert_photos p WHERE p.alert_id = alerts.id) AS photo FROM alerts WHERE owner_id = ? AND created_at > ? AND status <> 'not_registered' ORDER BY created_at DESC",
      req.user.id, since);
    res.json({ sent, incoming });
  }));

  // "Últimos bloqueos": public board of cars that are blocking right now (last 3 h, not yet moved).
  // Only plate, car model/colour and place: never notes, photos, or who sent or owns it.
  app.get('/api/blocks', auth, h(async (req, res) => {
    const rows = await db.all(
      "SELECT plate, car, zone, spot, created_at, owner_id FROM alerts WHERE status IN ('notified','coming','not_registered') AND created_at > ? ORDER BY created_at DESC LIMIT 100",
      now() - LIMITS.blocksBoardHours * 3600e3);
    const seen = new Set(), blocks = [];
    for (const r of rows) {
      if (seen.has(r.plate)) continue; // one entry per car, the newest
      seen.add(r.plate);
      blocks.push({ plate: r.plate, car: r.car || null, zone: r.zone, spot: r.spot || null, at: Number(r.created_at), mine: r.owner_id != null && Number(r.owner_id) === Number(req.user.id) });
    }
    res.json({ blocks: blocks.slice(0, 30) });
  }));

  async function telegramToUser(userId, send) {
    if (!telegram.enabled) return;
    const row = await db.get('SELECT chat_id FROM telegram_chats WHERE user_id = ?', userId);
    if (row) await send(row.chat_id);
  }

  // The alert's photo: only the person who sent it and the car's owner can see it.
  app.get('/api/alerts/:id/photo', auth, h(async (req, res) => {
    const row = await db.get(
      'SELECT p.data FROM alert_photos p JOIN alerts a ON a.id = p.alert_id WHERE p.alert_id = ? AND (a.owner_id = ? OR a.reporter_id = ?)',
      Number(req.params.id), req.user.id, req.user.id);
    if (!row) return res.sendStatus(404);
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
    res.send(Buffer.from(row.data, 'base64'));
  }));

  // Owner answers "coming" (on my way) or "moved" (done). Used by the app and by Telegram buttons.
  async function respondToAlert(ownerId, alertId, status) {
    const alert = await db.get('SELECT * FROM alerts WHERE id = ? AND owner_id = ?', alertId, ownerId);
    if (!alert) return null;
    await db.run('UPDATE alerts SET status = ?, updated_at = ? WHERE id = ?', status, now(), alert.id);
    if (alert.reporter_id) {
      const title = status === 'coming' ? 'El dueño va de camino' : 'El coche ya se ha movido';
      const body = `${alert.plate} en ${zoneName(alert.zone)}${alert.spot ? ' (' + alert.spot + ')' : ''}`;
      await Promise.all([
        pushToUser(alert.reporter_id, { title, body, url: '/#sent' }),
        telegramToUser(alert.reporter_id, (chat) => telegram.sendText(chat, `${status === 'coming' ? '🚶' : '✅'} ${title}: ${body}`)),
      ]);
    }
    return alert;
  }

  app.post('/api/alerts/:id/respond', auth, h(async (req, res) => {
    const status = req.body.status;
    if (!['coming', 'moved'].includes(status)) return res.status(400).json({ error: 'Estado no válido' });
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !(await respondToAlert(req.user.id, id, status))) {
      return res.status(404).json({ error: 'Aviso no encontrado' });
    }
    res.json({ ok: true });
  }));

  // ---------- Usage statistics for the app's admins: only totals, never who is who ----------
  app.get('/api/admin/stats', auth, h(async (req, res) => {
    if (!ADMIN_EMAILS.includes(req.user.email)) return res.sendStatus(403);
    const n = async (sql, ...p) => Number((await db.get(sql, ...p)).n);
    const t = now(), d7 = t - 7 * 86400e3, d30 = t - 30 * 86400e3;
    const [users, users7, withCar, cars, withPush, alerts7, alerts30, answered30, photos, daily] = await Promise.all([
      n('SELECT COUNT(*) AS n FROM users'),
      n('SELECT COUNT(*) AS n FROM users WHERE created_at > ?', d7),
      n('SELECT COUNT(DISTINCT user_id) AS n FROM plates'),
      n('SELECT COUNT(*) AS n FROM plates'),
      n('SELECT COUNT(DISTINCT user_id) AS n FROM push_subs'),
      n('SELECT COUNT(*) AS n FROM alerts WHERE created_at > ?', d7),
      n("SELECT COUNT(*) AS n FROM alerts WHERE created_at > ? AND status <> 'not_registered'", d30),
      n("SELECT COUNT(*) AS n FROM alerts WHERE created_at > ? AND status IN ('coming','moved')", d30),
      n('SELECT COUNT(*) AS n FROM alert_photos'),
      n('SELECT COUNT(*) AS n FROM checkin_prefs'),
    ]);
    const notRegistered30 = await n("SELECT COUNT(*) AS n FROM alerts WHERE created_at > ? AND status = 'not_registered'", d30);
    res.json({ users, users7, withCar, cars, withPush, alerts7, alerts30, answered30, notRegistered30, photos, daily });
  }));

  // Admin: the actual records (personal data, so admins only). Alerts don't say who sent them.
  app.get('/api/admin/records', auth, h(async (req, res) => {
    if (!ADMIN_EMAILS.includes(req.user.email)) return res.sendStatus(403);
    const users = await db.all(`SELECT u.id, u.email, u.created_at,
        (SELECT COUNT(*) FROM push_subs s WHERE s.user_id = u.id) AS devices
      FROM users u ORDER BY u.created_at DESC LIMIT 1000`);
    const plates = await db.all('SELECT user_id, plate, label FROM plates');
    for (const u of users) u.plates = plates.filter((p) => p.user_id === u.id).map((p) => ({ plate: p.plate, label: p.label }));
    const alerts = await db.all(`SELECT id, plate, car, zone, spot, status, created_at,
        (SELECT COUNT(*) FROM alert_photos p WHERE p.alert_id = alerts.id) AS photo
      FROM alerts WHERE created_at > ? ORDER BY created_at DESC LIMIT 300`, now() - 30 * 86400e3);
    res.json({ users: users.map(({ id, ...u }) => u), alerts });
  }));

  // ---------- Free spots: daily question at a time each student picks + live status ----------
  let ticking = false;
  async function checkinTick() {
    if (ticking) return; ticking = true;
    try {
      const m = madridNow();
      if (m.weekday === 'Sat' || m.weekday === 'Sun') return;
      const nowMin = toMinutes(m.time);
      const due = await db.all('SELECT user_id, time FROM checkin_prefs WHERE last_sent IS NULL OR last_sent <> ?', m.day);
      for (const p of due) {
        const late = nowMin - toMinutes(p.time);
        if (late < 0 || late > 45) continue; // only around the chosen time (server may have been asleep)
        await db.run('UPDATE checkin_prefs SET last_sent = ? WHERE user_id = ?', m.day, p.user_id);
        await pushToUser(p.user_id, {
          title: '🅿️ ¿Quedan sitios libres?',
          body: 'Si ya estás en el IEB, dinos cómo está el aparcamiento. Son dos toques y ayudas a los demás.',
          url: '/#parking',
        });
      }
    } finally { ticking = false; }
  }
  setInterval(() => checkinTick().catch(console.error), 60e3).unref();

  // ---------- Reminders: owner hasn't answered ----------
  // 2 min with no answer: remind the owner. 10 min: tell the reporter to try the front desk / security.
  async function alertTick() {
    const t = now();
    // Every 2 minutes, until the owner taps "Ya lo he movido" (at most 6 times):
    //  - no answer yet: "Recordatorio: mueve tu coche"
    //  - said "on my way": "¿Ya has movido tu coche?"
    // The 2 minutes count from the alert, from their last answer, or from the last reminder.
    const open = await db.all("SELECT * FROM alerts WHERE status IN ('notified','coming') AND created_at > ? AND COALESCE(reminder_count, 0) < ?",
      t - 3600e3, LIMITS.maxReminders);
    for (const a of open) {
      const since = Math.max(Number(a.updated_at), Number(a.last_reminded_at || 0));
      const wait = (a.status === 'coming' ? LIMITS.confirmMovedMinutes : LIMITS.remindMinutes) * 60e3;
      if (t - since < wait) continue;
      await db.run('UPDATE alerts SET reminder_count = COALESCE(reminder_count, 0) + 1, last_reminded_at = ? WHERE id = ?', t, a.id);
      const where = `${zoneName(a.zone)}${a.spot ? ' (' + a.spot + ')' : ''}`;
      const [title, body] = a.status === 'coming'
        ? ['✅ ¿Ya has movido tu coche?', `Si ya has movido el ${a.plate}, pulsa «Ya lo he movido» para que quien estaba bloqueado pueda salir tranquilo.`]
        : ['⏰ Recordatorio: mueve tu coche', `Tu coche ${a.plate} sigue bloqueando a alguien en ${where}. Pulsa «Voy de camino» para que lo sepa.`];
      await Promise.all([
        pushToUser(a.owner_id, { title, body, url: '/#incoming', alertId: a.id, requireInteraction: true }),
        telegramToUser(a.owner_id, (chat) => telegram.sendAlert(chat, a.id, `${title} ${body}`)),
      ]);
    }
    const toEscalate = await db.all("SELECT * FROM alerts WHERE status = 'notified' AND escalated IS NULL AND created_at < ? AND created_at > ?",
      t - LIMITS.escalateMinutes * 60e3, t - 3600e3);
    for (const a of toEscalate) {
      await db.run('UPDATE alerts SET escalated = 1 WHERE id = ?', a.id);
      if (!a.reporter_id) continue;
      const body = `El dueño del ${a.plate} aún no ha respondido. Prueba a avisar en conserjería o a seguridad del campus.`;
      await Promise.all([
        pushToUser(a.reporter_id, { title: '😕 El dueño no responde', body, url: '/#sent' }),
        telegramToUser(a.reporter_id, (chat) => telegram.sendText(chat, `😕 ${body}`)),
      ]);
    }

  }
  setInterval(() => alertTick().catch(console.error), 15e3).unref();

  // A zone's status only changes when 2 different people agree (each person's latest vote counts).
  // An admin's vote (ADMIN_EMAILS) counts as enough on its own.
  app.get('/api/parking', auth, h(async (req, res) => {
    const since = now() - LIMITS.spotReportHours * 3600e3;
    const rows = await db.all('SELECT r.user_id, r.zone, r.status, r.created_at, u.email FROM spot_reports r JOIN users u ON u.id = r.user_id WHERE r.created_at > ? ORDER BY r.created_at DESC', since);
    const status = {}, pending = {}, mine = {};
    for (const z of zones) {
      const seen = new Set(), votes = [];
      for (const r of rows) if (r.zone === z.id && !seen.has(r.user_id)) { seen.add(r.user_id); votes.push(r); }
      const count = { free: 0, full: 0 };
      for (const v of votes) { // newest first: the first answer that reaches 2 people is the confirmed one
        count[v.status] += ADMIN_EMAILS.includes(v.email) ? LIMITS.spotVotesNeeded : 1;
        if (count[v.status] >= LIMITS.spotVotesNeeded) {
          status[z.id] = { status: v.status, at: votes.find((x) => x.status === v.status).created_at, votes: votes.filter((x) => x.status === v.status).length,
            admin: votes.some((x) => x.status === v.status && ADMIN_EMAILS.includes(x.email)) };
          break;
        }
      }
      const newest = votes[0];
      if (newest && (!status[z.id] || status[z.id].status !== newest.status)) {
        const n = votes.filter((x) => x.status === newest.status).length;
        pending[z.id] = { status: newest.status, votes: n, needed: LIMITS.spotVotesNeeded - n, at: newest.created_at };
      }
      const my = votes.find((x) => x.user_id === req.user.id);
      if (my) mine[z.id] = my.status;
    }
    const pref = await db.get('SELECT time FROM checkin_prefs WHERE user_id = ?', req.user.id);
    res.json({ status, pending, mine, time: pref ? pref.time : null, needsLocation: Boolean(CAMPUS) });
  }));

  app.post('/api/parking/report', auth, h(async (req, res) => {
    const zone = String(req.body.zone || '');
    const status = String(req.body.status || '');
    if (!zones.some((z) => z.id === zone)) return res.status(400).json({ error: 'Elige una zona.' });
    if (!['free', 'full'].includes(status)) return res.status(400).json({ error: 'Respuesta no válida.' });
    if (CAMPUS) {
      const lat = Number(req.body.lat), lng = Number(req.body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'Necesitamos tu ubicación para comprobar que estás en el IEB.' });
      if (metersBetween(CAMPUS, { lat, lng }) > CAMPUS.radius) return res.status(403).json({ error: 'Parece que no estás en el IEB. Solo puede responder quien está allí.' });
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM spot_reports WHERE user_id = ? AND created_at > ?', req.user.id, now() - 3600e3)).n);
    if (n >= LIMITS.spotReportsPerHour) return res.status(429).json({ error: 'Has enviado muchas respuestas. Prueba más tarde.' });
    await db.run('INSERT INTO spot_reports (user_id, zone, status, created_at) VALUES (?, ?, ?, ?)', req.user.id, zone, status, now());
    res.json({ ok: true });
  }));

  app.put('/api/parking/time', auth, h(async (req, res) => {
    const time = req.body.time == null || req.body.time === '' ? null : String(req.body.time);
    if (time === null) {
      await db.run('DELETE FROM checkin_prefs WHERE user_id = ?', req.user.id);
      return res.json({ ok: true, time: null });
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || toMinutes(time) < 8 * 60 || toMinutes(time) > 11 * 60 + 20) {
      return res.status(400).json({ error: 'Elige una hora entre las 08:00 y las 11:20.' });
    }
    // If today's time already passed, don't send it again today.
    const m = madridNow();
    const lastSent = toMinutes(time) <= toMinutes(m.time) ? m.day : null;
    await db.run('INSERT INTO checkin_prefs (user_id, time, last_sent) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET time = excluded.time, last_sent = excluded.last_sent',
      req.user.id, time, lastSent);
    res.json({ ok: true, time });
  }));

  // ---------- Telegram ----------
  app.post('/api/telegram/link', auth, h(async (req, res) => {
    if (!telegram.enabled) return res.status(400).json({ error: 'Telegram no está activado en esta app.' });
    const code = crypto.randomBytes(12).toString('base64url');
    await db.run('DELETE FROM telegram_links WHERE user_id = ? OR expires_at < ?', req.user.id, now());
    await db.run('INSERT INTO telegram_links (code, user_id, expires_at) VALUES (?, ?, ?)', code, req.user.id, now() + 30 * 60e3);
    const url = telegram.linkUrl(code);
    if (!url) return res.status(502).json({ error: 'No se pudo contactar con Telegram. Inténtalo en un momento.' });
    res.json({ url });
  }));

  app.delete('/api/telegram/link', auth, h(async (req, res) => {
    await db.run('DELETE FROM telegram_chats WHERE user_id = ?', req.user.id);
    res.json({ ok: true });
  }));

  app.post('/api/telegram/webhook/:secret', h(async (req, res) => {
    if (!telegram.enabled || req.params.secret !== telegram.WEBHOOK_SECRET
      || req.get('x-telegram-bot-api-secret-token') !== telegram.WEBHOOK_SECRET) return res.sendStatus(403);
    const u = req.body || {};
    if (u.message && u.message.chat && typeof u.message.text === 'string') {
      const chatId = String(u.message.chat.id);
      const m = u.message.text.match(/^\/start(?:\s+(\S+))?/);
      if (m && m[1]) {
        const link = await db.get('SELECT user_id FROM telegram_links WHERE code = ? AND expires_at > ?', m[1], now());
        if (link) {
          await db.run('DELETE FROM telegram_links WHERE code = ?', m[1]);
          await db.run('INSERT INTO telegram_chats (user_id, chat_id) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET chat_id = excluded.chat_id', link.user_id, chatId);
          await telegram.sendText(chatId, '✅ Listo. A partir de ahora recibirás aquí los avisos de Aparcar IEB cuando tu coche bloquee a alguien.');
        } else {
          await telegram.sendText(chatId, 'Este enlace ha caducado. Vuelve a pulsar «Vincular Telegram» en la app.');
        }
      } else {
        await telegram.sendText(chatId, `Hola 👋 Para recibir avisos, abre la app (${APP_URL}) y pulsa «Vincular Telegram» en Mis coches.`);
      }
    } else if (u.callback_query) {
      const q = u.callback_query;
      const [status, idStr] = String(q.data || '').split(':');
      const chat = await db.get('SELECT user_id FROM telegram_chats WHERE chat_id = ?', String(q.message && q.message.chat && q.message.chat.id));
      let answer = 'Aviso no encontrado';
      if (chat && ['coming', 'moved'].includes(status) && await respondToAlert(chat.user_id, Number(idStr), status)) {
        answer = status === 'coming' ? 'Le hemos dicho que vas de camino 🚶' : '¡Gracias por moverlo! ✅';
        if (q.message) {
          await telegram.call('editMessageReplyMarkup', {
            chat_id: q.message.chat.id, message_id: q.message.message_id,
            reply_markup: status === 'coming'
              ? { inline_keyboard: [[{ text: '✅ Ya lo he movido', callback_data: `moved:${idStr}` }]] }
              : { inline_keyboard: [] },
          });
        }
      }
      await telegram.call('answerCallbackQuery', { callback_query_id: q.id, text: answer });
    }
    res.json({ ok: true });
  }));

  telegram.setup(APP_URL).catch((err) => console.error('telegram setup', err.message));

  app.listen(PORT, () => {
    console.log(`Aparcar IEB running on ${APP_URL} (port ${PORT}), database: ${db.kind}, email: ${mailMode}`);
    console.log(`Allowed email domains: ${ALLOWED_DOMAINS.join(', ')}`);
    if (DEV_MODE) console.log('TEST MODE: no email service set up, login codes are printed here instead of emailed.');
  });
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
