// Accounts: the owner (configured by env vars) plus users the owner adds from the dashboard.
// Every password and hook token is generated here, never chosen by a person.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';   // no 0/o/1/l/i: easy to read out loud
export const OWNER_ID = 'owner';

export const genPassword = () =>                        // e.g. "k7mq-2xpa-v9re-h4tn" (~79 bits)
  Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');
export const genToken = () => `at_${randomBytes(24).toString('hex')}`;
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

const pub = (u) => u && ({ id: u.id, name: u.name, isAdmin: u.is_admin });

export class Users {
  constructor(db, { ownerPassword = '', ownerToken = '', ownerName = 'Admin' } = {}) {
    this.db = db; this.ownerPassword = ownerPassword; this.ownerToken = ownerToken; this.ownerName = ownerName;
  }

  async ensureOwner() {
    await this.db.query(
      `INSERT INTO users (id, name, is_admin, created_at) VALUES ($1, $2, true, $3)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_admin = true`,
      [OWNER_ID, this.ownerName, Date.now()]);
  }

  async get(id) {
    const [u] = await this.db.query('SELECT * FROM users WHERE id = $1', [id]);
    return pub(u);
  }

  async byPassword(pw) {
    if (!pw) return null;
    if (this.ownerPassword && safeEqual(pw, this.ownerPassword)) return this.get(OWNER_ID);
    const [u] = await this.db.query('SELECT * FROM users WHERE pass_hash = $1', [sha256(pw.trim())]);
    return pub(u);
  }

  async byToken(tok) {
    if (!tok) return null;
    if (this.ownerToken && safeEqual(tok, this.ownerToken)) return this.get(OWNER_ID);
    const [u] = await this.db.query('SELECT * FROM users WHERE token_hash = $1', [sha256(tok)]);
    return pub(u);
  }

  async list() {
    return (await this.db.query(
      `SELECT u.id, u.name, u.is_admin, u.created_at, u.token_hash IS NOT NULL AS connected,
              (SELECT MAX(last_at) FROM sessions s WHERE s.user_id = u.id) AS last_activity,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id)::int AS sessions
         FROM users u ORDER BY u.is_admin DESC, u.created_at`)).map((u) => ({
      id: u.id, name: u.name, isAdmin: u.is_admin, createdAt: u.created_at,
      connected: u.connected || (u.id === OWNER_ID && Boolean(this.ownerToken)),
      lastActivity: u.last_activity, sessions: u.sessions,
    }));
  }

  /** Returns the new user and their password (shown once, never stored in plain text). */
  async create(name) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!clean) throw Object.assign(new Error('name is required'), { status: 400 });
    const id = randomBytes(6).toString('base64url');
    const password = genPassword();
    await this.db.query(
      'INSERT INTO users (id, name, pass_hash, created_at) VALUES ($1, $2, $3, $4)',
      [id, clean, sha256(password), Date.now()]);
    return { user: await this.get(id), password };
  }

  async resetPassword(id) {
    if (id === OWNER_ID) throw Object.assign(new Error('the owner password is set in Vercel env vars'), { status: 400 });
    const password = genPassword();
    const r = await this.db.query('UPDATE users SET pass_hash = $1 WHERE id = $2 RETURNING id', [sha256(password), id]);
    if (!r.length) throw Object.assign(new Error('no such user'), { status: 404 });
    return password;
  }

  /** New hook token for this user; the previous one stops working. */
  async newToken(id) {
    const token = genToken();
    await this.db.query('UPDATE users SET token_hash = $1 WHERE id = $2', [sha256(token), id]);
    return token;
  }

  /** Deletes the account and everything it recorded. */
  async remove(id) {
    if (id === OWNER_ID) throw Object.assign(new Error('cannot remove the owner'), { status: 400 });
    await this.db.tx(async (q) => {
      await q('DELETE FROM marks WHERE session_id IN (SELECT id FROM sessions WHERE user_id = $1)', [id]);
      await q('DELETE FROM turns WHERE session_id IN (SELECT id FROM sessions WHERE user_id = $1)', [id]);
      await q('DELETE FROM sessions WHERE user_id = $1', [id]);
      await q('DELETE FROM raw WHERE user_id = $1', [id]);
      await q('DELETE FROM inbox WHERE user_id = $1', [id]);
      await q('DELETE FROM approvals WHERE user_id = $1', [id]);
      await q('DELETE FROM approval_rules WHERE user_id = $1', [id]);
      await q('DELETE FROM manager_log WHERE user_id = $1', [id]);
      await q('DELETE FROM manager_rules WHERE user_id = $1', [id]);
      await q('DELETE FROM manager_settings WHERE user_id = $1', [id]);
      const r = await q('DELETE FROM users WHERE id = $1 RETURNING id', [id]);
      if (!r.length) throw Object.assign(new Error('no such user'), { status: 404 });
    });
  }
}
