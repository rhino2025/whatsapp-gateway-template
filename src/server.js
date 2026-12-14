'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const AUTH_DIR = process.env.AUTH_DIR || '/data/whatsapp-auth';
const WEBHOOK_TIMEOUT_MS = Number(process.env.WEBHOOK_TIMEOUT_MS || 10000);
const WEBHOOK_MAX_ATTEMPTS = Number(process.env.WEBHOOK_MAX_ATTEMPTS || 4);

let sock = null;
let connectionState = 'initializing';
let latestQr = null;
let connectedAt = null;
let reconnectTimer = null;
let reconnectDelay = 2000;
let isStarting = false;
let loggedOut = false;

function requireConfiguration() {
  const missing = [];
  if (!API_KEY || API_KEY.length < 32) missing.push('API_KEY (minimum 32 characters)');
  if (!WEBHOOK_SECRET || WEBHOOK_SECRET.length < 32) missing.push('WEBHOOK_SECRET (minimum 32 characters)');
  if (missing.length) throw new Error(`Missing or weak configuration: ${missing.join(', ')}`);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function authenticate(req, res, next) {
  const supplied = req.get('x-api-key') || (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!safeEqual(supplied, API_KEY)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
}

function signBody(rawBody, timestamp) {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${rawBody}`).digest('hex');
}

async function deliverWebhook(event, data) {
  if (!WEBHOOK_URL) {
    logger.warn({ event }, 'WEBHOOK_URL not configured; event not delivered');
    return;
  }

  const eventId = crypto.randomUUID();
  const payload = JSON.stringify({
    id: eventId,
    event,
    occurred_at: new Date().toISOString(),
    data
  });

  let lastError;
  for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt++) {
    const timestamp = String(Date.now());
    const signature = signBody(payload, timestamp);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const response = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-event-id': eventId,
          'x-gateway-timestamp': timestamp,
          'x-gateway-signature': `v1=${signature}`
        },
        body: payload,
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
      logger.info({ event, eventId, attempt }, 'Webhook delivered');
      return;
    } catch (error) {
      lastError = error;
      logger.warn({ event, eventId, attempt, error: error.message }, 'Webhook delivery failed');
      if (attempt < WEBHOOK_MAX_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1000 * (2 ** (attempt - 1)), 8000)));
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  logger.error({ event, eventId, error: lastError?.message }, 'Webhook delivery exhausted retries');
}

function emitConnectionEvent(state, details = {}) {
  void deliverWebhook('connection.state', { state, ...details });
}

function unwrapMessage(message) {
  let current = message || {};
  for (let i = 0; i < 5; i++) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  const text = current.conversation
    || current.extendedTextMessage?.text
    || current.imageMessage?.caption
    || current.videoMessage?.caption
    || current.documentMessage?.caption;
  if (text) return { type: 'text', text };
  const type = Object.keys(current).find(key => key.endsWith('Message')) || 'unknown';
  return { type: type.replace(/Message$/, '').toLowerCase(), text: null };
}

async function startWhatsApp() {
  if (isStarting || loggedOut) return;
  isStarting = true;
  connectionState = 'connecting';
  latestQr = null;
  emitConnectionEvent('connecting');

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
    const socket = makeWASocket({
      auth: state,
      version,
      logger: pino({ level: 'silent' }),
      browser: ['Website WhatsApp Gateway', 'Chrome', '1.0.0'],
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      keepAliveIntervalMs: 30000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });
    sock = socket;
    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('connection.update', update => {
      if (socket !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        latestQr = qr;
        connectionState = 'qr';
        emitConnectionEvent('qr_ready');
      }
      if (connection === 'connecting') connectionState = 'connecting';
      if (connection === 'open') {
        connectionState = 'connected';
        latestQr = null;
        connectedAt = new Date().toISOString();
        reconnectDelay = 2000;
        loggedOut = false;
        logger.info('WhatsApp session connected');
        emitConnectionEvent('connected', { connected_at: connectedAt });
      }
      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const wasLoggedOut = statusCode === DisconnectReason.loggedOut;
        connectionState = wasLoggedOut ? 'logged_out' : 'disconnected';
        latestQr = null;
        connectedAt = null;
        emitConnectionEvent(connectionState, { status_code: statusCode || null });
        if (wasLoggedOut) {
          loggedOut = true;
          logger.error('WhatsApp logged out; clear the session from the hosting volume before pairing again');
        } else {
          scheduleReconnect();
        }
      }
    });

    socket.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages || []) {
        if (!message.message || message.key.fromMe || message.key.remoteJid === 'status@broadcast') continue;
        const content = unwrapMessage(message.message);
        void deliverWebhook('message.inbound', {
          message_id: message.key.id || null,
          chat_id: message.key.remoteJid || null,
          sender_pn: message.key.senderPn || message.key.remoteJidAlt || null,
          push_name: message.pushName || null,
          participant: message.key.participant || null,
          from_me: false,
          timestamp: message.messageTimestamp ? Number(message.messageTimestamp) : null,
          ...content
        });
      }
    });

    socket.ev.on('messages.update', updates => {
      for (const update of updates || []) {
        if (!update.key?.id || !update.update?.status) continue;
        void deliverWebhook('message.status', {
          message_id: update.key.id,
          chat_id: update.key.remoteJid || null,
          status: update.update.status
        });
      }
    });
  } catch (error) {
    connectionState = 'error';
    logger.error({ error: error.message }, 'WhatsApp initialization failed');
    emitConnectionEvent('error', { message: error.message });
    scheduleReconnect();
  } finally {
    isStarting = false;
  }
}

function scheduleReconnect() {
  if (loggedOut || reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startWhatsApp();
  }, delay);
}

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, service: 'whatsapp-gateway', state: connectionState });
});

app.get('/api/status', authenticate, (_req, res) => {
  res.json({
    ok: true,
    state: connectionState,
    connected: connectionState === 'connected',
    qr_ready: Boolean(latestQr),
    connected_at: connectedAt
  });
});

app.get('/api/qr', authenticate, (_req, res) => {
  if (connectionState === 'connected') return res.status(409).json({ ok: false, error: 'already_connected' });
  if (!latestQr) return res.status(404).json({ ok: false, error: 'qr_not_ready', state: connectionState });
  res.set('cache-control', 'no-store');
  res.json({ ok: true, qr: latestQr });
});

app.post('/api/send', authenticate, async (req, res) => {
  const to = String(req.body?.to || '').replace(/[^0-9]/g, '');
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!/^\d{7,15}$/.test(to)) return res.status(400).json({ ok: false, error: 'to_must_be_international_digits' });
  if (!message || message.length > 4000) return res.status(400).json({ ok: false, error: 'message_required_max_4000_characters' });
  if (connectionState !== 'connected' || !sock) return res.status(503).json({ ok: false, error: 'whatsapp_not_connected' });

  try {
    const result = await sock.sendMessage(`${to}@s.whatsapp.net`, { text: message });
    res.status(202).json({ ok: true, message_id: result?.key?.id || null, chat_id: result?.key?.remoteJid || `${to}@s.whatsapp.net` });
  } catch (error) {
    logger.error({ error: error.message }, 'Outbound send failed');
    void deliverWebhook('message.error', { operation: 'send', to, error: error.message });
    res.status(502).json({ ok: false, error: 'send_failed' });
  }
});

app.post('/api/session/logout', authenticate, async (_req, res) => {
  if (sock) {
    try { await sock.logout(); } catch (error) { logger.warn({ error: error.message }, 'Logout request returned an error'); }
    sock.end(undefined);
    sock = null;
  }
  loggedOut = true;
  connectionState = 'logged_out';
  latestQr = null;
  connectedAt = null;
  emitConnectionEvent('logged_out');
  res.json({ ok: true, state: connectionState, note: 'Session files remain on disk. Remove the volume data only when a full reset is intended.' });
});

app.listen(PORT, '0.0.0.0', () => {
  try {
    requireConfiguration();
    logger.info({ port: PORT, authDir: path.resolve(AUTH_DIR) }, 'WhatsApp gateway HTTP server listening');
    void startWhatsApp();
  } catch (error) {
    logger.fatal({ error: error.message }, 'Configuration invalid');
    process.exit(1);
  }
});

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  try { if (sock) sock.end(undefined); } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
