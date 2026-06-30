/* =========================================================
   Territory Marker — backend
   Express + (Postgres in prod / SQLite local) + JWT auth.
   ========================================================= */
import express from "express";
import cookieParser from "cookie-parser";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createDb } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === "production";
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-secret-change-me";
// In production a real secret is mandatory — refuse to start without one.
if (PROD && JWT_SECRET === "dev-insecure-secret-change-me")
  throw new Error("JWT_SECRET must be set in production");

/* ---------- Game rules ---------- */
const POINTS       = { poop: 5, urine: 2, vomit: 7 };
const DAILY_LIMITS = { poop: 4, urine: 10, vomit: 3 };
const CELL_LAT_DEG = 5 / 111320;

function cellIdFor(lat, lng) {
  const latIdx = Math.floor(lat / CELL_LAT_DEG);
  const centerLat = (latIdx + 0.5) * CELL_LAT_DEG;
  const cellLngDeg = 5 / (111320 * Math.cos((centerLat * Math.PI) / 180));
  const lngIdx = Math.floor(lng / cellLngDeg);
  return `${latIdx}:${lngIdx}`;
}
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const db = await createDb();
console.log(`DB backend: ${db.kind}`);

/* ---------- Domain helpers ---------- */
async function remainingFor(userId) {
  const d = today();
  const out = {};
  for (const type of Object.keys(DAILY_LIMITS)) {
    const used = await db.countToday(userId, type, d);
    out[type] = Math.max(0, DAILY_LIMITS[type] - used);
  }
  return out;
}
async function buildCells() {
  const rows = await db.allDeposits();
  const cells = {};
  for (const r of rows) {
    (cells[r.cell_id] ||= { deposits: [] }).deposits.push({
      id: r.id, user: r.username, type: r.type, points: r.points,
      time: Number(r.created_at), hasPhoto: !!r.has_photo,
    });
  }
  return cells;
}
async function leaderboard() {
  const cells = await buildCells();
  const agg = {};
  for (const cell of Object.values(cells)) {
    const totals = {};
    for (const d of cell.deposits) {
      totals[d.user] = (totals[d.user] || 0) + d.points;
      (agg[d.user] ||= { squares: 0, points: 0 }).points += d.points;
    }
    let owner = null, best = -1;
    for (const [u, p] of Object.entries(totals)) if (p > best) { best = p; owner = u; }
    if (owner) (agg[owner] ||= { squares: 0, points: 0 }).squares += 1;
  }
  return Object.entries(agg).map(([name, s]) => ({ name, ...s }));
}

/* ---------- Auth ---------- */
function setAuthCookie(res, user) {
  const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: "30d" });
  res.cookie("token", token, {
    httpOnly: true, sameSite: "lax", secure: PROD, maxAge: 30 * 24 * 3600 * 1000,
  });
}
function requireAuth(req, res, next) {
  const token = req.cookies?.token;
  if (!token) return res.status(401).json({ error: "Not logged in" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Session expired" });
  }
}

/* ---------- Territory colours ---------- */
const PALETTE = ["#ff5d5d","#ffb020","#34d399","#60a5fa","#c084fc","#f472b6","#22d3ee","#a3e635","#fb923c","#e879f9"];
const randomColor = () => PALETTE[Math.floor(Math.random() * PALETTE.length)];
const isValidColor = (c) => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c);

/* ---------- Validation ---------- */
const USERNAME_RE = /^[A-Za-z0-9_ ]{2,20}$/;
const isValidCoord = (lat, lng) =>
  typeof lat === "number" && typeof lng === "number" &&
  Number.isFinite(lat) && Number.isFinite(lng) &&
  lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
const isValidPhoto = (p) =>
  p == null || (typeof p === "string" && p.startsWith("data:image/") && p.length <= 3_000_000);

/* ---------- App ---------- */
const app = express();
if (PROD) app.set("trust proxy", 1); // behind Render's proxy: correct client IP + secure cookies
app.disable("x-powered-by");

// Security headers + a Content-Security-Policy tight enough to matter but
// permissive enough for Leaflet (unpkg), OSM tiles, and the Nominatim search.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://unpkg.com"],
      styleSrc: ["'self'", "https://unpkg.com", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https://*.tile.openstreetmap.org", "https://unpkg.com"],
      connectSrc: ["'self'", "https://nominatim.openstreetmap.org"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false, // allow the OSM tile images
}));

app.use(express.json({ limit: "5mb" })); // caps request body (photos)
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

// Rate limiters: blunt brute-force on auth and spam on writes.
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many attempts — try again in a few minutes." } });
const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false,
  message: { error: "Slow down — too many requests." } });

app.get("/api/config", (_req, res) => res.json({ points: POINTS, dailyLimits: DAILY_LIMITS }));

app.post("/api/register", authLimiter, async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: "Username: 2–20 letters, numbers, spaces or _" });
  if (password.length < 4 || password.length > 200) return res.status(400).json({ error: "Password must be 4–200 characters" });
  const color = isValidColor(req.body?.color) ? req.body.color : randomColor();
  const hash = await bcrypt.hash(password, 10);
  const created = await db.createUser(username, hash, color, Date.now());
  if (!created) return res.status(409).json({ error: "That name is taken" });
  setAuthCookie(res, { id: created.id, username });
  res.json({ username, color });
});

app.post("/api/login", authLimiter, async (req, res) => {
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const user = await db.getUserByUsername(username);
  if (!user || !(await bcrypt.compare(password, user.pass_hash)))
    return res.status(401).json({ error: "Wrong name or password" });
  let color = user.color;
  if (!color) { color = randomColor(); await db.updateColor(user.id, color); } // backfill legacy users
  setAuthCookie(res, user);
  res.json({ username: user.username, color });
});

app.post("/api/logout", (_req, res) => { res.clearCookie("token"); res.json({ ok: true }); });

app.get("/api/me", requireAuth, async (req, res) => {
  const u = await db.getUserByUsername(req.user.username);
  res.json({ username: req.user.username, color: u?.color || null });
});

app.post("/api/color", requireAuth, async (req, res) => {
  const color = req.body?.color;
  if (!isValidColor(color)) return res.status(400).json({ error: "Invalid colour" });
  await db.updateColor(req.user.id, color);
  res.json({ ok: true, color });
});

async function colorMap() {
  const rows = await db.userColors();
  const m = {};
  for (const r of rows) if (r.color) m[r.username] = r.color;
  return m;
}

app.get("/api/cells", async (_req, res) =>
  res.json({ cells: await buildCells(), colors: await colorMap() }));

app.get("/api/photo/:id", async (req, res) => {
  const photo = await db.getPhoto(Number(req.params.id));
  if (!photo) return res.status(404).json({ error: "no photo" });
  res.json({ photo });
});

app.get("/api/quota", requireAuth, async (req, res) =>
  res.json({ remaining: await remainingFor(req.user.id), limits: DAILY_LIMITS }));

app.get("/api/leaderboard", async (_req, res) => {
  const colors = await colorMap();
  const board = (await leaderboard()).map(r => ({ ...r, color: colors[r.name] || null }));
  res.json({ leaderboard: board });
});

app.post("/api/deposit", writeLimiter, requireAuth, async (req, res) => {
  const { lat, lng, type, photo } = req.body || {};
  if (!POINTS[type]) return res.status(400).json({ error: "Invalid type" });
  if (!isValidCoord(lat, lng)) return res.status(400).json({ error: "Invalid coordinates" });
  if (!isValidPhoto(photo)) return res.status(400).json({ error: "Invalid photo" });

  const used = await db.countToday(req.user.id, type, today());
  if (used >= DAILY_LIMITS[type]) {
    return res.status(429).json({
      error: `Daily limit reached: only ${DAILY_LIMITS[type]} ${type} per day.`,
      remaining: await remainingFor(req.user.id),
    });
  }

  const cellId = cellIdFor(lat, lng);
  await db.insertDeposit({
    userId: req.user.id, username: req.user.username, cellId, type,
    points: POINTS[type], lat, lng, photo: photo || null, day: today(), createdAt: Date.now(),
  });
  res.json({ ok: true, cellId, remaining: await remainingFor(req.user.id) });
});

app.listen(PORT, () => console.log(`Territory Marker running on http://localhost:${PORT}`));
