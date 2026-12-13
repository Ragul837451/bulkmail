require('dotenv').config();

const dns = require('node:dns');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const fs = require('node:fs');
const crypto = require('node:crypto');

const app = express();
const port = Number(process.env.PORT) || 3000;
const dnsServers = (process.env.DNS_SERVERS || '').split(',').map((server) => server.trim()).filter(Boolean);
if (dnsServers.length) dns.setServers(dnsServers);
const allowedOrigins = [...new Set([
  process.env.FRONTEND_ORIGIN || 'http://localhost:5173',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
])];
app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: '1mb' }));

const SESSION_COOKIE = 'bulkmail_session';
const SESSION_MAX_AGE = 12 * 60 * 60 * 1000;
const loginAttempts = new Map();
const LOGIN_WINDOW = 15 * 60 * 1000;
function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function sessionToken(expiresAt) {
  const signature = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(String(expiresAt)).digest('base64url');
  return `${expiresAt}.${signature}`;
}
function hasSession(req) {
  const cookie = req.headers.cookie || '';
  const token = cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token) return false;
  const [expiresText, signature] = token.split('.');
  const expiresAt = Number(expiresText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < Date.now() || !signature || !process.env.SESSION_SECRET) return false;
  return safeEqual(signature, sessionToken(expiresAt).split('.')[1]);
}
function requireSession(req, res, next) {
  if (!process.env.APP_PASSWORD || !process.env.SESSION_SECRET) {
    return res.status(503).json({ message: 'App authentication is not configured.' });
  }
  if (!hasSession(req)) return res.status(401).json({ message: 'Sign in is required.' });
  return next();
}

app.post('/api/auth/login', (req, res) => {
  if (!process.env.APP_PASSWORD || !process.env.SESSION_SECRET) {
    return res.status(503).json({ message: 'App authentication is not configured.' });
  }
  const remoteAddress = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const attempt = loginAttempts.get(remoteAddress);
  if (attempt && attempt.resetAt > Date.now() && attempt.count >= 5) {
    return res.status(429).json({ message: 'Too many sign-in attempts. Try again in 15 minutes.' });
  }
  if (!safeEqual(req.body?.password || '', process.env.APP_PASSWORD)) {
    const current = attempt && attempt.resetAt > Date.now() ? attempt : { count: 0, resetAt: Date.now() + LOGIN_WINDOW };
    loginAttempts.set(remoteAddress, { count: current.count + 1, resetAt: current.resetAt });
    return res.status(401).json({ message: 'Incorrect password.' });
  }
  loginAttempts.delete(remoteAddress);
  const expiresAt = Date.now() + SESSION_MAX_AGE;
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sessionToken(expiresAt)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE / 1000}${secure}`);
  return res.json({ ok: true });
});

app.get('/api/auth/session', (req, res) => {
  if (!process.env.APP_PASSWORD || !process.env.SESSION_SECRET) {
    return res.status(503).json({ message: 'App authentication is not configured.' });
  }
  return hasSession(req) ? res.json({ authenticated: true }) : res.status(401).json({ authenticated: false });
});

app.post('/api/auth/logout', (_req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  return res.json({ ok: true });
});

const mailRecordSchema = new mongoose.Schema({
  subject: { type: String, required: true, trim: true },
  body: { type: String, required: true },
  recipients: [{ type: String, required: true }],
  status: { type: String, enum: ['sent', 'partial', 'failed'], required: true },
  results: [{ email: String, status: String, error: String }],
  sentAt: { type: Date, default: Date.now },
});
const MailRecord = mongoose.model('MailRecord', mailRecordSchema);

function getTransporter() {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS) {
    throw new Error('Configure SMTP_HOST, SMTP_PORT, SMTP_USER, and SMTP_PASS in Backend/.env');
  }
  let tlsOptions;
  if (process.env.SMTP_CA_FILE) {
    try {
      tlsOptions = { ca: fs.readFileSync(process.env.SMTP_CA_FILE) };
    } catch {
      throw new Error('SMTP_CA_FILE is set, but its certificate file cannot be read. Check the path and PEM format.');
    }
  }
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    secure: Number(SMTP_PORT) === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    ...(tlsOptions ? { tls: tlsOptions } : {}),
  });
}

app.get('/api/health', (_req, res) => res.json({ ok: true, database: mongoose.connection.readyState === 1 }));

async function ensureDatabase() {
  if (mongoose.connection.readyState === 1) return;
  if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in the deployment environment.');
  await mongoose.connect(process.env.MONGODB_URI);
}

app.post('/api/mail/send', requireSession, async (req, res) => {
  const subject = typeof req.body.subject === 'string' ? req.body.subject.trim() : '';
  const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
  const recipients = Array.isArray(req.body.recipients)
    ? [...new Set(req.body.recipients.map((email) => String(email).trim().toLowerCase()).filter(Boolean))]
    : [];

  if (!subject || !body || recipients.length === 0) {
    return res.status(400).json({ message: 'Subject, body, and at least one recipient are required.' });
  }
  if (recipients.length > 500) {
    return res.status(400).json({ message: 'A single send is limited to 500 recipients.' });
  }
  const invalid = recipients.filter((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
  if (invalid.length) return res.status(400).json({ message: 'Invalid email addresses found.', invalid });

  try {
    await ensureDatabase();
  } catch (error) {
    return res.status(503).json({ message: 'Database is unavailable.' });
  }

  let transporter;
  try {
    transporter = getTransporter();
  } catch (error) {
    return res.status(503).json({ message: error.message });
  }

  const results = [];
  for (const email of recipients) {
    try {
      await transporter.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: email, subject, text: body });
      results.push({ email, status: 'sent' });
    } catch (error) {
      console.error(`Email send failed for ${email}:`, error.message);
      results.push({ email, status: 'failed', error: error.message });
    }
  }

  const sentCount = results.filter((result) => result.status === 'sent').length;
  const status = sentCount === recipients.length ? 'sent' : sentCount ? 'partial' : 'failed';
  try {
    const record = await MailRecord.create({ subject, body, recipients, status, results });
    return res.status(status === 'failed' ? 502 : 200).json({
      message: `Sent ${sentCount} of ${recipients.length} emails.`,
      recordId: record.id,
      status,
      results,
    });
  } catch (error) {
    console.error('Could not save mail history:', error.message);
    return res.status(500).json({ message: 'Emails were processed, but saving history failed.', status, results });
  }
});

app.get('/api/mail/history', requireSession, async (_req, res) => {
  try {
    await ensureDatabase();
    const records = await MailRecord.find().sort({ sentAt: -1 }).limit(100).lean();
    res.json(records);
  } catch (error) {
    console.error('Could not load mail history:', error.message);
    res.status(500).json({ message: 'Could not load mail history.' });
  }
});

async function start() {
  await ensureDatabase();
  app.listen(port, () => console.log(`Server running on port ${port}`));
}

if (require.main === module) {
  start().catch((error) => {
    console.error('Server startup failed:', error.message);
    process.exit(1);
  });
} else {
  module.exports = app;
}
