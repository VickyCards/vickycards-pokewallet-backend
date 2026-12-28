const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_BASE = "https://api.pokewallet.io";
const API_KEY = process.env.POKEWALLET_API_KEY;

if (!API_KEY) {
  console.error("Missing required environment variable: POKEWALLET_API_KEY");
  process.exit(1);
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    // Requests without an Origin header (health checks/server-to-server) are allowed.
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "OPTIONS"],
  allowedHeaders: ["Content-Type"]
}));

app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Zu viele Anfragen. Bitte später erneut versuchen." }
}));

const cache = new Map();
const CACHE_TTL_MS = 60 * 1000;

function cacheGet(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() > item.expiresAt) {
    cache.delete(key);
    return null;
  }
  return item.value;
}

function cacheSet(key, value) {
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (cache.size > 500) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
}

async function pokewallet(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    method: "GET",
    headers: {
      "X-API-Key": API_KEY,
      "Accept": options.accept || "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const error = new Error(`PokéWallet API returned HTTP ${response.status}`);
    error.status = response.status;
    error.detail = detail.slice(0, 500);
    throw error;
  }
  return response;
}

function safeId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(value);
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "vickycards-pokewallet-backend" });
});

app.get("/api/search", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2 || q.length > 100) {
      return res.status(400).json({ error: "Suchbegriff muss 2 bis 100 Zeichen lang sein." });
    }

    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const lang = String(req.query.lang || "en").slice(0, 5);
    const cacheKey = `search:${q}:${limit}:${page}:${lang}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const params = new URLSearchParams({ q, limit: String(limit), page: String(page), lang });
    const upstream = await pokewallet(`/search?${params.toString()}`);
    const data = await upstream.json();
    cacheSet(cacheKey, data);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

app.get("/api/cards/:id", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!safeId(id)) return res.status(400).json({ error: "Ungültige Karten-ID." });

    const cacheKey = `card:${id}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const upstream = await pokewallet(`/cards/${encodeURIComponent(id)}`);
    const data = await upstream.json();
    cacheSet(cacheKey, data);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

app.get("/api/images/:id", async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!safeId(id)) return res.status(400).json({ error: "Ungültige Bild-ID." });

    const size = req.query.size === "low" ? "low" : "high";
    const lang = String(req.query.lang || "de").slice(0, 5);
    const params = new URLSearchParams({ size, lang });
    const upstream = await pokewallet(
      `/images/${encodeURIComponent(id)}?${params.toString()}`,
      { accept: "image/jpeg, image/webp, */*" }
    );
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    if (!contentType.startsWith("image/")) {
      return res.status(502).json({ error: "Der Bilddienst hat kein Bild zurückgegeben." });
    }
    res.set("Content-Type", contentType);
    res.set("Cache-Control", "public, max-age=3600");
    const bytes = Buffer.from(await upstream.arrayBuffer());
    res.send(bytes);
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error(error.message);
  const status = error.status === 404 ? 404 : error.status === 429 ? 429 : 502;
  res.status(status).json({
    error: "Die Anfrage an PokéWallet konnte nicht verarbeitet werden.",
    upstreamStatus: error.status || null
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Vickycards PokéWallet backend listening on port ${PORT}`);
});