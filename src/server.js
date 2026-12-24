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

// Contact lookup uses only mappings supplied by WhatsApp; LID digits are never phone numbers.
const contactById = new Map();
const CONTACT_CACHE_LIMIT = 10000;
const CONTACT_CACHE_FILE = path.join(AUTH_DIR, 'gateway-contact-mappings.json');
let contactCacheLoaded = false;
let contactCacheTimer = null;

function phoneJid(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{7,15})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/);
  return match ? `${match[1]}@s.whatsapp.net` : null;
}

function lidJid(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{5,25})(?::\d+)?@lid$/);
  return match ? `${match[1]}@lid` : null;
}

function cacheContact(contact, persist = true) {
  if (!contact || typeof contact !== 'object') return;
  const pn = phoneJid(contact.phoneNumber) || phoneJid(contact.id) || phoneJid(contact.jid);
  const lid = lidJid(contact.lid) || lidJid(contact.id);
  const name = [contact.notify, contact.name, contact.verifiedName]
    .find(value => typeof value === 'string' && value.trim());
  const ids = [pn, lid].filter(Boolean);
  if (!ids.length) return;
  const previous = ids.map(id => contactById.get(id)).find(Boolean) || {};
  const entry = { pn: pn || previous.pn || null, name: name ? name.slice(0, 256) : previous.name || null };
  for (const id of ids) {
    contactById.delete(id);
    contactById.set(id, entry);
  }
  while (contactById.size > CONTACT_CACHE_LIMIT) contactById.delete(contactById.keys().next().value);
  if (persist && !contactCacheTimer) {
    contactCacheTimer = setTimeout(() => {
      contactCacheTimer = null;
      saveContactCache();
    }, 250);
    contactCacheTimer.unref?.();
  }
}

function saveContactCache() {
  const temporaryFile = `${CONTACT_CACHE_FILE}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify([...contactById]), { mode: 0o600 });
    fs.renameSync(temporaryFile, CONTACT_CACHE_FILE);
  } catch {
    logger.warn('Contact mapping cache could not be saved');
  }
}

function loadContactCache() {
  if (contactCacheLoaded) return;
  contactCacheLoaded = true;
  try {
    if (!fs.existsSync(CONTACT_CACHE_FILE)) return;
    if (fs.statSync(CONTACT_CACHE_FILE).size > 8 * 1024 * 1024) return;
    const entries = JSON.parse(fs.readFileSync(CONTACT_CACHE_FILE, 'utf8'));
    if (!Array.isArray(entries)) return;
    for (const item of entries.slice(-CONTACT_CACHE_LIMIT)) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [id, entry] = item;
      cacheContact({ id, phoneNumber: entry?.pn, notify: entry?.name }, false);
    }
  } catch {
    logger.warn('Contact mapping cache could not be loaded');
  }
}

async function resolveSender(socket, message) {
  const key = message.key || {};
  // A group chat is not a person's identity. Preserve existing group handling.
  if (typeof key.remoteJid === 'string' && key.remoteJid.endsWith('@g.us')) {
    return { pn: null, name: message.pushName || null, source: 'unresolved' };
  }
  const directPn = phoneJid(key.senderPn) || phoneJid(key.remoteJidAlt) || phoneJid(key.remoteJid);
  const lid = lidJid(key.remoteJid) || lidJid(key.remoteJidAlt);
  if (directPn) {
    cacheContact({ id: directPn, lid, notify: message.pushName });
    return { pn: directPn, name: message.pushName || contactById.get(directPn)?.name || null, source: 'message' };
  }
  const cached = lid && contactById.get(lid);
  if (cached?.pn) {
    return { pn: cached.pn, name: message.pushName || cached.name || null, source: 'contacts' };
  }
  // Available in newer Baileys releases; deliberately feature-detected for 6.7.18.
  const mapping = socket.signalRepository?.lidMapping;
  if (lid && typeof mapping?.getPNForLID === 'function') {
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => mapping.getPNForLID(lid)),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); })
      ]);
      const pn = phoneJid(result);
      if (pn) {
        cacheContact({ id: pn, lid, notify: message.pushName || cached?.name });
        return { pn, name: message.pushName || cached?.name || null, source: 'lid_mapping' };
      }
    } catch {
      // A failed lookup must not discard or delay the incoming message indefinitely.
      logger.warn('Sender number lookup unavailable; preserving WhatsApp identity');
    } finally {
      clearTimeout(timer);
    }
  }
  return { pn: null, name: message.pushName || cached?.name || null, source: 'unresolved' };
}

async function forwardInboundMessage(socket, message) {
  const sender = await resolveSender(socket, message);
  const content = unwrapMessage(message.message);
  await deliverWebhook('message.inbound', {
    message_id: message.key.id || null,
    chat_id: message.key.remoteJid || null,
    sender_pn: sender.pn,
    sender_number_source: sender.source,
    push_name: sender.name,
    participant: message.key.participant || null,
    from_me: false,
    timestamp: message.messageTimestamp ? Number(message.messageTimestamp) : null,
    ...content
  });
}

async function startWhatsApp() {
  if (isStarting || loggedOut) return;
  isStarting = true;
  connectionState = 'connecting';
  latestQr = null;
  emitConnectionEvent('connecting');

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    loadContactCache();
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

    const rememberContacts = contacts => {
      if (socket !== sock) return;
      for (const contact of contacts || []) cacheContact(contact);
    };
    socket.ev.on('contacts.upsert', rememberContacts);
    socket.ev.on('contacts.update', rememberContacts);
    socket.ev.on('messaging-history.set', ({ contacts }) => rememberContacts(contacts));
    // This event is supported by Baileys 6.7.18 when a contact shares their number.
    socket.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
      if (socket === sock) cacheContact({ id: jid, lid });
    });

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
        void forwardInboundMessage(socket, message).catch(() => {
          logger.error('Inbound message forwarding failed');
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
    supports_lid_replies: true,
    qr_ready: Boolean(latestQr),
    connected_at: connectedAt, phone_number: connectionState === 'connected' ? sock?.user?.id?.split('@')[0].split(':')[0] || null : null
  });
});

app.get('/api/qr', authenticate, (_req, res) => {
  if (connectionState === 'connected') return res.status(409).json({ ok: false, error: 'already_connected' });
  if (!latestQr) return res.status(404).json({ ok: false, error: 'qr_not_ready', state: connectionState });
  res.set('cache-control', 'no-store');
  res.json({ ok: true, qr: latestQr });
});

app.post('/api/send', authenticate, async (req, res) => {
  const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
  const isPrivateId = /^\d{5,25}@lid$/.test(to);
  const recipientJid = isPrivateId ? to : `${to}@s.whatsapp.net`;
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!isPrivateId && !/^\d{7,15}$/.test(to)) return res.status(400).json({ ok: false, error: 'to_must_be_international_digits_or_lid' });
  if (!message || message.length > 4000) return res.status(400).json({ ok: false, error: 'message_required_max_4000_characters' });
  if (connectionState !== 'connected' || !sock) return res.status(503).json({ ok: false, error: 'whatsapp_not_connected' });

  try {
    const result = await sock.sendMessage(recipientJid, { text: message });
    res.status(202).json({ ok: true, message_id: result?.key?.id || null, chat_id: result?.key?.remoteJid || recipientJid });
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
  if (contactCacheTimer) clearTimeout(contactCacheTimer);
  if (contactCacheLoaded) saveContactCache();
  logger.info({ signal }, 'Shutting down');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  try { if (sock) sock.end(undefined); } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
