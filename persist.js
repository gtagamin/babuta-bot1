// Durable storage for BABUTA AI Pro.
//
// Render's free instances lose their disk on every restart/deploy, so when
// MONGODB_URI is set the bot keeps its data in MongoDB Atlas (free M0 tier):
//   - state   : one document with settings, products, training, logs ...
//   - sessions: one document per customer conversation
//   - orders  : one document per order
//   - uploads : product photos / ad media uploaded from the dashboard
// Without MONGODB_URI everything keeps working from data.json as before.

const SESSION_KEEP_DAYS = 45; // conversations idle longer than this are dropped

let client = null;
let mdb = null;
let flushTimer = null;
let flushing = false;
let pendingFlush = false;
let getDb = () => null;
const lastFlushed = { state: '', sessions: new Map(), orders: new Map() };

function enabled() {
  return Boolean(mdb);
}

async function connect(uri) {
  if (!uri) return false;
  const { MongoClient } = require('mongodb');
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  mdb = client.db(process.env.MONGODB_DB || 'babuta');
  await mdb.collection('sessions').createIndex({ lastInteractionAt: -1 }).catch(() => {});
  console.log('[DB] Connected to MongoDB.');
  return true;
}

function splitState(db) {
  const { sessions, orders, ...rest } = db;
  return rest;
}

// Loads everything from MongoDB. Returns null when MongoDB has no data yet.
async function load() {
  const stateDoc = await mdb.collection('state').findOne({ _id: 'main' });
  if (!stateDoc) return null;
  const { _id, ...state } = stateDoc;

  const since = Date.now() - SESSION_KEEP_DAYS * 24 * 60 * 60 * 1000;
  const sessions = {};
  const sessionCursor = mdb.collection('sessions').find({ lastInteractionAt: { $gte: since } });
  for await (const doc of sessionCursor) {
    const { _id: key, ...session } = doc;
    sessions[key] = session;
    lastFlushed.sessions.set(key, JSON.stringify(session));
  }

  const orders = [];
  const orderCursor = mdb.collection('orders').find({}).sort({ createdAt: -1 });
  for await (const doc of orderCursor) {
    const { _id, ...order } = doc;
    orders.push(order);
    lastFlushed.orders.set(order.id, JSON.stringify(order));
  }

  lastFlushed.state = JSON.stringify(state);
  console.log(`[DB] Loaded from MongoDB: ${Object.keys(sessions).length} chats, ${orders.length} orders.`);
  return { ...state, sessions, orders };
}

function pruneOldSessions(db) {
  const cutoff = Date.now() - SESSION_KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const [key, s] of Object.entries(db.sessions || {})) {
    if ((s.lastInteractionAt || 0) < cutoff) delete db.sessions[key];
  }
}

// Writes only what changed since the last flush.
async function flush() {
  const db = getDb();
  if (!mdb || !db) return;
  if (flushing) {
    pendingFlush = true;
    return;
  }
  flushing = true;
  try {
    pruneOldSessions(db);

    const stateJson = JSON.stringify(splitState(db));
    if (stateJson !== lastFlushed.state) {
      await mdb.collection('state').replaceOne({ _id: 'main' }, { _id: 'main', ...JSON.parse(stateJson) }, { upsert: true });
      lastFlushed.state = stateJson;
    }

    await syncCollection('sessions', Object.entries(db.sessions || {}), lastFlushed.sessions);
    await syncCollection(
      'orders',
      (db.orders || []).filter((o) => o && o.id).map((o) => [o.id, o]),
      lastFlushed.orders
    );
  } catch (err) {
    console.error('[DB] MongoDB save failed (will retry on next change):', err.message);
  } finally {
    flushing = false;
    if (pendingFlush) {
      pendingFlush = false;
      scheduleFlush();
    }
  }
}

async function syncCollection(name, entries, seen) {
  const ops = [];
  const present = new Set();
  for (const [key, value] of entries) {
    present.add(key);
    const json = JSON.stringify(value);
    if (seen.get(key) !== json) {
      ops.push({ replaceOne: { filter: { _id: key }, replacement: { _id: key, ...JSON.parse(json) }, upsert: true } });
      seen.set(key, json);
    }
  }
  for (const key of [...seen.keys()]) {
    if (!present.has(key)) {
      ops.push({ deleteOne: { filter: { _id: key } } });
      seen.delete(key);
    }
  }
  if (ops.length) await mdb.collection(name).bulkWrite(ops, { ordered: false });
}

function scheduleFlush() {
  if (!mdb) return;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, 2000);
}

// ---------- uploaded media ----------
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // MongoDB documents max out at 16 MB

async function saveUpload(filename, buffer, mime) {
  if (!mdb) return false;
  if (buffer.length > MAX_UPLOAD_BYTES) {
    console.warn(`[DB] ${filename} is larger than 15 MB and is kept on disk only (lost on restart).`);
    return false;
  }
  const { Binary } = require('mongodb');
  await mdb.collection('uploads').replaceOne(
    { _id: filename },
    { _id: filename, mime, data: new Binary(buffer), createdAt: new Date() },
    { upsert: true }
  );
  return true;
}

async function readUpload(filename) {
  if (!mdb) return null;
  const doc = await mdb.collection('uploads').findOne({ _id: filename });
  if (!doc) return null;
  return { mime: doc.mime, buffer: Buffer.from(doc.data.buffer) };
}

async function deleteUpload(filename) {
  if (!mdb) return;
  await mdb.collection('uploads').deleteOne({ _id: filename }).catch(() => {});
}

function collection(name) {
  return mdb ? mdb.collection(name) : null;
}

function init(dbGetter) {
  getDb = dbGetter;
}

async function close() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await flush();
  if (client) await client.close().catch(() => {});
}

module.exports = { init, connect, load, enabled, scheduleFlush, flush, close, saveUpload, readUpload, deleteUpload, collection };
