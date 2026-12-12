require('dotenv').config();

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { MongoClient, ObjectId } = require('mongodb');

const {
  MONGODB_URI,
  JWT_SECRET,
  DB_NAME = 'fixtrck',
  ADMIN_EMAIL = 'maintenance@xu.edu.ph',
  ADMIN_PASSWORD,
  PORT = 3000,
} = process.env;

if (!MONGODB_URI || !JWT_SECRET) {
  console.error('Missing MONGODB_URI or JWT_SECRET. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const EMAIL_DOMAIN = '@xu.edu.ph';

const TYPES = ['Chair', 'Light', 'Aircon', 'Outlet', 'Projector', 'Wi-Fi', 'Other'];
const PRIOS = ['low', 'medium', 'high'];
const STATUSES = ['submitted', 'in_progress', 'resolved', 'rejected'];

const LABEL = {
  submitted: 'Submitted',
  in_progress: 'In Progress',
  resolved: 'Resolved',
  rejected: 'Rejected',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};

const app = express();

app.use(cors());
app.use(express.json({ limit: '10mb' }));

let db;

const col = (name) => db.collection(name);

/* ---------- async wrapper ----------
   Passes (req, res, next) through and forwards any error to next(),
   so Express's error handler catches it. */

const wrap = (fn) => (req, res, next) =>
  Promise.resolve()
    .then(() => fn(req, res, next))
    .catch(next);

/* ---------- helpers ---------- */

const clean = (s, max) => String(s ?? '').trim().slice(0, max);

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

const validEmail = (e) =>
  e.endsWith(EMAIL_DOMAIN) &&
  e.length > EMAIL_DOMAIN.length &&
  !/\s/.test(e);

const validPhoto = (p) =>
  typeof p === 'string' &&
  (p === '' ||
    (p.length < 1500000 &&
      /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/.test(p)));

const pub = (u) => ({
  email: u.email,
  name: u.name,
  staff: !!u.staff,
  photo: u.photo || '',
});

const out = (d) => {
  const { _id, ...rest } = d;
  return rest;
};

const token = (u) =>
  jwt.sign({ uid: u._id.toString() }, JWT_SECRET, { expiresIn: '7d' });

/* ---------- counters ---------- */

async function nextId(name) {
  const r = await col('counters').findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );

  // mongodb driver v6+ returns the document directly; v5 and older return { value: doc }.
  return (r.value ?? r).seq;
}

/* ---------- notifications ---------- */

async function notify(to, rid, text) {
  await col('notifications').insertOne({
    id: await nextId('notifications'),
    to,
    rid,
    text,
    at: new Date().toISOString(),
    read: false,
  });
}

/* ---------- duplicate reports ---------- */

const CLOSED = ['resolved', 'rejected'];

// "305" and "Room 305" count as the same place (same rule as the app).
const roomKey = (x) =>
  x.toLowerCase().replace(/\b(room|rm)(?![a-z])/g, '').replace(/[^a-z0-9]/g, '');

async function findDups(r) {
  if (CLOSED.includes(r.status) || r.type === 'Other' || r.bld === 'Other') {
    return [];
  }

  const same = await col('reports')
    .find({
      type: r.type,
      bld: r.bld,
      status: { $nin: CLOSED },
      id: { $ne: r.id },
    })
    .toArray();

  const key = roomKey(r.room);

  return same.filter((o) => roomKey(o.room) === key);
}

/* ---------- authentication middleware ----------
   Written as a standalone middleware (not via wrap) so it always
   receives the real `next` function from Express. */

const auth = async (req, res, next) => {
  try {
    const h = req.headers.authorization || '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : null;

    if (!t) {
      return bad(res, 'Not signed in.', 401);
    }

    let uid;

    try {
      uid = new ObjectId(jwt.verify(t, JWT_SECRET).uid);
    } catch {
      return bad(res, 'Session expired. Log in again.', 401);
    }

    const user = await col('users').findOne({ _id: uid });

    if (!user) {
      return bad(res, 'Session expired. Log in again.', 401);
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
};

const staffOnly = (req, res, next) =>
  req.user.staff ? next() : bad(res, 'Admins only.', 403);

/* ---------- health ---------- */

app.get('/', (req, res) => {
  res.json({ ok: true, app: 'FixTrck API' });
});

/* ---------- accounts ---------- */

/* REGISTER */

app.post('/api/register', wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const password = String(req.body.password ?? '');
  const name = clean(req.body.name, 40) || email.split('@')[0];

  if (!validEmail(email)) {
    return bad(res, 'Use your school email ending in ' + EMAIL_DOMAIN);
  }

  if (password.length < 6) {
    return bad(res, 'Password must be at least 6 characters');
  }

  if (await col('users').findOne({ email })) {
    return bad(res, 'This email is already registered');
  }

  const user = {
    email,
    name,
    staff: false,
    photo: '',
    pw: await bcrypt.hash(password, 10),
  };

  try {
    await col('users').insertOne(user);
  } catch (e) {
    if (e.code === 11000) {
      return bad(res, 'This email is already registered');
    }
    throw e;
  }

  res.status(201).json({ token: token(user), user: pub(user) });
}));

/* LOGIN */

app.post('/api/login', wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const password = String(req.body.password ?? '');
  const role = req.body.role === 'admin' ? 'admin' : 'student';

  if (!validEmail(email)) {
    return bad(res, 'Use your school email ending in ' + EMAIL_DOMAIN);
  }

  if (password.length < 6) {
    return bad(res, 'Password must be at least 6 characters');
  }

  const user = await col('users').findOne({ email });

  if (!user) {
    return bad(res, 'No account found. Create one first.');
  }

  if (!(await bcrypt.compare(password, user.pw))) {
    return bad(res, 'Incorrect password.');
  }

  if (user.staff && role !== 'admin') {
    return bad(res, 'This is an admin account. Use the Admin tab.');
  }

  if (!user.staff && role === 'admin') {
    return bad(res, 'This is not an admin account. Use the Student tab.');
  }

  res.json({ token: token(user), user: pub(user) });
}));

/* CURRENT USER */

app.get('/api/me', auth, (req, res) => {
  res.json({ user: pub(req.user) });
});

/* UPDATE PROFILE */

app.patch('/api/me', auth, wrap(async (req, res) => {
  const set = {};

  if (req.body.name !== undefined) {
    const name = clean(req.body.name, 40);

    if (!name) {
      return bad(res, "Name can't be empty.");
    }

    set.name = name;
  }

  if (req.body.photo !== undefined) {
    if (!validPhoto(req.body.photo)) {
      return bad(res, 'That photo is not valid or is too large.');
    }

    set.photo = req.body.photo;
  }

  if (Object.keys(set).length) {
    await col('users').updateOne({ _id: req.user._id }, { $set: set });
  }

  res.json({ user: pub({ ...req.user, ...set }) });
}));

/* CHANGE EMAIL */

app.post('/api/me/email', auth, wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const old = req.user.email;

  if (!validEmail(email)) {
    return bad(res, 'Use your school email ending in ' + EMAIL_DOMAIN);
  }

  if (email === old) {
    return bad(res, 'That is already your email.');
  }

  if (!(await bcrypt.compare(String(req.body.password ?? ''), req.user.pw))) {
    return bad(res, 'Current password is incorrect.');
  }

  if (await col('users').findOne({ email })) {
    return bad(res, 'This email is already registered.');
  }

  await col('users').updateOne({ _id: req.user._id }, { $set: { email } });
  await col('reports').updateMany({ owner: old }, { $set: { owner: email } });
  await col('notifications').updateMany({ to: old }, { $set: { to: email } });

  res.json({ user: pub({ ...req.user, email }) });
}));

/* CHANGE PASSWORD */

app.post('/api/me/password', auth, wrap(async (req, res) => {
  const current = String(req.body.current ?? '');
  const newPw = String(req.body.next ?? '');

  if (!(await bcrypt.compare(current, req.user.pw))) {
    return bad(res, 'Current password is incorrect.');
  }

  if (newPw.length < 6) {
    return bad(res, 'New password must be at least 6 characters.');
  }

  if (newPw === current) {
    return bad(res, 'New password must be different from the current one.');
  }

  await col('users').updateOne(
    { _id: req.user._id },
    { $set: { pw: await bcrypt.hash(newPw, 10) } }
  );

  res.json({ ok: true });
}));

/* ---------- reports ---------- */

/* GET REPORTS */

app.get('/api/reports', auth, wrap(async (req, res) => {
  const q = req.user.staff ? {} : { owner: req.user.email };

  const list = await col('reports').find(q).sort({ id: -1 }).toArray();

  res.json(list.map(out));
}));

/* CREATE REPORT */

app.post('/api/reports', auth, wrap(async (req, res) => {
  if (req.user.staff) {
    return bad(res, 'Admin accounts cannot submit reports.', 403);
  }

  const type = clean(req.body.type, 20);
  const bld = clean(req.body.bld, 60);
  const room = clean(req.body.room, 80);
  const desc = clean(req.body.desc, 1000);
  const photo = req.body.photo ?? '';

  if (!TYPES.includes(type)) {
    return bad(res, 'Choose a valid issue type.');
  }

  if (!bld) {
    return bad(res, 'Choose a building.');
  }

  if (!room) {
    return bad(res, 'Enter the room or exact location.');
  }

  if (desc.length < 5) {
    return bad(res, 'Add a short description (at least 5 characters).');
  }

  if (!validPhoto(photo)) {
    return bad(res, 'That photo is not valid or is too large.');
  }

  const report = {
    id: await nextId('reports'),
    type,
    bld,
    room,
    desc,
    owner: req.user.email,
    status: 'submitted',
    prio: '',
    photo,
    history: [{ s: 'submitted', at: new Date().toISOString() }],
    remarks: [],
  };

  const duplicate = (await findDups(report)).length > 0;

  await col('reports').insertOne(report);

  res.status(201).json({ report: out(report), duplicate });
}));

/* UPDATE REPORT */

app.patch('/api/reports/:id', auth, staffOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);

  const r = await col('reports').findOne({ id });

  if (!r) {
    return bad(res, 'Report not found.', 404);
  }

  const { prio, status, remark } = req.body;

  const now = new Date().toISOString();

  if (status === 'rejected' && r.status !== 'rejected' && !clean(remark, 500)) {
    return bad(res, 'Give a reason for rejecting this report.');
  }

  const $set = {};
  const $push = {};
  const notes = [];

  if (prio !== undefined) {
    if (!PRIOS.includes(prio)) {
      return bad(res, 'Invalid priority.');
    }

    $set.prio = prio;
  }

  if (status !== undefined) {
    if (!STATUSES.includes(status)) {
      return bad(res, 'Invalid status.');
    }

    if (status !== r.status) {
      $set.status = status;
      $push.history = { s: status, at: now };

      notes.push(`Your ${r.type} report (#${r.id}) is now ${LABEL[status]}.`);
    }
  }

  if (remark !== undefined) {
    const text = clean(remark, 500);

    if (!text) {
      return bad(res, 'Write a remark first.');
    }

    $push.remarks = { text, at: now };

    notes.push(`Maintenance added a remark on your ${r.type} report (#${r.id}).`);
  }

  const ops = {};

  if (Object.keys($set).length) {
    ops.$set = $set;
  }

  if (Object.keys($push).length) {
    ops.$push = $push;
  }

  if (Object.keys(ops).length) {
    await col('reports').updateOne({ id }, ops);
  }

  for (const n of notes) {
    await notify(r.owner, r.id, n);
  }

  res.json(out(await col('reports').findOne({ id })));
}));

/* DELETE REPORT (admin only) */

app.delete('/api/reports/:id', auth, staffOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);

  const r = await col('reports').deleteOne({ id });

  if (!r.deletedCount) {
    return bad(res, 'Report not found.', 404);
  }

  await col('notifications').deleteMany({ rid: id });

  res.json({ ok: true });
}));

/* MERGE DUPLICATE REPORTS */

app.post('/api/reports/:id/merge', auth, staffOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);

  const r = await col('reports').findOne({ id });

  if (!r) {
    return bad(res, 'Report not found.', 404);
  }

  const dups = await findDups(r);

  const now = new Date().toISOString();

  for (const o of dups) {
    await col('reports').updateOne(
      { id: o.id },
      {
        $set: { status: 'resolved' },
        $push: {
          history: { s: 'resolved', at: now },
          remarks: {
            text: `Merged into report #${r.id} (same issue reported earlier).`,
            at: now,
          },
        },
      }
    );

    await notify(
      o.owner,
      o.id,
      `Your ${o.type} report (#${o.id}) was merged into report #${r.id}.`
    );
  }

  res.json({ merged: dups.length });
}));

/* ---------- notifications ---------- */

/* GET NOTIFICATIONS */

app.get('/api/notifications', auth, wrap(async (req, res) => {
  const list = await col('notifications')
    .find({ to: req.user.email })
    .sort({ id: -1 })
    .toArray();

  res.json(list.map(out));
}));

/* READ ALL NOTIFICATIONS */

app.post('/api/notifications/read-all', auth, wrap(async (req, res) => {
  await col('notifications').updateMany(
    { to: req.user.email, read: false },
    { $set: { read: true } }
  );

  res.json({ ok: true });
}));

/* READ SINGLE NOTIFICATION */

app.post('/api/notifications/:id/read', auth, wrap(async (req, res) => {
  await col('notifications').updateOne(
    { id: Number(req.params.id), to: req.user.email },
    { $set: { read: true } }
  );

  res.json({ ok: true });
}));

/* ---------- error handling ---------- */

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return bad(res, 'That photo is too large.', 413);
  }

  console.error(err);

  bad(res, 'Server error. Please try again.', 500);
});

/* ---------- startup ---------- */

async function seedAdmin() {
  const email = ADMIN_EMAIL.toLowerCase();

  if (await col('users').findOne({ email })) {
    return;
  }

  if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 6) {
    console.warn(
      'No admin account yet and ADMIN_PASSWORD is not set (6+ chars). Skipping admin seed.'
    );
    return;
  }

  await col('users').insertOne({
    email,
    name: 'Maintenance Office',
    staff: true,
    photo: '',
    pw: await bcrypt.hash(ADMIN_PASSWORD, 10),
  });

  console.log('Created admin account:', email);
}

(async () => {
  const client = new MongoClient(MONGODB_URI);

  await client.connect();

  db = client.db(DB_NAME);

  await col('users').createIndex({ email: 1 }, { unique: true });
  await col('reports').createIndex({ id: 1 }, { unique: true });
  await col('reports').createIndex({ owner: 1 });
  await col('notifications').createIndex({ to: 1, id: -1 });

  await seedAdmin();

  app.listen(PORT, () => {
    console.log(`FixTrck API running on port ${PORT}, database "${DB_NAME}"`);
  });
})().catch((err) => {
  console.error('Startup failed:', err);
  process.exit(1);
});
