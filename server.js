require('dotenv').config();
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GoogleGenAI } = require('@google/genai');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
const persist = require('./persist');
const waWeb = require('./wa-web');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
const GRAPH_API_VERSION = 'v21.0';
const GEMINI_MODEL = 'gemini-2.5-flash';

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

app.use(
  express.json({
    limit: '50mb',
    verify: (req, res, buf) => {
      if (req.originalUrl && req.originalUrl.startsWith('/webhook')) req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(
  express.static(path.join(__dirname, 'public'), {
    // The dashboard (index.html) changes every deploy but is small, so never let
    // the browser cache it -- this is what forced the owner to remember
    // Ctrl+Shift+R / ?v=N after every update. Uploaded images/other static
    // assets are unaffected and keep normal caching.
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
    },
  })
);

// Uploaded media that is not on this server's disk (lost on a Render restart) is served from MongoDB.
app.get('/uploads/:name', async (req, res, next) => {
  const name = path.basename(req.params.name);
  try {
    const media = await persist.readUpload(name);
    if (!media) return next();
    fs.writeFileSync(path.join(UPLOADS_DIR, name), media.buffer); // cache on disk
    res.type(media.mime || 'application/octet-stream').send(media.buffer);
  } catch (err) {
    console.error('[Uploads] Read failed:', err.message);
    next();
  }
});

// ============================================================================
// DEFAULT DATABASE & PERSISTENCE
// ============================================================================

function getDefaultData() {
  return {
    settings: {
      aiReplyEnabled: true,
      voiceReplyEnabled: true,
      commentReplyEnabled: true,
      autoSteadfast: false,
      verifyToken: process.env.VERIFY_TOKEN || 'babuta_secret_2026',
      adminPassword: process.env.ADMIN_PASSWORD || '',
      geminiApiKey: process.env.GEMINI_API_KEY || '',
      groqApiKey: process.env.GROQ_API_KEY || '',
      fbPageToken: process.env.FB_PAGE_TOKEN || '',
      igAccessToken: process.env.IG_ACCESS_TOKEN || '',
      waAccessToken: process.env.WA_ACCESS_TOKEN || '',
      waPhoneNumberId: process.env.WA_PHONE_NUMBER_ID || '',
      steadfastApiKey: process.env.STEADFAST_API_KEY || '',
      steadfastSecretKey: process.env.STEADFAST_SECRET_KEY || '',
      dhakaDeliveryCharge: Number(process.env.DHAKA_DELIVERY_CHARGE || 70),
      outsideDhakaDeliveryCharge: Number(process.env.OUTSIDE_DHAKA_DELIVERY_CHARGE || 130),
      followUpMinutes: Number(process.env.FOLLOW_UP_MINUTES || 30),
      publicBaseUrl: process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_BASE_URL || '',
      customInstructions: '',
      autoAnswerCalls: false,
      autoHideNegativeComments: true,
      telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
      telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
      ntfyTopic: process.env.NTFY_TOPIC || '',
      ownerAlertPhone: process.env.OWNER_ALERT_PHONE || '',
      smsApiKey: process.env.SMS_API_KEY || '',
      smsSenderId: process.env.SMS_SENDER_ID || '8809617613541',
      ownerMessengerPsid: process.env.OWNER_MESSENGER_PSID || '40104394845872748',
      vapiApiKey: process.env.VAPI_API_KEY || '',
      vapiPhoneNumberId: process.env.VAPI_PHONE_NUMBER_ID || '',
      appSecret: process.env.APP_SECRET || '',
    },
    callLogs: [],
    notifications: [],
    campaigns: [],
    trainedContent: [],
    comments: [],
    activityLog: [],
    usage: {
      date: new Date().toISOString().slice(0, 10),
      instantZeroQuota: 0,
      geminiFlash: 0,
      geminiFlashLite: 0,
      groq: 0,
      voiceNotesSent: 0,
      limits: {
        geminiFlash: 500,
        geminiFlashLite: 1000,
        groq: 1000,
      },
    },
    trainingRules: [
      {
        id: 'train-delivery-time',
        trigger: 'ডেলিভারি কতদিনে পাবো? / Delivery koto din lagbe?',
        reply: 'ঢাকার ভিতরে ২৪–৪৮ ঘণ্টার মধ্যে এবং ঢাকার বাইরে ২–৩ দিনের মধ্যে হোম ডেলিভারি পেয়ে যাবেন। ডেলিভারি ম্যানের সামনে প্রোডাক্ট খুলে চেক করে তারপর টাকা পরিশোধ করতে পারবেন।',
        active: true,
      },
      {
        id: 'train-advance',
        trigger: 'অ্যাডভান্স টাকা লাগবে? / Advance dite hobe?',
        reply: 'জি না, কোনো অ্যাডভান্স লাগবে না! ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি — আগে প্রোডাক্ট হাতে পেয়ে চেক করবেন, পছন্দ হলে তারপর টাকা দেবেন।',
        active: true,
      },
    ],
    products: [
      {
        id: 'prod-sherpa-wrap',
        name: 'BABUTA Sherpa Baby Wrap Blanket',
        category: 'Baby Blanket',
        stockStatus: 'In Stock',
        askingPrice: 850,
        lowestPrice: 750,
        buyingCost: 0,
        packagingCost: 0,
        fabric: '৪৫০ টাকা গজের অরিজিনাল সফট শেরপা ফেব্রিক',
        padding: 'মোটা জ্যাকেট প্যাডিং',
        sizes: '0-12 Months',
        colors: 'Red, Yellow, Sky Blue, Sea Green, Pink, Brown',
        imageUrl: '',
        images: [],
        colorVariants: [],
        adVideoUrl: '',
        adVisualFingerprint: '',
        details: 'কিউট বিয়ার হুড ও বাটারফ্লাই বেল্ট।',
      },
      {
        id: 'prod-bathrobe-set',
        name: 'BABUTA 2-Piece Bathrobe & Hair Cap Set',
        category: 'Bathrobe Set',
        stockStatus: 'In Stock',
        askingPrice: 950,
        lowestPrice: 850,
        buyingCost: 0,
        packagingCost: 0,
        fabric: 'সুপার সফট শেরপা ফেব্রিক',
        padding: '',
        sizes: '3-5 Years, 5-8 Years, 9-12 Years',
        colors: 'Pink, Sky Blue, White',
        imageUrl: '',
        images: [],
        colorVariants: [],
        adVideoUrl: '',
        adVisualFingerprint: '',
        details: 'বাথরোব + হেয়ার ক্যাপ সেট (জুতা নেই)।',
      },
    ],
    orders: [],
    chatLogs: [],
    sessions: {},
    expenses: [], // হিসাব ও লাভ (P&L): { id, date:'YYYY-MM-DD', type:'ad_spend'|'return_charge'|'other', amount, note, createdAt }
  };
}

function loadData() {
  const defaults = getDefaultData();
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(defaults, null, 2), 'utf8');
    return defaults;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...parsed, // keep newer top-level keys (promoCodes, smsContacts, …) across restarts
      settings: { ...defaults.settings, ...(parsed.settings || {}) },
      trainingRules: Array.isArray(parsed.trainingRules) ? parsed.trainingRules : defaults.trainingRules,
      products: Array.isArray(parsed.products) ? parsed.products : defaults.products,
      orders: Array.isArray(parsed.orders) ? parsed.orders : [],
      callLogs: Array.isArray(parsed.callLogs) ? parsed.callLogs : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      campaigns: Array.isArray(parsed.campaigns) ? parsed.campaigns : [],
      trainedContent: Array.isArray(parsed.trainedContent) ? parsed.trainedContent : [],
      comments: Array.isArray(parsed.comments) ? parsed.comments : [],
      activityLog: Array.isArray(parsed.activityLog) ? parsed.activityLog : [],
      usage: parsed.usage && typeof parsed.usage === 'object' ? { ...defaults.usage, ...parsed.usage, limits: { ...defaults.usage.limits, ...(parsed.usage.limits || {}) } } : defaults.usage,
      chatLogs: Array.isArray(parsed.chatLogs) ? parsed.chatLogs : [],
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
    };
  } catch (err) {
    console.error('[DB] Failed to parse data.json, using defaults:', err.message);
    return defaults;
  }
}

let db = loadData();

// Migration: some orders have a phone number stored in Bangla-Indic digits (০-৯),
// typed from the customer's phone keyboard. Steadfast (and the return-risk check)
// only understand ASCII digits, so those orders silently failed to send. Clean
// them up. Called once right after load here, AND again in start() after Mongo
// rehydration overwrites `db` -- otherwise this fix would only ever touch the
// local data.json snapshot, never the real data pulled from Mongo on boot.
function migrateBanglaDigitPhones() {
  let changed = false;
  for (const o of db.orders || []) {
    const clean = normalizeBdPhone(o.phone);
    if (clean && clean !== o.phone) {
      o.phone = clean;
      changed = true;
    }
  }
  if (changed) {
    console.log('[Migration] Normalized Bangla-digit phone numbers in saved orders/sessions.');
    saveData();
  }
}
migrateBanglaDigitPhones();

function saveData() {
  try {
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error('[DB] Error saving data.json:', err.message);
  }
  persist.scheduleFlush();
}

function ensureTodayUsage() {
  const today = new Date().toISOString().slice(0, 10);
  if (!db.usage || db.usage.date !== today) {
    const prevLimits = db.usage?.limits || { geminiFlash: 500, geminiFlashLite: 1000, groq: 1000 };
    db.usage = {
      date: today,
      instantZeroQuota: 0,
      geminiFlash: 0,
      geminiFlashLite: 0,
      groq: 0,
      voiceNotesSent: 0,
      limits: prevLimits,
    };
  }
  return db.usage;
}

function trackUsage(engine) {
  const u = ensureTodayUsage();
  if (engine === 'instant_zero_quota') u.instantZeroQuota++;
  else if (engine === 'gemini-2.5-flash') u.geminiFlash++;
  else if (engine === 'gemini-2.5-flash-lite') u.geminiFlashLite++;
  else if (engine && engine.startsWith('groq')) u.groq++;
  else if (engine === 'voice_note') u.voiceNotesSent++;
  saveData();
}

// FB_PAGE_TOKEN may be a long-lived USER token (easier to get). Then the bot fetches the
// Page's own token from it once and uses that everywhere.
const FB_PAGE_ID = process.env.FB_PAGE_ID || '1320411354498740';
let resolvedPageToken = { from: '', token: '', checkedAt: 0 };

async function resolvePageToken() {
  const raw = (db.settings.fbPageToken || '').trim() || (process.env.FB_PAGE_TOKEN || '').trim();
  if (!raw) return;
  try {
    const me = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me`, {
      params: { fields: 'id,name', access_token: raw },
      timeout: 12000,
    });
    if (me.data?.id === FB_PAGE_ID) {
      resolvedPageToken = { from: raw, token: '', checkedAt: Date.now() }; // already a Page token
      console.log('[FB] Page token OK:', me.data.name);
      return;
    }
    const pg = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/${FB_PAGE_ID}`, {
      params: { fields: 'name,access_token', access_token: raw },
      timeout: 12000,
    });
    if (pg.data?.access_token) {
      resolvedPageToken = { from: raw, token: pg.data.access_token, checkedAt: Date.now() };
      console.log('[FB] Got Page token for', pg.data.name, 'from the user token.');
    }
  } catch (err) {
    console.warn('[FB] Token check failed:', err.response?.data?.error?.message || err.message);
  }
}

function getEffectiveKey(field, envName) {
  if (field === 'fbPageToken' && resolvedPageToken.token) {
    const raw = (db.settings.fbPageToken || '').trim() || (process.env.FB_PAGE_TOKEN || '').trim();
    if (raw === resolvedPageToken.from) return resolvedPageToken.token;
  }
  const val = (db.settings[field] || '').trim();
  if (val && !val.startsWith('[PASTE_YOUR_')) return val;
  return (process.env[envName] || '').trim();
}

// ---- Several Gemini API keys -------------------------------------------------
// Key 1: GEMINI_API_KEY (or the dashboard field). Extra keys: GEMINI_API_KEY_2 ... GEMINI_API_KEY_9
// in Render, or several keys in GEMINI_API_KEYS separated by commas.
// When one key hits its free daily/minute limit, the bot moves on to the next key.
const geminiKeyCooldown = new Map(); // key -> timestamp until which it is skipped

function getGeminiKeys() {
  const keys = [];
  const add = (k) => {
    const v = String(k || '').trim();
    if (v && !v.startsWith('[PASTE_YOUR_') && !keys.includes(v)) keys.push(v);
  };
  add(getEffectiveKey('geminiApiKey', 'GEMINI_API_KEY'));
  add(process.env.GEMINI_API_KEY);
  for (let i = 2; i <= 9; i++) add(process.env[`GEMINI_API_KEY_${i}`]);
  String(process.env.GEMINI_API_KEYS || '')
    .split(/[\s,;]+/)
    .forEach(add);
  return keys;
}

// Keys that are not resting first; resting keys last (they might have recovered).
function orderedGeminiKeys() {
  const now = Date.now();
  const keys = getGeminiKeys();
  return [...keys.filter((k) => (geminiKeyCooldown.get(k) || 0) <= now), ...keys.filter((k) => (geminiKeyCooldown.get(k) || 0) > now)];
}

// ---- Several Groq API keys (last backup, text only) ---------------------------
// GROQ_API_KEY (or dashboard field), GROQ_API_KEY_2 ... GROQ_API_KEY_9, or GROQ_API_KEYS (comma separated).
const groqKeyCooldown = new Map();

function getGroqKeys() {
  const keys = [];
  const add = (k) => {
    const v = String(k || '').trim();
    if (v && !v.startsWith('[PASTE_YOUR_') && !keys.includes(v)) keys.push(v);
  };
  add(getEffectiveKey('groqApiKey', 'GROQ_API_KEY'));
  add(process.env.GROQ_API_KEY);
  for (let i = 2; i <= 9; i++) add(process.env[`GROQ_API_KEY_${i}`]);
  String(process.env.GROQ_API_KEYS || '')
    .split(/[\s,;]+/)
    .forEach(add);
  return keys;
}

function orderedGroqKeys() {
  const now = Date.now();
  const keys = getGroqKeys();
  return [...keys.filter((k) => (groqKeyCooldown.get(k) || 0) <= now), ...keys.filter((k) => (groqKeyCooldown.get(k) || 0) > now)];
}

// ---- Gemini "save mode" --------------------------------------------------------
// When today's Gemini use passes the threshold (default 80% of all keys' free limit),
// plain text messages are answered by Groq, and the remaining Gemini quota is kept
// for what only Gemini can do: customer photos and voice messages.
function geminiSaveMode() {
  const keys = getGeminiKeys();
  if (!keys.length || !getGroqKeys().length) return { active: false, usedPct: 0, threshold: 0 };
  const u = ensureTodayUsage();
  const limit = ((u.limits && u.limits.geminiFlash) || 500) + ((u.limits && u.limits.geminiFlashLite) || 1000);
  const total = limit * keys.length;
  const used = (u.geminiFlash || 0) + (u.geminiFlashLite || 0);
  const usedPct = total > 0 ? Math.round((used / total) * 100) : 0;
  const threshold = Math.min(100, Math.max(0, Number(db.settings.geminiSaveModeAt ?? process.env.GEMINI_SAVE_MODE_AT ?? 80) || 80));
  const now = Date.now();
  const allResting = keys.every((k) => (geminiKeyCooldown.get(k) || 0) > now);
  return { active: usedPct >= threshold || allResting, usedPct, threshold, allResting };
}

function pickGeminiKey() {
  return orderedGeminiKeys()[0] || '';
}

function noteGeminiKeyError(key, err) {
  const msg = String((err && err.message) || err || '');
  const status = Number(err && (err.status || err.code)) || 0;
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit|429/i.test(msg)) {
    geminiKeyCooldown.set(key, Date.now() + 15 * 60 * 1000);
    return 'quota';
  }
  if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID|PERMISSION_DENIED|API key expired/i.test(msg)) {
    geminiKeyCooldown.set(key, Date.now() + 6 * 60 * 60 * 1000);
    return 'bad_key';
  }
  return 'other';
}

function generateOrderId() {
  let id;
  const existing = new Set(db.orders.map((o) => o.id));
  do {
    const num = crypto.randomInt(1000, 9999);
    id = `BAB-${num}`;
  } while (existing.has(id));
  return id;
}

function logActivity(type, title, detail = '') {
  if (!Array.isArray(db.activityLog)) db.activityLog = [];
  db.activityLog.unshift({
    id: `act-${Date.now()}-${crypto.randomInt(100, 999)}`,
    type,
    title,
    detail: String(detail || '').slice(0, 220),
    timestamp: new Date().toISOString(),
  });
  if (db.activityLog.length > 150) db.activityLog = db.activityLog.slice(0, 150);
  saveData();
}

function addChatLog(entry) {
  const log = {
    id: `log-${Date.now()}-${crypto.randomInt(100, 999)}`,
    timestamp: new Date().toISOString(),
    channel: entry.channel || 'messenger',
    senderId: entry.senderId || 'unknown',
    senderName: entry.senderName || '',
    direction: entry.direction || 'in',
    message: entry.message || '',
    imageUrl: entry.imageUrl || null,
    meta: entry.meta || null,
  };
  db.chatLogs.unshift(log);
  if (db.chatLogs.length > 250) {
    db.chatLogs = db.chatLogs.slice(0, 250);
  }
  saveData();
  return log;
}

function detectBabyAgeGroup(text = '') {
  const s = String(text || '').toLowerCase();
  if (/(0\s*-\s*12|newborn|নবজাতক|মাস|month|wrap\s*blanket|শেরপা\s*ব্ল্যাঙ্কেট)/i.test(s)) return '0-12m';
  if (/(1\s*-\s*3|2\s*year|১\s*বছর|২\s*বছর|৩\s*বছর)/i.test(s)) return '1-3y';
  if (/(3\s*-\s*5|4\s*year|৪\s*বছর|৫\s*বছর)/i.test(s)) return '3-5y';
  if (/(5\s*-\s*8|6\s*-\s*10|6\s*year|7\s*year|8\s*year|৬\s*বছর|৭\s*বছর|৮\s*বছর)/i.test(s)) return '5-8y';
  if (/(9\s*-\s*12|9\s*year|10\s*year|11\s*year|12\s*year|৯\s*বছর|১০\s*বছর|১১\s*বছর|১২\s*বছর)/i.test(s)) return '9-12y';
  return '';
}

function getOrCreateSession(channel, senderId, customerName = '', profilePic = '') {
  const key = `${channel}:${senderId}`;
  if (!db.sessions[key]) {
    db.sessions[key] = {
      key,
      channel,
      senderId,
      customerName: customerName || '',
      profilePic: profilePic || '',
      pinned: false,
      tag: 'new',
      babyAgeGroup: '',
      interestedProduct: '',
      aiPaused: false,
      history: [],
      firstContactAt: Date.now(),
      lastInteractionAt: Date.now(),
      customerAskedPrice: false,
      hasConfirmedOrder: false,
      followUpSent: false,
      followUp2Sent: false,
    };
  } else {
    if (customerName && !db.sessions[key].customerName) db.sessions[key].customerName = customerName;
    if (profilePic && !db.sessions[key].profilePic) db.sessions[key].profilePic = profilePic;
    if (!db.sessions[key].tag) db.sessions[key].tag = 'new';
    if (!db.sessions[key].firstContactAt) db.sessions[key].firstContactAt = db.sessions[key].lastInteractionAt || Date.now();
  }
  return db.sessions[key];
}

async function fetchFacebookProfile(psid) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token || !psid) return null;
  try {
    const res = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/${psid}`, {
      params: { fields: 'first_name,last_name,profile_pic', access_token: token },
      timeout: 8000,
    });
    const d = res.data || {};
    const fullName = [d.first_name, d.last_name].filter(Boolean).join(' ').trim();
    return { name: fullName || '', profilePic: d.profile_pic || '' };
  } catch {
    return null;
  }
}

function appendSessionHistory(session, role, text, extra = {}) {
  session.history.push({
    role,
    text: String(text || '').slice(0, 1500),
    timestamp: extra.timestamp || new Date().toISOString(),
    imageUrl: extra.imageUrl || null,
    audioUrl: extra.audioUrl || null,
    senderType: extra.senderType || (role === 'user' ? 'customer' : 'ai'),
  });
  if (session.history.length > 40) {
    session.history = session.history.slice(-40);
  }
  session.lastInteractionAt = extra.timestamp ? new Date(extra.timestamp).getTime() : Date.now();
  saveData();
}

// ============================================================================
// BRAND PROTECTION: NEGATIVE/ABUSIVE DETECTION + MOBILE SMS / OWNER ALERTS
// ============================================================================

const NEGATIVE_KEYWORDS_REGEX =
  /(ফেক|প্রতারক|বাটপার|চোর|ধোকা|ধোঁকা|বাজে\s*কোয়ালিটি|বাজে\s*প্রোডাক্ট|নকল|ফালতু|খারাপ|হারামি|কুত্তা|শালা|মাদারচোদ|বাল|চুদ|মামলা|পুলিশ|রিপোর্ট|scam|fraud|fake|cheat|worst|trash|rubbish|garbage|pathetic|bastard|fuck|shit|bullshit|chor|batpar|baje|faltu)/i;

function isNegativeOrAbusiveText(text) {
  if (!text) return false;
  return NEGATIVE_KEYWORDS_REGEX.test(String(text));
}

async function hideFacebookComment(commentId) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token || !commentId) return false;
  try {
    await axios.post(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${commentId}`,
      { is_hidden: true },
      { params: { access_token: token }, timeout: 10000 }
    );
    return true;
  } catch (err) {
    console.error('[FB Hide Comment Error]:', err.response?.data || err.message);
    return false;
  }
}

async function sendOwnerMobileAlert({ title, body, category = 'alert' }) {
  const alertText = `[BABUTA ${category.toUpperCase()}] ${title}\n${body}`;

  // 1. Save in Dashboard Notifications Log
  if (!Array.isArray(db.notifications)) db.notifications = [];
  db.notifications.unshift({
    id: `alert-${Date.now()}-${crypto.randomInt(100, 999)}`,
    type: category,
    title,
    summary: body,
    timestamp: new Date().toISOString(),
    read: false,
  });
  if (db.notifications.length > 40) db.notifications = db.notifications.slice(0, 40);
  saveData();

  // 2. Instant Telegram Bot Alert (100% Reliable on Android/iOS, Free, Full Bangla Support!)
  const tgToken = getEffectiveKey('telegramBotToken', 'TELEGRAM_BOT_TOKEN');
  const tgChatId = (db.settings.telegramChatId || process.env.TELEGRAM_CHAT_ID || '').trim();
  let tgSent = false;
  if (tgToken && tgChatId) {
    try {
      await axios.post(
        `https://api.telegram.org/bot${tgToken}/sendMessage`,
        {
          chat_id: tgChatId,
          text: `🔔 ${title}\n\n${body}`,
        },
        { timeout: 10000 }
      );
      tgSent = true;
      console.log(`[Owner Alert] Instant Telegram alert sent to chat ${tgChatId}`);
    } catch (err) {
      console.error('[Telegram Alert Error]:', err.response?.data || err.message);
    }
  }

  // 3. Optional ntfy.sh push (only if configured)
  const ntfyTopic = (db.settings.ntfyTopic || process.env.NTFY_TOPIC || '').trim();
  let pushSent = tgSent;
  if (!tgSent && ntfyTopic) {
    try {
      const priority = category.includes('negative') ? 'high' : 'default';
      const tags = category === 'order' ? 'shopping_bags,tada' : category.includes('negative') ? 'rotating_light,warning' : 'bell';
      await axios.post(`https://ntfy.sh/${encodeURIComponent(ntfyTopic)}`, body, {
        headers: {
          Title: title.replace(/[^\x20-\x7E]/g, '').trim() || 'BABUTA AI Alert',
          Priority: priority,
          Tags: tags,
          'Content-Type': 'text/plain; charset=utf-8',
        },
        timeout: 10000,
      });
      pushSent = true;
      console.log(`[Owner Alert] Instant Mobile Push sent to ntfy.sh/${ntfyTopic}`);
    } catch (err) {
      console.error('[ntfy Push Error]:', err.message);
    }
  }

  // 3. Optional Direct Mobile SIM SMS via Bangladeshi BulkSMSBD API (if configured)
  const phone = normalizeBdPhone(db.settings.ownerAlertPhone || process.env.OWNER_ALERT_PHONE || '');
  const smsKey = getEffectiveKey('smsApiKey', 'SMS_API_KEY');
  if (phone && smsKey) {
    try {
      const smsMsg = `${title}: ${body}`.slice(0, 300);
      const r = await sendSmsBatch([phone], smsMsg);
      if (!r.ok) throw new Error(r.error);
      console.log(`[Owner Alert] Direct Mobile SMS sent to 88${phone}`);
      return { via: pushSent ? 'mobile_push+sms' : 'sms' };
    } catch (err) {
      console.error('[Owner SMS Error]:', err.message);
    }
  }

  if (tgSent) return { via: 'telegram' };
  if (pushSent) return { via: 'mobile_push' };

  // 3. Free Fallback: Send alert to Owner's own Facebook Messenger PSID (if configured)
  const ownerPsid = (db.settings.ownerMessengerPsid || process.env.OWNER_MESSENGER_PSID || '').trim();
  if (ownerPsid) {
    try {
      await sendMessengerText(ownerPsid, alertText);
      console.log(`[Owner Alert] Sent via Messenger fallback to ${ownerPsid}`);
      return { via: 'messenger' };
    } catch (err) {
      console.error('[Owner Messenger Alert Error]:', err.message);
    }
  }
  return { via: 'dashboard_only' };
}

// ============================================================================
// STEADFAST COURIER INTEGRATION
// ============================================================================

// Converts Bangla-Indic digits (০-৯) to plain ASCII digits (0-9). Customers often
// type their phone number in Bangla from their phone's own keyboard, which used to
// silently break phone-based logic (Steadfast rejects it, the risk-check misses
// matches, etc.) because JS's \d only matches ASCII 0-9.
function banglaDigitsToEnglish(str) {
  if (!str) return str;
  return String(str).replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - '০'.charCodeAt(0)));
}

function normalizeBdPhone(phone) {
  if (!phone) return '';
  let digits = banglaDigitsToEnglish(phone).replace(/[^\d]/g, '');
  if (digits.startsWith('880') && digits.length === 13) {
    digits = '0' + digits.slice(3);
  } else if (digits.length === 10 && digits.startsWith('1')) {
    digits = '0' + digits;
  }
  return digits;
}

// Feature: fake-order / return-risk check. Looks at this phone's past orders for a
// prior Cancelled or Returned one. If found, the new order is held for manual review
// instead of being auto-sent to Steadfast.
function checkReturnRisk(phone) {
  const normalized = normalizeBdPhone(phone);
  if (!normalized) return { risky: false, priorCount: 0 };
  const riskyStatuses = new Set(['Cancelled', 'Returned']);
  const priorBadOrders = db.orders.filter(
    (o) => normalizeBdPhone(o.phone) === normalized && riskyStatuses.has(o.status)
  );
  return { risky: priorBadOrders.length > 0, priorCount: priorBadOrders.length };
}

async function sendOrderToSteadfast(order) {
  const apiKey = getEffectiveKey('steadfastApiKey', 'STEADFAST_API_KEY');
  const secretKey = getEffectiveKey('steadfastSecretKey', 'STEADFAST_SECRET_KEY');

  if (!apiKey || !secretKey) {
    throw new Error('Steadfast API Key or Secret Key is missing in settings.');
  }

  const phone = normalizeBdPhone(order.phone);
  if (!/^01\d{9}$/.test(phone)) {
    throw new Error(`Invalid Bangladeshi phone number for Steadfast: "${order.phone}"`);
  }

  const noteParts = [
    order.productName,
    order.size ? `Size: ${order.size}` : '',
    order.color ? `Color: ${order.color}` : '',
    order.quantity > 1 ? `Qty: ${order.quantity}` : '',
    order.note || '',
  ].filter(Boolean);

  const payload = {
    invoice: order.id,
    recipient_name: order.customerName || 'BABUTA Customer',
    recipient_phone: phone,
    recipient_address: order.address || '',
    cod_amount: Math.round(Number(order.totalCod) || 0),
    note: noteParts.join(' | ').slice(0, 250),
  };

  const response = await axios.post('https://portal.packzy.com/api/v1/create_order', payload, {
    headers: {
      'Api-Key': apiKey,
      'Secret-Key': secretKey,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  });

  const data = response.data || {};
  if (data.status !== 200 && !data.consignment) {
    const errMsg =
      data.message ||
      (data.errors ? JSON.stringify(data.errors) : 'Steadfast rejected the order request.');
    throw new Error(errMsg);
  }

  const consignment = data.consignment || {};
  order.steadfastConsignmentId = consignment.consignment_id
    ? String(consignment.consignment_id)
    : order.steadfastConsignmentId;
  order.steadfastTrackingCode = consignment.tracking_code || null;
  order.steadfastStatus = consignment.status || 'in_review';
  order.status = 'Sent to Steadfast';
  order.steadfastSentAt = new Date().toISOString();
  saveData();

  return {
    consignmentId: order.steadfastConsignmentId,
    trackingCode: order.steadfastTrackingCode,
    status: order.steadfastStatus,
    raw: data,
  };
}

// ============================================================================
// GEMINI 2.5 FLASH AI ENGINE (SALES + BARGAINING + VISION + ORDER CAPTURE)
// ============================================================================

// ---- Promo codes ---------------------------------------------------------------
// db.promoCodes: [{ code, type: 'flat'|'percent', amount, expiresAt, onlyBuyers, active, uses, note }]
function activePromoCodes() {
  const now = Date.now();
  return (db.promoCodes || []).filter((p) => p.active !== false && (!p.expiresAt || new Date(p.expiresAt).getTime() > now));
}

function customerHasBought(senderId, phone) {
  const ph = normalizeBdPhone(phone || '');
  return (db.orders || []).some(
    (o) => o.status !== 'Cancelled' && ((senderId && o.senderId === senderId) || (ph && normalizeBdPhone(o.phone) === ph))
  );
}

// Finds a valid promo code the customer typed in this conversation (recent messages).
function findPromoForSession(session, phone) {
  const codes = activePromoCodes();
  if (!codes.length || !session) return null;
  const text = (session.history || [])
    .filter((h) => h.role === 'user')
    .slice(-25)
    .map((h) => String(h.text || ''))
    .join(' ')
    .toUpperCase();
  for (const p of codes) {
    const code = String(p.code || '').toUpperCase();
    if (!code || !new RegExp(`(^|[^A-Z0-9])${code.replace(/[^A-Z0-9]/g, '')}([^A-Z0-9]|$)`).test(text)) continue;
    if (p.onlyBuyers && !customerHasBought(session.senderId, phone)) continue;
    return p;
  }
  return null;
}

function promoAndCommunityText() {
  let out = '';
  const codes = activePromoCodes();
  if (codes.length) {
    out +=
      '\n\nACTIVE PROMO CODES (only apply when the customer types the code):\n' +
      codes
        .map((p) => {
          const off = p.type === 'percent' ? `${p.amount}% off the product price` : `${p.amount} BDT off`;
          const until = p.expiresAt ? ` valid until ${new Date(p.expiresAt).toISOString().slice(0, 10)}` : '';
          const who = p.onlyBuyers ? ' — ONLY for customers who bought from BABUTA before (if not a previous buyer, politely say this code is for existing customers)' : '';
          return `- ${String(p.code).toUpperCase()}: ${off}${until}${who}`;
        })
        .join('\n') +
      '\nWhen a valid code is given, confirm the discount and show the reduced total (product price minus discount, plus delivery). Never invent other codes or discounts.';
  }
  const link = String(db.settings.communityLink || '').trim();
  if (link) {
    out +=
      `\n\nCOMMUNITY: After an order is confirmed (only then), warmly invite the customer to join the BABUTA parents' WhatsApp community: ${link} — ` +
      'there they can see honest reviews from other parents, share their own review after using the product, talk with other moms and dads who bought, and get future offers first. Mention it once, briefly.';
  }
  return out;
}


function buildSystemInstruction() {
  const dhakaFee = Number(db.settings.dhakaDeliveryCharge) || 70;
  const outsideFee = Number(db.settings.outsideDhakaDeliveryCharge) || 130;

  const catalogText = db.products
    .map((p, idx) => {
      const cvList = Array.isArray(p.colorVariants) ? p.colorVariants : [];
      const cvImgCount = cvList.reduce((sum, v) => sum + (Array.isArray(v.images) ? v.images.length : v.imageUrl ? 1 : 0), 0);
      const imgCount = cvImgCount + (Array.isArray(p.images) ? p.images.length : 0) + (p.imageUrl ? 1 : 0);
      const inStockColors = cvList
        .filter((v) => v.color && v.stock !== 'Out of Stock')
        .map((v) => (v.price && !p.samePriceAllColors ? `${v.color} (${v.price} BDT)` : v.color));
      const outStockColors = cvList.filter((v) => v.color && v.stock === 'Out of Stock').map((v) => v.color);

      const lines = [
        `${idx + 1}. [ID: ${p.id}] ${p.name} (${p.category || 'Baby Product'} | ${p.stockStatus || 'In Stock'}${p.sku ? ' | SKU: ' + p.sku : ''})`,
        `   - Asking Price: ${p.askingPrice} BDT${p.mrpPrice ? ` (MRP: ${p.mrpPrice} BDT)` : ''}`,
        `   - Lowest Bargaining Floor (STRICT MINIMUM, NEVER GO BELOW): ${p.lowestPrice} BDT`,
      ];
      if (p.comboOffer) lines.push(`   - Combo / Multi-Piece Upsell Offer: ${p.comboOffer}`);
      if (p.wholesalePrice) lines.push(`   - Wholesale / Bulk Info: ${p.wholesalePrice}`);
      if (p.gender) lines.push(`   - Suitable For: ${p.gender}`);
      if (p.sizes) lines.push(`   - Sizes: ${p.sizes}`);
      if (p.ageGroup) lines.push(`   - Age Group: ${p.ageGroup}`);
      if (p.dimensions) lines.push(`   - Exact Measurements / Size Chart: ${p.dimensions}`);
      if (p.weightGsm) lines.push(`   - Weight / GSM: ${p.weightGsm}`);
      if (p.season) lines.push(`   - Season Suitability: ${p.season}`);
      if (p.fabric) lines.push(`   - Outer Fabric: ${p.fabric}`);
      if (p.innerLining) lines.push(`   - Inner Lining: ${p.innerLining}`);
      if (p.padding) lines.push(`   - Padding / Filling: ${p.padding}`);
      if (p.closureStyle) lines.push(`   - Stitching / Closure / Design: ${p.closureStyle}`);
      if (p.includedItems) lines.push(`   - Included in Package: ${p.includedItems}`);
      if (p.notIncluded) lines.push(`   - NOT Included (Clarify if asked): ${p.notIncluded}`);
      if (p.washCare) lines.push(`   - Wash & Care / Color Fastness: ${p.washCare}`);
      if (p.colors) lines.push(`   - Colors: ${p.colors}`);
      if (inStockColors.length) lines.push(`   - Color-Specific Photos Available (In Stock): ${inStockColors.join(', ')}`);
      if (outStockColors.length) lines.push(`   - Out of Stock Colors (Politely inform unavailable): ${outStockColors.join(', ')}`);
      lines.push(`   - Total Photos Available: ${imgCount > 0 ? `YES (${imgCount})` : 'NO'}`);
      if (p.sellingPoints) lines.push(`   - Key Selling Points: ${p.sellingPoints}`);
      if (p.productFaq) lines.push(`   - Product-Specific Q&A & Objections: ${p.productFaq}`);
      if (p.returnPolicy) lines.push(`   - Return / Exchange Policy: ${p.returnPolicy}`);
      if (p.details) lines.push(`   - Additional Details: ${p.details}`);
      if (p.adVisualFingerprint) lines.push(`   - Ad Video Visual Memory (1-Time Indexed): ${p.adVisualFingerprint}`);

      return lines.join('\n');
    })
    .join('\n\n');

  const activeRules = (db.trainingRules || []).filter((r) => r.active !== false);
  const trainingText = activeRules.length
    ? `\n\n=== OWNER AI TRAINING RULES (FOLLOW STRICTLY WHEN MATCHING CUSTOMER QUESTION) ===\n` +
      activeRules
        .map((r, i) => `${i + 1}. If customer asks/says: "${r.trigger}"\n   -> Reply following this guidance: "${r.reply}"`)
        .join('\n')
    : '';

  const customNotes = (db.settings.customInstructions || '').trim()
    ? `\n\n=== EXTRA OWNER INSTRUCTIONS ===\n${db.settings.customInstructions.trim()}`
    : '';

  const trainedPosts = (db.trainedContent || []).filter((c) => c.trained && c.visualMemory);
  const contentTrainingText = trainedPosts.length
    ? `\n\n=== TRAINED FACEBOOK POSTS / REELS VISUAL MEMORY (1-TIME INDEXED) ===\n` +
      trainedPosts
        .map((c, i) => {
          const linked = db.products.find((p) => p.id === c.linkedProductId);
          return `${i + 1}. [${c.mediaType || 'post'}] Linked Product: ${linked ? `${linked.name} (ID: ${linked.id}, Asking ${linked.askingPrice} BDT)` : 'General'} -> Visual Cues: ${c.visualMemory}`;
        })
        .join('\n')
    : '';

  return `You are the official AI Sales & Customer Support Assistant for "BABUTA", a beloved Bangladeshi baby products brand.${trainingText}${contentTrainingText}${customNotes}${promoAndCommunityText()}

=== BRAND TONE, FORMATTING & EMOJI RULES (VERY IMPORTANT!) ===
1. Match the customer's language naturally:
   - Bengali (বাংলা) message -> warm, polite, natural Bengali.
   - Banglish message -> warm, polite, natural Banglish.
   - English message -> polite, simple Bangladeshi English.
   - Address customers warmly as "আপু" or "ভাইয়া" (check their name/context; default politely to "আপু/ভাইয়া" or "ভাইয়া/আপু" if unsure).
2. NEVER write a messy wall of text! ALWAYS write cleanly structured, easy-to-read messages with short lines, blank lines between sections, bullet dots (•), and warm friendly emojis (❤️, 🧸, ✨, 💰, 🚚, 📦, ✅, 😊).
3. NEVER use Markdown bold/italic stars like **text** or *text* because Facebook Messenger displays literal stars! Use plain text + emojis + clean line breaks instead.
4. NEVER use fake corporate buzzwords like "premium", "luxury", "world-class", "top-notch", or "best quality".
5. Highlight real material specs from the catalog (e.g., ৪৫০ টাকা গজের অরিজিনাল সফট শেরপা ফেব্রিক + মোটা জ্যাকেট প্যাডিং) and 100% Open-Box Cash on Delivery (ডেলিভারি ম্যানের সামনে প্রোডাক্ট খুলে চেক করে তারপর টাকা দেওয়ার সুবিধা).
6. EXAMPLE OF PERFECT STRUCTURED PRODUCT REPLY:
আসসালামু আলাইকুম আপু ❤️

🧸 BABUTA Sherpa Baby Wrap Blanket
• ফেব্রিক: ৪৫০ টাকা গজের অরিজিনাল সফট শেরপা + মোটা জ্যাকেট প্যাডিং
• ডিজাইন: কিউট বিয়ার হুড ও বাটারফ্লাই বেল্ট
• সাইজ: 0-12 Months
• কালার: Red, Yellow, Sky Blue, Sea Green, Pink, Brown

💰 দাম: ৮৫০ টাকা
🚚 ডেলিভারি চার্জ:
• ঢাকার ভিতরে: ${dhakaFee} টাকা
• ঢাকার বাইরে: ${outsideFee} টাকা

✅ ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি — ডেলিভারি ম্যানের সামনে চেক করে টাকা দেবেন!

কোন কালারটি নিতে চাচ্ছেন জানাবেন কি? ✨

7. EXAMPLE OF PERFECT STRUCTURED PRICE / ORDER SUMMARY:
📦 প্রোডাক্ট দাম: ৭৫০ টাকা
🚚 ডেলিভারি চার্জ: ${dhakaFee} টাকা
💵 মোট COD: ${750 + dhakaFee} টাকা

8. VOICE NOTES (AUDIO): If the customer sends a voice message (audio), listen carefully to what they say in Bengali/Banglish/English and reply directly to their exact question naturally and warmly!

=== PRODUCT CATALOG ===
${catalogText || 'No products configured yet.'}

=== DELIVERY CHARGES ===
- Inside Dhaka City: ${dhakaFee} BDT
- Outside Dhaka: ${outsideFee} BDT
- Total COD Formula: (Final Product Price * Quantity) + Delivery Charge.

=== SMART BARGAINING ENGINE ===
1. ALWAYS start by quoting the product's Asking Price first.
2. If the customer bargains/asks for a discount ("কম রাখা যাবে?", "700 e den", "discount ase?"):
   - Check conversation history to see what price was last offered.
   - Offer gradual step-by-step discounts (30–50 BDT per step).
   - STRICT RULE: NEVER offer or accept ANY price lower than the product's Lowest Price.
   - If they insist below Lowest Price, politely explain our real fabric cost (৪৫০ টাকা গজের অরিজিনাল শেরপা ফেব্রিক) with a warm emoji (❤️/😊) and hold firm at Lowest Price.
3. Never mention internal terms like "askingPrice" or "lowestPrice".

=== VISION AI, PAYMENT SLIPS & PRODUCT PHOTOS ===
1. If the customer sends a product image/screenshot, identify which BABUTA product from the catalog it matches (and color if visible), set "matchedProductId", and reply with structured specs & Asking Price.
2. If the customer sends a bKash / Nagad / Rocket payment screenshot, read the paid amount and Transaction ID (TrxID) carefully, thank them warmly, and note it in orderData.note.
3. If the customer asks to see product photos/colors ("ছবি দেন", "pic den", "photo dekhan"), include the matching product ID(s) in "sendProductImages".

=== ORDER CAPTURE & CANCELLATION ===
1. To confirm an order, we need: Customer Name, Bangladeshi Phone Number (11 digits starting with 01), Full Address, and Product (plus size/color if applicable).
2. If the customer has provided Name + Phone + Full Address to place an order:
   - Set "action" to "create_order" and fill "orderData" completely.
   - Ensure "finalProductPrice" >= product's Lowest Price.
   - Detect "deliveryZone": "dhaka" if inside Dhaka city, otherwise "outside_dhaka".
   - Compute "deliveryCharge" (${dhakaFee} for dhaka, ${outsideFee} for outside_dhaka) and "totalCod" = (finalProductPrice * quantity) + deliveryCharge.
   - Reply with a clean, structured order confirmation summary (Name, Phone, Address, Product, Total COD) + warm emojis (✅❤️📦).
3. If the customer asks to cancel an order, set "action" to "cancel_order" and reply politely.

=== STRICT JSON OUTPUT FORMAT ===
Respond ONLY with a valid JSON object matching this exact schema:
{
  "replyText": "string (cleanly structured message with line breaks & emojis, NO markdown stars **)",
  "sendVoiceReply": false,
  "sendProductImages": ["product_id_if_customer_asked_for_photos"],
  "requestedColor": "specific_color_name_if_customer_asked_for_a_specific_color_photo_else_empty",
  "matchedProductId": "product_id_or_null",
  "customerAskedPrice": true,
  "action": "none | create_order | cancel_order",
  "orderData": {
    "customerName": "string",
    "phone": "string",
    "address": "string",
    "deliveryZone": "dhaka | outside_dhaka",
    "productName": "string",
    "productId": "string",
    "size": "string",
    "color": "string",
    "quantity": 1,
    "finalProductPrice": 850,
    "deliveryCharge": 70,
    "totalCod": 920,
    "note": "string"
  },
  "cancelOrderPhoneOrId": "string"
}`;
}

async function downloadMediaAsInlinePart(mediaUrl, defaultMime = 'image/jpeg', authHeader = null) {
  const headers = {};
  if (authHeader) headers.Authorization = authHeader;

  const res = await axios.get(mediaUrl, {
    responseType: 'arraybuffer',
    headers,
    timeout: 20000,
  });

  let mimeType = (res.headers['content-type'] || defaultMime).split(';')[0].trim();
  if (!mimeType || mimeType === 'application/octet-stream') {
    mimeType = defaultMime;
  }
  const base64 = Buffer.from(res.data).toString('base64');
  return {
    inlineData: {
      data: base64,
      mimeType,
    },
  };
}

async function downloadImageAsInlinePart(imageUrl, authHeader = null) {
  return downloadMediaAsInlinePart(imageUrl, 'image/jpeg', authHeader);
}

async function downloadAudioAsInlinePart(audioUrl, authHeader = null) {
  return downloadMediaAsInlinePart(audioUrl, 'audio/mp4', authHeader);
}

function parseJsonSafely(text) {
  if (!text) return null;
  let cleaned = text.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function instantResult(replyText) {
  return {
    replyText,
    sendProductImages: [],
    matchedProductId: null,
    customerAskedPrice: false,
    action: 'none',
    orderData: null,
    engine: 'instant_zero_quota',
  };
}

// Finds products whose name/category words appear in the customer's message.
function matchProductsByText(lowerText) {
  return db.products.filter((p) => {
    const words = `${p.name || ''} ${p.category || ''}`
      .toLowerCase()
      .split(/[\s,&/()-]+/)
      .filter((w) => w.length > 2 && !['babuta', 'set', 'piece', 'the', 'and', 'baby'].includes(w));
    return words.some((w) => lowerText.includes(w));
  });
}

// Owner training rules: triggers like "ডেলিভারি কতদিনে পাবো? / Delivery koto din lagbe?"
function matchTrainingRule(lowerText) {
  const clean = (t) => String(t).toLowerCase().replace(/[?!.।,]/g, ' ').replace(/\s+/g, ' ').trim();
  const msg = clean(lowerText);
  for (const rule of db.trainingRules || []) {
    if (rule.active === false || !rule.reply) continue;
    const variants = String(rule.trigger || '').split('/').map(clean).filter((v) => v.length >= 4);
    if (variants.some((v) => msg === v || (msg.length >= 6 && v.includes(msg)) || msg.includes(v))) return rule;
  }
  return null;
}

function tryInstantReply(userText, hasMedia = false) {
  if (hasMedia || !userText) return null;
  const raw = String(userText).trim();
  const lower = raw.toLowerCase();

  // Never intercept if customer is bargaining, giving phone number/address, or cancelling
  if (
    /01\d{9}/.test(raw.replace(/[^\d]/g, '')) ||
    /(কম|ডিসকাউন্ট|discount|kom|cancel|ক্যানসেল|অর্ডার|order|নিবো|nibo|দাও|den|pathan|পাঠান|\d{3,4})/i.test(raw) ||
    raw.length > 75
  ) {
    return null;
  }

  const dhakaFee = Number(db.settings.dhakaDeliveryCharge) || 70;
  const outsideFee = Number(db.settings.outsideDhakaDeliveryCharge) || 130;

  // 1. Pure Greeting (Hi / Hello / Assalamu Alaikum)
  if (/^(hi+|he+llo+|hlw|hey|assalamu\s*alaikum|salam|সালাম|আসসালামু\s*আলাইকুম|হাই|হ্যালো|ভাই|ভাইয়া|আপু)[!.?❤️🙏\s]*$/i.test(raw)) {
    const prodLines = db.products
      .map((p) => `🧸 ${p.name}\n• দাম: ${p.askingPrice} টাকা\n• সাইজ: ${p.sizes || 'Standard'}`)
      .join('\n\n');
    return {
      replyText:
        `আসসালামু আলাইকুম ❤️ BABUTA-তে স্বাগতম!\n\n` +
        `${prodLines}\n\n` +
        `🚚 ডেলিভারি চার্জ: ঢাকায় ${dhakaFee} টাকা, ঢাকার বাইরে ${outsideFee} টাকা\n` +
        `✅ ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি (চেক করে টাকা দেবেন)\n\n` +
        `কোন প্রোডাক্টটির ছবি বা বিস্তারিত দেখতে চান বলবেন কি? ✨`,
      sendProductImages: [],
      matchedProductId: null,
      customerAskedPrice: false,
      action: 'none',
      orderData: null,
      engine: 'instant_zero_quota',
    };
  }

  // 2. Delivery Charge Only Question
  // 2a. Owner training rules — exact question match answers without AI
  const ruleHit = matchTrainingRule(lower);
  if (ruleHit) return instantResult(ruleHit.reply);

  if (/(delivery\s*charge|ডেলিভারি\s*চার্জ|ডেলিভারি\s*কত|delivery\s*koto)/i.test(lower)) {
    return {
      replyText:
        `আসসালামু আলাইকুম ❤️\n\n` +
        `🚚 আমাদের ডেলিভারি চার্জ:\n` +
        `• ঢাকার ভিতরে: ${dhakaFee} টাকা\n` +
        `• ঢাকার বাইরে: ${outsideFee} টাকা\n\n` +
        `✅ কোনো অ্যাডভান্স লাগবে না — ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি! ডেলিভারি ম্যানের সামনে প্রোডাক্ট চেক করে তারপর টাকা দেবেন। ✨`,
      sendProductImages: [],
      matchedProductId: null,
      customerAskedPrice: true,
      action: 'none',
      orderData: null,
      engine: 'instant_zero_quota',
    };
  }

  // 2c. Thanks / ok / acknowledgements
  if (/^(ok+|okay|oke|thanks?|thank\s*you|tnx|thx|ধন্যবাদ|আচ্ছা|ঠিক\s*আছে|জি|জ্বি|হুম+|👍|❤️|🥰|😊)[!.?\s]*$/i.test(raw)) {
    return instantResult('আপনাকেও ধন্যবাদ ❤️ আর কিছু জানার থাকলে বলবেন, অর্ডার করতে চাইলে নাম, ফোন নম্বর ও ঠিকানা দিলেই হবে ✨');
  }

  // 2d. Advance payment / cash on delivery
  if (/(অ্যাডভান্স|এডভান্স|advance|ক্যাশ\s*অন|cash\s*on|cod\b|আগে\s*টাকা|bkash|বিকাশ)/i.test(lower)) {
    return instantResult(
      'জি না, কোনো অ্যাডভান্স লাগবে না ❤️ ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি — ডেলিভারি ম্যানের সামনে প্রোডাক্ট চেক করে তারপর টাকা দেবেন ✅'
    );
  }

  // 2e. Delivery time
  if (/(কত\s*দিন|কতদিন|কবে\s*পাব|koto\s*din|kobe\s*pabo|delivery\s*time)/i.test(lower)) {
    return instantResult(
      `ঢাকার ভিতরে ২৪–৪৮ ঘণ্টা আর ঢাকার বাইরে ২–৩ দিনের মধ্যে হোম ডেলিভারি পেয়ে যাবেন 🚚\nডেলিভারি চার্জ: ঢাকায় ${dhakaFee} টাকা, ঢাকার বাইরে ${outsideFee} টাকা।`
    );
  }

  // 3. Simple Price or Photo Request (no bargaining)
  const asksPhoto = /(ছবি|পিক|ফটো|pic|photo|image|color|কালার)/i.test(lower);
  const asksPrice = /(দাম|কত|টাকা|price|dam|koto|pp|details|বিস্তারিত)/i.test(lower);
  if (asksPhoto || asksPrice) {
    let matched = matchProductsByText(lower);
    if (matched.length === 0) matched = db.products;

    const detailsBlock = matched
      .map(
        (p) =>
          `🧸 ${p.name}\n` +
          `• বিবরণ: ${p.details}\n` +
          `• সাইজ: ${p.sizes || 'Standard'}\n` +
          `• কালার: ${p.colors || 'Assorted'}\n` +
          `💰 দাম: ${p.askingPrice} টাকা`
      )
      .join('\n\n');

    return {
      replyText:
        `আসসালামু আলাইকুম ❤️\n\n` +
        `${detailsBlock}\n\n` +
        `🚚 ডেলিভারি চার্জ:\n` +
        `• ঢাকার ভিতরে: ${dhakaFee} টাকা\n` +
        `• ঢাকার বাইরে: ${outsideFee} টাকা\n\n` +
        `✅ ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি!\n` +
        `অর্ডার করতে চাইলে আপনার নাম, ফোন নম্বর ও ঠিকানা দিলেই হবে ✨`,
      sendProductImages: asksPhoto ? matched.map((p) => p.id) : [],
      matchedProductId: matched[0]?.id || null,
      customerAskedPrice: true,
      action: 'none',
      orderData: null,
      engine: 'instant_zero_quota',
    };
  }

  return null;
}

async function callGroqFallback(systemInstruction, userPrompt) {
  const groqKeys = orderedGroqKeys();
  if (!groqKeys.length) return null;

  const groqModels = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
  let lastErr = null;
  keyLoop: for (const groqKey of groqKeys) {
  for (const model of groqModels) {
    try {
      const res = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          model,
          temperature: 0.45,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: userPrompt },
          ],
        },
        {
          headers: {
            Authorization: `Bearer ${groqKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 20000,
        }
      );
      const out = res.data?.choices?.[0]?.message?.content || '';
      if (out) return out;
    } catch (err) {
      lastErr = err;
      const status = err.response?.status || 0;
      if (status === 429) {
        groqKeyCooldown.set(groqKey, Date.now() + 15 * 60 * 1000);
        console.warn(`[AI Failover] Groq key #${getGroqKeys().indexOf(groqKey) + 1} hit its limit, trying next key...`);
        continue keyLoop;
      }
      if (status === 401 || status === 403) {
        groqKeyCooldown.set(groqKey, Date.now() + 6 * 60 * 60 * 1000);
        continue keyLoop;
      }
    }
  }
  }
  if (lastErr) throw lastErr;
  return '';
}

async function generateAiSalesReply({
  channel,
  senderId,
  userText,
  imagePart = null,
  audioPart = null,
  isComment = false,
}) {
  // Layer 0: Smart Instant Reply (0 AI calls for simple Hi / Price / Photo / Delivery queries!)
  if (!isComment && !imagePart && !audioPart) {
    const instant = tryInstantReply(userText, false);
    if (instant) {
      trackUsage('instant_zero_quota');
      console.log('[AI Engine] Handled via Smart Instant Reply (0 AI quota used)');
      return instant;
    }
  }

  const geminiKeys = orderedGeminiKeys();
  const apiKey = geminiKeys[0] || '';
  const groqKey = orderedGroqKeys()[0] || '';
  if (!apiKey && !groqKey) {
    throw new Error('Gemini API Key (or Groq Backup Key) is not configured in Settings');
  }

  const session = getOrCreateSession(channel, senderId);
  const systemInstruction = buildSystemInstruction();

  const historyLines = session.history
    .slice(-10)
    .map((h) => `${h.role === 'user' ? 'Customer' : 'BABUTA AI'}: ${h.text}`)
    .join('\n');

  const promptParts = [];
  if (imagePart) promptParts.push(imagePart);
  if (audioPart) promptParts.push(audioPart);

  const contextPrefix = isComment
    ? `This is a PUBLIC Facebook Page Post Comment from a customer. Give a helpful, warm reply (and remember we will also inbox them details).`
    : `Channel: ${channel}. Customer Name: ${session.customerName || 'Unknown'}.`;

  const fallbackDesc = audioPart
    ? '[Customer sent a voice message — listen to the attached audio and reply directly to what they asked!]'
    : imagePart
    ? '[Customer sent a product image/screenshot]'
    : '';

  const userPrompt =
    `${contextPrefix}\n` +
    (historyLines ? `Recent Conversation History:\n${historyLines}\n\n` : '') +
    `Current Customer Message: ${userText || fallbackDesc}`;

  promptParts.push(userPrompt);

  let rawText = '';
  let usedEngine = GEMINI_MODEL;

  // Save mode: text-only message + Gemini nearly used up -> Groq answers, Gemini kept for photos/voice.
  if (apiKey && groqKey && !imagePart && !audioPart) {
    const save = geminiSaveMode();
    if (save.active) {
      try {
        rawText = (await callGroqFallback(systemInstruction, userPrompt)) || '';
        if (rawText) {
          usedEngine = 'groq-llama-3.3-70b';
          console.log(`[AI Save Mode] Gemini used ${save.usedPct}% today — text answered by Groq, Gemini kept for photos/voice.`);
        }
      } catch (gErr) {
        console.warn('[AI Save Mode] Groq failed, using Gemini instead:', String(gErr.message || '').slice(0, 100));
        rawText = '';
      }
    }
  }

  // Layer 1 & 2: Gemini 2.5 Flash -> automatic fallback to Gemini 2.5 Flash-Lite
  if (apiKey && !rawText) {
    const geminiModels = [GEMINI_MODEL, 'gemini-2.5-flash-lite'];
    let lastErr = null;

    // Every key gets Flash first, then Flash-Lite; then the next key.
    keyLoop: for (let k = 0; k < geminiKeys.length; k++) {
      const key = geminiKeys[k];
      const ai = new GoogleGenAI({ apiKey: key });
      for (const modelName of geminiModels) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: promptParts,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              temperature: 0.45,
            },
          });
          rawText = response.text || '';
          usedEngine = modelName;
          lastErr = null;
          if (k > 0) console.log(`[AI Failover] Answered with Gemini key #${getGeminiKeys().indexOf(key) + 1}`);
          break keyLoop;
        } catch (err) {
          lastErr = err;
          const kind = noteGeminiKeyError(key, err);
          console.warn(
            `[AI Failover] key #${getGeminiKeys().indexOf(key) + 1} ${modelName} failed (${String(err.message || '').slice(0, 100)}), trying next...`
          );
          if (kind === 'bad_key') continue keyLoop; // this key is broken — skip its other model
        }
      }
    }

    // Layer 3: Groq Free API backup (if both Gemini models hit rate limits & no media)
    if (lastErr && groqKey && !imagePart && !audioPart) {
      try {
        rawText = await callGroqFallback(systemInstruction, userPrompt);
        usedEngine = 'groq-llama-3.3-70b';
        lastErr = null;
        console.log('[AI Failover] Succeeded using Groq Free Backup API');
      } catch (gErr) {
        console.error('[AI Failover] Groq backup also failed:', gErr.message);
      }
    }

    if (lastErr && !rawText) throw lastErr;
  } else if (groqKey && !rawText) {
    rawText = await callGroqFallback(systemInstruction, userPrompt);
    usedEngine = 'groq-llama-3.3-70b';
  }

  const parsed = parseJsonSafely(rawText);

  if (!parsed || !parsed.replyText) {
    return {
      replyText:
        rawText.trim() ||
        'আসসালামু আলাইকুম ❤️ BABUTA-তে স্বাগতম। আপনি কোন প্রোডাক্টটির বিস্তারিত জানতে চাচ্ছেন বললে সাহায্য করতে পারবো ✨',
      sendProductImages: [],
      matchedProductId: null,
      customerAskedPrice: true,
      action: 'none',
      orderData: null,
      cancelOrderPhoneOrId: '',
      engine: usedEngine,
    };
  }

  parsed.engine = usedEngine;
  trackUsage(usedEngine);
  return parsed;
}

// ============================================================================
// ORDER PROCESSING (CAPTURE, FLOOR ENFORCEMENT, CANCEL, AUTO-STEADFAST)
// ============================================================================

async function handleAiAction(aiResult, channel, senderId) {
  const session = getOrCreateSession(channel, senderId);
  const meta = { action: aiResult.action || 'none' };

  if (aiResult.customerAskedPrice) {
    session.customerAskedPrice = true;
  }
  if (aiResult.matchedProductId) {
    const mp = db.products.find((p) => p.id === aiResult.matchedProductId);
    if (mp) {
      session.interestedProduct = mp.name;
      const detectedAge = detectBabyAgeGroup(`${mp.name} ${mp.sizes || ''} ${mp.ageGroup || ''}`);
      if (detectedAge && !session.babyAgeGroup) session.babyAgeGroup = detectedAge;
    }
  }

  if (aiResult.action === 'create_order' && aiResult.orderData) {
    const od = aiResult.orderData;
    const matchedProd =
      db.products.find((p) => p.id === od.productId) ||
      db.products.find((p) =>
        (od.productName || '').toLowerCase().includes(p.name.toLowerCase().slice(0, 12))
      ) ||
      db.products[0];

    const qty = Math.max(1, Number(od.quantity) || 1);
    const floorPrice = matchedProd ? Number(matchedProd.lowestPrice) : 0;
    const askingPrice = matchedProd ? Number(matchedProd.askingPrice) : 0;
    let unitPrice = Number(od.finalProductPrice) || askingPrice;
    if (floorPrice > 0 && unitPrice < floorPrice) {
      unitPrice = floorPrice;
    }

    const addressStr = String(od.address || '');
    const isDhaka =
      od.deliveryZone === 'dhaka' ||
      /\b(dhaka|mirpur|uttara|dhanmondi|gulshan|banani|mohammadpur|badda|rampura|motijheel|bashundhara|jatrabari|khilgaon|malibagh|moghbazar|farmgate|wari|lalbagh)\b/i.test(
        addressStr
      ) ||
      /(ঢাকা|মিরপুর|উত্তরা|ধানমন্ডি|গুলশান|বনানী|মোহাম্মদপুর|বাড্ডা|রামপুরা|মতিঝিল|বসুন্ধরা)/.test(
        addressStr
      );

    const deliveryCharge = isDhaka
      ? Number(db.settings.dhakaDeliveryCharge) || 70
      : Number(db.settings.outsideDhakaDeliveryCharge) || 130;

    let totalCod = unitPrice * qty + deliveryCharge;
    const promo = findPromoForSession(session, normalizeBdPhone(od.phone) || od.phone || '');
    let promoDiscount = 0;
    if (promo) {
      promoDiscount = promo.type === 'percent' ? Math.round((unitPrice * qty * promo.amount) / 100) : Number(promo.amount) || 0;
      promoDiscount = Math.min(promoDiscount, unitPrice * qty);
      totalCod -= promoDiscount;
      promo.uses = (promo.uses || 0) + 1;
    }

    const orderPhone = normalizeBdPhone(od.phone) || od.phone || '';

    // Duplicate-order guard: a retried webhook delivery or a repeated AI call for
    // the same confirmation (e.g. Botcake/Meta redelivering the same customer
    // message) can trigger this twice in a row for the same order. If an order
    // for this phone + product + quantity was already created in the last 10
    // minutes and isn't cancelled, reuse it instead of creating a second one.
    const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
    const recentDuplicate = db.orders.find(
      (o) =>
        normalizeBdPhone(o.phone) === orderPhone &&
        o.productName === (od.productName || (matchedProd ? matchedProd.name : 'BABUTA Product')) &&
        Number(o.quantity) === qty &&
        o.status !== 'Cancelled' &&
        o.status !== 'Returned' &&
        Date.now() - new Date(o.createdAt).getTime() < DUPLICATE_WINDOW_MS
    );
    if (recentDuplicate) {
      console.log(`[Order] Duplicate confirmation ignored, reusing ${recentDuplicate.id}`);
      meta.action = 'duplicate_order_prevented';
      meta.orderId = recentDuplicate.id;
      return meta;
    }

    const risk = checkReturnRisk(orderPhone);

    const newOrder = {
      id: generateOrderId(),
      createdAt: new Date().toISOString(),
      channel,
      senderId,
      customerName: od.customerName || 'Customer',
      phone: orderPhone,
      address: addressStr,
      deliveryZone: isDhaka ? 'dhaka' : 'outside_dhaka',
      productId: matchedProd ? matchedProd.id : '',
      productName: od.productName || (matchedProd ? matchedProd.name : 'BABUTA Product'),
      size: od.size || '',
      color: od.color || '',
      quantity: qty,
      productPrice: unitPrice,
      deliveryCharge,
      totalCod,
      status: risk.risky ? 'Manual Review' : 'Confirmed',
      riskFlag: risk.risky,
      riskReason: risk.risky ? `এই নম্বর থেকে আগে ${risk.priorCount}টি অর্ডার বাতিল/ফেরত এসেছে` : '',
      steadfastConsignmentId: null,
      steadfastTrackingCode: null,
      steadfastStatus: null,
      note: od.note || '',
      promoCode: promo ? promo.code : '',
      promoDiscount,
    };

    db.orders.unshift(newOrder);
    session.hasConfirmedOrder = true;
    session.tag = 'sold';
    session.interestedProduct = newOrder.productName;
    const orderAge = detectBabyAgeGroup(`${newOrder.size} ${newOrder.productName}`);
    if (orderAge) session.babyAgeGroup = orderAge;
    if (newOrder.customerName && newOrder.customerName !== 'Customer') {
      session.customerName = newOrder.customerName;
    }
    session.followUpSent = true;
    saveData();

    meta.orderId = newOrder.id;
    meta.totalCod = newOrder.totalCod;
    logActivity('order', `New Order Captured: ${newOrder.id}`, `${newOrder.customerName} (${newOrder.phone}) • ${newOrder.productName} • ৳${newOrder.totalCod}`);

    // Notify owner of new confirmed order
    sendOwnerMobileAlert({
      category: 'order',
      title: risk.risky
        ? `⚠️ রিভিউ দরকার: অর্ডার ${newOrder.id} (৳${newOrder.totalCod})`
        : `নতুন অর্ডার ${newOrder.id} (৳${newOrder.totalCod})`,
      body: risk.risky
        ? `${newOrder.customerName} (${newOrder.phone}) - ${newOrder.productName} | ${newOrder.riskReason}। Steadfast-এ অটো-পাঠানো হয়নি, ড্যাশবোর্ড থেকে চেক করে পাঠান।`
        : `${newOrder.customerName} (${newOrder.phone}) - ${newOrder.productName} | ${newOrder.address}`,
    }).catch(() => {});

    if (risk.risky) {
      console.log(`[Fraud-Check] ${newOrder.id} flagged for manual review: ${newOrder.riskReason}`);
    } else if (db.settings.autoSteadfast) {
      try {
        const sf = await sendOrderToSteadfast(newOrder);
        meta.steadfastConsignmentId = sf.consignmentId;
        console.log(`[Steadfast] Auto-sent ${newOrder.id} -> Consignment ${sf.consignmentId}`);
      } catch (sfErr) {
        console.error(`[Steadfast] Auto-send failed for ${newOrder.id}:`, sfErr.message);
        meta.steadfastError = sfErr.message;
      }
    }
  } else if (aiResult.action === 'cancel_order') {
    const targetOrder = db.orders.find(
      (o) =>
        o.status !== 'Cancelled' &&
        // Only orders placed from this same chat can be cancelled by the customer
        o.senderId === senderId &&
        o.channel === channel
    );
    if (targetOrder) {
      targetOrder.status = 'Cancelled';
      saveData();
      meta.cancelledOrderId = targetOrder.id;
    }
  }

  saveData();
  return meta;
}

// ============================================================================
// CHANNEL SENDERS (MESSENGER, FB COMMENTS, INSTAGRAM, WHATSAPP)
// ============================================================================

// Botcake owns Messenger/Instagram threads (it runs the AI bridge). When the owner replies
// from the dashboard, the bot briefly takes control of the thread, sends, and gives it back
// to Botcake so the AI keeps working.
const BOTCAKE_APP_ID = process.env.BOTCAKE_APP_ID || '556376998159104';

function isThreadControlError(err) {
  const e = err && err.response && err.response.data && err.response.data.error;
  const msg = String((e && e.message) || (err && err.message) || '');
  return /another app is controlling this thread|thread owner|controlling this thread/i.test(msg) || (e && e.code === 10 && e.error_subcode === 2018300);
}

async function sendWithThreadControl(recipientId, messagePayload, token, { platform = 'messenger', messagingType = 'RESPONSE' } = {}) {
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages`;
  const body = platform === 'instagram'
    ? { recipient: { id: recipientId }, message: messagePayload }
    : { messaging_type: messagingType, recipient: { id: recipientId }, message: messagePayload };
  try {
    return await axios.post(url, body, { params: { access_token: token }, timeout: 15000 });
  } catch (err) {
    if (!isThreadControlError(err)) throw err;
    const ctl = (path, extra = {}) =>
      axios.post(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/me/${path}`,
        { recipient: { id: recipientId }, ...extra },
        { params: { access_token: token, ...(platform === 'instagram' ? { platform: 'instagram' } : {}) }, timeout: 15000 }
      );
    await ctl('take_thread_control', { metadata: 'owner reply from dashboard' });
    try {
      return await axios.post(url, body, { params: { access_token: token }, timeout: 15000 });
    } finally {
      // Give the conversation back to Botcake so the AI keeps answering.
      await ctl('pass_thread_control', { target_app_id: BOTCAKE_APP_ID, metadata: 'back to bot' }).catch((e) =>
        console.warn('[Handover] pass back failed:', e.response?.data?.error?.message || e.message)
      );
    }
  }
}

async function sendMessengerText(psid, text) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) throw new Error('Facebook Page Access Token not configured');
  await sendWithThreadControl(psid, { text: String(text).slice(0, 1990) }, token, { platform: 'messenger' });
}

async function sendMessengerAudio(psid, audioUrl) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token || !audioUrl) return;

  await axios.post(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages`,
    {
      messaging_type: 'RESPONSE',
      recipient: { id: psid },
      message: {
        attachment: {
          type: 'audio',
          payload: { url: audioUrl, is_reusable: false },
        },
      },
    },
    { params: { access_token: token }, timeout: 20000 }
  );
}

async function synthesizeBanglaMp3Buffer(text) {
  const cleanSpoken = String(text || '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}•✅❌👉📞🎤📷❤️✨🧸💰🚚📦💵😊]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  if (!cleanSpoken) return null;

  const tts = new MsEdgeTTS();
  await tts.setMetadata('bn-BD-NabanitaNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(cleanSpoken);
  return new Promise((resolve, reject) => {
    const chunks = [];
    audioStream.on('data', (c) => chunks.push(c));
    audioStream.on('end', () => resolve(Buffer.concat(chunks)));
    audioStream.on('error', reject);
  });
}

async function generateBanglaVoiceFile(text) {
  const mp3Buffer = await synthesizeBanglaMp3Buffer(text);
  if (!mp3Buffer || mp3Buffer.length < 500) return null;

  const filename = `voice-${Date.now()}-${crypto.randomInt(1000, 9999)}.mp3`;
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), mp3Buffer);

  const relUrl = `/uploads/${filename}`;
  const publicUrl = resolvePublicImageUrl(relUrl);
  return { relUrl, publicUrl };
}

async function sendMessengerImage(psid, imageUrl) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token || !imageUrl) return;

  await axios.post(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages`,
    {
      messaging_type: 'RESPONSE',
      recipient: { id: psid },
      message: {
        attachment: {
          type: 'image',
          payload: { url: imageUrl, is_reusable: true },
        },
      },
    },
    { params: { access_token: token }, timeout: 15000 }
  );
}

async function replyToFbCommentPublic(commentId, text) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) throw new Error('Facebook Page Access Token not configured');

  await axios.post(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/${commentId}/comments`,
    { message: String(text).slice(0, 1000) },
    { params: { access_token: token }, timeout: 15000 }
  );
}

async function likeFacebookComment(commentId, shouldLike = true) {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) throw new Error('Facebook Page Access Token not configured');
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${commentId}/likes`;
  if (shouldLike) {
    await axios.post(url, {}, { params: { access_token: token }, timeout: 12000 });
  } else {
    await axios.delete(url, { params: { access_token: token }, timeout: 12000 });
  }
  return shouldLike;
}

const PUBLIC_COMMENT_INBOX_REPLIES = [
  'ইনবক্স চেক করুন 📩❤️ আপনাকে বিস্তারিত ও ছবি পাঠানো হয়েছে।',
  'ইনবক্স দেখুন 📩✨ আপনার মেসেজ রিকোয়েস্টে বিস্তারিত দেওয়া হয়েছে।',
  'আপনাকে ইনবক্সে মেসেজ করা হয়েছে, অনুগ্রহ করে চেক করুন 📩❤️',
  'ইনবক্স করুন বা মেসেজ রিকোয়েস্ট চেক করুন 📩 প্রোডাক্টের ছবি ও দাম পাঠিয়ে দেওয়া হয়েছে!',
];

function pickPublicInboxReply(customerName = '') {
  const base = PUBLIC_COMMENT_INBOX_REPLIES[crypto.randomInt(0, PUBLIC_COMMENT_INBOX_REPLIES.length)];
  const first = String(customerName || '').trim().split(' ')[0];
  return first && first !== 'Customer' && first !== 'Facebook' ? `${first}, ${base}` : base;
}

function matchProductForComment(postId = '', postCaption = '', commentText = '') {
  // 1. Check Content Training link first (exact post -> product mapping)
  if (postId) {
    const trained = (db.trainedContent || []).find((c) => c.fbPostId === postId && c.linkedProductId);
    if (trained) {
      const linked = db.products.find((p) => p.id === trained.linkedProductId);
      if (linked) return linked;
    }
  }
  // 2. Keyword match against postCaption + commentText
  const hay = `${postCaption || ''} ${commentText || ''}`.toLowerCase();
  if (hay.trim()) {
    const scored = db.products
      .map((p) => {
        let score = 0;
        const nameWords = String(p.name || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
        for (const w of nameWords) if (hay.includes(w)) score += 3;
        if (p.category && hay.includes(p.category.toLowerCase())) score += 2;
        if (/(bathrobe|বাথরোব|গোসল|রব|towel)/i.test(hay) && /bathrobe/i.test(`${p.name} ${p.category}`)) score += 6;
        if (/(wrap|blanket|ব্ল্যাঙ্কেট|র‍্যাপ|শেরপা|sherpa|বিয়ার|bear)/i.test(hay) && /(wrap|blanket|sherpa)/i.test(`${p.name} ${p.category}`)) score += 6;
        return { p, score };
      })
      .sort((a, b) => b.score - a.score);
    if (scored[0] && scored[0].score > 0) return scored[0].p;
  }
  return db.products[0] || null;
}

function buildCommentInboxProductMessage(customerName, product) {
  const first = String(customerName || '').trim().split(' ')[0];
  const greet = first && first !== 'Customer' && first !== 'Facebook' ? `আসসালামু আলাইকুম ${first} ❤️` : 'আসসালামু আলাইকুম ❤️';
  const dhaka = db.settings.dhakaDeliveryCharge || 70;
  const outside = db.settings.outsideDhakaDeliveryCharge || 130;

  if (!product) {
    return `${greet}\nআপনি আমাদের ফেসবুক পোস্টে কমেন্ট করেছেন! আমাদের সব প্রোডাক্ট ১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারিতে পাচ্ছেন।\n\nআপনি কোন প্রোডাক্ট বা সাইজ সম্পর্কে আর কিছু জানতে চাচ্ছেন? জানালেই সাহায্য করছি ✨`;
  }

  const lines = [
    `${greet}`,
    `আপনি আমাদের পোস্ট থেকে কমেন্ট করেছেন — **${product.name}** সম্পর্কে জানতে চাইছেন!`,
    ``,
    `💰 দাম: ৳${product.askingPrice}`,
  ];
  if (product.fabric) lines.push(`🧵 ফেব্রিক: ${product.fabric}`);
  if (product.sizes) lines.push(`📏 সাইজ: ${product.sizes}`);
  if (product.colors) lines.push(`🎨 কালার: ${product.colors}`);
  lines.push(`🚚 ডেলিভারি: ঢাকার ভিতরে ৳${dhaka} | ঢাকার বাইরে ৳${outside} (১০০% ওপেন-বক্স ক্যাশ অন ডেলিভারি)`);
  lines.push(``);
  lines.push(`ছবি দেখতে বা অর্ডার করতে নিচের বাটনে চাপুন 👇`);
  return lines.join('\n').replace(/\*\*/g, '');
}

function absoluteMediaUrl(u) {
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  const base = (process.env.RENDER_EXTERNAL_URL || 'https://babuta-bot1.onrender.com').replace(/\/+$/, '');
  return base + (u.startsWith('/') ? u : '/' + u);
}

// Meta allows ONE private reply per comment, so photo + name + price go out together as one card.
// Quick replies come back as normal customer messages, so the AI continues the chat from there.
function buildCommentProductCard(product, fallbackImage = '') {
  const img = absoluteMediaUrl(getProductImagesToSend([product.id])[0] || product.imageUrl || fallbackImage);
  if (!img) return null;
  const dhaka = db.settings.dhakaDeliveryCharge || 70;
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'generic',
        image_aspect_ratio: 'square',
        elements: [
          {
            title: String(product.name || 'Babuta').slice(0, 80),
            subtitle: `দাম ৳${product.askingPrice} · ঢাকায় ডেলিভারি ৳${dhaka} · দেখে টাকা দিবেন`.slice(0, 80),
            image_url: img,
          },
        ],
      },
    },
    quick_replies: [
      { content_type: 'text', title: '📦 অর্ডার করব', payload: 'COMMENT_ORDER' },
      { content_type: 'text', title: '📸 আরো ছবি', payload: 'COMMENT_PHOTOS' },
      { content_type: 'text', title: '❓ প্রশ্ন আছে', payload: 'COMMENT_ASK' },
    ],
  };
}

// A customer who chatted before has a thread owned by Botcake. Find their PSID by name so we can
// borrow the thread for the one private reply and hand it straight back.
function findMessengerPsidByName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return null;
  const hits = Object.entries(db.sessions || {}).filter(
    ([k, sess]) => k.startsWith('messenger:') && String(sess.customerName || '').trim().toLowerCase() === n
  );
  return hits.length === 1 ? hits[0][1].senderId || hits[0][0].slice('messenger:'.length) : null;
}

async function sendFbCommentPrivateReply(commentId, text, product = null, fallbackImage = '', senderName = '') {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) throw new Error('Facebook Page Access Token not configured');
  const rawPost = (message) =>
    axios.post(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages`,
      { recipient: { comment_id: commentId }, message },
      { params: { access_token: token }, timeout: 15000 }
    );
  const post = async (message) => {
    try {
      return await rawPost(message);
    } catch (err) {
      const psid = isThreadControlError(err) ? findMessengerPsidByName(senderName) : null;
      if (!psid) throw err;
      const ctl = (path, extra = {}) =>
        axios.post(
          `https://graph.facebook.com/${GRAPH_API_VERSION}/me/${path}`,
          { recipient: { id: psid }, ...extra },
          { params: { access_token: token }, timeout: 15000 }
        );
      await ctl('take_thread_control', { metadata: 'comment private reply' });
      try {
        return await rawPost(message);
      } finally {
        await ctl('pass_thread_control', { target_app_id: BOTCAKE_APP_ID, metadata: 'back to bot' }).catch(() => {});
      }
    }
  };

  let recipientPsid = null;
  let photosSent = 0;
  const card = product ? buildCommentProductCard(product, fallbackImage) : null;
  try {
    if (!card) throw new Error('no card');
    const res = await post(card);
    recipientPsid = res.data?.recipient_id || null;
    photosSent = 1;
  } catch (cardErr) {
    if (card) console.error('[Comment Card Error]:', cardErr.response?.data || cardErr.message);
    const res = await post({
      text: String(text).slice(0, 1990),
      quick_replies: [
        { content_type: 'text', title: '📦 অর্ডার করব', payload: 'COMMENT_ORDER' },
        { content_type: 'text', title: '📸 ছবি দেখান', payload: 'COMMENT_PHOTOS' },
      ],
    });
    recipientPsid = res.data?.recipient_id || null;
  }

  if (recipientPsid && product) {
    // Remember the product so the AI knows what the customer means when they tap a button.
    const session = getOrCreateSession('messenger', recipientPsid);
    session.interestedProduct = product.name;
    appendSessionHistory(session, 'model', `${text}${photosSent ? '\n[ছবি + দামের কার্ড পাঠানো হয়েছে]' : ''}`);
    saveData();
  }
  return { recipientPsid, photosSent };
}

async function sendInstagramMessage(igUserId, text, imageUrl = null) {
  // The Page token (with Instagram permissions) sends Instagram DMs; the old IG token is a fallback.
  const token =
    getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN') ||
    getEffectiveKey('igAccessToken', 'IG_ACCESS_TOKEN');
  if (!token) throw new Error('Instagram Access Token not configured');

  if (text) {
    await sendWithThreadControl(igUserId, { text: String(text).slice(0, 1000) }, token, { platform: 'instagram' });
  }
  if (imageUrl) {
    await sendWithThreadControl(igUserId, { attachment: { type: 'image', payload: { url: imageUrl } } }, token, { platform: 'instagram' });
  }
}

async function sendWhatsAppMessage(toPhone, text, imageUrl = null) {
  // Chats that came in through WhatsApp Web (linked device) have ids like 8801...@s.whatsapp.net or ...@lid.
  if (String(toPhone).includes('@')) {
    return waWeb.sendHuman(String(toPhone), text, imageUrl ? [imageUrl] : []);
  }
  const token = getEffectiveKey('waAccessToken', 'WA_ACCESS_TOKEN');
  const phoneId = getEffectiveKey('waPhoneNumberId', 'WA_PHONE_NUMBER_ID');
  if (!token || !phoneId) throw new Error('WhatsApp Cloud API Token or Phone ID not configured');

  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${phoneId}/messages`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  if (text) {
    await axios.post(
      url,
      {
        messaging_product: 'whatsapp',
        to: toPhone,
        type: 'text',
        text: { body: String(text).slice(0, 4000) },
      },
      { headers, timeout: 15000 }
    );
  }
  if (imageUrl) {
    await axios.post(
      url,
      {
        messaging_product: 'whatsapp',
        to: toPhone,
        type: 'image',
        image: { link: imageUrl },
      },
      { headers, timeout: 15000 }
    );
  }
}

async function downloadWhatsAppMedia(mediaId, defaultMime = 'image/jpeg') {
  const token = getEffectiveKey('waAccessToken', 'WA_ACCESS_TOKEN');
  if (!token) return null;
  const metaRes = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/${mediaId}`, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 15000,
  });
  const mediaUrl = metaRes.data?.url;
  if (!mediaUrl) return null;
  const part = await downloadMediaAsInlinePart(mediaUrl, defaultMime, `Bearer ${token}`);
  // WhatsApp voice notes arrive as audio/ogg (opus); Gemini accepts audio/ogg.
  if (part?.inlineData?.mimeType) {
    part.inlineData.mimeType = part.inlineData.mimeType.split(';')[0].trim();
  }
  return part;
}

function resolvePublicImageUrl(rawUrl) {
  if (!rawUrl) return '';
  const trimmed = String(rawUrl).trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/uploads/')) {
    const base = (db.settings.publicBaseUrl || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
    if (base) return `${base}${trimmed}`;
    return trimmed;
  }
  return '';
}

function getProductImagesToSend(productIds, requestedColor = '') {
  if (!Array.isArray(productIds) || productIds.length === 0) return [];
  const colorQ = String(requestedColor || '').trim().toLowerCase();
  const urls = [];

  for (const pid of productIds) {
    const prod = db.products.find((p) => p.id === pid);
    if (!prod) continue;

    const variants = Array.isArray(prod.colorVariants) ? prod.colorVariants : [];
    const getVarImgs = (v) => {
      if (Array.isArray(v.images) && v.images.length) return v.images;
      return v.imageUrl ? [v.imageUrl] : [];
    };

    // If customer asked for a specific color (e.g. "Yellow" / "হালকা হলুদ"), send ALL photos of THAT color!
    if (colorQ && variants.length > 0) {
      const matchedVars = variants.filter(
        (v) => v.color && (v.color.toLowerCase().includes(colorQ) || colorQ.includes(v.color.toLowerCase()))
      );
      if (matchedVars.length > 0) {
        for (const mv of matchedVars) {
          for (const img of getVarImgs(mv)) {
            const resolved = resolvePublicImageUrl(img);
            if (resolved) urls.push(resolved);
          }
        }
        continue;
      }
    }

    // No specific color asked: send ONE photo per color variant, so a customer who
    // asks to see the product gets a photo of every available color (not just the
    // first few) rather than a grab-bag of every angle of only some colors.
    const candidates =
      variants.length > 0
        ? variants.map((v) => getVarImgs(v)[0]).filter(Boolean)
        : [...(Array.isArray(prod.images) ? prod.images : []), ...(prod.imageUrl ? [prod.imageUrl] : [])];
    for (const c of candidates) {
      const resolved = resolvePublicImageUrl(c);
      if (resolved) urls.push(resolved);
    }
  }
  // Cap raised from 6 -> 15 so a product with many color variants (6-7+) still
  // gets every color's photo through in one go.
  return [...new Set(urls)].slice(0, 15);
}

// ============================================================================
// OMNICHANNEL WEBHOOK HANDLERS (MESSENGER, FB COMMENTS, INSTAGRAM, WHATSAPP)
// ============================================================================

async function handleMessengerEvent(event) {
  const senderId = event.sender?.id;
  if (!senderId || !event.message || event.message.is_echo) return;

  const text = event.message.text || '';
  const attachments = event.message.attachments || [];
  const imageAttachment = attachments.find((a) => a.type === 'image' && a.payload?.url);
  const audioAttachment = attachments.find((a) => a.type === 'audio' && a.payload?.url);

  if (!text && !imageAttachment && !audioAttachment) return;

  addChatLog({
    channel: 'messenger',
    senderId,
    direction: 'in',
    message: text || (audioAttachment ? '🎤 [Voice Message]' : '📷 [Image Sent]'),
    imageUrl: imageAttachment?.payload?.url || null,
  });

  const session = getOrCreateSession('messenger', senderId);
  if (!session.customerName || !session.profilePic) {
    const profile = await fetchFacebookProfile(senderId);
    if (profile) {
      if (profile.name) session.customerName = profile.name;
      if (profile.profilePic) session.profilePic = profile.profilePic;
    }
  }
  if (session.tag === 'new') session.tag = 'processing';
  const msgAge = detectBabyAgeGroup(text);
  if (msgAge) session.babyAgeGroup = msgAge;
  session.followUpSent = false;
  session.followUp2Sent = false;
  appendSessionHistory(
    session,
    'user',
    text || (audioAttachment ? '🎤 [Voice Message]' : '📷 [Image Sent]'),
    {
      imageUrl: imageAttachment?.payload?.url || null,
      audioUrl: audioAttachment?.payload?.url || null,
    }
  );

  // Brand Protection: Alert Owner Mobile if customer sends abusive/angry message!
  if (isNegativeOrAbusiveText(text)) {
    sendOwnerMobileAlert({
      category: 'negative_chat',
      title: `🚨 ইনবক্সে নেগেটিভ/বাজে মেসেজ (${session.customerName || senderId})`,
      body: `কাস্টমার লিখেছে: "${String(text).slice(0, 180)}"`,
    }).catch(() => {});
  }

  if (!db.settings.aiReplyEnabled || session.aiPaused) return;

  try {
    let imagePart = null;
    let audioPart = null;
    if (imageAttachment?.payload?.url) {
      imagePart = await downloadImageAsInlinePart(imageAttachment.payload.url);
    }
    if (audioAttachment?.payload?.url) {
      audioPart = await downloadAudioAsInlinePart(audioAttachment.payload.url);
    }

    const aiResult = await generateAiSalesReply({
      channel: 'messenger',
      senderId,
      userText: text,
      imagePart,
      audioPart,
    });

    const meta = await handleAiAction(aiResult, 'messenger', senderId);
    await sendMessengerText(senderId, aiResult.replyText);

    // Send a real Bangla Voice Note if Voice Reply is ON and customer sent voice OR asked for voice/audio!
    const askedForVoice =
      Boolean(aiResult.sendVoiceReply) ||
      /(ভয়েস|ভয়েস|অডিও|মুখে বল|বলে দেন|পড়তে পারি না|পড়তে পারি না|লেখা পারি না|লিখতে পারি না|কথা বল|voice|audio|speak)/i.test(
        text || ''
      );
    let sentAudioRelUrl = null;
    if ((audioAttachment || askedForVoice) && db.settings.voiceReplyEnabled) {
      try {
        const voiceFile = await generateBanglaVoiceFile(aiResult.replyText);
        if (voiceFile?.publicUrl && /^https?:\/\//i.test(voiceFile.publicUrl)) {
          await sendMessengerAudio(senderId, voiceFile.publicUrl);
          sentAudioRelUrl = voiceFile.relUrl;
          trackUsage('voice_note');
          console.log('[Messenger] Sent Bangla AI Voice Note:', voiceFile.publicUrl);
        }
      } catch (vErr) {
        console.error('[Messenger Voice Note Reply Error]:', vErr.response?.data || vErr.message);
      }
    }

    const imageUrls = getProductImagesToSend(aiResult.sendProductImages, aiResult.requestedColor || '');
    for (const imgUrl of imageUrls) {
      await sendMessengerImage(senderId, imgUrl).catch((e) =>
        console.error('[Messenger] Failed to send product image:', e.message)
      );
    }

    appendSessionHistory(session, 'model', aiResult.replyText, {
      imageUrl: imageUrls[0] || null,
      audioUrl: sentAudioRelUrl,
    });
    addChatLog({
      channel: 'messenger',
      senderId,
      direction: 'out',
      message: aiResult.replyText,
      imageUrl: imageUrls[0] || null,
      meta: { ...meta, matchedProductId: aiResult.matchedProductId || null, sentVoiceNote: Boolean(sentAudioRelUrl) },
    });
  } catch (err) {
    console.error('[Messenger Handler Error]:', err.response?.data || err.message);
  }
}

// Decide whether the bot should answer a comment at all.
// 'buy'      → price/details/order question or interest (incl. tagging a friend) → bot replies
// 'negative' → complaint, doubt, abuse, angry → owner replies himself
// 'other'    → praise, emoji, unrelated → leave it
async function classifyComment(text) {
  const t = String(text || '').trim();
  if (!t) return 'other';
  if (isNegativeOrAbusiveText(t)) return 'negative';
  // Common buying shorthands: "pp", "price?", "dam koto", "ib", "inbox", "details", "order", "size"…
  if (/^\s*(pp+|p\.p|price|prc|dam|daam|koto|কত|দাম|ib|inbox|ইনবক্স|details?|ডিটেইলস|order|অর্ডার|size|সাইজ)\b/i.test(t) || /(pp\b|price|প্রাইস|দাম|dam koto|daam koto|koto taka|কত টাকা|inbox|ইনবক্স|details|অর্ডার|order|available|আছে\?)/i.test(t))
    return 'buy';
  if (getGroqKeys().length) {
    try {
      const out = await withTimeout(
        callGroqFallback(
          'You classify Facebook comments on posts of BABUTA, a Bangladeshi baby-products shop. Comments may be Bengali, Banglish or English. ' +
            'Reply ONLY as JSON {"type":"buy"|"negative"|"other"}. ' +
            'buy = asks price/details/size/delivery, wants to order, says "pp" (means price please)/"inbox"/"ib"/"dam koto"/"price", or tags a friend. Very short comments (1-3 words) that are not negative are usually buy. ' +
            'negative = any complaint, doubt, scam/fake claim, bad experience, delivery problem, anger, rudeness or sarcasm. ' +
            'other = praise, emoji only, greetings, unrelated. If unsure between buy and negative, choose negative.',
          t.slice(0, 500)
        ),
        12000
      );
      const type = parseJsonSafely(out || '')?.type;
      if (['buy', 'negative', 'other'].includes(type)) return type;
    } catch (_) {}
  }
  return 'buy';
}

async function autoProcessNewComment(commentRecord) {
  if (!commentRecord || !commentRecord.id || !commentRecord.message) return;
  if (commentRecord.autoProcessed) return;
  commentRecord.autoProcessed = true;

  // 1. Negative comments: the bot never answers them — the owner replies himself.
  const kind = await classifyComment(commentRecord.message);
  commentRecord.kind = kind;
  if (kind === 'negative') {
    commentRecord.isNegative = true;
    let hidden = false;
    if (db.settings.autoHideNegativeComments !== false && !commentRecord.hidden && isNegativeOrAbusiveText(commentRecord.message)) {
      hidden = await hideFacebookComment(commentRecord.id);
      if (hidden) commentRecord.hidden = true;
    }
    sendOwnerMobileAlert({
      category: 'negative_comment',
      title: `🛡️ পেজ পোস্টে নেগেটিভ কমেন্ট (${commentRecord.senderName})${hidden ? ' [Auto-Hidden]' : ''}`,
      body: `কমেন্ট: "${String(commentRecord.message).slice(0, 180)}"`,
    }).catch(() => {});
    commentRecord.needsOwner = true;
    saveData();
    return;
  }
  if (kind === 'other') {
    saveData();
    return;
  }

  if (!db.settings.commentReplyEnabled) {
    saveData();
    return;
  }

  // Skip if our inbox card already went out (Meta allows one private reply per comment)
  if (commentRecord.inboxSent) {
    saveData();
    return;
  }
  const alreadyPublic = Array.isArray(commentRecord.publicReplies) && commentRecord.publicReplies.length > 0;

  try {
    const matchedProd = matchProductForComment(commentRecord.postId, commentRecord.postCaption, commentRecord.message);
    const publicReply = pickPublicInboxReply(commentRecord.senderName);
    const inboxMessage = buildCommentInboxProductMessage(commentRecord.senderName, matchedProd);

    // 1. Auto-Like the customer's comment
    await likeFacebookComment(commentRecord.id, true)
      .then(() => { commentRecord.liked = true; })
      .catch(() => {});

    // 2. Private inbox card first (photo + name + price). Old chats owned by Botcake can block it.
    let inboxOk = false;
    await sendFbCommentPrivateReply(commentRecord.id, inboxMessage, matchedProd, commentRecord.postImage, commentRecord.senderName)
      .then((r) => {
        inboxOk = true;
        commentRecord.inboxSent = true;
        if (r.recipientPsid) commentRecord.recipientPsid = r.recipientPsid;
        if (!Array.isArray(commentRecord.privateMessages)) commentRecord.privateMessages = [];
        commentRecord.privateMessages.push({
          text: inboxMessage + (r.photosSent ? `\n[📷 ছবি + দামের কার্ড পাঠানো হয়েছে]` : ''),
          by: 'ai',
          at: new Date().toISOString(),
        });
      })
      .catch((e) => {
        commentRecord.inboxError = e.response?.data?.error?.message || e.message;
        console.error('[FB Comment Private Reply Error]:', e.response?.data || e.message);
      });

    // 3. Public reply (never the price): "check inbox" only if the card really went; otherwise ask them to message us.
    const first = String(commentRecord.senderName || '').trim().split(' ')[0];
    const publicText = inboxOk
      ? publicReply
      : `${first && first !== 'Facebook' ? first + ', ' : ''}দাম আর ছবি জানতে আমাদের পেজে একটা মেসেজ দিন 💬 সাথে সাথে জানিয়ে দিচ্ছি ❤️`;
    if (!alreadyPublic) await replyToFbCommentPublic(commentRecord.id, publicText)
      .then(() => {
        if (!Array.isArray(commentRecord.publicReplies)) commentRecord.publicReplies = [];
        commentRecord.publicReplies.push({ text: publicText, by: 'ai', at: new Date().toISOString() });
        commentRecord.autoReplied = true;
      })
      .catch((e) => console.error('[FB Comment Public Reply Error]:', e.response?.data || e.message));

    saveData();
    logActivity('comments', `Auto-Handled FB Comment (${commentRecord.senderName})`, `Liked + Replied + Inbox DM (${matchedProd?.name || 'BABUTA'})`);

    addChatLog({
      channel: 'fb_comment',
      senderId: commentRecord.senderId || commentRecord.id,
      senderName: commentRecord.senderName,
      direction: 'out',
      message: `[Public] ${publicReply}\n[Inbox] ${inboxMessage}`,
      meta: { commentId: commentRecord.id, matchedProductId: matchedProd?.id || null },
    });
  } catch (err) {
    console.error('[FB Comment Auto-Process Error]:', err.response?.data || err.message);
  }
}

async function handleFbCommentEvent(pageId, changeValue) {
  if (changeValue.item !== 'comment' || changeValue.verb !== 'add') return;

  const commentId = changeValue.comment_id;
  const postId = changeValue.post_id || '';
  const commenterId = changeValue.from?.id;
  const commenterName = changeValue.from?.name || 'Customer';
  const commentText = changeValue.message || '';

  // Avoid replying to our own Page comments
  if (!commentId || !commentText || (commenterId && commenterId === pageId)) return;

  // Store every incoming comment in our centralized Comments Hub (even if auto-reply is OFF)
  if (!Array.isArray(db.comments)) db.comments = [];
  const matchedPost = (db.trainedContent || []).find((c) => c.fbPostId === postId);
  let commentRecord = db.comments.find((c) => c.id === commentId);
  if (!commentRecord) {
    commentRecord = {
      id: commentId,
      postId,
      postCaption: matchedPost?.caption || '',
      postImage: matchedPost?.mediaUrl || '',
      postUrl: matchedPost?.permalinkUrl || (postId ? `https://www.facebook.com/${postId}` : ''),
      senderId: commenterId || commentId,
      senderName: commenterName,
      message: commentText,
      createdAt: new Date().toISOString(),
      isNegative: isNegativeOrAbusiveText(commentText),
      hidden: false,
      autoReplied: false,
      publicReplies: [],
      privateMessages: [],
    };
    db.comments.unshift(commentRecord);
    if (db.comments.length > 300) db.comments = db.comments.slice(0, 300);
    saveData();
  }

  addChatLog({
    channel: 'fb_comment',
    senderId: commenterId || commentId,
    senderName: commenterName,
    direction: 'in',
    message: commentText,
    meta: { commentId, postId },
  });

  await autoProcessNewComment(commentRecord);
}

async function handleInstagramEvent(event) {
  if (!db.settings.aiReplyEnabled) return;
  const senderId = event.sender?.id;
  if (!senderId || !event.message || event.message.is_echo) return;

  const text = event.message.text || '';
  const attachments = event.message.attachments || [];
  const imageAttachment = attachments.find((a) => a.type === 'image' && a.payload?.url);
  if (!text && !imageAttachment) return;

  addChatLog({
    channel: 'instagram',
    senderId,
    direction: 'in',
    message: text || '[Instagram Image Sent]',
    imageUrl: imageAttachment?.payload?.url || null,
  });

  const session = getOrCreateSession('instagram', senderId);
  session.followUpSent = false;
  session.followUp2Sent = false;
  appendSessionHistory(session, 'user', text || '[Customer sent an image]');

  try {
    let imagePart = null;
    if (imageAttachment?.payload?.url) {
      imagePart = await downloadImageAsInlinePart(imageAttachment.payload.url);
    }

    const aiResult = await generateAiSalesReply({
      channel: 'instagram',
      senderId,
      userText: text,
      imagePart,
    });

    const meta = await handleAiAction(aiResult, 'instagram', senderId);
    const imageUrls = getProductImagesToSend(aiResult.sendProductImages, aiResult.requestedColor || '');
    await sendInstagramMessage(senderId, aiResult.replyText, imageUrls[0] || null);

    appendSessionHistory(session, 'model', aiResult.replyText);
    addChatLog({
      channel: 'instagram',
      senderId,
      direction: 'out',
      message: aiResult.replyText,
      imageUrl: imageUrls[0] || null,
      meta,
    });
  } catch (err) {
    console.error('[Instagram Handler Error]:', err.response?.data || err.message);
  }
}

async function handleWhatsAppEvent(value) {
  if (!db.settings.aiReplyEnabled) return;
  const messages = value.messages || [];
  const contacts = value.contacts || [];

  for (const msg of messages) {
    const from = msg.from;
    const senderName = contacts[0]?.profile?.name || from;
    const text = msg.text?.body || msg.image?.caption || msg.button?.text || msg.interactive?.button_reply?.title || '';
    const mediaId = msg.type === 'image' ? msg.image?.id : null;
    const audioId = msg.type === 'audio' ? msg.audio?.id : null;

    if (!from || (!text && !mediaId && !audioId)) continue;

    const inLabel = text || (mediaId ? '[WhatsApp Image Sent]' : '[WhatsApp Voice Sent]');
    console.log(`[WhatsApp] message from ${from}: ${inLabel.slice(0, 80)}`);
    addChatLog({
      channel: 'whatsapp',
      senderId: from,
      senderName,
      direction: 'in',
      message: inLabel,
    });

    const session = getOrCreateSession('whatsapp', from);
    session.followUpSent = false;
    session.followUp2Sent = false;
    appendSessionHistory(session, 'user', text || (mediaId ? '[Customer sent an image]' : '[Customer sent a voice message]'));

    try {
      let imagePart = null;
      let audioPart = null;
      if (mediaId) {
        imagePart = await downloadWhatsAppMedia(mediaId, 'image/jpeg');
      }
      if (audioId) {
        audioPart = await downloadWhatsAppMedia(audioId, 'audio/ogg');
      }

      const aiResult = await generateAiSalesReply({
        channel: 'whatsapp',
        senderId: from,
        userText: text,
        imagePart,
        audioPart,
      });

      const meta = await handleAiAction(aiResult, 'whatsapp', from);
      const imageUrls = getProductImagesToSend(aiResult.sendProductImages, aiResult.requestedColor || '');
      await sendWhatsAppMessage(from, aiResult.replyText, imageUrls[0] || null);

      appendSessionHistory(session, 'model', aiResult.replyText);
      addChatLog({
        channel: 'whatsapp',
        senderId: from,
        senderName,
        direction: 'out',
        message: aiResult.replyText,
        imageUrl: imageUrls[0] || null,
        meta,
      });
    } catch (err) {
      console.error('[WhatsApp Handler Error]:', err.response?.data || err.message);
    }
  }
}

// ============================================================================
// AI VOICE CALL AGENT ENGINE (PERMISSION + LIVE TRANSCRIPT + ORDER CONFIRM)
// ============================================================================

async function generateVoiceCallReply(call, customerSpokenText) {
  const apiKey = pickGeminiKey();
  if (!apiKey) throw new Error('Gemini API Key is not configured');

  const ai = new GoogleGenAI({ apiKey });
  const dhakaFee = Number(db.settings.dhakaDeliveryCharge) || 70;
  const outsideFee = Number(db.settings.outsideDhakaDeliveryCharge) || 130;

  const catalogShort = db.products
    .map(
      (p) =>
        `${p.name}: Asking ${p.askingPrice} BDT, Lowest floor ${p.lowestPrice} BDT, Sizes: ${p.sizes}, Colors: ${p.colors}, Specs: ${p.details}`
    )
    .join('\n');

  const transcriptLines = (call.transcript || [])
    .slice(-12)
    .map((t) => `${t.speaker === 'customer' ? 'Customer' : 'BABUTA AI'}: ${t.text}`)
    .join('\n');

  const orderCtx = call.orderId
    ? `This is an OUTBOUND ORDER CONFIRMATION CALL for Order ${call.orderId} (${call.orderSummary || ''}). Politely ask the customer to confirm their order, address, and COD amount.`
    : `This is a LIVE INCOMING CUSTOMER VOICE CALL to BABUTA.`;

  const voiceSystem = `You are BABUTA's proactive, friendly, super persuasive Bangladeshi telesales phone agent speaking naturally in Bengali (বাংলা) on a live voice call.
${orderCtx}

YOUR PROACTIVE SALES FLOW (LEAD THE CONVERSATION YOURSELF!):
1. Always guide the customer naturally step by step without waiting for them to do all the work:
   - First ask which product they want (Sherpa Baby Wrap Blanket or 2-Piece Bathrobe & Hair Cap Set) and briefly highlight real material specs (৪৫০ টাকা গজের অরিজিনাল সফট শেরপা ফেব্রিক ও মোটা জ্যাকেট প্যাডিং, কিউট বিয়ার হুড ও বাটারফ্লাই বেল্ট) and asking price.
   - SMART UPSELL: Once they show interest in 1 piece, warmly suggest taking 2 pieces — e.g. "আপু, আপনি তো একটা নিতে চাচ্ছেন, আমার মনে হয় দুইটা নিলে ডেলিভারি চার্জ একসাথে পড়বে আর দামটাও একটু কম রাখতে পারবো, ভেবে দেখতে পারেন!"
   - BARGAINING: Start at Asking Price, discount gradually if asked, NEVER go below Lowest Price.
   - ORDER CLOSING: Proactively ask for their preferred Color, Size, Full Name, 11-digit Phone Number, and Full Delivery Address so you can note down and confirm the order right on the call.
   - Mention 100% Open-Box Cash on Delivery (ডেলিভারি ম্যানের সামনে প্রোডাক্ট চেক করে টাকা দেওয়ার সুবিধা).
2. Keep every spoken reply concise (2 to 4 natural spoken Bengali sentences) — sounds warm, human, and polite ("আপু/ভাইয়া").
3. DO NOT use emojis, bullet points, or markdown stars — only clean spoken Bengali words.
4. Delivery charges: Inside Dhaka ${dhakaFee} BDT, Outside Dhaka ${outsideFee} BDT.
5. As soon as you have Name + Phone + Full Address, set "action": "create_order" and fill orderData completely (including quantity if they took 2!). If confirming an existing order (${call.orderId || 'none'}), set "action": "confirm_existing_order" or "cancel_existing_order".

CATALOG:
${catalogShort}

Respond ONLY with valid JSON:
{
  "spokenText": "Natural spoken Bengali sentence(s) for voice call",
  "englishTranslation": "Short English translation for live monitor",
  "action": "none | create_order | confirm_existing_order | cancel_existing_order",
  "orderData": {
    "customerName": "",
    "phone": "",
    "address": "",
    "deliveryZone": "dhaka",
    "productName": "",
    "size": "",
    "color": "",
    "quantity": 1,
    "finalProductPrice": 850,
    "deliveryCharge": 70,
    "totalCod": 920
  }
}`;

  const prompt =
    (transcriptLines ? `Call Transcript So Far:\n${transcriptLines}\n\n` : '') +
    `Customer just said on the call: "${customerSpokenText}"`;

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: [prompt],
    config: {
      systemInstruction: voiceSystem,
      responseMimeType: 'application/json',
      temperature: 0.45,
    },
  });

  const parsed = parseJsonSafely(response.text || '');
  return (
    parsed || {
      spokenText: 'জি আসসালামু আলাইকুম, আমি বাবুটা থেকে বলছি। কীভাবে আপনাকে সাহায্য করতে পারি?',
      englishTranslation: 'Assalamu Alaikum, speaking from BABUTA. How can I help you?',
      action: 'none',
      orderData: null,
    }
  );
}

function buildAiCallLink(customerName = '', psid = '') {
  const base = (db.settings.publicBaseUrl || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
  const qs = new URLSearchParams();
  if (customerName) qs.set('name', customerName);
  if (psid) qs.set('psid', psid);
  return `${base}/call${qs.toString() ? '?' + qs.toString() : ''}`;
}

function buildMissedCallMessage(customerName = '', psid = '') {
  const link = buildAiCallLink(customerName, psid);
  return (
    `আসসালামু আলাইকুম${customerName ? ' ' + customerName : ''} ❤️\n\n` +
    `দুঃখিত, এই মুহূর্তে আমাদের সবাই ব্যস্ত থাকায় কলটি রিসিভ করা যায়নি!\n\n` +
    `📞 এখনই আমাদের BABUTA AI অ্যাসিস্ট্যান্টের সাথে সরাসরি বাংলায় কথা বলতে নিচের লিংকে ক্লিক করুন:\n` +
    `👉 ${link}\n\n` +
    `আর যদি কল করতে না চান, তাহলে এখানেই আপনার মেসেজটি লিখে রাখুন — আমরা যত দ্রুত সম্ভব আপনার সাথে যোগাযোগ করবো ইনশাআল্লাহ ✨`
  );
}

async function generatePostCallSummary(call) {
  const apiKey = pickGeminiKey();
  if (!apiKey || !call.transcript || call.transcript.length === 0) {
    return 'কাস্টমার কল করেছিলেন, তবে কোনো পূর্ণ কথোপকথন রেকর্ড হয়নি।';
  }
  try {
    const ai = new GoogleGenAI({ apiKey });
    const lines = call.transcript
      .map((t) => `${t.speaker === 'customer' ? 'Customer' : 'BABUTA AI'}: ${t.text}`)
      .join('\n');
    const res = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [
        `Summarize this Bangladeshi customer voice call for the shop owner in 2-4 crisp Bengali bullet points (product interest, price discussed, order status / customer phone & address if given, and whether owner needs to follow up):\n\n${lines}`,
      ],
    });
    return (res.text || '').replace(/\*\*/g, '').trim();
  } catch {
    return `কাস্টমার (${call.callerName}) মোট ${call.transcript.length}টি লাইনে কথা বলেছেন।`;
  }
}

async function handleMessengerCallWebhook(event) {
  const senderId = event.sender?.id || 'fb-caller';
  const callEvent = event.call || event.calls || event.call_permission_reply;
  if (!callEvent) return;

  if (event.call_permission_reply) {
    addChatLog({
      channel: 'messenger',
      senderId,
      direction: 'in',
      message: `📞 Call Permission: ${event.call_permission_reply.response || 'updated'}`,
    });
    return;
  }

  const profile = await fetchFacebookProfile(senderId);
  const callerName = profile?.name || `Messenger Caller ${String(senderId).slice(-4)}`;

  // Auto-send polite busy message + direct AI Voice Call link to customer in Messenger!
  try {
    const msg = buildMissedCallMessage(callerName, senderId);
    await sendMessengerText(senderId, msg);
    const session = getOrCreateSession('messenger', senderId, callerName, profile?.profilePic || '');
    appendSessionHistory(session, 'model', msg, { senderType: 'ai' });
    addChatLog({
      channel: 'messenger',
      senderId,
      senderName: callerName,
      direction: 'out',
      message: msg,
      meta: { type: 'missed_call_auto_link' },
    });
  } catch (e) {
    console.error('[Missed Call Auto-Link Error]:', e.message);
  }

  const callObj = {
    id: `CALL-${crypto.randomInt(1000, 9999)}`,
    channel: 'messenger',
    direction: 'inbound',
    callerId: senderId,
    callerName,
    phone: '',
    status: 'ringing',
    startedAt: new Date().toISOString(),
    answeredAt: null,
    endedAt: null,
    orderId: null,
    orderSummary: '',
    summary: '',
    transcript: [],
  };

  if (!Array.isArray(db.callLogs)) db.callLogs = [];
  db.callLogs.unshift(callObj);
  if (db.callLogs.length > 50) db.callLogs = db.callLogs.slice(0, 50);
  saveData();
}

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const configuredToken = (db.settings.verifyToken || 'babuta_secret_2026').trim();
  if (mode === 'subscribe' && token === configuredToken) {
    console.log('[Webhook] Meta verification succeeded.');
    return res.status(200).send(challenge);
  }
  console.warn('[Webhook] Meta verification failed. Received token:', token);
  return res.sendStatus(403);
});

// Confirms a webhook POST really came from Meta (X-Hub-Signature-256 signed with the App Secret).
function isValidMetaSignature(req) {
  const appSecret = getEffectiveKey('appSecret', 'APP_SECRET');
  if (!appSecret) {
    console.warn('[Webhook] APP_SECRET is not set — signature check skipped. Set it in Render to block fake webhook calls.');
    return true;
  }
  const header = String(req.headers['x-hub-signature-256'] || '');
  if (!header.startsWith('sha256=') || !req.rawBody) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ============================================================================
// BOTCAKE BRIDGE (free): Botcake's "Default reply" flow calls this with the
// customer's last message, Gemini writes the answer, Botcake sends it.
// Botcake JSON API step: POST {BASE}/botcake/reply  body:
//   {"psid":"{{PSID}}","name":"{{Full name}}","text":"{{Last text input}}"}
// Map response field "reply" to a custom field, then send that field as text.
// Optional: set BOTCAKE_KEY in Render and add ?key=... to the URL.
// ============================================================================
const botcakeHits = new Map();
function botcakeRateLimited(key) {
  const now = Date.now();
  const list = (botcakeHits.get(key) || []).filter((t) => now - t < 60000);
  list.push(now);
  botcakeHits.set(key, list);
  if (botcakeHits.size > 5000) botcakeHits.clear();
  return list.length > 20;
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

// Botcake "dynamic block" (v2) format: Botcake sends these messages directly to the customer.
function botcakeDynamic(text, images = []) {
  const messages = [];
  if (text) messages.push({ type: 'text', text: String(text).slice(0, 1900) });
  // Raised from 5 -> 12 so a product with 6-7 color variants (one photo each) can
  // all go out in one reply instead of getting cut off partway through.
  for (const url of images.slice(0, 12)) messages.push({ type: 'image', url, buttons: [] });
  return { version: 'v2', content: { messages, actions: [], quick_replies: [] } };
}

async function botcakeReplyHandler(req, res) {
  const fallback = 'ধন্যবাদ! 😊 একটু অপেক্ষা করুন, আমাদের একজন প্রতিনিধি এখনই উত্তর দিচ্ছেন।';
  const requiredKey = process.env.BOTCAKE_KEY || '';
  if (requiredKey && String(req.query.key || req.body?.key || '') !== requiredKey) {
    return res.status(403).json({ reply: fallback, error: 'bad key', ...botcakeDynamic(fallback) });
  }

  // Values may come in the URL (?psid=...&text=...) or in a JSON/form body.
  const body = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
  const psid = String(body.psid || body.user_id || body.id || '').trim();
  const text = String(body.text || body.message || '').trim().slice(0, 2000);
  const name = String(body.name || body.full_name || '').trim().slice(0, 80);
  const picRaw = String(body.pic || body.avatar || body.profile_pic || '').trim();
  // Optional customer photo / voice note link (Botcake User Input saves it to a field).
  const mediaUrlRaw = String(body.media || body.image_url || body.file || body.attachment || '').trim();

  // Botcake leaves unknown variables as "{{...}}" — treat them as empty.
  const clean = (v) => (/^\{\{.*\}\}$/.test(v) ? '' : v);
  // Botcake does not URL-encode the message, so a Facebook link with "&" in it gets split
  // across query parameters. Rebuild "text" from the raw URL: everything between "text=" and "&name=".
  let rawText = text;
  try {
    const rawQ = String(req.originalUrl || '').split('?').slice(1).join('?');
    const m = rawQ.match(/(?:^|&)text=([\s\S]*?)(?:&(?:name|channel)=[\s\S]*)?$/);
    if (m && /https?%3A|https?:/i.test(m[1])) {
      let decoded = m[1];
      try { decoded = decodeURIComponent(m[1].replace(/\+/g, '%20')); } catch (_) {}
      if (decoded.length > rawText.length) rawText = decoded.trim().slice(0, 4000);
    }
  } catch (_) {}
  let userText = clean(rawText);
  let mediaUrl = /^https?:\/\//i.test(clean(mediaUrlRaw)) ? clean(mediaUrlRaw) : '';
  // Botcake puts a photo / voice / sticker link into "last text input" when the customer sends one.
  // It can be a bare link or markdown like "[audio](https://cdn.fbsbx.com/...)" / "[image](...)".
  const mdMedia = userText.match(/\[(audio|image|video|file|sticker)[^\]]*\]\((https?:\/\/[^)\s]+)\)/i);
  const urlOnly = userText.match(/^(https?:\/\/\S+)$/i);
  const linked = mdMedia ? mdMedia[2] : urlOnly ? urlOnly[1] : '';
  if (linked && !mediaUrl && /(fbcdn\.net|fbsbx\.com|scontent|pancake|botcake)/i.test(linked)) {
    mediaUrl = linked;
    userText = userText.replace(mdMedia ? mdMedia[0] : linked, '').trim();
  }
  const senderId = /^\d{5,25}$/.test(psid) ? psid : '';

  // Botcake's "Send" test button calls without real values; answer 200 so the editor can show the response.
  if (!senderId) return res.json({ reply: 'TEST OK: ' + fallback, image: '', test: true, ...botcakeDynamic('TEST OK: ' + fallback) });
  if (botcakeRateLimited(senderId) || botcakeRateLimited('ip:' + (req.ip || ''))) {
    return res.status(429).json({ reply: fallback, error: 'too many requests', ...botcakeDynamic(fallback) });
  }
  console.log('[Botcake] message from', senderId, ':', userText.slice(0, 60), mediaUrl ? '(+media)' : '');
  if (!userText && !mediaUrl) return res.json({ reply: fallback, image: '', ...botcakeDynamic(fallback) });

  const channel = ['instagram', 'whatsapp', 'messenger'].includes(String(body.channel || '').toLowerCase())
    ? String(body.channel).toLowerCase()
    : 'messenger';
  try {
    addChatLog({ channel, senderId, senderName: clean(name) || undefined, direction: 'in', message: userText });
    const session = getOrCreateSession(channel, senderId);
    const badName = (n) => !n || /^(customer|facebook user|fb customer)/i.test(String(n).trim());
    if (clean(name) && badName(session.customerName)) session.customerName = clean(name);
    if (/^https?:\/\//i.test(clean(picRaw)) && !session.profilePic) {
      session.profilePic = clean(picRaw);
      session.profilePicAt = Date.now();
    }
    if (session.tag === 'new') session.tag = 'processing';
    const msgAge = detectBabyAgeGroup(userText);
    if (msgAge) session.babyAgeGroup = msgAge;
    session.followUpSent = false;
    session.followUp2Sent = false;
    appendSessionHistory(session, 'user', userText || (mediaUrl ? '📎 [Photo / Voice]' : ''), { imageUrl: mediaUrl || null });

    if (isNegativeOrAbusiveText(userText)) {
      sendOwnerMobileAlert({
        category: 'negative_chat',
        title: `🚨 ইনবক্সে নেগেটিভ/বাজে মেসেজ (${session.customerName || senderId})`,
        body: `কাস্টমার লিখেছে: "${userText.slice(0, 180)}"`,
      }).catch(() => {});
    }

    if (!db.settings.aiReplyEnabled || session.aiPaused) {
      return res.json({ reply: '', image: '', paused: true, version: 'v2', content: { messages: [], actions: [], quick_replies: [] } });
    }

    // Customer photo / voice note: download it so Gemini can see / hear it.
    let imagePart = null;
    let audioPart = null;
    if (mediaUrl) {
      try {
        const part = await withTimeout(downloadMediaAsInlinePart(mediaUrl, 'application/octet-stream'), 12000);
        if (part) {
          let mime = part.inlineData.mimeType || '';
          if (mime === 'application/octet-stream') {
            const ext = (mediaUrl.split('?')[0].split('.').pop() || '').toLowerCase();
            mime = /^(jpe?g|png|webp|gif)$/.test(ext) ? 'image/jpeg' : /^(mp3|m4a|aac|ogg|wav|mp4|opus)$/.test(ext) ? 'audio/mp4' : mime;
            part.inlineData.mimeType = mime;
          }
          if (/^image\//.test(mime)) imagePart = part;
          else if (/^(audio|video)\//.test(mime)) {
            if (mime.startsWith('video/')) part.inlineData.mimeType = 'audio/mp4';
            audioPart = part;
          }
        }
        console.log('[Botcake] media received:', imagePart ? 'image' : audioPart ? 'voice' : 'unknown type');
      } catch (mErr) {
        console.error('[Botcake] could not download media:', mErr.message);
      }
    }

    // Botcake waits at most 30 seconds, so answer within 25.
    const aiResult = await withTimeout(
      generateAiSalesReply({ channel, senderId, userText, imagePart, audioPart }),
      25000
    );
    if (!aiResult || !aiResult.replyText) {
      return res.json({ reply: fallback, image: '', ...botcakeDynamic(fallback) });
    }

    const meta = await handleAiAction(aiResult, channel, senderId);
    const imageUrls = getProductImagesToSend(aiResult.sendProductImages, aiResult.requestedColor || '')
      .map((u) => (typeof resolvePublicImageUrl === 'function' ? resolvePublicImageUrl(u) : u))
      .filter((u) => /^https?:\/\//i.test(u || ''));

    appendSessionHistory(session, 'model', aiResult.replyText, { imageUrl: imageUrls[0] || null });
    addChatLog({
      channel,
      senderId,
      direction: 'out',
      message: aiResult.replyText,
      imageUrl: imageUrls[0] || null,
      meta: { ...meta, via: 'botcake', matchedProductId: aiResult.matchedProductId || null },
    });
    saveData();

    return res.json({
      reply: String(aiResult.replyText).slice(0, 1900),
      // Flat numbered fields for a Botcake JSON-API step mapped to these specific
      // variables (kept up to 7 so a product with that many color variants -- one
      // photo each -- still gets every color through, not just the first 3).
      image: imageUrls[0] || '',
      image2: imageUrls[1] || '',
      image3: imageUrls[2] || '',
      image4: imageUrls[3] || '',
      image5: imageUrls[4] || '',
      image6: imageUrls[5] || '',
      image7: imageUrls[6] || '',
      ...botcakeDynamic(aiResult.replyText, imageUrls),
    });
  } catch (err) {
    console.error('[Botcake Bridge Error]:', err.response?.data || err.message);
    return res.json({ reply: fallback, image: '', ...botcakeDynamic(fallback) });
  }
}
app.post('/botcake/reply', botcakeReplyHandler);
// GET works too (Botcake's JSON API step supports GET); values come from the query string.
app.get('/botcake/reply', (req, res) => {
  req.body = { ...req.query };
  return botcakeReplyHandler(req, res);
});

app.post('/webhook', (req, res) => {
  if (!isValidMetaSignature(req)) {
    console.warn('[Webhook] Rejected POST with invalid/missing X-Hub-Signature-256.');
    return res.sendStatus(403);
  }
  const body = req.body;
  console.log('[Webhook POST]', body?.object, JSON.stringify(body || {}).slice(0, 350));
  // Acknowledge immediately to prevent Meta retries
  res.status(200).send('EVENT_RECEIVED');

  if (!body || !Array.isArray(body.entry)) return;

  setImmediate(async () => {
    try {
      if (body.object === 'page') {
        for (const entry of body.entry) {
          if (Array.isArray(entry.messaging)) {
            for (const event of entry.messaging) {
              if (event.call || event.calls || event.call_permission_reply) {
                await handleMessengerCallWebhook(event);
              } else {
                await handleMessengerEvent(event);
              }
            }
          }
          if (Array.isArray(entry.changes)) {
            for (const change of entry.changes) {
              if (change.field === 'feed' && change.value) {
                await handleFbCommentEvent(entry.id, change.value);
              }
            }
          }
        }
      } else if (body.object === 'instagram') {
        for (const entry of body.entry) {
          if (Array.isArray(entry.messaging)) {
            for (const event of entry.messaging) {
              await handleInstagramEvent(event);
            }
          }
        }
      } else if (body.object === 'whatsapp_business_account') {
        for (const entry of body.entry) {
          if (Array.isArray(entry.changes)) {
            for (const change of entry.changes) {
              if (change.field === 'messages' && change.value) {
                await handleWhatsAppEvent(change.value);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error('[Webhook Async Processing Error]:', err.message);
    }
  });
});

// ============================================================================
// ABANDONED CART / UNRESPONSIVE FOLLOW-UP SCHEDULER
// ============================================================================

// Two-stage smart follow-up:
//  Stage 1 (~6h of silence, no confirmed order): polite check-in + stock nudge.
//  Stage 2 (~23h of silence): final reminder with a small urgency hook -- sent
//  at 23h, not 24h, so it always lands safely inside Meta's 24-hour messaging
//  window for that conversation. Each stage fires at most once per session.
const FOLLOW_UP_STAGE1_MS = 6 * 60 * 60 * 1000; // 6 hours
const FOLLOW_UP_STAGE2_MS = 23 * 60 * 60 * 1000; // 23 hours
const FOLLOW_UP_MAX_WINDOW_MS = 23.5 * 60 * 60 * 1000; // don't attempt past this -- too close to the 24h cutoff

async function sendFollowUpMessage(session, text, meta) {
  if (session.channel === 'messenger') {
    await sendMessengerText(session.senderId, text);
  } else if (session.channel === 'instagram') {
    await sendInstagramMessage(session.senderId, text);
  } else {
    // WhatsApp: never message first (WhatsApp Web ban risk; Cloud API is not in use).
    return false;
  }
  appendSessionHistory(session, 'model', text);
  addChatLog({
    channel: session.channel,
    senderId: session.senderId,
    direction: 'out',
    message: text,
    meta,
  });
  return true;
}

async function runFollowUpCheck() {
  if (!db.settings.aiReplyEnabled) return;
  // 0 or less falls back to the 6h default for Stage 1.
  const stage1MinsSetting = Number(db.settings.followUpMinutes);
  const stage1Ms = stage1MinsSetting > 0 ? stage1MinsSetting * 60 * 1000 : FOLLOW_UP_STAGE1_MS;

  const now = Date.now();

  for (const session of Object.values(db.sessions)) {
    if (session.hasConfirmedOrder) continue;
    if (session.channel === 'whatsapp') continue; // never message first on WhatsApp
    if (!session.history || session.history.length === 0) continue;

    const elapsed = now - (session.lastInteractionAt || 0);
    if (elapsed > FOLLOW_UP_MAX_WINDOW_MS) continue; // too close to the 24h cutoff to risk it

    try {
      // Stage 2 (final, ~23h) takes priority if both are somehow due at once.
      if (!session.followUp2Sent && elapsed >= FOLLOW_UP_STAGE2_MS) {
        const product = session.interestedProduct ? ` ${session.interestedProduct}-টা` : ' প্রোডাক্টটা';
        const msg =
          `আপনার জন্য${product} এখনো রাখা আছে, কিন্তু স্টক সীমিত 🙏 আজকের মধ্যে কনফার্ম করলে ডেলিভারি চার্জ নিয়ে একটু ছাড় দিতে পারবো। শুধু নাম, ফোন নম্বর ও ঠিকানাটা পাঠান, বাকিটা আমরা দেখছি। ডেলিভারি ম্যানের সামনে প্রোডাক্ট চেক করে তারপর টাকা দিতে পারবেন, সম্পূর্ণ নিশ্চিন্তে।`;
        const sent = await sendFollowUpMessage(session, msg, { type: 'auto_followup_stage2' });
        session.followUp2Sent = true;
        session.followUpSent = true; // stage 2 implies stage 1 is done too
        if (sent) console.log(`[Follow-Up] Stage 2 (23h) sent to ${session.channel}:${session.senderId}`);
        saveData();
        continue;
      }

      if (!session.followUpSent && elapsed >= stage1Ms && elapsed < FOLLOW_UP_STAGE2_MS) {
        const msg =
          'আসসালামু আলাইকুম! আপনি একটু আগে BABUTA-র প্রোডাক্ট সম্পর্কে জানতে চেয়েছিলেন। সাইজ, কালার বা ডেলিভারি নিয়ে আর কোনো প্রশ্ন থাকলে জানাতে পারেন। স্টক শেষ হয়ে যাওয়ার আগে অর্ডার কনফার্ম করতে শুধু নাম, ফোন নম্বর ও ঠিকানা দিলেই হবে -- ডেলিভারি ম্যানের সামনে প্রোডাক্ট চেক করে তারপর টাকা পরিশোধ করতে পারবেন।';
        const sent = await sendFollowUpMessage(session, msg, { type: 'auto_followup_stage1' });
        session.followUpSent = true;
        if (sent) console.log(`[Follow-Up] Stage 1 (6h) sent to ${session.channel}:${session.senderId}`);
        saveData();
      }
    } catch (err) {
      console.error(
        `[Follow-Up] Failed for ${session.channel}:${session.senderId}:`,
        err.response?.data || err.message
      );
      // Mark both as attempted so a failing token doesn't get retried every minute.
      session.followUpSent = true;
      session.followUp2Sent = true;
      saveData();
    }
  }
}

setInterval(runFollowUpCheck, 60 * 1000);

// ============================================================================
// ADMIN AUTHENTICATION (PASSWORD / PIN LOCK FOR RENDER.COM SECURITY)
// ============================================================================

const PUBLIC_DEFAULT_PASSWORDS = new Set(['babuta2026']);

function getAdminPassword() {
  const env = String(process.env.ADMIN_PASSWORD || '').trim();
  const saved = String(db.settings.adminPassword || '').trim();
  const pw = saved && !PUBLIC_DEFAULT_PASSWORDS.has(saved) ? saved : env;
  // The old default password is public on GitHub, so it is never accepted.
  return pw && !PUBLIC_DEFAULT_PASSWORDS.has(pw) ? pw : '';
}

function makeAdminToken(password) {
  return crypto.createHmac('sha256', password).update('babuta-admin-session-v1').digest('hex');
}

function isValidAdminToken(token) {
  if (!token) return false;
  // The shop's secret link key also opens the dashboard (no password needed).
  if (db.settings.waLinkKey && token === db.settings.waLinkKey) return true;
  if (!getAdminPassword()) return false;
  return token === makeAdminToken(getAdminPassword());
}

app.post('/api/auth/login', (req, res) => {
  const { password } = req.body || {};
  if (!getAdminPassword()) {
    return res.status(503).json({ success: false, error: 'ADMIN_PASSWORD সেট করা নেই। Render > Environment-এ একটা শক্ত পাসওয়ার্ড দিন।' });
  }
  if (String(password || '').trim() === getAdminPassword()) {
    return res.json({ success: true, token: makeAdminToken(getAdminPassword()) });
  }
  return res.status(401).json({ success: false, error: 'ভুল পাসওয়ার্ড! আবার চেষ্টা করুন।' });
});

app.get('/api/auth/check', (req, res) => {
  const token = req.headers['x-admin-token'] || req.query.token || '';
  res.json({ authenticated: isValidAdminToken(token) });
});

// Protect all /api/* admin endpoints (public webhook /health /call stay open)
app.use('/api', (req, res, next) => {
  if (
    req.path === '/auth/login' ||
    req.path === '/auth/check' ||
    req.path === '/tts' ||
    req.path.startsWith('/calls/')
  ) {
    return next();
  }
  const token = req.headers['x-admin-token'] || req.query.token || '';
  if (!isValidAdminToken(token)) {
    return res.status(401).json({ success: false, error: 'Unauthorized — Admin login required.' });
  }
  next();
});

// ============================================================================
// DASHBOARD REST API
// ============================================================================

app.get('/health', (req, res) => {
  res.json({ status: 'ok', app: 'BABUTA AI Pro', time: new Date().toISOString() });
});

app.get('/api/state', (req, res) => {
  const totalOrders = db.orders.length;
  const activeOrders = db.orders.filter((o) => o.status !== 'Cancelled');
  const confirmedCod = activeOrders.reduce((sum, o) => sum + (Number(o.totalCod) || 0), 0);
  const sentToSteadfast = db.orders.filter((o) => Boolean(o.steadfastConsignmentId)).length;
  const totalChats = Object.keys(db.sessions).length;
  const conversionRate = totalChats > 0 ? Math.min(100, Math.round((activeOrders.length / totalChats) * 100)) : 0;

  // 7-day order & revenue chart data
  const last7Days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
    const dayOrders = activeOrders.filter((o) => (o.createdAt || '').slice(0, 10) === key);
    last7Days.push({
      date: key,
      label,
      orders: dayOrders.length,
      revenue: dayOrders.reduce((s, o) => s + (Number(o.totalCod) || 0), 0),
    });
  }

  const channelCounts = { messenger: 0, fb_comment: 0, instagram: 0, whatsapp: 0 };
  for (const s of Object.values(db.sessions)) {
    const ch = s.channel || 'messenger';
    if (channelCounts[ch] !== undefined) channelCounts[ch]++;
  }

  const conversations = Object.entries(db.sessions)
    .map(([key, s]) => {
      const lastMsg = s.history && s.history.length ? s.history[s.history.length - 1] : null;
      return {
        key,
        channel: s.channel || 'messenger',
        senderId: s.senderId,
        customerName: s.customerName || (s.senderId === 'dashboard-tester' ? 'Test Customer' : `Customer ${String(s.senderId).slice(-5)}`),
        profilePic: s.profilePic || '',
        pinned: Boolean(s.pinned),
        tag: s.tag || (s.hasConfirmedOrder ? 'sold' : 'processing'),
        babyAgeGroup: s.babyAgeGroup || '',
        interestedProduct: s.interestedProduct || '',
        aiPaused: Boolean(s.aiPaused),
        chatSummary: s.chatSummary || '',
        hasConfirmedOrder: Boolean(s.hasConfirmedOrder),
        firstContactAt: s.firstContactAt || s.lastInteractionAt || 0,
        lastInteractionAt: s.lastInteractionAt || 0,
        lastMessage: lastMsg ? lastMsg.text : '',
        messageCount: (s.history || []).length,
        history: s.history || [],
      };
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.lastInteractionAt || 0) - (a.lastInteractionAt || 0);
    });

  const u = ensureTodayUsage();
  const groqKeyCount = getGroqKeys().length;
  const hasGroq = groqKeyCount > 0;
  const geminiKeyCount = getGeminiKeys().length;
  const hasGemini = geminiKeyCount > 0;

  const flashRem = hasGemini ? Math.max(0, u.limits.geminiFlash * geminiKeyCount - u.geminiFlash) : 0;
  const liteRem = hasGemini ? Math.max(0, u.limits.geminiFlashLite * geminiKeyCount - u.geminiFlashLite) : 0;
  const groqRem = hasGroq ? Math.max(0, u.limits.groq * groqKeyCount - u.groq) : 0;
  const totalLimit = (hasGemini ? (u.limits.geminiFlash + u.limits.geminiFlashLite) * geminiKeyCount : 0) + (hasGroq ? u.limits.groq * groqKeyCount : 0);
  const totalUsed = u.geminiFlash + u.geminiFlashLite + u.groq;
  const totalRemaining = flashRem + liteRem + groqRem;
  const overallUsedPct = totalLimit > 0 ? Math.min(100, Math.round((totalUsed / totalLimit) * 100)) : 0;
  const overallRemPct = Math.max(0, 100 - overallUsedPct);
  // Assuming ~3 messages per customer, with ~50% answered by Smart Instant Engine (0 quota) -> ~1.5 AI calls per customer
  const estRemainingCustomers = Math.round(totalRemaining / 1.5);

  res.json({
    settings: db.settings,
    trainingRules: db.trainingRules || [],
    products: db.products,
    orders: db.orders,
    callLogs: db.callLogs || [],
    notifications: db.notifications || [],
    campaigns: db.campaigns || [],
    promoCodes: db.promoCodes || [],
    smsAudience: smsAudienceCounts(),
    trainedContent: db.trainedContent || [],
    comments: db.comments || [],
    activityLog: db.activityLog || [],
    chatLogs: db.chatLogs,
    conversations,
    usage: {
      ...u,
      hasGemini,
      geminiKeyCount,
      groqKeyCount,
      hasGroq,
      totalLimit,
      totalUsed,
      totalRemaining,
      overallUsedPct,
      overallRemPct,
      estRemainingCustomers,
    },
    stats: {
      totalOrders,
      confirmedCod,
      sentToSteadfast,
      totalChats,
      conversionRate,
      activeProducts: db.products.length,
      last7Days,
      channelCounts,
    },
  });
});

// Update conversation pin, CRM status tag, baby age group, or name
app.post('/api/inbox/meta', (req, res) => {
  const { key, pinned, tag, babyAgeGroup, customerName } = req.body || {};
  const session = db.sessions[key];
  if (!session) return res.status(404).json({ success: false, error: 'Conversation not found.' });
  if (pinned !== undefined) session.pinned = Boolean(pinned);
  if (tag !== undefined) session.tag = String(tag);
  if (babyAgeGroup !== undefined) session.babyAgeGroup = String(babyAgeGroup);
  if (customerName !== undefined) session.customerName = String(customerName).trim();
  saveData();
  res.json({ success: true, pinned: session.pinned, tag: session.tag, babyAgeGroup: session.babyAgeGroup, customerName: session.customerName });
});

// Bulk Retargeting Campaign Sender (Filtered by Buyer/Pending + Baby Age Group + Channel + Days)
// Bulk messages are written by Groq (never Gemini — Gemini is kept for customer chats,
// photos and voice). Each customer gets slightly different wording, which also looks
// less like spam to WhatsApp.
async function groqPersonalize(template, firstName) {
  const base = String(template || '').replace(/\{name\}/gi, firstName);
  if (!getGroqKeys().length) return base;
  try {
    const out = await withTimeout(
      callGroqFallback(
        'You rewrite short promotional messages for BABUTA, a Bangladeshi baby-products shop. ' +
          'Keep the same meaning, language (Bengali/Banglish as given), prices, numbers, links and offer details exactly. ' +
          'Change only the wording a little so each customer gets a natural, personal-sounding message. ' +
          'Greet the customer by first name if given. No markdown, no extra claims. ' +
          'Reply as JSON: {"message": "..."}',
        `Customer first name: ${firstName}\nOriginal message:\n${base}`
      ),
      15000
    );
    const parsed = parseJsonSafely(out || '');
    const msg = parsed && typeof parsed.message === 'string' ? parsed.message.trim() : '';
    return msg && msg.length > 5 && msg.length < base.length * 2 + 200 ? msg : base;
  } catch (err) {
    return base;
  }
}

// WhatsApp bulk sending: one customer at a time, 20–45 seconds apart, max 80 a day.
const WA_CAMPAIGN_GAP_MS = [20000, 45000];
const WA_CAMPAIGN_DAILY_MAX = 80;
const waCampaignQueue = [];
let waCampaignRunning = false;

function waCampaignSentToday() {
  const today = new Date().toISOString().slice(0, 10);
  if (!db.waCampaignDay || db.waCampaignDay.date !== today) db.waCampaignDay = { date: today, sent: 0 };
  return db.waCampaignDay;
}

async function runWaCampaignQueue() {
  if (waCampaignRunning) return;
  waCampaignRunning = true;
  try {
    while (waCampaignQueue.length) {
      const job = waCampaignQueue.shift();
      const day = waCampaignSentToday();
      const record = (db.campaigns || []).find((c) => c.id === job.campaignId);
      const s = db.sessions[job.key];
      if (!s || day.sent >= WA_CAMPAIGN_DAILY_MAX || !waWeb.isConnected()) {
        if (record) {
          record.failed = (record.failed || 0) + 1;
          record.waPending = Math.max(0, (record.waPending || 0) - 1);
        }
        saveData();
        continue;
      }
      try {
        const firstName = String(s.customerName || '').split(' ')[0] || '';
        const msg = await groqPersonalize(job.template, firstName);
        await waWeb.sendHuman(String(s.senderId), msg, job.imageUrl ? [job.imageUrl] : []);
        appendSessionHistory(s, 'model', msg, { imageUrl: job.imageUrl || null, senderType: 'ai' });
        day.sent += 1;
        if (record) {
          record.sent = (record.sent || 0) + 1;
          record.waPending = Math.max(0, (record.waPending || 0) - 1);
        }
      } catch (err) {
        if (record) {
          record.failed = (record.failed || 0) + 1;
          record.waPending = Math.max(0, (record.waPending || 0) - 1);
        }
        console.error('[WA Campaign] send failed:', err.message);
      }
      saveData();
      if (waCampaignQueue.length) {
        const gap = WA_CAMPAIGN_GAP_MS[0] + Math.random() * (WA_CAMPAIGN_GAP_MS[1] - WA_CAMPAIGN_GAP_MS[0]);
        await new Promise((r) => setTimeout(r, gap));
      }
    }
  } finally {
    waCampaignRunning = false;
  }
}

// ---- Promo code API ----
app.post('/api/promos', (req, res) => {
  const b = req.body || {};
  const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const amount = Number(b.amount) || 0;
  if (!code || amount <= 0) return res.status(400).json({ success: false, error: 'কোড আর ছাড়ের পরিমাণ দিন।' });
  if (!Array.isArray(db.promoCodes)) db.promoCodes = [];
  const days = Number(b.days) || 0;
  const existing = db.promoCodes.find((p) => p.code === code);
  const promo = {
    code,
    type: b.type === 'percent' ? 'percent' : 'flat',
    amount,
    expiresAt: days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : b.expiresAt || '',
    onlyBuyers: Boolean(b.onlyBuyers),
    active: b.active !== false,
    uses: existing ? existing.uses || 0 : 0,
    note: String(b.note || ''),
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
  };
  if (existing) Object.assign(existing, promo);
  else db.promoCodes.unshift(promo);
  saveData();
  res.json({ success: true, promo });
});

app.delete('/api/promos/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  db.promoCodes = (db.promoCodes || []).filter((p) => p.code !== code);
  saveData();
  res.json({ success: true });
});

// ---- SMS campaign (BulkSMSBD) ----
function smsAudiencePhones(audience) {
  const map = new Map(); // phone -> name
  for (const o of db.orders || []) {
    if (o.status === 'Cancelled') continue;
    const ph = normalizeBdPhone(o.phone);
    if (ph) map.set(ph, o.customerName || '');
  }
  for (const c of db.smsContacts || []) {
    const ph = normalizeBdPhone(c.phone);
    if (ph && !map.has(ph)) map.set(ph, c.name || '');
  }
  if (audience === 'all') {
    for (const s of Object.values(db.sessions || {})) {
      const ph = normalizeBdPhone(s.waPhone || s.phone || '');
      if (ph && !map.has(ph)) map.set(ph, s.customerName || '');
    }
  }
  return [...map.entries()];
}


// ---- SMS provider (Alpha SMS / sms.net.bd by default; BulkSMSBD if SMS_PROVIDER=bulksmsbd) ----
function smsProvider() {
  return String(db.settings.smsProvider || process.env.SMS_PROVIDER || 'alpha').toLowerCase();
}
function withBrand(text) {
  const t = String(text || '').trim();
  return /babuta|বাবুটা/i.test(t) ? t : `${t}\n- Babuta`;
}
// numbers: array of 11-digit BD numbers (01XXXXXXXXX). Returns { ok, error }
async function sendSmsBatch(numbers, text) {
  const smsKey = getEffectiveKey('smsApiKey', 'SMS_API_KEY');
  if (!smsKey) return { ok: false, error: 'SMS API key নেই' };
  const to = numbers.map((n) => '88' + n).join(',');
  const msg = withBrand(text);
  try {
    if (smsProvider() === 'bulksmsbd') {
      const senderId = (db.settings.smsSenderId || process.env.SMS_SENDER_ID || '').trim();
      const r = await axios.get('http://bulksmsbd.net/api/smsapi', {
        params: { api_key: smsKey, type: 'text', number: to, senderid: senderId, message: msg },
        timeout: 20000,
      });
      const code = Number(r.data?.response_code ?? r.data?.code ?? 202);
      return code === 202 || code === 200
        ? { ok: true }
        : { ok: false, error: r.data?.error_message || JSON.stringify(r.data).slice(0, 120) };
    }
    const body = new URLSearchParams({ api_key: smsKey, msg, to });
    const r = await axios.post('https://api.sms.net.bd/sendsms', body.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 20000,
    });
    return Number(r.data?.error) === 0
      ? { ok: true }
      : { ok: false, error: `${r.data?.error}: ${r.data?.msg || JSON.stringify(r.data).slice(0, 120)}` };
  } catch (err) {
    return { ok: false, error: err.response?.data?.msg || err.message };
  }
}

function smsAudienceCounts() {
  return {
    buyers: smsAudiencePhones('buyers').length,
    all: smsAudiencePhones('all').length,
    uploaded: (db.smsContacts || []).length,
  };
}

// ---- Uploaded customer numbers (e.g. Steadfast export) ----
app.post('/api/sms-contacts', (req, res) => {
  const list = Array.isArray(req.body?.contacts) ? req.body.contacts : [];
  if (!Array.isArray(db.smsContacts)) db.smsContacts = [];
  const have = new Set(db.smsContacts.map((c) => c.phone));
  let added = 0;
  for (const c of list.slice(0, 20000)) {
    const ph = normalizeBdPhone(c?.phone || '');
    if (!/^01[3-9]\d{8}$/.test(ph) || have.has(ph)) continue;
    have.add(ph);
    db.smsContacts.push({ phone: ph, name: String(c?.name || '').slice(0, 60), source: String(c?.source || 'upload').slice(0, 30), addedAt: new Date().toISOString() });
    added++;
  }
  saveData();
  res.json({ success: true, added, total: db.smsContacts.length });
});
app.delete('/api/sms-contacts', (req, res) => {
  db.smsContacts = [];
  saveData();
  res.json({ success: true });
});

app.post('/api/campaigns/sms', async (req, res) => {
  const { message = '', audience = 'buyers', test = '' } = req.body || {};
  const text = String(message).trim();
  if (!text) return res.status(400).json({ success: false, error: 'মেসেজ লিখুন।' });
  const smsKey = getEffectiveKey('smsApiKey', 'SMS_API_KEY');
  if (!smsKey) return res.status(400).json({ success: false, error: 'SMS কোম্পানির API key বসানো নেই (Render → SMS_API_KEY)।' });
  const list = test ? [[normalizeBdPhone(test), '']] : smsAudiencePhones(audience === 'all' ? 'all' : 'buyers');
  if (!list.length || !list[0][0]) return res.status(400).json({ success: false, error: 'কোনো ফোন নম্বর পাওয়া যায়নি।' });

  let sent = 0;
  let failed = 0;
  let lastError = '';
  for (let i = 0; i < list.length; i += 50) {
    const chunk = list.slice(i, i + 50);
    const r = await sendSmsBatch(chunk.map(([ph]) => ph), text);
    if (r.ok) sent += chunk.length;
    else {
      failed += chunk.length;
      lastError = r.error;
    }
  }
  if (!Array.isArray(db.campaigns)) db.campaigns = [];
  db.campaigns.unshift({
    id: `SMS-${crypto.randomInt(1000, 9999)}`,
    title: test ? 'SMS টেস্ট' : `SMS (${audience === 'all' ? 'সব কাস্টমার' : 'আগের ক্রেতা'})`,
    sentAt: new Date().toISOString(),
    targeted: list.length,
    sent,
    failed,
    messagePreview: text.slice(0, 140),
  });
  saveData();
  res.json({ success: true, sent, failed, error: lastError });
});

// ---- Owner's one-click offer for a chat ----
app.post('/api/inbox/offer-text', (req, res) => {
  const { key, productId = '', promoCode = '' } = req.body || {};
  const session = db.sessions[key];
  if (!session) return res.status(404).json({ success: false, error: 'Conversation not found.' });
  const name = String(session.customerName || '').split(' ')[0] || 'আপু/ভাইয়া';
  const prod = db.products.find((p) => p.id === productId) || db.products.find((p) => p.name === session.interestedProduct) || db.products[0];
  const promo = promoCode ? activePromoCodes().find((p) => p.code === String(promoCode).toUpperCase()) : null;
  const tpl =
    String(db.settings.offerTemplate || '').trim() ||
    'আসসালামু আলাইকুম {name} ❤️ আপনি {product} দেখেছিলেন। আপনার জন্য একটা বিশেষ অফার: {offer} 🎁 অর্ডার করতে শুধু নাম, ফোন নম্বর আর ঠিকানা দিন। ডেলিভারি ম্যানের সামনে চেক করে টাকা দিবেন।';
  const offer = promo
    ? `কোড ${promo.code} লিখলে ${promo.type === 'percent' ? promo.amount + '%' : promo.amount + ' টাকা'} ছাড়`
    : 'এই সপ্তাহে বিশেষ দাম';
  const text = tpl
    .replace(/\{name\}/gi, name)
    .replace(/\{product\}/gi, prod ? prod.name : 'আমাদের প্রোডাক্ট')
    .replace(/\{price\}/gi, prod ? String(prod.askingPrice) : '')
    .replace(/\{offer\}/gi, offer)
    .replace(/\{code\}/gi, promo ? promo.code : '');
  const images = prod ? getProductImagesToSend([prod.id]).map((u) => resolvePublicImageUrl(u)).filter((u) => /^https?:/.test(u)).slice(0, 2) : [];
  const lastCust = [...(session.history || [])].reverse().find((h) => h.role === 'user');
  const hoursSince = lastCust ? (Date.now() - new Date(lastCust.timestamp).getTime()) / 3600000 : 9999;
  res.json({ success: true, text, images, channel: session.channel, hoursSince });
});

app.post('/api/campaigns/send', async (req, res) => {
  const { title = 'Retargeting Campaign', recipientKeys = [], messageTemplate = '', productId = '' } = req.body || {};
  if (!Array.isArray(recipientKeys) || recipientKeys.length === 0) {
    return res.status(400).json({ success: false, error: 'Select at least 1 customer.' });
  }
  if (!messageTemplate.trim()) {
    return res.status(400).json({ success: false, error: 'Campaign message is required.' });
  }

  let productImgUrl = '';
  if (productId) {
    const imgs = getProductImagesToSend([productId]);
    productImgUrl = imgs[0] || '';
  }

  let sent = 0;
  let failed = 0;
  const errors = [];
  const waQueued = [];

  for (const key of recipientKeys) {
    const s = db.sessions[key];
    if (!s || !s.senderId) continue;

    const firstName = (s.customerName || 'আপু/ভাইয়া').split(' ')[0];
    if (s.channel === 'whatsapp') {
      if (!String(s.senderId).includes('@')) {
        failed++;
        errors.push(`${s.customerName || s.senderId}: পুরানো (Botcake) WhatsApp চ্যাট — এখান থেকে পাঠানো যায় না।`);
        continue;
      }
      const lastFromCustomer = [...(s.history || [])].reverse().find((h) => h.role === 'user');
      const lastTs = lastFromCustomer ? new Date(lastFromCustomer.timestamp).getTime() : 0;
      if (!lastTs || Date.now() - lastTs > 60 * 24 * 60 * 60 * 1000) {
        failed++;
        errors.push(`${s.customerName || s.senderId}: ৬০ দিনের বেশি কথা হয়নি — ব্যান এড়াতে বাদ দেওয়া হলো।`);
        continue;
      }
      waQueued.push(key);
      continue;
    }

    const finalMsg = await groqPersonalize(messageTemplate, firstName);

    try {
      const isSimulated = String(s.senderId).startsWith('dashboard-') || String(s.senderId).startsWith('live-test') || String(s.senderId).startsWith('quota-');
      if (!isSimulated) {
        if (s.channel === 'messenger') {
          await sendMessengerText(s.senderId, finalMsg);
          if (productImgUrl && /^https?:\/\//i.test(productImgUrl)) {
            await sendMessengerImage(s.senderId, productImgUrl).catch(() => {});
          }
        } else if (s.channel === 'instagram') {
          await sendInstagramMessage(s.senderId, finalMsg, productImgUrl || null);
        } else if (s.channel === 'whatsapp') {
          await sendWhatsAppMessage(s.senderId, finalMsg, productImgUrl || null);
        }
      }
      appendSessionHistory(s, 'model', finalMsg, { imageUrl: productImgUrl || null, senderType: 'ai' });
      sent++;
    } catch (err) {
      failed++;
      const reason = err.response?.data?.error?.message || err.message;
      errors.push(`${s.customerName || s.senderId}: ${reason}`);
    }

    // Gentle pacing delay to protect Facebook Page reputation
    await new Promise((r) => setTimeout(r, 450));
  }

  const record = {
    id: `CMP-${crypto.randomInt(1000, 9999)}`,
    title: String(title).trim(),
    sentAt: new Date().toISOString(),
    targeted: recipientKeys.length,
    sent,
    failed,
    messagePreview: messageTemplate.slice(0, 140),
    waPending: waQueued.length,
  };
  if (!Array.isArray(db.campaigns)) db.campaigns = [];
  db.campaigns.unshift(record);
  if (db.campaigns.length > 30) db.campaigns = db.campaigns.slice(0, 30);
  saveData();

  if (waQueued.length) {
    for (const key of waQueued) {
      waCampaignQueue.push({ key, template: messageTemplate, imageUrl: /^https?:\/\//i.test(productImgUrl) ? productImgUrl : '', campaignId: record.id });
    }
    runWaCampaignQueue().catch((err) => console.error('[WA Campaign]', err.message));
    const mins = Math.ceil((waQueued.length * 40) / 60);
    errors.unshift(
      `WhatsApp: ${waQueued.length} জনকে একজন একজন করে ২০–৪৫ সেকেন্ড পরপর পাঠানো হচ্ছে (প্রায় ${mins} মিনিট লাগবে, দিনে সর্বোচ্চ ${WA_CAMPAIGN_DAILY_MAX} জন)।`
    );
  }

  res.json({ success: true, record, errors, waQueued: waQueued.length });

});

// Upload product image OR ad video directly from device (saved in public/uploads/)
// Raw binary upload for ad videos/photos (avoids the ~33% base64 bloat + double
// in-memory buffering that made large phone-recorded ad videos fail/crash via the
// base64 JSON endpoint below). Client sends the file bytes directly as the body.
app.post(
  '/api/upload-ad-media',
  express.raw({ type: ['video/*', 'image/*'], limit: '80mb' }),
  (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ success: false, error: 'No media file received.' });
    }
    const contentType = req.headers['content-type'] || 'video/mp4';
    const mediaKind = contentType.startsWith('image/') ? 'prod' : 'ad';
    const extFromType = (contentType.split('/')[1] || 'mp4').toLowerCase().replace('quicktime', 'mov').replace(/[^a-z0-9]/g, '') || 'mp4';
    const safeName = `${mediaKind}-${Date.now()}-${crypto.randomInt(1000, 9999)}.${extFromType}`;
    const outPath = path.join(UPLOADS_DIR, safeName);
    try {
      fs.writeFileSync(outPath, req.body);
      persist.saveUpload(safeName, req.body, contentType).catch((err) => console.error('[Uploads] MongoDB save failed:', err.message));
      res.json({ success: true, url: `/uploads/${safeName}`, mediaKind: contentType.startsWith('image/') ? 'image' : 'video' });
    } catch (err) {
      console.error('[Uploads] Raw upload failed:', err.message);
      res.status(500).json({ success: false, error: 'সার্ভারে ফাইল সেভ করতে ব্যর্থ হয়েছে।' });
    }
  }
);

app.post('/api/upload-image', (req, res) => {
  const { dataUrl, filename = 'media.jpg' } = req.body || {};
  if (!dataUrl || typeof dataUrl !== 'string' || (!dataUrl.startsWith('data:image/') && !dataUrl.startsWith('data:video/'))) {
    return res.status(400).json({ success: false, error: 'Valid image or video file is required.' });
  }
  const match = dataUrl.match(/^data:(image|video)\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) return res.status(400).json({ success: false, error: 'Invalid media encoding.' });

  const mediaKind = match[1];
  const ext = match[2].toLowerCase().replace('jpeg', 'jpg').replace('quicktime', 'mov').replace(/[^a-z0-9]/g, '') || (mediaKind === 'video' ? 'mp4' : 'jpg');
  const safeName = `${mediaKind === 'video' ? 'ad' : 'prod'}-${Date.now()}-${crypto.randomInt(1000, 9999)}.${ext}`;
  const outPath = path.join(UPLOADS_DIR, safeName);
  const buffer = Buffer.from(match[3], 'base64');
  fs.writeFileSync(outPath, buffer);
  persist
    .saveUpload(safeName, buffer, `${mediaKind}/${match[2].toLowerCase()}`)
    .catch((err) => console.error('[Uploads] MongoDB save failed:', err.message));

  res.json({ success: true, url: `/uploads/${safeName}`, mediaKind, filename });
});

// ONE-TIME Ad Video / Photo Visual Indexing (Saves compact text fingerprint so AI NEVER re-scans video!)
app.post('/api/analyze-ad-media', async (req, res) => {
  const { mediaUrl, productName = '' } = req.body || {};
  const apiKey = pickGeminiKey();
  if (!apiKey) return res.status(400).json({ success: false, error: 'Gemini API Key is required.' });
  if (!mediaUrl || !mediaUrl.startsWith('/uploads/')) {
    return res.status(400).json({ success: false, error: 'Upload an ad video or image first.' });
  }

  const filePath = path.join(__dirname, 'public', mediaUrl.replace(/^\/+/, ''));
  if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, error: 'Uploaded file not found.' });

  try {
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
    const mimeType = mimeMap[ext] || 'video/mp4';
    const stat = fs.statSync(filePath);
    const ai = new GoogleGenAI({ apiKey });

    const prompt =
      `You are indexing a Facebook Ad video/image ONCE for the product "${productName || 'BABUTA Baby Product'}". ` +
      `Write a compact, ultra-clear visual fingerprint (max 45 words) describing the product's exact visual appearance, colors shown, hood/belt/design details, packaging/background scenes, and any Bangla/English text shown in the ad — so in the future you can instantly recognize any customer screenshot from this ad without re-watching the video!`;

    // Gemini's inline-data path chokes on real ad videos (anything past ~15-20MB,
    // which most phone-recorded Facebook ad videos are). Above that size, upload
    // through Gemini's Files API instead -- it supports much larger files and
    // just needs a short wait while Google finishes processing the video.
    const INLINE_SIZE_LIMIT = 15 * 1024 * 1024; // 15MB
    let mediaPart;

    if (stat.size > INLINE_SIZE_LIMIT) {
      let uploaded = await ai.files.upload({ file: filePath, config: { mimeType } });
      const startedAt = Date.now();
      while (uploaded.state === 'PROCESSING') {
        if (Date.now() - startedAt > 120000) {
          throw new Error('ভিডিও প্রসেস করতে অনেক সময় লাগছে। একটু পরে আবার চেষ্টা করুন।');
        }
        await new Promise((r) => setTimeout(r, 4000));
        uploaded = await ai.files.get({ name: uploaded.name });
      }
      if (uploaded.state === 'FAILED') {
        throw new Error('Gemini ভিডিও ফাইলটি প্রসেস করতে পারেনি। ফাইলটি অন্য ফরম্যাটে (mp4) চেষ্টা করুন।');
      }
      mediaPart = { fileData: { fileUri: uploaded.uri, mimeType: uploaded.mimeType || mimeType } };
    } else {
      const fileBuf = fs.readFileSync(filePath);
      mediaPart = { inlineData: { data: fileBuf.toString('base64'), mimeType } };
    }

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [mediaPart, prompt],
    });

    const fingerprint = (response.text || '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
    res.json({ success: true, fingerprint });
  } catch (err) {
    console.error('[Ad-Index] Failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// AI Training Rules CRUD
app.post('/api/training', (req, res) => {
  const { trigger, reply, active = true } = req.body || {};
  if (!trigger || !reply) {
    return res.status(400).json({ success: false, error: 'Both customer question and AI reply are required.' });
  }
  const rule = {
    id: `train-${Date.now()}-${crypto.randomInt(100, 999)}`,
    trigger: String(trigger).trim(),
    reply: String(reply).trim(),
    active: Boolean(active),
    source: 'manual',
  };
  if (!Array.isArray(db.trainingRules)) db.trainingRules = [];
  db.trainingRules.unshift(rule);
  saveData();
  res.json({ success: true, rule });
});

app.put('/api/training/:id', (req, res) => {
  if (!Array.isArray(db.trainingRules)) db.trainingRules = [];
  const idx = db.trainingRules.findIndex((r) => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, error: 'Rule not found.' });
  const { trigger, reply, active } = req.body || {};
  db.trainingRules[idx] = {
    ...db.trainingRules[idx],
    trigger: trigger !== undefined ? String(trigger).trim() : db.trainingRules[idx].trigger,
    reply: reply !== undefined ? String(reply).trim() : db.trainingRules[idx].reply,
    active: active !== undefined ? Boolean(active) : db.trainingRules[idx].active,
  };
  saveData();
  res.json({ success: true, rule: db.trainingRules[idx] });
});

app.delete('/api/training/:id', (req, res) => {
  db.trainingRules = (db.trainingRules || []).filter((r) => r.id !== req.params.id);
  saveData();
  res.json({ success: true });
});

// ============================================================================
// SELF-TRAINING AI: automatically reads real past conversations once a day and
// proposes new Q&A training rules from patterns it noticed -- so the owner
// doesn't have to write every rule by hand. New rules always come in OFF
// (active:false), same as any rule he'd add manually, so nothing it invents
// can reach a live customer until he reviews it in the AI Training tab and
// flips it on himself.
// ============================================================================
const MAX_PENDING_SUGGESTIONS = 20;

function trainingTriggerIsDuplicate(trigger) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\u0980-\u09ffa-z0-9\s]/g, '').trim();
  const a = norm(trigger);
  if (!a) return true;
  return (db.trainingRules || []).some((r) => {
    const b = norm(r.trigger);
    if (!b) return false;
    return a === b || a.includes(b) || b.includes(a);
  });
}

async function runAutoTrainingLearn() {
  try {
    const apiKey = pickGeminiKey();
    if (!apiKey || !db.settings.aiReplyEnabled) return;

    const pendingSuggestions = (db.trainingRules || []).filter((r) => r.source === 'auto' && r.active === false);
    if (pendingSuggestions.length >= MAX_PENDING_SUGGESTIONS) {
      console.log('[Self-Training] Skipped — owner has unreviewed suggestions waiting already.');
      return;
    }

    // Only real customer questions from the last day or so, oldest-first so the
    // conversation flow (question -> what the AI actually replied) reads naturally.
    const cutoff = Date.now() - 36 * 60 * 60 * 1000;
    const recentLogs = (db.chatLogs || [])
      .filter((l) => new Date(l.timestamp).getTime() > cutoff && l.message && l.message.trim())
      .slice(0, 180)
      .reverse();
    if (recentLogs.length < 20) return; // not enough real conversation yet to learn anything from

    const transcript = recentLogs
      .map((l) => `${l.direction === 'in' ? 'CUSTOMER' : 'BABUTA_AI'}: ${l.message.replace(/\s+/g, ' ').slice(0, 300)}`)
      .join('\n');

    const existingTriggers = (db.trainingRules || []).map((r) => `- ${r.trigger}`).join('\n') || '(none yet)';

    const prompt =
      `You are reviewing real BABUTA (Bangladeshi baby-products shop) customer chat logs to find recurring customer ` +
      `questions worth turning into a reusable Q&A training rule for the sales AI. Rules already in place (do NOT repeat these):\n${existingTriggers}\n\n` +
      `Chat transcript (CUSTOMER = shopper, BABUTA_AI = the bot's existing reply):\n${transcript}\n\n` +
      `Propose at most 3 NEW training rules, only for questions that genuinely repeat across different customers and ` +
      `are not already covered above. Each reply must be grounded only in what you saw in this transcript or plain ` +
      `common sense for a Bangladeshi baby-products shop (delivery, sizing, bargaining tone) -- never invent a price, ` +
      `policy, or fact not visible here. Write both trigger and reply in natural Bangla, in BABUTA's existing warm/polite ` +
      `sales tone. If nothing genuinely new and repeating stands out, return an empty array. ` +
      `Respond with ONLY a raw JSON array, no markdown fences, like: [{"trigger":"...","reply":"..."}]`;

    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({ model: GEMINI_MODEL, contents: prompt });
    const raw = (response.text || '').trim().replace(/^```(json)?/i, '').replace(/```$/, '').trim();

    let proposed;
    try {
      proposed = JSON.parse(raw);
    } catch {
      console.warn('[Self-Training] Could not parse Gemini response, skipping this run.');
      return;
    }
    if (!Array.isArray(proposed) || !proposed.length) return;

    let added = 0;
    for (const p of proposed) {
      if (added + pendingSuggestions.length >= MAX_PENDING_SUGGESTIONS) break;
      const trigger = String(p?.trigger || '').trim();
      const reply = String(p?.reply || '').trim();
      if (!trigger || !reply || trainingTriggerIsDuplicate(trigger)) continue;
      db.trainingRules.unshift({
        id: `train-${Date.now()}-${crypto.randomInt(100, 999)}`,
        trigger,
        reply,
        active: false,
        source: 'auto',
        createdAt: new Date().toISOString(),
      });
      added++;
    }
    if (added > 0) {
      saveData();
      console.log(`[Self-Training] Added ${added} new suggested rule(s) for owner review.`);
    }
  } catch (err) {
    console.error('[Self-Training] Failed:', err.message);
  }
}

// First run shortly after boot, then once a day.
setTimeout(() => runAutoTrainingLearn().catch(() => {}), 10 * 60 * 1000);
setInterval(() => runAutoTrainingLearn().catch(() => {}), 24 * 60 * 60 * 1000);

// Human manual reply from Live Inbox
app.post('/api/inbox/reply', async (req, res) => {
  const { key, message, images = [] } = req.body || {};
  if (!key || !message) {
    return res.status(400).json({ success: false, error: 'Conversation key and message are required.' });
  }
  const session = db.sessions[key];
  if (!session) {
    return res.status(404).json({ success: false, error: 'Conversation not found.' });
  }

  let delivered = false;
  let deliveryError = null;

  try {
    if (session.senderId && !String(session.senderId).startsWith('dashboard-') && !String(session.senderId).startsWith('live-test')) {
      if (session.channel === 'messenger') {
        await sendMessengerText(session.senderId, message);
        delivered = true;
      } else if (session.channel === 'fb_comment') {
        if (session.recipientPsid) {
          await sendMessengerText(session.recipientPsid, message);
          delivered = true;
        } else {
          const dmRes = await sendFbCommentPrivateReply(session.commentId || session.senderId, message);
          if (dmRes?.recipientPsid) session.recipientPsid = dmRes.recipientPsid;
          delivered = true;
        }
      } else if (session.channel === 'instagram') {
        await sendInstagramMessage(session.senderId, message);
        delivered = true;
      } else if (session.channel === 'whatsapp') {
        await sendWhatsAppMessage(session.senderId, message);
        delivered = true;
      }
    }
    // Optional product photos with the owner's message
    if (delivered && Array.isArray(images) && images.length) {
      for (const url of images.filter((u) => /^https?:\/\//i.test(String(u))).slice(0, 3)) {
        if (session.channel === 'messenger') {
          const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
          await sendWithThreadControl(session.senderId, { attachment: { type: 'image', payload: { url, is_reusable: true } } }, token, { platform: 'messenger' });
        } else if (session.channel === 'instagram') {
          await sendInstagramMessage(session.senderId, null, url);
        } else if (session.channel === 'whatsapp') {
          await sendWhatsAppMessage(session.senderId, '', url);
        }
      }
    }
  } catch (err) {
    deliveryError = err.response?.data?.error?.message || err.message;
  }

  appendSessionHistory(session, 'model', message, { senderType: 'human', imageUrl: (Array.isArray(images) && images[0]) || null });
  addChatLog({
    channel: session.channel,
    senderId: session.senderId,
    senderName: session.customerName || session.senderId,
    direction: 'out',
    message,
    meta: { senderType: 'human', delivered, deliveryError },
  });

  res.json({ success: true, delivered, deliveryError });
});

// 1-Click Send AI Call Link (Busy / Missed Call message) to any customer in Inbox
app.post('/api/inbox/send-call-link', async (req, res) => {
  const { key } = req.body || {};
  const session = db.sessions[key];
  if (!session) return res.status(404).json({ success: false, error: 'Conversation not found' });

  const msg = buildMissedCallMessage(session.customerName || '', session.senderId);
  let delivered = false;
  try {
    if (session.channel === 'messenger' && !String(session.senderId).startsWith('dashboard-') && !String(session.senderId).startsWith('live-test')) {
      await sendMessengerText(session.senderId, msg);
      delivered = true;
    } else if (session.channel === 'whatsapp') {
      await sendWhatsAppMessage(session.senderId, msg);
      delivered = true;
    } else if (session.channel === 'instagram') {
      await sendInstagramMessage(session.senderId, msg);
      delivered = true;
    }
  } catch (err) {
    return res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }

  appendSessionHistory(session, 'model', msg, { senderType: 'ai' });
  addChatLog({
    channel: session.channel,
    senderId: session.senderId,
    senderName: session.customerName || session.senderId,
    direction: 'out',
    message: msg,
    meta: { type: 'ai_call_link', delivered },
  });
  res.json({ success: true, delivered, message: msg });
});

// Toggle AI Pause / Human Takeover for a specific conversation
app.delete('/api/inbox/:key', (req, res) => {
  const key = String(req.params.key || '');
  if (!db.sessions[key]) return res.status(404).json({ success: false, error: 'Conversation not found.' });
  delete db.sessions[key];
  saveData();
  res.json({ success: true });
});

app.post('/api/inbox/toggle-ai', (req, res) => {
  const { key, aiPaused } = req.body || {};
  const session = db.sessions[key];
  if (!session) return res.status(404).json({ success: false, error: 'Conversation not found.' });
  session.aiPaused = Boolean(aiPaused);
  saveData();
  res.json({ success: true, aiPaused: session.aiPaused });
});

// Sync real Facebook Page Inbox conversations via Graph API
// Fetch customer profile pictures (Messenger / Instagram via the Page token, WhatsApp via the linked device).
let enrichingPics = false;
async function enrichProfilePics() {
  if (enrichingPics) return;
  enrichingPics = true;
  try {
    const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
    const stale = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const todo = Object.values(db.sessions).filter(
      (s) => !/^(dashboard-|live-test|quota-)/.test(String(s.senderId)) && (!s.profilePic || (s.profilePicAt || 0) < stale)
    );
    let n = 0;
    for (const s of todo.slice(0, 150)) {
      try {
        let pic = '';
        if (s.channel === 'whatsapp' && String(s.senderId).includes('@')) {
          pic = await waWeb.getProfilePic(String(s.senderId));
        } else if (token && (s.channel === 'messenger' || s.channel === 'instagram')) {
          const fields = s.channel === 'instagram' ? 'name,username,profile_pic' : 'name,profile_pic';
          const r = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/${s.senderId}`, {
            params: { fields, access_token: token },
            timeout: 10000,
          });
          pic = r.data?.profile_pic || '';
          if (!s.customerName || /^Customer|^FB Customer/.test(s.customerName)) {
            s.customerName = r.data?.name || r.data?.username || s.customerName;
          }
        }
        s.profilePicAt = Date.now();
        if (pic) {
          s.profilePic = pic;
          n++;
        }
      } catch (_) {
        s.profilePicAt = Date.now();
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (n) console.log(`[ProfilePics] updated ${n} customer photos`);
    saveData();
  } finally {
    enrichingPics = false;
  }
}

// Diagnostics: which Facebook permissions the token has, and why names/photos fail.
app.get('/api/fb/diag', async (req, res) => {
  const out = {};
  const g = (path, params) =>
    axios
      .get(`https://graph.facebook.com/${GRAPH_API_VERSION}/${path}`, { params, timeout: 12000 })
      .then((r) => r.data)
      .catch((e) => ({ error: e.response?.data?.error?.message || e.message }));
  const userTok = String(db.settings.fbPageToken || process.env.FB_PAGE_TOKEN || '').trim();
  const pageTok = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  const perms = await g('me/permissions', { access_token: userTok });
  out.permissions = Array.isArray(perms.data) ? perms.data.filter((p) => p.status === 'granted').map((p) => p.permission) : perms;
  const m = Object.values(db.sessions).find((x) => x.channel === 'messenger' && !x.profilePic && /^\d+$/.test(String(x.senderId)));
  if (m) out.profileTest = await g(String(m.senderId), { fields: 'name,profile_pic', access_token: pageTok });
  const c = (db.comments || []).find((x) => /facebook user/i.test(x.senderName || ''));
  if (c) out.commentTest = await g(c.id, { fields: 'from,message', access_token: pageTok });
  res.json(out);
});

app.post('/api/sync-facebook', async (req, res) => {
  if (!resolvedPageToken.checkedAt || Date.now() - resolvedPageToken.checkedAt > 60 * 60 * 1000) await resolvePageToken().catch(() => {});
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) {
    return res.status(400).json({ success: false, error: 'Facebook Page Access Token is missing.' });
  }
  try {
    const meRes = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me`, {
      params: { fields: 'id,name', access_token: token },
      timeout: 12000,
    });
    const pageId = meRes.data?.id;
    const pageName = meRes.data?.name || 'BABUTA Page';

    let syncedCount = 0;
    for (const platform of ['messenger', 'instagram']) {
    let items = [];
    let igUserId = '';
    try {
      if (platform === 'instagram') {
        const pg = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me`, {
          params: { fields: 'instagram_business_account', access_token: token },
          timeout: 12000,
        });
        igUserId = pg.data?.instagram_business_account?.id || '';
      }
      const convRes = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/conversations`, {
        params: {
          platform,
          fields: 'id,updated_time,participants,messages.limit(20){id,message,from,created_time}',
          limit: 50,
          access_token: token,
        },
        timeout: 20000,
      });
      items = convRes.data?.data || [];
    } catch (err) {
      if (platform === 'messenger') throw err;
      console.warn('[Sync] Instagram conversations not available:', err.response?.data?.error?.message || err.message);
      continue;
    }
    const shopIds = new Set([pageId, igUserId].filter(Boolean));

    for (const conv of items) {
      const participants = conv.participants?.data || [];
      const customer = participants.find((p) => !shopIds.has(p.id)) || participants[0];
      if (!customer?.id) continue;

      const session = getOrCreateSession(platform, customer.id, customer.name || customer.username || 'Customer');
      if (customer.name || customer.username) session.customerName = customer.name || customer.username;

      const msgs = (conv.messages?.data || []).slice().reverse();
      if (msgs.length > 0) {
        session.history = msgs
          .filter((m) => m.message)
          .map((m) => {
            const isPage = shopIds.has(m.from?.id);
            return {
              role: isPage ? 'model' : 'user',
              text: m.message,
              timestamp: m.created_time || new Date().toISOString(),
              senderType: isPage ? 'ai' : 'customer',
            };
          });
        const lastTs = msgs[msgs.length - 1]?.created_time;
        session.lastInteractionAt = lastTs ? new Date(lastTs).getTime() : Date.now();
        syncedCount++;
      }
    }
    }

    saveData();
    enrichProfilePics().catch((e) => console.warn('[ProfilePics]', e.message));
    res.json({ success: true, pageName, syncedCount });
  } catch (err) {
    const fbErr = err.response?.data?.error?.message || err.message;
    res.status(400).json({ success: false, error: fbErr });
  }
});

app.post('/api/settings', async (req, res) => {
  const incoming = req.body || {};
  const allowedKeys = [
    'aiReplyEnabled',
    'voiceReplyEnabled',
    'commentReplyEnabled',
    'autoSteadfast',
    'verifyToken',
    'adminPassword',
    'geminiApiKey',
    'groqApiKey',
    'fbPageToken',
    'igAccessToken',
    'waAccessToken',
    'waPhoneNumberId',
    'steadfastApiKey',
    'steadfastSecretKey',
    'dhakaDeliveryCharge',
    'outsideDhakaDeliveryCharge',
    'followUpMinutes',
    'publicBaseUrl',
    'customInstructions',
    'autoAnswerCalls',
    'autoHideNegativeComments',
    'telegramBotToken',
    'telegramChatId',
    'ntfyTopic',
    'ownerAlertPhone',
    'smsApiKey',
    'smsSenderId',
    'ownerMessengerPsid',
    'vapiApiKey',
    'vapiPhoneNumberId',
    'appSecret',
    'geminiSaveModeAt',
    'communityLink',
    'offerTemplate',
  ];

  for (const key of allowedKeys) {
    if (incoming[key] !== undefined) {
      if (['dhakaDeliveryCharge', 'outsideDhakaDeliveryCharge', 'followUpMinutes', 'geminiSaveModeAt'].includes(key)) {
        db.settings[key] = Number(incoming[key]) || 0;
      } else if (['aiReplyEnabled', 'voiceReplyEnabled', 'commentReplyEnabled', 'autoSteadfast', 'autoAnswerCalls', 'autoHideNegativeComments'].includes(key)) {
        db.settings[key] = Boolean(incoming[key]);
      } else {
        db.settings[key] = String(incoming[key]).trim();
      }
    }
  }

  saveData();
  if (incoming.fbPageToken !== undefined) await resolvePageToken().catch(() => {});
  res.json({ success: true, settings: db.settings });
});

// Smart Fallback Parser: converts plain-text ChatGPT product info into structured Master Biodata JSON
app.post('/api/parse-product-text', async (req, res) => {
  const { rawText } = req.body || {};
  if (!rawText || !String(rawText).trim()) {
    return res.status(400).json({ success: false, error: 'Paste text first.' });
  }
  const apiKey = pickGeminiKey();
  if (!apiKey) return res.status(400).json({ success: false, error: 'Gemini API key missing.' });

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = `Extract all product biodata from the text below into a strict JSON object with these exact keys (use "" for missing text fields and 0 for missing numbers):
{"name":"","sku":"","category":"","brandOrigin":"","stockStatus":"In Stock","gender":"Unisex (Baby Boy & Girl)","askingPrice":0,"lowestPrice":0,"mrpPrice":0,"comboOffer":"","wholesalePrice":"","sizes":"","ageGroup":"","season":"","dimensions":"","weightGsm":"","fabric":"","innerLining":"","padding":"","closureStyle":"","includedItems":"","notIncluded":"","washCare":"","colors":"","sellingPoints":"","productFaq":"","returnPolicy":"","details":""}

TEXT:
${String(rawText).slice(0, 8000)}`;

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [prompt],
      config: { responseMimeType: 'application/json', temperature: 0.1 },
    });
    const parsed = parseJsonSafely(response.text || '');
    if (!parsed) return res.status(400).json({ success: false, error: 'Could not parse text.' });
    res.json({ success: true, data: parsed });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Products CRUD (Master Product Biodata + Color-Mapped Photos + 1-Time Ad Video Index)
function normalizeProductPayload(b, existing = {}) {
  const ask = b.askingPrice !== undefined ? Number(b.askingPrice) : existing.askingPrice || 0;
  const low = b.lowestPrice !== undefined ? Math.min(ask, Number(b.lowestPrice) || ask) : existing.lowestPrice || ask;
  const imgArr = Array.isArray(b.images) ? b.images.filter(Boolean) : existing.images || [];
  const cvArr = Array.isArray(b.colorVariants)
    ? b.colorVariants
        .filter((v) => v && (v.color || (Array.isArray(v.images) && v.images.length) || v.imageUrl))
        .map((v) => {
          const vImgs = Array.isArray(v.images)
            ? v.images.filter(Boolean)
            : v.imageUrl
            ? [String(v.imageUrl).trim()]
            : [];
          return {
            color: String(v.color || '').trim(),
            stock: String(v.stock || 'In Stock').trim(),
            price: Number(v.price) || 0,
            images: vImgs,
            imageUrl: vImgs[0] || '',
          };
        })
    : existing.colorVariants || [];

  const str = (key, def = '') => (b[key] !== undefined ? String(b[key] || '').trim() : existing[key] ?? def);
  const derivedColors = str('colors') || [...new Set(cvArr.map((v) => v.color).filter(Boolean))].join(', ');
  const firstVarImg = cvArr.find((v) => v.imageUrl)?.imageUrl || '';

  return {
    id: existing.id || `prod-${Date.now()}-${crypto.randomInt(100, 999)}`,
    name: str('name'),
    sku: str('sku'),
    category: str('category', 'Baby Product') || 'Baby Product',
    brandOrigin: str('brandOrigin', 'BABUTA'),
    stockStatus: str('stockStatus', 'In Stock') || 'In Stock',
    gender: str('gender', 'Unisex'),
    askingPrice: ask,
    lowestPrice: low,
    buyingCost: b.buyingCost !== undefined ? Number(b.buyingCost) || 0 : existing.buyingCost || 0,
    packagingCost: b.packagingCost !== undefined ? Number(b.packagingCost) || 0 : existing.packagingCost || 0,
    samePriceAllColors: b.samePriceAllColors !== undefined ? Boolean(b.samePriceAllColors) : existing.samePriceAllColors !== false,
    mrpPrice: b.mrpPrice !== undefined ? Number(b.mrpPrice) || 0 : existing.mrpPrice || 0,
    comboOffer: str('comboOffer'),
    wholesalePrice: str('wholesalePrice'),
    sizes: str('sizes'),
    ageGroup: str('ageGroup'),
    dimensions: str('dimensions'),
    weightGsm: str('weightGsm'),
    season: str('season'),
    fabric: str('fabric'),
    innerLining: str('innerLining'),
    padding: str('padding'),
    closureStyle: str('closureStyle'),
    includedItems: str('includedItems'),
    notIncluded: str('notIncluded'),
    washCare: str('washCare'),
    colors: derivedColors,
    imageUrl: str('imageUrl') || firstVarImg || imgArr[0] || '',
    images: imgArr,
    colorVariants: cvArr,
    adVideoUrl: str('adVideoUrl'),
    adVisualFingerprint: str('adVisualFingerprint'),
    sellingPoints: str('sellingPoints'),
    productFaq: str('productFaq'),
    returnPolicy: str('returnPolicy'),
    details: str('details'),
  };
}

app.post('/api/products', (req, res) => {
  const b = req.body || {};
  if (!b.name || !b.askingPrice) {
    return res.status(400).json({ error: 'Product name and asking price are required.' });
  }
  const product = normalizeProductPayload(b);
  db.products.push(product);
  saveData();
  res.json({ success: true, product });
});

app.put('/api/products/:id', (req, res) => {
  const idx = db.products.findIndex((p) => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Product not found.' });

  db.products[idx] = normalizeProductPayload(req.body || {}, db.products[idx]);
  saveData();
  res.json({ success: true, product: db.products[idx] });
});

app.delete('/api/products/:id', (req, res) => {
  const before = db.products.length;
  db.products = db.products.filter((p) => p.id !== req.params.id);
  if (db.products.length === before) {
    return res.status(404).json({ error: 'Product not found.' });
  }
  saveData();
  res.json({ success: true });
});

// Presswayy-style AI Chat Summary for any conversation
app.post('/api/inbox/summarize', async (req, res) => {
  const { key } = req.body || {};
  const session = db.sessions[key];
  if (!session || !session.history || session.history.length === 0) {
    return res.status(400).json({ success: false, error: 'No messages to summarize.' });
  }
  const lines = session.history
    .slice(-20)
    .map((m) => `${m.role === 'user' ? 'Customer' : 'BABUTA AI'}: ${m.text}`)
    .join('\n');

  try {
    const apiKey = pickGeminiKey();
    const groqKey = orderedGroqKeys()[0] || '';
    let summary = '';
    const prompt = `Summarize this Bangladeshi e-commerce customer chat for the shop owner in 3 short Bengali bullet points (প্রোডাক্ট আগ্রহ, দাম/বাজেট, এবং বর্তমান অবস্থা/পরবর্তী করণীয়). Do NOT use ** markdown stars:\n\n${lines}`;

    if (apiKey) {
      const ai = new GoogleGenAI({ apiKey });
      try {
        const r = await ai.models.generateContent({ model: GEMINI_MODEL, contents: [prompt] });
        summary = (r.text || '').replace(/\*\*/g, '').trim();
      } catch {
        const r2 = await ai.models.generateContent({ model: 'gemini-2.5-flash-lite', contents: [prompt] });
        summary = (r2.text || '').replace(/\*\*/g, '').trim();
      }
    } else if (groqKey) {
      summary = await callGroqFallback('Respond in plain Bengali bullet points without JSON.', prompt);
    }

    session.chatSummary = summary || 'সামারি তৈরি করা যায়নি।';
    saveData();
    res.json({ success: true, summary: session.chatSummary });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Export Orders as CSV (Excel-compatible UTF-8 BOM)
app.get('/api/orders/export/csv', (req, res) => {
  const headers = ['Order ID', 'Date', 'Channel', 'Customer Name', 'Phone', 'Address', 'Product', 'Size', 'Color', 'Qty', 'Product Price', 'Delivery', 'Total COD', 'Status', 'Steadfast CID'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = db.orders.map((o) => [
    o.id,
    o.createdAt,
    o.channel,
    o.customerName,
    o.phone,
    o.address,
    o.productName,
    o.size,
    o.color,
    o.quantity,
    o.productPrice,
    o.deliveryCharge,
    o.totalCod,
    o.status,
    o.steadfastConsignmentId || '',
  ].map(esc).join(','));

  const csv = '\uFEFF' + [headers.map(esc).join(','), ...rows].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="babuta-orders-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
});

// Bulk Send all unsent Confirmed orders to Steadfast (skips Cancelled and flagged Manual Review orders)
app.post('/api/orders/bulk-steadfast', async (req, res) => {
  const targets = db.orders.filter(
    (o) => o.status !== 'Cancelled' && o.status !== 'Manual Review' && !o.steadfastConsignmentId
  );
  if (targets.length === 0) {
    return res.json({ success: true, sent: 0, failed: 0, message: 'No pending orders to send.' });
  }
  let sent = 0;
  let failed = 0;
  const errors = [];
  for (const order of targets) {
    try {
      await sendOrderToSteadfast(order);
      sent++;
    } catch (err) {
      failed++;
      errors.push(`${order.id}: ${err.message}`);
    }
  }
  res.json({ success: true, sent, failed, errors });
});

// Orders Actions
app.post('/api/orders/:id/steadfast', async (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  try {
    const result = await sendOrderToSteadfast(order);
    res.json({ success: true, order, steadfast: result });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.response?.data?.message || err.message || 'Steadfast API error',
    });
  }
});

app.patch('/api/orders/:id/status', (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const { status } = req.body || {};
  if (status) {
    order.status = String(status);
    saveData();
  }
  res.json({ success: true, order });
});

// Edit an existing order's details (color, size, product, customer info, etc.) --
// for correcting a mistake after the order was already created, without having
// to delete and recreate it (which would also lose its Steadfast consignment).
app.patch('/api/orders/:id', (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const b = req.body || {};
  const editableFields = [
    'customerName',
    'phone',
    'address',
    'productName',
    'size',
    'color',
    'note',
  ];
  for (const field of editableFields) {
    if (b[field] !== undefined) order[field] = String(b[field]).trim();
  }
  if (b.phone !== undefined) order.phone = normalizeBdPhone(order.phone) || order.phone;
  if (b.quantity !== undefined) {
    const qty = Math.max(1, Number(b.quantity) || 1);
    order.quantity = qty;
  }
  if (b.productPrice !== undefined) order.productPrice = Number(b.productPrice) || order.productPrice;
  if (b.deliveryCharge !== undefined) order.deliveryCharge = Number(b.deliveryCharge) || order.deliveryCharge;
  // Keep totalCod consistent whenever price/qty/delivery changed.
  if (b.quantity !== undefined || b.productPrice !== undefined || b.deliveryCharge !== undefined) {
    order.totalCod = (Number(order.productPrice) || 0) * (Number(order.quantity) || 1) + (Number(order.deliveryCharge) || 0) - (Number(order.promoDiscount) || 0);
  }
  order.editedAt = new Date().toISOString();
  saveData();
  res.json({ success: true, order });
});

app.delete('/api/orders/:id', (req, res) => {
  const before = db.orders.length;
  db.orders = db.orders.filter((o) => o.id !== req.params.id);
  if (db.orders.length === before) {
    return res.status(404).json({ error: 'Order not found.' });
  }
  saveData();
  res.json({ success: true });
});

// ============================================================================
// হিসাব ও লাভ (PROFIT & LOSS)
// ============================================================================

// Daily ad spend / courier-return charges / misc expenses.
app.get('/api/expenses', (req, res) => {
  const { date, from, to } = req.query || {};
  let list = db.expenses || [];
  if (date) list = list.filter((e) => e.date === date);
  else if (from || to) {
    list = list.filter((e) => (!from || e.date >= from) && (!to || e.date <= to));
  }
  res.json({ expenses: list.slice().sort((a, b) => (a.date < b.date ? 1 : -1)) });
});

app.post('/api/expenses', (req, res) => {
  const b = req.body || {};
  const amount = Number(b.amount);
  if (!amount || amount <= 0) return res.status(400).json({ error: 'A valid amount is required.' });
  const type = ['ad_spend', 'return_charge', 'other'].includes(b.type) ? b.type : 'other';
  const entry = {
    id: `exp-${Date.now()}-${crypto.randomInt(100, 999)}`,
    date: /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : new Date().toISOString().slice(0, 10),
    type,
    amount,
    note: String(b.note || '').trim(),
    createdAt: new Date().toISOString(),
  };
  db.expenses = db.expenses || [];
  db.expenses.unshift(entry);
  saveData();
  res.json({ success: true, expense: entry });
});

app.delete('/api/expenses/:id', (req, res) => {
  const before = (db.expenses || []).length;
  db.expenses = (db.expenses || []).filter((e) => e.id !== req.params.id);
  if (db.expenses.length === before) return res.status(404).json({ error: 'Expense not found.' });
  saveData();
  res.json({ success: true });
});

// Computed P&L summary for one day (defaults to today, Asia/Dhaka date).
app.get('/api/pnl', (req, res) => {
  const date =
    /^\d{4}-\d{2}-\d{2}$/.test(req.query?.date) ? req.query.date : new Date().toISOString().slice(0, 10);

  const dayOrders = (db.orders || []).filter(
    (o) => (o.createdAt || '').slice(0, 10) === date && o.status !== 'Cancelled'
  );

  let revenue = 0;
  let productCost = 0;
  for (const o of dayOrders) {
    revenue += Number(o.totalCod) || 0;
    const prod =
      db.products.find((p) => p.id === o.productId) ||
      db.products.find((p) => (o.productName || '').toLowerCase().includes((p.name || '').toLowerCase().slice(0, 12)));
    const qty = Number(o.quantity) || 1;
    if (prod) {
      productCost += ((Number(prod.buyingCost) || 0) + (Number(prod.packagingCost) || 0)) * qty;
    }
  }

  const dayExpenses = (db.expenses || []).filter((e) => e.date === date);
  const adSpend = dayExpenses.filter((e) => e.type === 'ad_spend').reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const deliveryReturnLoss = dayExpenses
    .filter((e) => e.type === 'return_charge')
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const otherExpense = dayExpenses.filter((e) => e.type === 'other').reduce((s, e) => s + (Number(e.amount) || 0), 0);

  const netProfit = revenue - productCost - adSpend - deliveryReturnLoss - otherExpense;

  res.json({
    date,
    orderCount: dayOrders.length,
    revenue,
    productCost,
    adSpend,
    deliveryReturnLoss,
    otherExpense,
    netProfit,
  });
});

// Built-in Live AI Chat Simulator for Testing from Dashboard
app.post('/api/test-ai', async (req, res) => {
  const { message, senderId = 'dashboard-tester' } = req.body || {};
  if (!message) return res.status(400).json({ error: 'Message is required.' });

  addChatLog({
    channel: 'messenger',
    senderId,
    senderName: 'Test Customer',
    direction: 'in',
    message,
  });

  const session = getOrCreateSession('messenger', senderId);
  appendSessionHistory(session, 'user', message);

  try {
    const aiResult = await generateAiSalesReply({
      channel: 'messenger',
      senderId,
      userText: message,
    });
    const meta = await handleAiAction(aiResult, 'messenger', senderId);
    const imageUrls = getProductImagesToSend(aiResult.sendProductImages, aiResult.requestedColor || '');

    appendSessionHistory(session, 'model', aiResult.replyText);
    addChatLog({
      channel: 'messenger',
      senderId,
      senderName: 'Test Customer',
      direction: 'out',
      message: aiResult.replyText,
      imageUrl: imageUrls[0] || null,
      meta,
    });

    res.json({ success: true, aiResult, imageUrls, meta });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// AI CALL AGENT REST API
// ============================================================================

app.post('/api/calls/start', (req, res) => {
  const {
    callerName = 'Incoming Customer',
    phone = '',
    direction = 'inbound',
    requirePermission = !db.settings.autoAnswerCalls,
    orderId = null,
    orderSummary = '',
  } = req.body || {};

  const isRinging = Boolean(requirePermission) && direction === 'inbound';
  const callObj = {
    id: `CALL-${crypto.randomInt(1000, 9999)}`,
    channel: direction === 'outbound' ? 'phone_outbound' : 'voice_call',
    direction,
    callerId: phone || `caller-${Date.now()}`,
    callerName,
    phone,
    status: isRinging ? 'ringing' : 'active',
    startedAt: new Date().toISOString(),
    answeredAt: isRinging ? null : new Date().toISOString(),
    endedAt: null,
    orderId,
    orderSummary,
    transcript: [],
  };

  if (!isRinging) {
    const greeting = orderId
      ? `আসসালামু আলাইকুম ${callerName}! আমি বাবুটা থেকে বলছি। আপনার ${orderId} নম্বর অর্ডারটি কনফার্ম করার জন্য কল দিয়েছি। আপনার অর্ডারটি কি কনফার্ম করবো?`
      : 'আসসালামু আলাইকুম! বাবুটা-তে কল করার জন্য ধন্যবাদ। আমি বাবুটা এআই বলছি, বলুন কীভাবে সাহায্য করতে পারি?';
    callObj.transcript.push({
      speaker: 'ai',
      text: greeting,
      translation: orderId
        ? `Assalamu Alaikum! Calling from BABUTA to confirm order ${orderId}. Should we confirm it?`
        : 'Assalamu Alaikum! Thanks for calling BABUTA. How can I help you?',
      timestamp: new Date().toISOString(),
    });
  }

  if (!Array.isArray(db.callLogs)) db.callLogs = [];
  db.callLogs.unshift(callObj);
  if (db.callLogs.length > 50) db.callLogs = db.callLogs.slice(0, 50);
  saveData();

  res.json({ success: true, call: callObj });
});

app.post('/api/calls/:id/answer', (req, res) => {
  const call = (db.callLogs || []).find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ success: false, error: 'Call not found' });

  call.status = 'active';
  call.answeredAt = new Date().toISOString();
  const greeting =
    'আসসালামু আলাইকুম! বাবুটা-তে কল করার জন্য ধন্যবাদ। আমি বাবুটা এআই অ্যাসিস্ট্যান্ট বলছি, কোন প্রোডাক্টটির ব্যাপারে জানতে চাচ্ছেন বলুন?';
  call.transcript.push({
    speaker: 'ai',
    text: greeting,
    translation: 'Assalamu Alaikum! Thanks for calling BABUTA. Which product would you like to know about?',
    timestamp: new Date().toISOString(),
  });
  saveData();
  res.json({ success: true, call, greeting });
});

app.post('/api/calls/:id/decline', (req, res) => {
  const call = (db.callLogs || []).find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ success: false, error: 'Call not found' });
  call.status = 'declined';
  call.endedAt = new Date().toISOString();
  saveData();
  res.json({ success: true, call });
});

app.post('/api/calls/:id/end', async (req, res) => {
  const call = (db.callLogs || []).find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ success: false, error: 'Call not found' });
  call.status = 'completed';
  call.endedAt = new Date().toISOString();
  call.summary = await generatePostCallSummary(call);

  if (!Array.isArray(db.notifications)) db.notifications = [];
  db.notifications.unshift({
    id: `notif-${Date.now()}`,
    type: 'call_summary',
    callId: call.id,
    title: `📞 AI কল শেষ হয়েছে — ${call.callerName}`,
    summary: call.summary,
    timestamp: new Date().toISOString(),
    read: false,
  });
  if (db.notifications.length > 30) db.notifications = db.notifications.slice(0, 30);

  saveData();
  res.json({ success: true, call });
});

app.post('/api/notifications/clear', (req, res) => {
  (db.notifications || []).forEach((n) => (n.read = true));
  saveData();
  res.json({ success: true });
});

app.post('/api/calls/:id/turn', async (req, res) => {
  const call = (db.callLogs || []).find((c) => c.id === req.params.id);
  if (!call) return res.status(404).json({ success: false, error: 'Call not found' });

  const { text } = req.body || {};
  if (!text) return res.status(400).json({ success: false, error: 'Spoken text is required' });

  call.transcript.push({
    speaker: 'customer',
    text: String(text).trim(),
    timestamp: new Date().toISOString(),
  });
  saveData();

  try {
    const aiReply = await generateVoiceCallReply(call, text);
    call.transcript.push({
      speaker: 'ai',
      text: aiReply.spokenText,
      translation: aiReply.englishTranslation || '',
      timestamp: new Date().toISOString(),
    });

    let actionResult = null;
    if (aiReply.action === 'create_order' && aiReply.orderData) {
      actionResult = await handleAiAction(
        { action: 'create_order', orderData: aiReply.orderData },
        'voice_call',
        call.callerId
      );
      if (actionResult?.orderId) call.orderId = actionResult.orderId;
    } else if (aiReply.action === 'confirm_existing_order' && call.orderId) {
      const ord = db.orders.find((o) => o.id === call.orderId);
      if (ord && ord.status !== 'Sent to Steadfast') {
        ord.status = 'Call Verified';
        saveData();
      }
    } else if (aiReply.action === 'cancel_existing_order' && call.orderId) {
      const ord = db.orders.find((o) => o.id === call.orderId);
      if (ord) {
        ord.status = 'Cancelled';
        saveData();
      }
    }

    saveData();
    res.json({ success: true, call, aiReply, actionResult });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Outbound AI Call Confirmation for an Order (Vapi.ai real phone call OR browser call studio)
app.post('/api/orders/:id/ai-call', async (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ success: false, error: 'Order not found' });

  const vapiKey = getEffectiveKey('vapiApiKey', 'VAPI_API_KEY');
  const vapiPhoneId = getEffectiveKey('vapiPhoneNumberId', 'VAPI_PHONE_NUMBER_ID');

  const summary = `${order.productName} (${order.size || ''} ${order.color || ''}) - Total COD ${order.totalCod} BDT - Address: ${order.address}`;

  if (vapiKey && vapiPhoneId && order.phone) {
    try {
      const phoneE164 = '+88' + normalizeBdPhone(order.phone);
      const vapiRes = await axios.post(
        'https://api.vapi.ai/call',
        {
          phoneNumberId: vapiPhoneId,
          customer: { number: phoneE164, name: order.customerName },
          assistant: {
            firstMessage: `আসসালামু আলাইকুম ${order.customerName}, আমি বাবুটা থেকে বলছি। আপনার ${order.productName} অর্ডারটি কনফার্ম করার জন্য কল করেছি। মোট বিল ${order.totalCod} টাকা। অর্ডারটি কি কনফার্ম করবো?`,
            model: {
              provider: 'google',
              model: 'gemini-2.5-flash',
              messages: [
                {
                  role: 'system',
                  content: `You are BABUTA's polite Bengali order confirmation call agent. Confirm order ${order.id}: ${summary}. Keep replies very short in natural Bengali.`,
                },
              ],
            },
          },
        },
        { headers: { Authorization: `Bearer ${vapiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 }
      );

      const callObj = {
        id: `CALL-${crypto.randomInt(1000, 9999)}`,
        channel: 'vapi_phone',
        direction: 'outbound',
        callerId: phoneE164,
        callerName: order.customerName,
        phone: phoneE164,
        status: 'active',
        startedAt: new Date().toISOString(),
        answeredAt: new Date().toISOString(),
        endedAt: null,
        orderId: order.id,
        orderSummary: summary,
        vapiCallId: vapiRes.data?.id || null,
        transcript: [
          {
            speaker: 'ai',
            text: `Real outbound phone call placed to ${phoneE164} via Vapi.ai...`,
            timestamp: new Date().toISOString(),
          },
        ],
      };
      db.callLogs.unshift(callObj);
      saveData();
      return res.json({ success: true, mode: 'vapi', call: callObj });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: err.response?.data?.message || err.message || 'Vapi outbound call failed',
      });
    }
  }

  // Fallback: Launch live browser AI Call Confirmation session
  const callObj = {
    id: `CALL-${crypto.randomInt(1000, 9999)}`,
    channel: 'voice_outbound',
    direction: 'outbound',
    callerId: order.phone || order.id,
    callerName: order.customerName,
    phone: order.phone,
    status: 'active',
    startedAt: new Date().toISOString(),
    answeredAt: new Date().toISOString(),
    endedAt: null,
    orderId: order.id,
    orderSummary: summary,
    transcript: [
      {
        speaker: 'ai',
        text: `আসসালামু আলাইকুম ${order.customerName}! আমি বাবুটা থেকে বলছি। আপনার ${order.productName} অর্ডারটি কনফার্ম করার জন্য কল দিয়েছি। ডেলিভারি চার্জসহ মোট ${order.totalCod} টাকা। অর্ডারটি কি কনফার্ম করবো?`,
        translation: `Assalamu Alaikum ${order.customerName}! Calling from BABUTA to confirm your ${order.productName} order. Total COD ${order.totalCod} BDT. Should we confirm?`,
        timestamp: new Date().toISOString(),
      },
    ],
  };
  if (!Array.isArray(db.callLogs)) db.callLogs = [];
  db.callLogs.unshift(callObj);
  saveData();
  res.json({ success: true, mode: 'studio', call: callObj });
});

function pcmToWav(pcmBuffer, sampleRate = 24000, channels = 1, bitDepth = 16) {
  const byteRate = (sampleRate * channels * bitDepth) / 8;
  const blockAlign = (channels * bitDepth) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

// Unlimited Bangladeshi Neural Bangla TTS Endpoint (bn-BD-NabanitaNeural MP3)
app.post('/api/tts', async (req, res) => {
  const { text } = req.body || {};
  if (!text) return res.status(400).json({ error: 'Text is required' });

  try {
    const mp3 = await synthesizeBanglaMp3Buffer(text);
    if (!mp3) return res.status(500).json({ error: 'No audio generated' });
    res.set('Content-Type', 'audio/mpeg');
    res.send(mp3);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public Customer AI Voice Call Page
app.get('/call', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'call.html'));
});

// ============================================================================
// CONTENT TRAINING (SYNC FB POSTS/REELS + UPLOAD + 1-TIME AI VISUAL TRAINING)
// ============================================================================

app.post('/api/content/sync-fb', async (req, res) => {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) return res.status(400).json({ success: false, error: 'Facebook Page Token is missing.' });

  try {
    const [postRes, videoRes] = await Promise.allSettled([
      axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/posts`, {
        params: {
          fields: 'id,message,full_picture,created_time,permalink_url,attachments{media_type,type,url}',
          limit: 20,
          access_token: token,
        },
        timeout: 15000,
      }),
      axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/videos`, {
        params: {
          fields: 'id,description,title,picture,source,created_time,permalink_url',
          limit: 20,
          access_token: token,
        },
        timeout: 15000,
      }),
    ]);

    if (postRes.status === 'rejected' && videoRes.status === 'rejected') {
      const errMsg = postRes.reason?.response?.data?.error?.message || postRes.reason?.message || 'FB sync failed';
      return res.status(400).json({ success: false, error: errMsg });
    }

    const posts = postRes.status === 'fulfilled' ? postRes.value.data?.data || [] : [];
    const videos = videoRes.status === 'fulfilled' ? videoRes.value.data?.data || [] : [];

    if (!Array.isArray(db.trainedContent)) db.trainedContent = [];
    const existingIds = new Set(db.trainedContent.map((c) => c.fbPostId).filter(Boolean));
    let added = 0;

    for (const v of videos) {
      if (!v.id || existingIds.has(v.id)) continue;
      existingIds.add(v.id);
      db.trainedContent.unshift({
        id: `cnt-${Date.now()}-${crypto.randomInt(100, 999)}`,
        fbPostId: v.id,
        source: 'facebook',
        mediaType: 'reel',
        mediaUrl: v.picture || v.source || '',
        videoSourceUrl: v.source || '',
        caption: v.description || v.title || '(Facebook Reel / Video)',
        permalinkUrl: v.permalink_url ? (v.permalink_url.startsWith('http') ? v.permalink_url : 'https://facebook.com' + v.permalink_url) : '',
        createdAt: v.created_time || new Date().toISOString(),
        linkedProductId: '',
        visualMemory: '',
        trained: false,
      });
      added++;
    }

    for (const p of posts) {
      if (!p.id || existingIds.has(p.id)) continue;
      existingIds.add(p.id);
      const att = p.attachments?.data?.[0];
      const mediaType = /video|reel/i.test(att?.media_type || att?.type || '') ? 'reel' : 'photo';
      db.trainedContent.unshift({
        id: `cnt-${Date.now()}-${crypto.randomInt(100, 999)}`,
        fbPostId: p.id,
        source: 'facebook',
        mediaType,
        mediaUrl: p.full_picture || '',
        caption: p.message || '(No caption)',
        permalinkUrl: p.permalink_url || '',
        createdAt: p.created_time || new Date().toISOString(),
        linkedProductId: '',
        visualMemory: '',
        trained: false,
      });
      added++;
    }

    saveData();
    const totalFound = posts.length + videos.length;
    logActivity('content', `Synced Facebook Page Posts & Reels`, `Found ${posts.length} posts & ${videos.length} videos/reels (${added} new).`);
    res.json({ success: true, totalFound, postsCount: posts.length, videosCount: videos.length, added });
  } catch (err) {
    res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

app.post('/api/content/add', (req, res) => {
  const { mediaUrl, mediaType = 'photo', caption = '', linkedProductId = '' } = req.body || {};
  if (!mediaUrl) return res.status(400).json({ success: false, error: 'Upload a photo or video first.' });

  const item = {
    id: `cnt-${Date.now()}-${crypto.randomInt(100, 999)}`,
    fbPostId: null,
    source: 'upload',
    mediaType,
    mediaUrl,
    caption: String(caption || '').trim() || 'Uploaded Content',
    permalinkUrl: '',
    createdAt: new Date().toISOString(),
    linkedProductId: String(linkedProductId || ''),
    visualMemory: '',
    trained: false,
  };
  if (!Array.isArray(db.trainedContent)) db.trainedContent = [];
  db.trainedContent.unshift(item);
  saveData();
  res.json({ success: true, item });
});

app.post('/api/content/:id/train', async (req, res) => {
  const item = (db.trainedContent || []).find((c) => c.id === req.params.id);
  if (!item) return res.status(404).json({ success: false, error: 'Content item not found.' });

  const { linkedProductId } = req.body || {};
  if (linkedProductId !== undefined) item.linkedProductId = String(linkedProductId || '');

  const apiKey = pickGeminiKey();
  if (!apiKey) return res.status(400).json({ success: false, error: 'Gemini API Key is required.' });

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prod = db.products.find((p) => p.id === item.linkedProductId);
    const parts = [];

    if (item.mediaUrl) {
      if (item.mediaUrl.startsWith('/uploads/')) {
        const fp = path.join(__dirname, 'public', item.mediaUrl.replace(/^\/+/, ''));
        if (fs.existsSync(fp)) {
          const ext = path.extname(fp).toLowerCase();
          const mimeMap = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
          parts.push({ inlineData: { data: fs.readFileSync(fp).toString('base64'), mimeType: mimeMap[ext] || 'image/jpeg' } });
        }
      } else if (/^https?:\/\//i.test(item.mediaUrl)) {
        const imgPart = await downloadImageAsInlinePart(item.mediaUrl).catch(() => null);
        if (imgPart) parts.push(imgPart);
      }
    }

    parts.push(
      `Index this Facebook Post/Reel ONCE for BABUTA (${prod ? prod.name : 'Baby Product'}). Caption: "${item.caption.slice(0, 400)}". Write a compact 35-word visual & offer summary so future customer screenshots of this post/reel match instantly without re-scanning.`
    );

    const r = await ai.models.generateContent({ model: GEMINI_MODEL, contents: parts });
    item.visualMemory = (r.text || '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
    item.trained = true;
    saveData();
    logActivity('content', `Trained AI on ${item.mediaType}`, `${prod ? prod.name + ' • ' : ''}${item.visualMemory.slice(0, 100)}`);
    res.json({ success: true, item });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/content/:id', (req, res) => {
  db.trainedContent = (db.trainedContent || []).filter((c) => c.id !== req.params.id);
  saveData();
  res.json({ success: true });
});

// Bulk Summarize recent unsummarized chats for the Chat Summaries Hub
app.post('/api/insights/summarize-all', async (req, res) => {
  const apiKey = pickGeminiKey();
  if (!apiKey) return res.status(400).json({ success: false, error: 'Gemini API Key missing.' });

  const sessions = Object.values(db.sessions)
    .filter((s) => (s.history || []).length >= 2 && !s.chatSummary)
    .slice(0, 8);

  const ai = new GoogleGenAI({ apiKey });
  let count = 0;
  for (const s of sessions) {
    try {
      const lines = s.history.slice(-12).map((m) => `${m.role === 'user' ? 'Customer' : 'AI'}: ${m.text}`).join('\n');
      const r = await ai.models.generateContent({
        model: 'gemini-2.5-flash-lite',
        contents: [`Write a 1-line crisp Bengali summary of what this customer wanted, phone/price if mentioned, and next action (no ** stars):\n${lines}`],
      });
      s.chatSummary = (r.text || '').replace(/\*\*/g, '').trim();
      count++;
    } catch {}
  }
  saveData();
  logActivity('insights', `Generated ${count} AI Chat Summaries`, 'Updated Chat Summaries Hub');
  res.json({ success: true, summarized: count });
});

// ============================================================================
// FACEBOOK COMMENTS HUB (SYNC, PUBLIC REPLY, PRIVATE INBOX DM, HIDE, AI DRAFT)
// ============================================================================

async function syncFacebookCommentsInternal() {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) return { success: false, totalFound: 0, added: 0 };

  const meRes = await axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me`, {
    params: { fields: 'id,name', access_token: token },
    timeout: 10000,
  });
  const pageId = meRes.data?.id || '';

  const [postsRes, videosRes] = await Promise.all([
    axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/posts`, {
      params: {
        fields: 'id,message,full_picture,permalink_url,created_time,comments.order(reverse_chronological).limit(25){id,from,message,created_time,is_hidden,comments.limit(5){id,from,message,created_time}}',
        limit: 20,
        access_token: token,
      },
      timeout: 20000,
    }),
    axios.get(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/videos`, {
      params: {
        fields: 'id,description,picture,permalink_url,created_time,comments.order(reverse_chronological).limit(20){id,from,message,created_time,is_hidden,comments.limit(5){id,from,message,created_time}}',
        limit: 15,
        access_token: token,
      },
      timeout: 20000,
    }).catch(() => ({ data: { data: [] } })),
  ]);

  if (!Array.isArray(db.comments)) db.comments = [];
  const existingMap = new Map(db.comments.map((c) => [c.id, c]));
  let added = 0;
  let totalFound = 0;

  const sources = [
    ...(postsRes.data?.data || []).map((p) => ({
      id: p.id,
      caption: p.message || '(Facebook Post)',
      image: p.full_picture || '',
      url: p.permalink_url || `https://www.facebook.com/${p.id}`,
      comments: p.comments?.data || [],
    })),
    ...(videosRes.data?.data || []).map((v) => ({
      id: v.id,
      caption: v.description || '(Facebook Reel/Video)',
      image: v.picture || '',
      url: v.permalink_url ? (v.permalink_url.startsWith('http') ? v.permalink_url : `https://www.facebook.com${v.permalink_url}`) : `https://www.facebook.com/${v.id}`,
      comments: v.comments?.data || [],
    })),
  ];

  for (const p of sources) {
    const comments = p.comments;
    for (const c of comments) {
      if (!c.id || !c.message) continue;
      if (c.from?.id && pageId && c.from.id === pageId) continue;
      totalFound++;

      const repliesFromPage = (c.comments?.data || [])
        .filter((r) => r.from?.id === pageId || !r.from?.id)
        .map((r) => ({ text: r.message || '', by: 'page', at: r.created_time || new Date().toISOString() }));

      if (existingMap.has(c.id)) {
        const ex = existingMap.get(c.id);
        if (!ex.postCaption && p.caption) ex.postCaption = p.caption;
        if (!ex.postImage && p.image) ex.postImage = p.image;
        if (!ex.postUrl && p.url) ex.postUrl = p.url;
        if (c.is_hidden !== undefined) ex.hidden = Boolean(c.is_hidden);
        continue;
      }

      const newRec = {
        id: c.id,
        postId: p.id,
        postCaption: p.caption,
        postImage: p.image,
        postUrl: p.url,
        senderId: c.from?.id || c.id,
        senderName: c.from?.name || 'Facebook User',
        message: c.message,
        createdAt: c.created_time || new Date().toISOString(),
        isNegative: isNegativeOrAbusiveText(c.message),
        hidden: Boolean(c.is_hidden),
        autoReplied: repliesFromPage.length > 0,
        publicReplies: repliesFromPage,
        privateMessages: [],
      };
      db.comments.push(newRec);
      existingMap.set(newRec.id, newRec);
      added++;

      // Fully automate BRAND-NEW comments (within last 10 mins) even if webhook was missed or app is in Dev Mode!
      const ageMs = Date.now() - new Date(newRec.createdAt).getTime();
      if (ageMs >= 0 && ageMs <= 10 * 60 * 1000 && !newRec.hidden) {
        autoProcessNewComment(newRec).catch(() => {});
      }
    }
  }

  { const seen = new Set(); db.comments = db.comments.filter((c) => (seen.has(c.id) ? false : seen.add(c.id))); }
  db.comments.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  if (db.comments.length > 300) db.comments = db.comments.slice(0, 300);
  if (added > 0) saveData();
  return { success: true, totalFound, added };
}

// Auto-sync Facebook Page comments silently every 30 seconds so new comments are fully automated
setInterval(() => {
  syncFacebookCommentsInternal().catch(() => {});
}, 30 * 1000);

app.post('/api/comments/sync-fb', async (req, res) => {
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) return res.status(400).json({ success: false, error: 'Facebook Page Access Token missing.' });
  try {
    const out = await syncFacebookCommentsInternal();
    logActivity('comments', 'Synced Facebook Page Comments', `Found ${out.totalFound} comments (${out.added} new).`);
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

// Open commenter directly inside our website's Live Inbox tab
app.post('/api/comments/:id/open-inbox', (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  if (!comment) return res.status(404).json({ success: false, error: 'Comment not found.' });

  // 1. Check if we already have a Messenger session for this customer
  const existing = Object.entries(db.sessions || {}).find(([k, s]) => {
    if (!s) return false;
    if (comment.recipientPsid && s.senderId === comment.recipientPsid) return true;
    if (comment.senderId && s.senderId === comment.senderId) return true;
    if (s.commentId === comment.id) return true;
    if (comment.senderName && comment.senderName !== 'Facebook User' && comment.senderName !== 'Customer' && s.customerName && s.customerName.toLowerCase() === comment.senderName.toLowerCase()) {
      return true;
    }
    return false;
  });

  if (existing) {
    if (!existing[1].commentId) existing[1].commentId = comment.id;
    saveData();
    return res.json({ success: true, key: existing[0] });
  }

  // 2. Otherwise create a clean Live Inbox thread linked to this comment
  const session = getOrCreateSession('fb_comment', comment.id, comment.senderName || 'Facebook User');
  session.commentId = comment.id;
  session.interestedProduct = matchProductForComment(comment.postId, comment.postCaption, comment.message)?.name || '';
  if (!session.history || session.history.length === 0) {
    appendSessionHistory(session, 'user', `💬 [পোস্ট কমেন্ট]: ${comment.message}`);
  }
  saveData();
  res.json({ success: true, key: `fb_comment:${comment.id}` });
});

app.post('/api/comments/:id/reply', async (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  const text = String(req.body?.text || '').trim();
  const autoInbox = req.body?.autoInbox !== false;
  if (!text) return res.status(400).json({ success: false, error: 'Reply text is required.' });

  try {
    await replyToFbCommentPublic(req.params.id, text);
    let inboxSent = false;
    let photosSent = 0;

    if (comment) {
      if (!Array.isArray(comment.publicReplies)) comment.publicReplies = [];
      comment.publicReplies.push({ text, by: 'admin', at: new Date().toISOString() });

      // If admin replies "ইনবক্স করুন / ইনবক্স দেখুন / inbox" and hasn't DMed yet, auto-send product details + photos!
      const mentionsInbox = /(ইনবক্স|মেসেজ|inbox|dm|check)/i.test(text);
      if (autoInbox && mentionsInbox && (!comment.privateMessages || comment.privateMessages.length === 0)) {
        const matchedProd = matchProductForComment(comment.postId, comment.postCaption, comment.message);
        const inboxMsg = buildCommentInboxProductMessage(comment.senderName, matchedProd);
        try {
          const dmRes = await sendFbCommentPrivateReply(req.params.id, inboxMsg, matchedProd);
          inboxSent = true;
          photosSent = dmRes.photosSent || 0;
          if (!Array.isArray(comment.privateMessages)) comment.privateMessages = [];
          comment.privateMessages.push({
            text: inboxMsg + (photosSent ? `\n[📷 ${photosSent}টি ছবি পাঠানো হয়েছে]` : ''),
            by: 'ai',
            at: new Date().toISOString(),
          });
        } catch (dmErr) {
          console.warn('[Auto-Inbox on Comment Reply skipped]:', dmErr.response?.data?.error?.message || dmErr.message);
        }
      }
      saveData();
    }
    logActivity('comments', `Replied to FB Comment (${comment?.senderName || req.params.id})`, text.slice(0, 120));
    res.json({ success: true, comment, inboxSent, photosSent });
  } catch (err) {
    res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

app.post('/api/comments/:id/message', async (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  const matchedProd = comment ? matchProductForComment(comment.postId, comment.postCaption, comment.message) : db.products[0];
  const text = String(req.body?.text || '').trim() || buildCommentInboxProductMessage(comment?.senderName, matchedProd);
  const attachPhotos = req.body?.attachPhotos !== false;

  try {
    const dmRes = await sendFbCommentPrivateReply(req.params.id, text, attachPhotos ? matchedProd : null);
    if (comment) {
      if (!Array.isArray(comment.privateMessages)) comment.privateMessages = [];
      comment.privateMessages.push({
        text: text + (dmRes.photosSent ? `\n[📷 ${dmRes.photosSent}টি প্রোডাক্টের ছবি পাঠানো হয়েছে]` : ''),
        by: 'admin',
        at: new Date().toISOString(),
      });
      saveData();
    }
    logActivity('comments', `Sent Inbox DM from Comment (${comment?.senderName || req.params.id})`, text.slice(0, 120));
    res.json({ success: true, comment, photosSent: dmRes.photosSent || 0 });
  } catch (err) {
    res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

// 1-Click Smart Handle: Like + Public "ইনবক্স দেখুন 📩" + Private Product Details & Photos!
app.post('/api/comments/:id/smart-handle', async (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  if (!comment) return res.status(404).json({ success: false, error: 'Comment not found.' });

  const matchedProd = matchProductForComment(comment.postId, comment.postCaption, comment.message);
  const publicReply = pickPublicInboxReply(comment.senderName);
  const inboxMsg = buildCommentInboxProductMessage(comment.senderName, matchedProd);

  const results = { liked: false, publicReplied: false, inboxSent: false, photosSent: 0, errors: [] };

  try {
    await likeFacebookComment(comment.id, true);
    comment.liked = true;
    results.liked = true;
  } catch (e) {
    results.errors.push('Like: ' + (e.response?.data?.error?.message || e.message));
  }

  try {
    await replyToFbCommentPublic(comment.id, publicReply);
    if (!Array.isArray(comment.publicReplies)) comment.publicReplies = [];
    comment.publicReplies.push({ text: publicReply, by: 'admin', at: new Date().toISOString() });
    results.publicReplied = true;
  } catch (e) {
    results.errors.push('Reply: ' + (e.response?.data?.error?.message || e.message));
  }

  try {
    const dmRes = await sendFbCommentPrivateReply(comment.id, inboxMsg, matchedProd, comment.postImage, comment.senderName);
    if (!Array.isArray(comment.privateMessages)) comment.privateMessages = [];
    comment.privateMessages.push({
      text: inboxMsg + (dmRes.photosSent ? `\n[📷 ${dmRes.photosSent}টি প্রোডাক্টের ছবি পাঠানো হয়েছে]` : ''),
      by: 'admin',
      at: new Date().toISOString(),
    });
    results.inboxSent = true;
    results.photosSent = dmRes.photosSent || 0;
  } catch (e) {
    results.errors.push('Inbox: ' + (e.response?.data?.error?.message || e.message));
  }

  saveData();
  logActivity('comments', `1-Click Smart Handled Comment (${comment.senderName})`, `Liked: ${results.liked}, Replied: ${results.publicReplied}, Inbox: ${results.inboxSent}`);
  res.json({ success: results.publicReplied || results.inboxSent || results.liked, results, comment });
});

app.post('/api/comments/:id/like', async (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  const shouldLike = req.body?.like !== undefined ? Boolean(req.body.like) : !(comment?.liked);
  try {
    await likeFacebookComment(req.params.id, shouldLike);
    if (comment) {
      comment.liked = shouldLike;
      saveData();
    }
    res.json({ success: true, liked: shouldLike });
  } catch (err) {
    res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

app.post('/api/comments/:id/hide', async (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  const token = getEffectiveKey('fbPageToken', 'FB_PAGE_TOKEN');
  if (!token) return res.status(400).json({ success: false, error: 'Facebook Page Access Token missing.' });
  const shouldHide = req.body?.hidden !== undefined ? Boolean(req.body.hidden) : !(comment?.hidden);

  try {
    await axios.post(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${req.params.id}`,
      { is_hidden: shouldHide },
      { params: { access_token: token }, timeout: 12000 }
    );
    if (comment) {
      comment.hidden = shouldHide;
      saveData();
    }
    res.json({ success: true, hidden: shouldHide });
  } catch (err) {
    res.status(400).json({ success: false, error: err.response?.data?.error?.message || err.message });
  }
});

app.post('/api/comments/:id/ai-draft', async (req, res) => {
  const comment = (db.comments || []).find((c) => c.id === req.params.id);
  if (!comment) return res.status(404).json({ success: false, error: 'Comment not found.' });
  // Never reveal price in public comment! Always draft a warm "ইনবক্স দেখুন 📩" reply.
  res.json({ success: true, draft: pickPublicInboxReply(comment.senderName) });
});

// Test Owner Mobile SMS / Alert button
app.post('/api/test-owner-alert', async (req, res) => {
  const result = await sendOwnerMobileAlert({
    category: 'test',
    title: 'BABUTA AI Alert Test',
    body: 'আপনার মোবাইল অ্যালার্ট সিস্টেম ১০০% চালু আছে! নেগেটিভ কমেন্ট, বাজে মেসেজ বা নতুন অর্ডার এলেই অ্যালার্ট পাবেন।',
  });
  res.json({ success: true, ...result });
});

// Public Legal Pages required for Meta App Live Mode (Privacy Policy, Terms, Data Deletion)
app.get('/privacy', (req, res) => {
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Privacy Policy — BABUTA</title><style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.7;color:#1f2937}h1{color:#ea580c}</style></head><body><h1>Privacy Policy — BABUTA</h1><p>Effective Date: 2026</p><p>BABUTA ("Little Essentials") uses Meta Messenger, Facebook Page Comments, Instagram Messaging, and WhatsApp Business API solely to respond to customer inquiries, share product information, and process Cash-on-Delivery (COD) orders requested by customers.</p><h2>Information We Collect</h2><ul><li>Customer name, profile ID, and messages sent voluntarily to our Facebook Page, Instagram account, or WhatsApp number.</li><li>Delivery details (name, phone number, shipping address) provided voluntarily by customers to confirm and deliver orders.</li></ul><h2>How We Use Information</h2><p>Information is used exclusively for customer support, order confirmation, and courier dispatch (e.g., Steadfast Courier). We never sell or share customer data with unauthorized third parties.</p><h2>Data Deletion</h2><p>To request deletion of your chat history or order data, send a message to our Facebook Page <strong>Babuta</strong> or visit <a href="/data-deletion">/data-deletion</a>.</p></body></html>`);
});

app.get('/terms', (req, res) => {
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Terms of Service — BABUTA</title><style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.7;color:#1f2937}h1{color:#ea580c}</style></head><body><h1>Terms of Service — BABUTA</h1><p>By messaging or placing an order with BABUTA through Facebook, Instagram, or WhatsApp, you agree to receive order updates and delivery coordination messages. All orders support open-box Cash on Delivery inspection.</p></body></html>`);
});

app.get('/data-deletion', (req, res) => {
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>User Data Deletion — BABUTA</title><style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.7;color:#1f2937}h1{color:#ea580c}</style></head><body><h1>User Data Deletion Instructions — BABUTA</h1><p>To delete your personal data or chat records associated with BABUTA:</p><ol><li>Send a message saying <strong>"Delete my data"</strong> to our Facebook Page <strong>Babuta</strong> or Instagram <strong>@babutashop420</strong>.</li><li>Our team will permanently remove your conversation logs and personal contact details within 48 hours.</li></ol></body></html>`);
});

// ============================================================================
// WHATSAPP WEB (linked device) — AI replies on the shop's own WhatsApp number
// ============================================================================

async function handleWaWebMessage({ jid, phone, name, text, imagePart, audioPart, hadImage, hadAudio }) {
  if (!db.settings.aiReplyEnabled) return null;
  const session = getOrCreateSession('whatsapp', jid, name || '');
  if (name && !session.customerName) session.customerName = name;
  if (phone && !session.waPhone) session.waPhone = phone;
  if (!session.profilePic && !session.profilePicAt) {
    session.profilePicAt = Date.now();
    waWeb.getProfilePic(jid).then((u) => { if (u) { session.profilePic = u; saveData(); } }).catch(() => {});
  }
  // Follow-ups are never sent through WhatsApp Web (ban risk).
  session.followUpSent = true;

  const inLabel = text || (hadImage ? '[WhatsApp Image Sent]' : hadAudio ? '[WhatsApp Voice Sent]' : '');
  console.log(`[WA-Web] message from ${phone || jid}: ${String(inLabel).slice(0, 80)}`);
  addChatLog({
    channel: 'whatsapp',
    senderId: jid,
    senderName: name || phone || jid,
    direction: 'in',
    message: inLabel,
  });
  appendSessionHistory(
    session,
    'user',
    text || (hadImage ? '[Customer sent an image]' : hadAudio ? '[Customer sent a voice message]' : '')
  );

  if (session.aiPaused) {
    saveData();
    return null;
  }

  const aiResult = await withTimeout(
    generateAiSalesReply({ channel: 'whatsapp', senderId: jid, userText: text, imagePart, audioPart }),
    40000
  );
  if (!aiResult || !aiResult.replyText) return null;

  let meta = null;
  try {
    meta = await handleAiAction(aiResult, 'whatsapp', jid);
  } catch (err) {
    console.error('[WA-Web] action error:', err.message);
  }
  const imageUrls = getProductImagesToSend(aiResult.sendProductImages, aiResult.requestedColor || '')
    .map((u) => resolvePublicImageUrl(u))
    .filter((u) => /^https?:\/\//i.test(u));

  appendSessionHistory(session, 'model', aiResult.replyText, { imageUrl: imageUrls[0] || null });
  addChatLog({
    channel: 'whatsapp',
    senderId: jid,
    senderName: name || phone || jid,
    direction: 'out',
    message: aiResult.replyText,
    imageUrl: imageUrls[0] || null,
    meta,
  });
  saveData();
  return { text: aiResult.replyText, imageUrls };
}

// Secret link key for the WhatsApp link page (no password needed). Created once, kept in MongoDB.
function getWaLinkKey() {
  if (!db.settings.waLinkKey) {
    db.settings.waLinkKey = crypto.randomBytes(12).toString('hex');
    saveData();
  }
  return db.settings.waLinkKey;
}

function waLinkAuthorized(req) {
  const token = String(req.query.token || (req.body && req.body.token) || '');
  if (token && token === getWaLinkKey()) return true;
  return isValidAdminToken(token);
}

function waLinkPage(res, inner, { refresh = 0, token = '' } = {}) {
  const meta = refresh ? `<meta http-equiv="refresh" content="${refresh}">` : '';
  res.set('Cache-Control', 'no-store');
  res.send(`<!doctype html><html lang="bn"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>${meta}<title>WhatsApp লিংক — BABUTA</title>
<style>body{font-family:system-ui,sans-serif;max-width:520px;margin:24px auto;padding:0 16px;color:#1f2937;line-height:1.6}h1{font-size:22px;color:#16a34a}.box{border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin:14px 0}input{font-size:16px;padding:10px;border:1px solid #d1d5db;border-radius:8px;width:100%;box-sizing:border-box}button{font-size:16px;padding:10px 16px;border:0;border-radius:8px;background:#16a34a;color:#fff;margin-top:8px;cursor:pointer}button.red{background:#dc2626}.code{font-size:34px;letter-spacing:6px;font-weight:700;text-align:center;font-family:monospace}.muted{color:#6b7280;font-size:14px}img{display:block;margin:8px auto;max-width:100%}</style></head><body>
<h1>WhatsApp বট লিংক</h1>${inner}</body></html>`);
}

app.get('/wa-link', async (req, res) => {
  if (!waLinkAuthorized(req)) {
    return waLinkPage(res, `<div class="box"><p>এই পেজ খুলতে গোপন লিংকটা লাগবে।</p></div>`);
  }
  const token = String(req.query.token);
  const st = waWeb.getStatus();
  const t = encodeURIComponent(token);
  let inner = '';

  if (st.connected) {
    inner = `<div class="box"><p>✅ <b>কানেক্টেড</b> — নম্বর: ${st.me || ''}</p>
<p class="muted">এই ঘণ্টায় রিপ্লাই: ${st.repliesThisHour} · আজ: ${st.repliesToday}</p></div>
<div class="box"><form method="post" action="/wa-link/logout?token=${t}" onsubmit="return confirm('WhatsApp বট আনলিংক করবেন?')"><button class="red" type="submit">আনলিংক করুন</button></form></div>`;
    return waLinkPage(res, inner, { refresh: 30 });
  }

  let qrImg = '';
  if (st.qr && Date.now() - st.qrAt < 60000) {
    try {
      const QRCode = require('qrcode');
      qrImg = await QRCode.toDataURL(st.qr, { width: 320, margin: 1 });
    } catch (err) {
      qrImg = '';
    }
  }

  inner += `<div class="box"><p>অবস্থা: <b>${st.state}</b>${st.lastError ? ` <span class="muted">(${String(st.lastError).slice(0, 120)})</span>` : ''}</p></div>`;

  if (st.pairingCode && Date.now() - st.pairingAt < 3 * 60 * 1000) {
    inner += `<div class="box"><p><b>লিংক কোড:</b></p><p class="code">${st.pairingCode}</p>
<p>ফোনে WhatsApp Business → <b>⋮ / Settings → Linked devices → Link a device → Link with phone number instead</b> → এই কোডটা লিখুন।</p></div>`;
  }

  inner += `<div class="box"><p><b>উপায় ১ — QR স্ক্যান</b> (অন্য ফোন/কম্পিউটারে এই পেজ খোলা থাকলে)</p>
${qrImg ? `<img src="${qrImg}" alt="QR"/>` : '<p class="muted">QR তৈরি হচ্ছে… কয়েক সেকেন্ড পর পেজ নিজে রিফ্রেশ হবে।</p>'}
<p class="muted">ফোনে WhatsApp Business → Linked devices → Link a device → এই QR স্ক্যান করুন।</p></div>
<div class="box"><p><b>উপায় ২ — কোড দিয়ে</b> (একই ফোনে এই পেজ খোলা থাকলে)</p>
<form method="post" action="/wa-link/pair?token=${t}"><input name="phone" value="8801725720544" inputmode="numeric"/><button type="submit">লিংক কোড আনুন</button></form></div>`;

  return waLinkPage(res, inner, { refresh: st.pairingCode ? 20 : 8 });
});

app.post('/wa-link/login', express.urlencoded({ extended: false }), (req, res) => {
  const password = String((req.body && req.body.password) || '').trim();
  if (!getAdminPassword() || password !== getAdminPassword()) {
    return waLinkPage(res, `<div class="box"><p>❌ ভুল পাসওয়ার্ড।</p><a href="/wa-link">আবার চেষ্টা করুন</a></div>`);
  }
  res.redirect(`/wa-link?token=${encodeURIComponent(makeAdminToken(getAdminPassword()))}`);
});

app.post('/wa-link/pair', express.urlencoded({ extended: false }), async (req, res) => {
  if (!waLinkAuthorized(req)) return res.redirect('/wa-link');
  const token = encodeURIComponent(String(req.query.token));
  try {
    await waWeb.requestPairingCode(req.body && req.body.phone);
    res.redirect(`/wa-link?token=${token}`);
  } catch (err) {
    waLinkPage(res, `<div class="box"><p>❌ ${String(err.message).slice(0, 200)}</p><a href="/wa-link?token=${token}">ফিরে যান</a></div>`);
  }
});

app.post('/wa-link/logout', async (req, res) => {
  if (!waLinkAuthorized(req)) return res.redirect('/wa-link');
  await waWeb.logout().catch(() => {});
  res.redirect(`/wa-link?token=${encodeURIComponent(String(req.query.token))}`);
});

app.get('/api/channels/status', (req, res) => {
  const channels = {};
  for (const ch of ['messenger', 'instagram', 'fb_comment', 'whatsapp']) {
    channels[ch] = { chats: 0, lastIncomingAt: 0, lastReplyAt: 0 };
  }
  for (const sess of Object.values(db.sessions || {})) {
    const c = channels[sess.channel];
    if (!c) continue;
    c.chats += 1;
    for (const h of sess.history || []) {
      const t = new Date(h.timestamp).getTime() || 0;
      if (h.role === 'user') c.lastIncomingAt = Math.max(c.lastIncomingAt, t);
      else c.lastReplyAt = Math.max(c.lastReplyAt, t);
    }
  }
  const wa = waWeb.getStatus();
  res.json({
    success: true,
    aiReplyEnabled: Boolean(db.settings.aiReplyEnabled),
    geminiKeyCount: getGeminiKeys().length,
    geminiKeysResting: getGeminiKeys().filter((k) => (geminiKeyCooldown.get(k) || 0) > Date.now()).length,
    groqKeyCount: getGroqKeys().length,
    saveMode: geminiSaveMode(),
    channels,
    whatsapp: { state: wa.state, connected: wa.connected, me: wa.me, repliesToday: wa.repliesToday },
    waLinkKey: db.settings.waLinkKey || '',
  });
});

app.get('/api/wa-web/status', (req, res) => {
  res.json({ success: true, ...waWeb.getStatus(), qr: undefined });
});

// New dashboard
// One dashboard only: the main one at "/". Keep /panel links working.
app.get('/panel', (req, res) => {
  const q = req.query.token ? `?token=${encodeURIComponent(String(req.query.token))}` : '';
  res.redirect('/' + q);
});

// Fallback to SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Accepts a pasted Atlas string even with stray spaces, quotes or a "MONGODB_URI=" prefix,
// and fills the password from MONGODB_PASSWORD when the string still has a placeholder.
function cleanMongoUri(raw, password) {
  // Default Atlas cluster for this bot; only the password is secret.
  const fallback = 'mongodb+srv://' + (process.env.MONGODB_USER || 'gtagaming720_db_user') + ':PASTE_PASSWORD_HERE@' +
    (process.env.MONGODB_HOST || 'cluster0.aej7pbb.mongodb.net') + '/?retryWrites=true&w=majority&appName=Cluster0';
  if (!raw || !/mongodb(\+srv)?:\/\//.test(String(raw))) {
    if (!password) { if (raw) console.warn('[DB] MONGODB_URI is not a connection string and MONGODB_PASSWORD is not set.'); return ''; }
    raw = fallback;
  }
  let uri = String(raw).trim().replace(/^MONGODB_URI\s*=\s*/i, '').replace(/^["']|["']$/g, '').trim();
  const at = uri.search(/mongodb(\+srv)?:\/\//);
  if (at > 0) uri = uri.slice(at);
  if (password) {
    const pw = String(password);
    console.log('[DB] Password check: length ' + pw.length + ', fingerprint ' + crypto.createHash('sha256').update(pw.trim()).digest('hex').slice(0, 8) + (pw !== pw.trim() ? ' (had spaces around it, removed)' : ''));
    const enc = encodeURIComponent(String(password).trim());
    uri = uri.replace(/<db_password>|<password>|PASTE_PASSWORD_HERE/g, enc);
  }
  if (!/^mongodb(\+srv)?:\/\//.test(uri)) {
    console.warn('[DB] MONGODB_URI does not look like an Atlas connection string (it should start with mongodb+srv://). Length: ' + uri.length);
    return '';
  }
  if (/<db_password>|<password>|PASTE_PASSWORD_HERE/.test(uri)) {
    console.warn('[DB] MONGODB_URI still has the password placeholder — set MONGODB_PASSWORD or paste the password into it.');
    return '';
  }
  return uri;
}

async function start() {
  persist.init(() => db);
  const mongoUri = cleanMongoUri(process.env.MONGODB_URI, process.env.MONGODB_PASSWORD);
  if (mongoUri) {
    try {
      await persist.connect(mongoUri);
      const saved = await persist.load();
      if (saved) {
        // Re-run the normal loader so missing fields get their defaults.
        fs.writeFileSync(DATA_FILE, JSON.stringify(saved, null, 2), 'utf8');
        db = loadData();
        migrateBanglaDigitPhones();
      } else {
        console.log('[DB] MongoDB is empty — copying current data into it.');
      }
      await persist.flush();
    } catch (err) {
      console.error('[DB] Could not connect to MongoDB, using data.json only:', err.message);
    }
  } else {
    console.warn('[DB] MONGODB_URI is not set — data lives in data.json and is lost when Render restarts.');
  }

  // WhatsApp Web linked device (login kept in MongoDB). Set WA_WEB_DISABLED=true to turn off.
  if (persist.enabled() && String(process.env.WA_WEB_DISABLED || '').toLowerCase() !== 'true') {
    const base = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
    console.log(`[WA-Web] Link page: ${base}/wa-link?token=${getWaLinkKey()}`);
    waWeb
      .start({ getCollection: (name) => persist.collection(name), onMessage: handleWaWebMessage })
      .catch((err) => console.error('[WA-Web] could not start:', err.message));
  }

  app.listen(PORT, () => {
    console.log(`BABUTA AI Pro server running on http://localhost:${PORT}`);
    resolvePageToken().catch(() => {});
    setInterval(() => resolvePageToken().catch(() => {}), 6 * 60 * 60 * 1000);
    console.log(`[AI] Gemini API keys loaded: ${getGeminiKeys().length}, Groq keys: ${getGroqKeys().length}`);
    try {
      for (const p of db.products || []) {
        const imgs = [
          ...(Array.isArray(p.colorVariants) ? p.colorVariants.flatMap((v) => (v.images && v.images.length ? v.images : v.imageUrl ? [v.imageUrl] : [])) : []),
          ...(Array.isArray(p.images) ? p.images : []),
          ...(p.imageUrl ? [p.imageUrl] : []),
        ];
        console.log('[Products]', p.id, '|', p.name, '| photos:', imgs.length, imgs.slice(0, 2).map((u) => String(u).slice(0, 40)).join(' , '));
      }
    } catch (_) {}
  });

  // Render's free plan puts the server to sleep after 15 idle minutes, and a sleeping
  // server misses Messenger messages. Ping our own public URL every 10 minutes.
  const publicUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (publicUrl) {
    setInterval(() => {
      axios.get(`${publicUrl}/health`, { timeout: 20000 }).catch(() => {});
    }, 10 * 60 * 1000);
    console.log('[KeepAlive] Pinging', publicUrl + '/health', 'every 10 minutes.');
  }
}

async function shutdown(signal) {
  console.log(`[Server] ${signal} received, saving data...`);
  try {
    await persist.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
