// FILE INI DIGENERATE DARI server.ts - jangan edit manual.
// Regenerasi otomatis saat `npm run build` ( lewat scripts/sync-api.mjs ).

import express, { Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import path from 'path';
import fs from 'fs';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const JSON_LIMIT = '100kb';
const BCRYPT_ROUNDS = 12;
const SESSION_COOKIE = 'fj_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 hari

app.use(express.json({ limit: JSON_LIMIT }));

// ----------------------------------------------------
// 0. HEADER KEAMANAN
// ----------------------------------------------------
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');

  if (IS_PRODUCTION) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    );
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
});

// ----------------------------------------------------
// 1. KONEKSI DATABASE (TIDAK ADA CREDENTIAL DI KODE)
// ----------------------------------------------------
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('[FATAL] DATABASE_URL belum diset. Aplikasi tidak bisa terhubung ke database.');
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

// ----------------------------------------------------
// 2. SESSION: TOKEN TERTANDATANGAN DI COOKIE HTTPONLY
// ----------------------------------------------------
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto
    .createHash('sha256')
    .update('finance-journal-session|' + (DATABASE_URL || 'local-dev-only'))
    .digest('hex');

type SessionPayload = {
  uid: number;
  role: string;
  iat: number;
  exp: number;
};

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function signSession(userId: number, role: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    uid: userId,
    role,
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
  };

  const encoded = base64Url(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');

  return `${encoded}.${signature}`;
}

function verifySession(token: string | undefined): SessionPayload | null {
  if (!token || !token.includes('.')) return null;

  const [encoded, signature] = token.split('.');
  if (!encoded || !signature) return null;

  const expected = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;

    if (
      !payload ||
      !Number.isInteger(payload.uid) ||
      typeof payload.role !== 'string' ||
      typeof payload.exp !== 'number' ||
      payload.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;

  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;

    const key = part.slice(0, index).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }

  return undefined;
}

function requestIsSecure(req: Request): boolean {
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;

  return IS_PRODUCTION || req.secure || proto === 'https';
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: requestIsSecure(req),
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS * 1000,
  });
}

function clearSessionCookie(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: requestIsSecure(req),
    sameSite: 'lax',
    path: '/',
  });
}

// ----------------------------------------------------
// 3. RATE LIMIT (HANYA MENGHITUNG PERCOBAAN GAGAL)
// ----------------------------------------------------
type RateRecord = { count: number; first: number };
const rateStore = new Map<string, RateRecord>();

function cleanupRateStore(): void {
  const now = Date.now();
  for (const [key, record] of rateStore) {
    if (now - record.first > 30 * 60 * 1000) rateStore.delete(key);
  }
}

function isRateLimited(key: string, max = 8, windowMs = 15 * 60 * 1000): boolean {
  cleanupRateStore();
  const record = rateStore.get(key);
  if (!record) return false;

  if (Date.now() - record.first > windowMs) {
    rateStore.delete(key);
    return false;
  }

  return record.count >= max;
}

function recordRateFailure(key: string): void {
  const now = Date.now();
  const record = rateStore.get(key);

  if (!record || now - record.first > 15 * 60 * 1000) {
    rateStore.set(key, { count: 1, first: now });
    return;
  }

  record.count += 1;
}

function clearRateFailures(key: string): void {
  rateStore.delete(key);
}

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

// ----------------------------------------------------
// 4. HELPER VALIDASI & RESPON
// ----------------------------------------------------
type PublicUser = { id: number; name: string; email: string; role: string };

type RequestUser = PublicUser & { password_reset_required?: boolean };

function publicUser(user: any): PublicUser {
  return {
    id: Number(user.id),
    name: String(user.name),
    email: String(user.email),
    role: String(user.role),
  };
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function isEmail(value: string): boolean {
  return value.length <= 150 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isValidPassword(value: string): boolean {
  return value.length >= 8 && value.length <= 200;
}

function currentUser(req: Request): RequestUser | undefined {
  return (req as Request & { user?: RequestUser }).user;
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!currentUser(req)) {
    res.status(401).json({ error: 'Sesi tidak valid. Silakan masuk kembali.' });
    return;
  }

  next();
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const user = currentUser(req);

  if (!user) {
    res.status(401).json({ error: 'Sesi tidak valid. Silakan masuk kembali.' });
    return;
  }

  if (user.role !== 'admin') {
    res.status(403).json({ error: 'Akses ditolak. Fitur ini khusus administrator.' });
    return;
  }

  next();
}

function fail(res: Response, status: number, message: string, error?: unknown): void {
  if (error) console.error('[API]', message, error);
  res.status(status).json({ error: message });
}

// ----------------------------------------------------
// 5. ANTI-CSRF: COOKIE SAME-SITE + CEK ORIGIN
// ----------------------------------------------------
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Cookie');

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;

    if (origin) {
      try {
        const originHost = new URL(origin).host;
        if (originHost !== req.headers.host) {
          res.status(403).json({ error: 'Permintaan lintas situs ditolak.' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Origin permintaan tidak valid.' });
        return;
      }
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && !['same-origin', 'same-site', 'none'].includes(String(fetchSite))) {
      res.status(403).json({ error: 'Permintaan lintas situs ditolak.' });
      return;
    }
  }

  next();
});

// ----------------------------------------------------
// 6. ATTACH USER DARI SESSION COOKIE
// ----------------------------------------------------
app.use('/api', async (req, _res, next) => {
  const payload = verifySession(readCookie(req, SESSION_COOKIE));

  if (!payload) {
    next();
    return;
  }

  try {
    const result = await pool.query(
      'SELECT id, name, email, role, password_reset_required FROM users WHERE id = $1 LIMIT 1',
      [payload.uid]
    );

    if (result.rows.length > 0) {
      (req as Request & { user?: RequestUser }).user = result.rows[0];
    }
  } catch (error) {
    console.error('[SESSION] Gagal memuat user:', error);
  }

  next();
});

// ----------------------------------------------------
// 7. INISIALISASI DATABASE (TANPA AKUN DEMO / PASSWORD DEFAULT)
// ----------------------------------------------------
const SUPER_ADMIN_EMAILS: string[] = (process.env.SUPER_ADMIN_EMAILS || 'admin@financejournal.pro')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);

function isSuperAdminEmail(email: unknown): boolean {
  if (typeof email !== 'string') return false;
  return SUPER_ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

async function initDatabase(): Promise<void> {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        email VARCHAR(150) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(20) NOT NULL DEFAULT 'user',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS daftar_akun (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        nama_lengkap VARCHAR(100) NOT NULL,
        email VARCHAR(150) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_name VARCHAR(100),
        user_email VARCHAR(150),
        description VARCHAR(255) NOT NULL,
        amount NUMERIC(15,2) NOT NULL,
        type VARCHAR(20) NOT NULL,
        transaction_date TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE transactions ALTER COLUMN type TYPE VARCHAR(20);
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS user_name VARCHAR(100);
      ALTER TABLE transactions ADD COLUMN IF NOT EXISTS user_email VARCHAR(150);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_required BOOLEAN DEFAULT FALSE;

      CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(transaction_date DESC);
      CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users(LOWER(email));

      UPDATE transactions t
      SET user_name = u.name, user_email = u.email
      FROM users u
      WHERE t.user_id = u.id AND (t.user_name IS NULL OR t.user_email IS NULL);
    `);

    // Akun admin hanya dibuat jika ADMIN_EMAIL + ADMIN_PASSWORD / ADMIN_PASSWORD_HASH
    // diset lewat environment. Tidak ada password default di source code.
    const adminEmail = cleanText(process.env.ADMIN_EMAIL, 150).toLowerCase();
    const adminPassword = typeof process.env.ADMIN_PASSWORD === 'string' ? process.env.ADMIN_PASSWORD : '';
    const adminPasswordHash = typeof process.env.ADMIN_PASSWORD_HASH === 'string' ? process.env.ADMIN_PASSWORD_HASH : '';

    if (adminEmail && (adminPassword || adminPasswordHash)) {
      const exists = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1', [adminEmail]);

      if (exists.rows.length === 0) {
        const hash = adminPasswordHash || (await bcrypt.hash(adminPassword, BCRYPT_ROUNDS));
        const inserted = await pool.query(
          `INSERT INTO users (name, email, password_hash, role)
           VALUES ($1, $2, $3, 'admin')
           RETURNING id, name, email`,
          ['Administrator', adminEmail, hash]
        );

        await pool.query(
          'INSERT INTO daftar_akun (user_id, nama_lengkap, email) VALUES ($1, $2, $3)',
          [inserted.rows[0].id, inserted.rows[0].name, inserted.rows[0].email]
        );

        console.log('[DB] Akun admin awal dibuat dari environment.');
      }
    }
  } catch (error) {
    console.error('[DB] Inisialisasi database gagal:', error);
  }
}

void initDatabase();

// ----------------------------------------------------
// 8. STATUS DATABASE (TANPA MEMBOCORKAN JUMLAH DATA)
// ----------------------------------------------------
app.get('/api/db-status', async (_req: Request, res: Response) => {
  const started = Date.now();

  try {
    await pool.query('SELECT 1');
    res.json({ connected: true, latencyMs: Date.now() - started });
  } catch {
    res.status(503).json({ connected: false });
  }
});

// ----------------------------------------------------
// 9. AUTENTIKASI
// ----------------------------------------------------
app.post('/api/auth/register', async (req: Request, res: Response) => {
  try {
    const name = cleanText(req.body?.name, 100);
    const email = cleanText(req.body?.email, 150).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const ipKey = `register|${clientIp(req)}`;

    if (isRateLimited(ipKey, 12, 60 * 60 * 1000)) {
      fail(res, 429, 'Terlalu banyak percobaan pendaftaran. Coba lagi nanti.');
      return;
    }

    if (name.length < 2 || !isEmail(email) || !isValidPassword(password)) {
      recordRateFailure(ipKey);
      fail(res, 400, 'Nama minimal 2 karakter, email valid, dan password minimal 8 karakter.');
      return;
    }

    const existing = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);

    if (existing.rows.length > 0) {
      recordRateFailure(ipKey);
      fail(res, 409, 'Email sudah terdaftar. Silakan masuk atau gunakan email lain.');
      return;
    }

    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const userResult = await client.query(
        `INSERT INTO users (name, email, password_hash, role)
         VALUES ($1, $2, $3, 'user')
         RETURNING id, name, email, role`,
        [name, email, hash]
      );

      const user = userResult.rows[0];

      await client.query(
        'INSERT INTO daftar_akun (user_id, nama_lengkap, email) VALUES ($1, $2, $3)',
        [user.id, user.name, user.email]
      );

      await client.query('COMMIT');
      clearRateFailures(ipKey);

      setSessionCookie(req, res, signSession(user.id, user.role));

      res.status(201).json({
        message: 'Registrasi berhasil!',
        user: publicUser(user),
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    fail(res, 500, 'Gagal membuat akun. Silakan coba lagi.', error);
  }
});

app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const email = cleanText(req.body?.email, 150).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const key = `login|${clientIp(req)}|${email}`;

    if (!isEmail(email) || !password) {
      fail(res, 400, 'Email dan password wajib diisi.');
      return;
    }

    if (isRateLimited(key)) {
      fail(res, 429, 'Terlalu banyak percobaan masuk. Silakan coba lagi 15 menit lagi.');
      return;
    }

    const result = await pool.query('SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
    const user = result.rows[0];

    if (!user) {
      recordRateFailure(key);
      fail(res, 401, 'Email atau password salah.');
      return;
    }

    const match = await bcrypt.compare(password, String(user.password_hash));

    if (!match) {
      recordRateFailure(key);
      fail(res, 401, 'Email atau password salah.');
      return;
    }

    clearRateFailures(key);

    if (user.password_reset_required) {
      await pool.query('UPDATE users SET password_reset_required = FALSE WHERE id = $1', [user.id]);
    }

    setSessionCookie(req, res, signSession(user.id, user.role));

    res.json({
      message: 'Login berhasil!',
      user: publicUser(user),
    });
  } catch (error) {
    fail(res, 500, 'Gagal masuk. Silakan coba lagi.', error);
  }
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  clearSessionCookie(req, res);
  res.json({ message: 'Berhasil keluar.' });
});

app.get('/api/auth/me', requireAuth, (req: Request, res: Response) => {
  res.json({ user: publicUser(currentUser(req)) });
});

// Status akun hanya untuk diri sendiri; tidak menerima userId/email dari client.
app.get('/api/auth/check-status', requireAuth, (req: Request, res: Response) => {
  const user = currentUser(req)!;

  res.json({
    exists: true,
    passwordResetRequired: Boolean(user.password_reset_required),
    email: user.email,
    name: user.name,
    message: '',
  });
});

// Ganti password dengan verifikasi password lama (bukan reset tanpa verifikasi).
app.post('/api/auth/forgot-password', async (req: Request, res: Response) => {
  try {
    const email = cleanText(req.body?.email, 150).toLowerCase();
    const oldPassword = typeof req.body?.oldPassword === 'string' ? req.body.oldPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
    const key = `forgot|${clientIp(req)}|${email}`;

    if (!isEmail(email) || !oldPassword || !newPassword) {
      fail(res, 400, 'Email, password lama, dan password baru wajib diisi.');
      return;
    }

    if (!isValidPassword(newPassword)) {
      fail(res, 400, 'Password baru minimal 8 karakter.');
      return;
    }

    if (isRateLimited(key)) {
      fail(res, 429, 'Terlalu banyak percobaan. Silakan coba lagi nanti.');
      return;
    }

    const result = await pool.query(
      'SELECT id, password_hash FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    const user = result.rows[0];

    if (!user) {
      recordRateFailure(key);
      fail(res, 401, 'Email atau password lama salah.');
      return;
    }

    const valid = await bcrypt.compare(oldPassword, String(user.password_hash));

    if (!valid) {
      recordRateFailure(key);
      fail(res, 401, 'Email atau password lama salah.');
      return;
    }

    if (oldPassword === newPassword) {
      fail(res, 400, 'Password baru tidak boleh sama dengan password lama.');
      return;
    }

    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

    await pool.query(
      'UPDATE users SET password_hash = $1, password_reset_required = FALSE WHERE id = $2',
      [hash, user.id]
    );

    clearRateFailures(key);
    res.json({ message: 'Password berhasil diperbarui. Silakan masuk dengan password baru.' });
  } catch (error) {
    fail(res, 500, 'Gagal memperbarui password. Silakan coba lagi.', error);
  }
});

// ----------------------------------------------------
// 10. TRANSAKSI (SELALU MILIK USER DARI SESSION)
// ----------------------------------------------------
app.post('/api/transactions', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = currentUser(req)!;
    const description = cleanText(req.body?.description, 255);
    const amount = Number(req.body?.amount);
    const rawType = req.body?.type;
    const type = rawType === 'pengeluaran' ? 'pengeluaran' : rawType === 'pemasukan' ? 'pemasukan' : '';
    const txDate = req.body?.transaction_date ? new Date(req.body.transaction_date) : new Date();

    if (
      description.length < 1 ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > 1_000_000_000_000 ||
      !type ||
      Number.isNaN(txDate.getTime())
    ) {
      fail(res, 400, 'Data transaksi tidak valid.');
      return;
    }

    const insert = await pool.query(
      `INSERT INTO transactions (user_id, user_name, user_email, description, amount, type, transaction_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, user_id, user_name, user_email, description, amount, type, transaction_date, created_at`,
      [user.id, user.name, user.email, description, amount, type, txDate]
    );

    res.status(201).json({
      message: type === 'pemasukan' ? 'Pemasukan berhasil dicatat!' : 'Pengeluaran berhasil dicatat!',
      transaction: insert.rows[0],
    });
  } catch (error) {
    fail(res, 500, 'Gagal mencatat transaksi.', error);
  }
});

app.get('/api/transactions', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = currentUser(req)!;
    const type = typeof req.query.type === 'string' ? req.query.type : '';
    const search = cleanText(req.query.search, 100).toLowerCase();
    const requestedLimit = Number.parseInt(String(req.query.limit || '200'), 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 200;

    let sql = 'SELECT * FROM transactions WHERE user_id = $1';
    const params: any[] = [user.id];
    let index = 2;

    if (type === 'pemasukan' || type === 'pengeluaran') {
      sql += ` AND type = $${index++}`;
      params.push(type);
    }

    if (search) {
      sql += ` AND (LOWER(description) LIKE $${index} OR LOWER(user_name) LIKE $${index})`;
      params.push(`%${search}%`);
      index++;
    }

    sql += ` ORDER BY transaction_date DESC, id DESC LIMIT $${index}`;
    params.push(limit);

    const result = await pool.query(sql, params);

    let totalIncome = 0;
    let totalExpense = 0;

    const transactions = result.rows.map((row) => {
      const amount = Number.parseFloat(row.amount);

      if (row.type === 'pemasukan') totalIncome += amount;
      else totalExpense += amount;

      return {
        id: row.id,
        userId: row.user_id,
        userName: row.user_name,
        userEmail: row.user_email,
        description: row.description,
        amount,
        type: row.type,
        transactionDate: row.transaction_date,
        createdAt: row.created_at,
      };
    });

    res.json({
      transactions,
      summary: {
        totalIncome,
        totalExpense,
        netBalance: totalIncome - totalExpense,
        totalCount: transactions.length,
      },
    });
  } catch (error) {
    fail(res, 500, 'Gagal memuat transaksi.', error);
  }
});

app.put('/api/transactions/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = currentUser(req)!;
    const id = Number.parseInt(req.params.id, 10);
    const description = cleanText(req.body?.description, 255);
    const amount = Number(req.body?.amount);
    const rawType = req.body?.type;
    const type = rawType === 'pengeluaran' ? 'pengeluaran' : rawType === 'pemasukan' ? 'pemasukan' : '';
    const txDate = req.body?.transaction_date ? new Date(req.body.transaction_date) : new Date();

    if (
      !Number.isInteger(id) ||
      description.length < 1 ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > 1_000_000_000_000 ||
      !type ||
      Number.isNaN(txDate.getTime())
    ) {
      fail(res, 400, 'Data transaksi tidak valid.');
      return;
    }

    const result = await pool.query(
      `UPDATE transactions
       SET description = $1, amount = $2, type = $3, transaction_date = $4
       WHERE id = $5 AND user_id = $6
       RETURNING *`,
      [description, amount, type, txDate, id, user.id]
    );

    if (result.rows.length === 0) {
      fail(res, 404, 'Transaksi tidak ditemukan atau bukan milik Anda.');
      return;
    }

    res.json({ message: 'Transaksi diperbarui.', transaction: result.rows[0] });
  } catch (error) {
    fail(res, 500, 'Gagal memperbarui transaksi.', error);
  }
});

app.delete('/api/transactions/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = currentUser(req)!;
    const id = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(id)) {
      fail(res, 400, 'ID transaksi tidak valid.');
      return;
    }

    const result = await pool.query(
      'DELETE FROM transactions WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, user.id]
    );

    if (result.rows.length === 0) {
      fail(res, 404, 'Transaksi tidak ditemukan atau bukan milik Anda.');
      return;
    }

    res.json({ message: 'Transaksi berhasil dihapus.' });
  } catch (error) {
    fail(res, 500, 'Gagal menghapus transaksi.', error);
  }
});

// ----------------------------------------------------
// 11. ADMIN (WAJIB ROLE ADMIN)
// ----------------------------------------------------
app.get('/api/admin/users', requireAdmin, async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(`
      SELECT
        u.id, u.name, u.email, u.role, u.created_at, u.password_reset_required,
        da.nama_lengkap AS daftar_nama,
        COALESCE(SUM(CASE WHEN t.type = 'pemasukan' THEN t.amount ELSE 0 END), 0) AS total_pemasukan,
        COALESCE(SUM(CASE WHEN t.type = 'pengeluaran' THEN t.amount ELSE 0 END), 0) AS total_pengeluaran,
        COUNT(t.id) AS total_transaksi
      FROM users u
      LEFT JOIN daftar_akun da ON da.user_id = u.id
      LEFT JOIN transactions t ON t.user_id = u.id
      GROUP BY u.id, u.name, u.email, u.role, u.created_at, u.password_reset_required, da.nama_lengkap
      ORDER BY u.id ASC
    `);

    const users = await Promise.all(
      result.rows.map(async (row) => {
        const income = Number.parseFloat(row.total_pemasukan);
        const expense = Number.parseFloat(row.total_pengeluaran);

        const lastIncome = await pool.query(
          "SELECT description FROM transactions WHERE user_id = $1 AND type = 'pemasukan' ORDER BY transaction_date DESC LIMIT 1",
          [row.id]
        );
        const lastExpense = await pool.query(
          "SELECT description FROM transactions WHERE user_id = $1 AND type = 'pengeluaran' ORDER BY transaction_date DESC LIMIT 1",
          [row.id]
        );

        return {
          id: row.id,
          name: row.name,
          daftarNama: row.daftar_nama || row.name,
          email: row.email,
          role: row.role,
          isSuperAdmin: isSuperAdminEmail(row.email),
          createdAt: row.created_at,
          passwordResetRequired: Boolean(row.password_reset_required),
          totalPemasukan: income,
          totalPengeluaran: expense,
          saldo: income - expense,
          expensePercentage: income > 0 ? Math.min(100, Math.round((expense / income) * 100)) : expense > 0 ? 100 : 0,
          totalTransaksi: Number.parseInt(row.total_transaksi, 10),
          recentIncomeSource: lastIncome.rows[0]?.description || null,
          recentExpenseItem: lastExpense.rows[0]?.description || null,
        };
      })
    );

    res.json({ users });
  } catch (error) {
    fail(res, 500, 'Gagal memuat monitoring pengguna.', error);
  }
});

app.get('/api/admin/users/:id/breakdown', requireAdmin, async (req: Request, res: Response) => {
  try {
    const id = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(id)) {
      fail(res, 400, 'ID pengguna tidak valid.');
      return;
    }

    const userResult = await pool.query(
      'SELECT id, name, email, role, created_at FROM users WHERE id = $1 LIMIT 1',
      [id]
    );

    if (userResult.rows.length === 0) {
      fail(res, 404, 'Pengguna tidak ditemukan.');
      return;
    }

    const txResult = await pool.query(
      'SELECT * FROM transactions WHERE user_id = $1 ORDER BY transaction_date DESC',
      [id]
    );

    let totalIncome = 0;
    let totalExpense = 0;
    const incomes: any[] = [];
    const expenses: any[] = [];

    const allTransactions = txResult.rows.map((row) => {
      const amount = Number.parseFloat(row.amount);
      const tx = {
        id: row.id,
        userId: row.user_id,
        userName: row.user_name || userResult.rows[0].name,
        userEmail: row.user_email || userResult.rows[0].email,
        description: row.description,
        amount,
        type: row.type,
        transactionDate: row.transaction_date,
        createdAt: row.created_at,
      };

      if (row.type === 'pemasukan') {
        totalIncome += amount;
        incomes.push(tx);
      } else {
        totalExpense += amount;
        expenses.push(tx);
      }

      return tx;
    });

    const expensePercentage =
      totalIncome > 0 ? Math.min(100, (totalExpense / totalIncome) * 100) : totalExpense > 0 ? 100 : 0;

    res.json({
      user: userResult.rows[0],
      totalPemasukan: totalIncome,
      totalPengeluaran: totalExpense,
      saldo: totalIncome - totalExpense,
      expensePercentage: Math.round(expensePercentage * 10) / 10,
      remainingPercentage: Math.round(Math.max(0, 100 - expensePercentage) * 10) / 10,
      incomes,
      expenses,
      allTransactions,
    });
  } catch (error) {
    fail(res, 500, 'Gagal memuat rincian pengguna.', error);
  }
});

app.patch('/api/admin/users/:id/role', requireAdmin, async (req: Request, res: Response) => {
  try {
    const actor = currentUser(req)!;
    const id = Number.parseInt(req.params.id, 10);
    const role = req.body?.role;

    if (!Number.isInteger(id)) {
      fail(res, 400, 'ID pengguna tidak valid.');
      return;
    }

    if (id === actor.id) {
      fail(res, 400, 'Anda tidak dapat mengubah peran akun sendiri.');
      return;
    }

    if (role !== 'admin' && role !== 'user') {
      fail(res, 400, 'Role harus "admin" atau "user".');
      return;
    }

    const target = await pool.query('SELECT id, name, email FROM users WHERE id = $1 LIMIT 1', [id]);

    if (target.rows.length === 0) {
      fail(res, 404, 'Pengguna tidak ditemukan.');
      return;
    }

    if (isSuperAdminEmail(target.rows[0].email)) {
      fail(res, 403, 'Akun admin utama tidak dapat diubah perannya.');
      return;
    }

    const updated = await pool.query(
      'UPDATE users SET role = $1 WHERE id = $2 RETURNING id, name, email, role',
      [role, id]
    );

    res.json({
      message: `Akses berhasil diubah menjadi ${role === 'admin' ? 'Admin' : 'Pengguna Biasa'}.`,
      user: updated.rows[0],
    });
  } catch (error) {
    fail(res, 500, 'Gagal mengubah peran pengguna.', error);
  }
});

app.post('/api/admin/clear-transactions', requireAdmin, async (req: Request, res: Response) => {
  try {
    const actor = currentUser(req)!;

    if (!isSuperAdminEmail(actor.email)) {
      fail(res, 403, 'Hanya admin utama yang boleh menghapus seluruh transaksi.');
      return;
    }

    if (req.body?.confirm !== 'HAPUS SEMUA') {
      fail(res, 400, 'Konfirmasi tidak valid. Kirim confirm: "HAPUS SEMUA".');
      return;
    }

    await pool.query('TRUNCATE TABLE transactions RESTART IDENTITY');
    res.json({ message: 'Seluruh data transaksi berhasil dibersihkan.' });
  } catch (error) {
    fail(res, 500, 'Gagal mengosongkan data transaksi.', error);
  }
});

// ----------------------------------------------------
// 12. PROFIL (HANYA DIRI SENDIRI)
// ----------------------------------------------------
app.patch('/api/users/:id/profile', requireAuth, async (req: Request, res: Response) => {
  try {
    const actor = currentUser(req)!;
    const id = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(id) || id !== actor.id) {
      fail(res, 403, 'Anda hanya dapat mengubah profil sendiri.');
      return;
    }

    const name = cleanText(req.body?.name, 100);
    const email = cleanText(req.body?.email, 150).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';

    if (name.length < 2) {
      fail(res, 400, 'Nama minimal 2 karakter.');
      return;
    }

    if (!isEmail(email)) {
      fail(res, 400, 'Format email tidak valid.');
      return;
    }

    if (password && !isValidPassword(password)) {
      fail(res, 400, 'Password baru minimal 8 karakter.');
      return;
    }

    if (password && !currentPassword) {
      fail(res, 400, 'Masukkan password saat ini untuk mengganti password.');
      return;
    }

    const duplicate = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2 LIMIT 1',
      [email, id]
    );

    if (duplicate.rows.length > 0) {
      fail(res, 409, 'Email sudah digunakan akun lain.');
      return;
    }

    let passwordHash: string | null = null;

    if (password) {
      const stored = await pool.query('SELECT password_hash FROM users WHERE id = $1 LIMIT 1', [id]);
      const valid = stored.rows[0]
        ? await bcrypt.compare(currentPassword, String(stored.rows[0].password_hash))
        : false;

      if (!valid) {
        fail(res, 401, 'Password saat ini salah.');
        return;
      }

      passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    }

    let sql = 'UPDATE users SET name = $1, email = $2';
    const params: any[] = [name, email];
    let index = 3;

    if (passwordHash) {
      sql += `, password_hash = $${index++}`;
      params.push(passwordHash);
    }

    sql += ` WHERE id = $${index} RETURNING id, name, email, role`;
    params.push(id);

    const updated = await pool.query(sql, params);

    if (updated.rows.length === 0) {
      fail(res, 404, 'Pengguna tidak ditemukan.');
      return;
    }

    await pool.query('UPDATE daftar_akun SET nama_lengkap = $1, email = $2 WHERE user_id = $3', [
      name,
      email,
      id,
    ]);
    await pool.query('UPDATE transactions SET user_name = $1, user_email = $2 WHERE user_id = $3', [
      name,
      email,
      id,
    ]);

    res.json({
      message: 'Profil berhasil diperbarui.',
      user: publicUser(updated.rows[0]),
    });
  } catch (error) {
    fail(res, 500, 'Gagal memperbarui profil.', error);
  }
});

// ----------------------------------------------------
// 13. STATIC FILES / SPA
// ----------------------------------------------------
async function startServer(): Promise<void> {
  const distExists = fs.existsSync(path.resolve(__dirname, 'dist'));

  if (!IS_PRODUCTION || !distExists) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  const PORT = Number.parseInt(process.env.PORT || '3000', 10);
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Finance Journal Pro berjalan di port ${PORT}`);
  });
}

if (!process.env.VERCEL) {
  void startServer();
}

export default app;
