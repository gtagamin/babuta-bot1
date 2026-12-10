// WhatsApp Web bridge for BABUTA AI Pro (unofficial — uses Baileys as a "linked device").
//
// The bot links to the shop's own WhatsApp Business app the same way WhatsApp Web does
// (Linked devices -> Link a device). The phone keeps working as before.
//
// WhatsApp does not officially allow this, so everything here is built to look and pace
// like a person answering by hand, to keep the risk of a ban low:
//   - only answers people who messaged first; never starts chats, never broadcasts
//   - ignores groups, status updates, channels and old (offline-queued) messages
//   - waits for a customer to finish typing several messages, then answers once
//   - marks the message read, shows "typing…" for a realistic time, then answers
//   - one message at a time across all chats, with random gaps
//   - at most 2 photos per answer, never the same photo twice in a few hours
//   - goes quiet in a chat for an hour when the owner answers from the phone
//   - hourly and daily caps on answers
//   - never shows the shop as "online", so the phone still gets notifications
//
// The login (auth keys) is stored in MongoDB so a Render restart does not log out.

const AUTH_COLLECTION = 'wa_web_auth';

const SETTINGS = {
  debounceMs: 4500, // wait this long after the customer's last message before answering
  maxMessageAgeMs: 10 * 60 * 1000, // ignore messages older than this (e.g. after downtime)
  readDelayMs: [1200, 3500],
  typingCharsPerSec: 14,
  typingMinMs: 2500,
  typingMaxMs: 9000,
  globalGapMs: [2500, 5000], // gap between any two outgoing messages
  photoGapMs: [2000, 4500],
  maxPhotosPerReply: 2,
  samePhotoCooldownMs: 6 * 60 * 60 * 1000,
  ownerPauseMs: 60 * 60 * 1000,
  maxRepliesPerHour: 60,
  maxRepliesPerDay: 400,
  reconnectDelayMs: [5000, 15000],
};

let baileys = null;
let sock = null;
let deps = null;
let starting = false;
let stopped = false;

const status = {
  state: 'idle', // idle | starting | qr | pairing | open | closed | logged_out | error
  qr: '',
  qrAt: 0,
  pairingCode: '',
  pairingAt: 0,
  me: '',
  lastError: '',
  connectedAt: 0,
  repliesThisHour: 0,
  repliesToday: 0,
};

const chatBuffers = new Map(); // jid -> { items: [], timer }
const chatChains = new Map(); // jid -> Promise (keeps each chat in order)
const ownerPausedUntil = new Map(); // jid -> timestamp
const sentByBot = new Set(); // message ids the bot sent (to tell them apart from the owner's)
const sentCache = new Map(); // id -> message content, for WhatsApp retry requests
const photoSentAt = new Map(); // `${jid}|${url}` -> timestamp
let sendChain = Promise.resolve();
let lastSendAt = 0;
let hourWindowStart = Date.now();
let dayWindowStart = Date.now();

const rand = (min, max) => Math.floor(min + Math.random() * (max - min));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  console.log('[WA-Web]', ...args);
}

// Minimal pino-compatible logger so Baileys stays quiet.
function makeQuietLogger() {
  const noop = () => {};
  const logger = {
    level: 'silent',
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: (obj, msg) => {
      const text = typeof obj === 'string' ? obj : msg || (obj && obj.err && obj.err.message) || '';
      if (text && !/Bad MAC|decrypt|No session|failed to decrypt/i.test(text)) {
        console.warn('[WA-Web][baileys]', String(text).slice(0, 200));
      }
    },
    fatal: (obj, msg) => console.error('[WA-Web][baileys fatal]', msg || obj),
    child: () => logger,
  };
  return logger;
}

// ---------------------------------------------------------------------------
// Auth state stored in MongoDB (same layout as Baileys' multi-file auth state)
// ---------------------------------------------------------------------------
async function useMongoAuthState(collection) {
  const { initAuthCreds, BufferJSON, proto } = baileys;

  const read = async (id) => {
    const doc = await collection.findOne({ _id: id });
    return doc ? JSON.parse(doc.data, BufferJSON.reviver) : null;
  };
  const write = async (id, value) => {
    await collection.updateOne(
      { _id: id },
      { $set: { data: JSON.stringify(value, BufferJSON.replacer), updatedAt: new Date() } },
      { upsert: true }
    );
  };
  const remove = async (id) => {
    await collection.deleteOne({ _id: id });
  };

  const creds = (await read('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                const T = proto.Message.AppStateSyncKeyData;
                value = typeof T.fromObject === 'function' ? T.fromObject(value) : T.create(value);
              }
              if (value !== null && value !== undefined) data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const writes = [];
          const deletes = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) writes.push([key, value]);
              else deletes.push(key);
            }
          }
          for (const [key, value] of writes) await write(key, value);
          await Promise.all(deletes.map((key) => remove(key)));
        },
      },
    },
    saveCreds: () => write('creds', creds),
    clear: () => collection.deleteMany({}),
  };
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------
async function start(options) {
  deps = options || deps;
  if (!deps) throw new Error('wa-web: start() needs options');
  if (starting) return;
  starting = true;
  stopped = false;
  status.state = 'starting';
  status.lastError = '';

  try {
    if (!baileys) {
      baileys = await import('@whiskeysockets/baileys');
    }
    const collection = deps.getCollection(AUTH_COLLECTION);
    if (!collection) {
      status.state = 'error';
      status.lastError = 'MongoDB is not connected, so the WhatsApp login cannot be saved.';
      log(status.lastError);
      return;
    }

    const auth = await useMongoAuthState(collection);
    const makeWASocket = baileys.default || baileys.makeWASocket;
    const logger = makeQuietLogger();

    let version;
    try {
      const latest = await baileys.fetchLatestBaileysVersion();
      version = latest && latest.version;
    } catch (_) {}

    const keyStore =
      typeof baileys.makeCacheableSignalKeyStore === 'function'
        ? baileys.makeCacheableSignalKeyStore(auth.state.keys, logger)
        : auth.state.keys;

    const browser =
      baileys.Browsers && typeof baileys.Browsers.macOS === 'function'
        ? baileys.Browsers.macOS('Desktop')
        : ['Mac OS', 'Desktop', '14.4.1'];

    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: auth.state.creds, keys: keyStore },
      logger,
      browser,
      printQRInTerminal: false,
      markOnlineOnConnect: false, // keep the phone getting notifications
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: false,
      getMessage: async (key) => sentCache.get(key.id),
    });
    const thisSock = sock;

    thisSock.ev.on('creds.update', () => {
      auth.saveCreds().catch((err) => log('saveCreds failed:', err.message));
    });

    thisSock.ev.on('connection.update', async (update) => {
      if (thisSock !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        status.state = status.pairingCode ? 'pairing' : 'qr';
        status.qr = qr;
        status.qrAt = Date.now();
      }

      if (connection === 'open') {
        status.state = 'open';
        status.qr = '';
        status.pairingCode = '';
        status.connectedAt = Date.now();
        status.me = (thisSock.user && (thisSock.user.id || '')).split(':')[0];
        log('Connected as', status.me);
        // Stay "offline" so the owner's phone keeps ringing for new messages.
        thisSock.sendPresenceUpdate('unavailable').catch(() => {});
      }

      if (connection === 'close') {
        const code =
          lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
        const loggedOut = baileys.DisconnectReason && code === baileys.DisconnectReason.loggedOut;
        status.lastError = (lastDisconnect && lastDisconnect.error && lastDisconnect.error.message) || `closed (${code})`;
        log('Connection closed:', status.lastError, 'code', code);
        sock = null;

        if (stopped) {
          status.state = 'closed';
          return;
        }
        if (loggedOut) {
          status.state = 'logged_out';
          status.me = '';
          await auth.clear().catch(() => {});
          log('Logged out from the phone. A new QR code will be shown.');
        } else {
          status.state = 'closed';
        }
        setTimeout(() => {
          starting = false;
          start().catch((err) => log('restart failed:', err.message));
        }, rand(...SETTINGS.reconnectDelayMs));
      }
    });

    thisSock.ev.on('messages.upsert', ({ messages, type }) => {
      if (thisSock !== sock) return;
      if (type !== 'notify') return;
      for (const m of messages || []) {
        try {
          handleIncoming(m);
        } catch (err) {
          log('incoming message error:', err.message);
        }
      }
    });
  } catch (err) {
    status.state = 'error';
    status.lastError = err.message;
    log('Start failed:', err.message);
    setTimeout(() => {
      starting = false;
      if (!stopped) start().catch(() => {});
    }, 60 * 1000);
    return;
  } finally {
    // Let close/restart handlers start again later.
    setTimeout(() => {
      starting = false;
    }, 1000);
  }
}

async function requestPairingCode(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits || digits.length < 10) throw new Error('ফোন নম্বর ঠিক নেই (যেমন 8801XXXXXXXXX)।');
  if (!sock) throw new Error('WhatsApp সংযোগ এখনো চালু হয়নি, কয়েক সেকেন্ড পরে আবার চেষ্টা করুন।');
  if (status.state === 'open') throw new Error('আগেই কানেক্ট করা আছে।');
  const code = await sock.requestPairingCode(digits);
  status.pairingCode = code;
  status.pairingAt = Date.now();
  status.state = 'pairing';
  return code;
}

async function logout() {
  stopped = true;
  try {
    if (sock) await sock.logout();
  } catch (_) {}
  sock = null;
  try {
    const collection = deps && deps.getCollection(AUTH_COLLECTION);
    if (collection) await collection.deleteMany({});
  } catch (_) {}
  status.state = 'logged_out';
  status.me = '';
  // Start again so a fresh QR is available.
  setTimeout(() => {
    starting = false;
    start().catch(() => {});
  }, 3000);
}

function getStatus() {
  return { ...status, connected: status.state === 'open' };
}

function isConnected() {
  return Boolean(sock) && status.state === 'open';
}

// ---------------------------------------------------------------------------
// Incoming messages
// ---------------------------------------------------------------------------
function isPersonalChat(jid) {
  if (!jid) return false;
  if (jid === 'status@broadcast') return false;
  if (jid.endsWith('@g.us')) return false; // group
  if (jid.endsWith('@broadcast')) return false;
  if (jid.endsWith('@newsletter')) return false; // channel
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

function unwrap(message) {
  if (!message) return null;
  if (baileys && typeof baileys.normalizeMessageContent === 'function') {
    return baileys.normalizeMessageContent(message);
  }
  let m = message;
  for (let i = 0; i < 5; i++) {
    const inner =
      (m.ephemeralMessage && m.ephemeralMessage.message) ||
      (m.viewOnceMessage && m.viewOnceMessage.message) ||
      (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) ||
      (m.documentWithCaptionMessage && m.documentWithCaptionMessage.message) ||
      (m.editedMessage && m.editedMessage.message);
    if (!inner) break;
    m = inner;
  }
  return m;
}

function handleIncoming(m) {
  const key = m.key || {};
  const jid = key.remoteJid;
  if (!isPersonalChat(jid)) return;

  // Our own messages: either the bot's (ignore) or the owner answering from the phone (pause bot).
  if (key.fromMe) {
    if (key.id && sentByBot.has(key.id)) return;
    ownerPausedUntil.set(jid, Date.now() + SETTINGS.ownerPauseMs);
    log('Owner answered', jid, '— bot stays quiet in this chat for 60 minutes.');
    return;
  }

  const tsSec = Number(m.messageTimestamp && (m.messageTimestamp.low ?? m.messageTimestamp)) || 0;
  if (tsSec && Date.now() - tsSec * 1000 > SETTINGS.maxMessageAgeMs) return;

  const msg = unwrap(m.message);
  if (!msg) return;
  if (msg.protocolMessage || msg.reactionMessage || msg.pollUpdateMessage || msg.senderKeyDistributionMessage && Object.keys(msg).length === 1) {
    return;
  }

  const text =
    msg.conversation ||
    (msg.extendedTextMessage && msg.extendedTextMessage.text) ||
    (msg.imageMessage && msg.imageMessage.caption) ||
    (msg.videoMessage && msg.videoMessage.caption) ||
    (msg.buttonsResponseMessage && msg.buttonsResponseMessage.selectedDisplayText) ||
    (msg.listResponseMessage && msg.listResponseMessage.title) ||
    (msg.templateButtonReplyMessage && msg.templateButtonReplyMessage.selectedDisplayText) ||
    '';

  let kind = 'text';
  if (msg.imageMessage) kind = 'image';
  else if (msg.audioMessage) kind = 'audio';
  else if (msg.stickerMessage) kind = 'sticker';
  else if (msg.videoMessage) kind = 'video';
  else if (msg.documentMessage) kind = 'document';
  else if (msg.locationMessage) kind = 'location';
  else if (msg.contactMessage || msg.contactsArrayMessage) kind = 'contact';

  if (kind === 'sticker' && !text) return; // a sticker alone needs no answer
  if (kind === 'text' && !String(text).trim()) return;

  const altJid = key.remoteJidAlt || '';
  const phoneJid = [jid, altJid].find((j) => j && j.endsWith('@s.whatsapp.net')) || '';

  const item = {
    m,
    jid,
    phone: phoneJid ? phoneJid.split('@')[0] : '',
    name: m.pushName || '',
    text: String(text || '').trim(),
    kind,
    at: Date.now(),
  };

  // Debounce: customers often send 2-3 short messages in a row; answer once.
  let buf = chatBuffers.get(jid);
  if (!buf) {
    buf = { items: [], timer: null };
    chatBuffers.set(jid, buf);
  }
  buf.items.push(item);
  if (buf.timer) clearTimeout(buf.timer);
  buf.timer = setTimeout(() => {
    const items = buf.items.splice(0);
    chatBuffers.delete(jid);
    const prev = chatChains.get(jid) || Promise.resolve();
    const next = prev.then(() => answerChat(jid, items)).catch((err) => log('answer failed', jid, err.message));
    chatChains.set(jid, next);
    next.finally(() => {
      if (chatChains.get(jid) === next) chatChains.delete(jid);
    });
  }, SETTINGS.debounceMs);
}

function resetWindows() {
  const now = Date.now();
  if (now - hourWindowStart > 60 * 60 * 1000) {
    hourWindowStart = now;
    status.repliesThisHour = 0;
  }
  if (now - dayWindowStart > 24 * 60 * 60 * 1000) {
    dayWindowStart = now;
    status.repliesToday = 0;
  }
}

async function downloadPart(item, mimeFallback) {
  const buffer = await baileys.downloadMediaMessage(
    item.m,
    'buffer',
    {},
    { logger: makeQuietLogger(), reuploadRequest: sock && sock.updateMediaMessage }
  );
  if (!buffer || !buffer.length) return null;
  const msg = unwrap(item.m.message) || {};
  const media = msg.imageMessage || msg.audioMessage || {};
  const mime = String(media.mimetype || mimeFallback).split(';')[0].trim() || mimeFallback;
  return { inlineData: { data: Buffer.from(buffer).toString('base64'), mimeType: mime } };
}

async function answerChat(jid, items) {
  if (!items.length || !isConnected()) return;
  const pausedUntil = ownerPausedUntil.get(jid) || 0;
  if (Date.now() < pausedUntil) {
    log('Skipping', jid, '(owner is handling this chat).');
    return;
  }
  resetWindows();
  if (status.repliesThisHour >= SETTINGS.maxRepliesPerHour || status.repliesToday >= SETTINGS.maxRepliesPerDay) {
    log('Reply cap reached — not answering', jid);
    return;
  }

  const last = items[items.length - 1];
  const texts = items.map((i) => i.text).filter(Boolean);
  const lastImage = [...items].reverse().find((i) => i.kind === 'image');
  const lastAudio = [...items].reverse().find((i) => i.kind === 'audio');
  const otherKinds = items.filter((i) => ['video', 'document', 'location', 'contact'].includes(i.kind)).map((i) => i.kind);

  let imagePart = null;
  let audioPart = null;
  try {
    if (lastImage) imagePart = await downloadPart(lastImage, 'image/jpeg');
  } catch (err) {
    log('image download failed:', err.message);
  }
  try {
    if (lastAudio) audioPart = await downloadPart(lastAudio, 'audio/ogg');
  } catch (err) {
    log('voice download failed:', err.message);
  }

  let combinedText = texts.join('\n');
  if (!combinedText && otherKinds.length) combinedText = `[Customer sent a ${otherKinds[0]}]`;

  // Read receipt after a short, human-like pause.
  await sleep(rand(...SETTINGS.readDelayMs));
  try {
    await sock.readMessages(items.map((i) => i.m.key));
  } catch (_) {}

  let result;
  try {
    result = await deps.onMessage({
      jid,
      phone: last.phone,
      name: last.name,
      text: combinedText,
      imagePart,
      audioPart,
      hadImage: Boolean(lastImage),
      hadAudio: Boolean(lastAudio),
    });
  } catch (err) {
    log('AI handler failed:', err.message);
    return;
  }
  if (!result || !result.text) return;

  // The owner might have jumped in while the AI was thinking.
  if (Date.now() < (ownerPausedUntil.get(jid) || 0)) return;

  await sendHuman(jid, result.text, result.imageUrls || []);
  status.repliesThisHour += 1;
  status.repliesToday += 1;
}

// ---------------------------------------------------------------------------
// Sending (one message at a time, with typing and random gaps)
// ---------------------------------------------------------------------------
function queueSend(fn) {
  const run = sendChain.then(async () => {
    const gap = rand(...SETTINGS.globalGapMs);
    const wait = lastSendAt + gap - Date.now();
    if (wait > 0) await sleep(wait);
    const out = await fn();
    lastSendAt = Date.now();
    return out;
  });
  sendChain = run.catch(() => {});
  return run;
}

function remember(sent) {
  if (!sent || !sent.key || !sent.key.id) return;
  sentByBot.add(sent.key.id);
  sentCache.set(sent.key.id, sent.message);
  if (sentByBot.size > 2000) {
    const first = sentByBot.values().next().value;
    sentByBot.delete(first);
    sentCache.delete(first);
  }
}

async function sendHuman(jid, text, imageUrls = []) {
  if (!isConnected()) throw new Error('WhatsApp Web is not connected');
  const body = String(text || '').slice(0, 3500);

  if (body) {
    await queueSend(async () => {
      const typingMs = Math.min(
        SETTINGS.typingMaxMs,
        Math.max(SETTINGS.typingMinMs, (body.length / SETTINGS.typingCharsPerSec) * 1000)
      ) + rand(0, 1200);
      try {
        await sock.presenceSubscribe(jid);
      } catch (_) {}
      try {
        await sock.sendPresenceUpdate('composing', jid);
      } catch (_) {}
      await sleep(typingMs);
      try {
        await sock.sendPresenceUpdate('paused', jid);
      } catch (_) {}
      const sent = await sock.sendMessage(jid, { text: body });
      remember(sent);
    });
  }

  const now = Date.now();
  const photos = [];
  for (const url of imageUrls || []) {
    if (!/^https?:\/\//i.test(String(url))) continue;
    const k = `${jid}|${url}`;
    if (now - (photoSentAt.get(k) || 0) < SETTINGS.samePhotoCooldownMs) continue;
    photos.push(url);
    if (photos.length >= SETTINGS.maxPhotosPerReply) break;
  }
  for (const url of photos) {
    await sleep(rand(...SETTINGS.photoGapMs));
    await queueSend(async () => {
      const sent = await sock.sendMessage(jid, { image: { url } });
      remember(sent);
      photoSentAt.set(`${jid}|${url}`, Date.now());
    });
  }
}

async function getProfilePic(jid) {
  if (!isConnected()) return '';
  try {
    return (await sock.profilePictureUrl(jid, 'image')) || '';
  } catch (_) {
    return ''; // no photo, or hidden by privacy settings
  }
}

module.exports = {
  getProfilePic,
  start,
  requestPairingCode,
  logout,
  getStatus,
  isConnected,
  sendHuman,
  SETTINGS,
};
