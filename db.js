/* =========================================================
   Database layer.
   - Production: PostgreSQL (set DATABASE_URL, e.g. from Neon)
   - Local dev:  built-in node:sqlite (no setup)
   Both expose the same async API used by server.js.
   ========================================================= */

const USE_PG = !!process.env.DATABASE_URL;

export async function createDb() {
  return USE_PG ? createPg() : createSqlite();
}

/* ---------------- PostgreSQL ---------------- */
async function createPg() {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }, // Neon/Render require SSL
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      color TEXT,
      created_at BIGINT NOT NULL
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS color TEXT;
    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      cell_id TEXT NOT NULL,
      type TEXT NOT NULL,
      points INTEGER NOT NULL,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      photo TEXT,
      day TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cell ON deposits(cell_id);
    CREATE INDEX IF NOT EXISTS idx_userday ON deposits(user_id, type, day);
  `);

  return {
    kind: "postgres",
    async createUser(username, hash, color, createdAt) {
      try {
        const r = await pool.query(
          "INSERT INTO users (username, pass_hash, color, created_at) VALUES ($1,$2,$3,$4) RETURNING id",
          [username, hash, color, createdAt]
        );
        return { id: r.rows[0].id };
      } catch (e) {
        if (e.code === "23505") return null; // unique violation
        throw e;
      }
    },
    async getUserByUsername(username) {
      const r = await pool.query("SELECT id, username, pass_hash, color FROM users WHERE username=$1", [username]);
      return r.rows[0] || null;
    },
    async updateColor(userId, color) {
      await pool.query("UPDATE users SET color=$1 WHERE id=$2", [color, userId]);
    },
    async userColors() {
      const r = await pool.query("SELECT username, color FROM users");
      return r.rows;
    },
    async insertDeposit(d) {
      await pool.query(
        `INSERT INTO deposits (user_id, username, cell_id, type, points, lat, lng, photo, day, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [d.userId, d.username, d.cellId, d.type, d.points, d.lat, d.lng, d.photo, d.day, d.createdAt]
      );
    },
    async countToday(userId, type, day) {
      const r = await pool.query(
        "SELECT COUNT(*)::int AS n FROM deposits WHERE user_id=$1 AND type=$2 AND day=$3",
        [userId, type, day]
      );
      return r.rows[0].n;
    },
    async allDeposits() {
      const r = await pool.query(
        `SELECT id, username, cell_id, type, points, (photo IS NOT NULL) AS has_photo, created_at
         FROM deposits ORDER BY created_at ASC`
      );
      return r.rows;
    },
    async getPhoto(id) {
      const r = await pool.query("SELECT photo FROM deposits WHERE id=$1", [id]);
      return r.rows[0] ? r.rows[0].photo : null;
    },
  };
}

/* ---------------- SQLite (local dev) ---------------- */
async function createSqlite() {
  const { DatabaseSync } = await import("node:sqlite");
  const dbPath = process.env.DB_PATH || "data.db";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      color TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deposits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      cell_id TEXT NOT NULL,
      type TEXT NOT NULL,
      points INTEGER NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      photo TEXT,
      day TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cell ON deposits(cell_id);
    CREATE INDEX IF NOT EXISTS idx_userday ON deposits(user_id, type, day);
  `);
  // Migrate older DBs that predate the color column.
  try { db.exec("ALTER TABLE users ADD COLUMN color TEXT"); } catch { /* already exists */ }

  const sCreateUser = db.prepare("INSERT INTO users (username, pass_hash, color, created_at) VALUES (?,?,?,?)");
  const sGetUser = db.prepare("SELECT id, username, pass_hash, color FROM users WHERE username=?");
  const sUpdateColor = db.prepare("UPDATE users SET color=? WHERE id=?");
  const sColors = db.prepare("SELECT username, color FROM users");
  const sInsert = db.prepare(
    `INSERT INTO deposits (user_id, username, cell_id, type, points, lat, lng, photo, day, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  );
  const sCount = db.prepare("SELECT COUNT(*) AS n FROM deposits WHERE user_id=? AND type=? AND day=?");
  const sAll = db.prepare(
    `SELECT id, username, cell_id, type, points, (photo IS NOT NULL) AS has_photo, created_at
     FROM deposits ORDER BY created_at ASC`
  );
  const sPhoto = db.prepare("SELECT photo FROM deposits WHERE id=?");

  return {
    kind: "sqlite",
    async createUser(username, hash, color, createdAt) {
      try {
        const r = sCreateUser.run(username, hash, color, createdAt);
        return { id: Number(r.lastInsertRowid) };
      } catch (e) {
        if (String(e.message).includes("UNIQUE")) return null;
        throw e;
      }
    },
    async getUserByUsername(username) { return sGetUser.get(username) || null; },
    async updateColor(userId, color) { sUpdateColor.run(color, userId); },
    async userColors() { return sColors.all(); },
    async insertDeposit(d) {
      sInsert.run(d.userId, d.username, d.cellId, d.type, d.points, d.lat, d.lng, d.photo, d.day, d.createdAt);
    },
    async countToday(userId, type, day) { return sCount.get(userId, type, day).n; },
    async allDeposits() {
      return sAll.all().map(r => ({ ...r, has_photo: !!r.has_photo }));
    },
    async getPhoto(id) { const r = sPhoto.get(id); return r ? r.photo : null; },
  };
}
