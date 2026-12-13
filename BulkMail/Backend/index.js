require('dotenv').config();

const dns = require('node:dns');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const fs = require('node:fs');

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

app.post('/api/mail/send', async (req, res) => {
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

app.get('/api/mail/history', async (_req, res) => {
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
