const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_BASE = "https://api.pokewallet.io";
const API_KEY = process.env.POKEWALLET_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
const CATALOG_SYNC_TOKEN = process.env.CATALOG_SYNC_TOKEN;
if (!API_KEY) { console.error("Missing POKEWALLET_API_KEY"); process.exit(1); }
if (!DATABASE_URL) { console.error("Missing DATABASE_URL; catalog endpoints disabled"); }

const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
app.disable("x-powered-by");
app.use(helmet());
app.use(cors({
  origin(origin, cb) {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "X-Catalog-Token"]
}));
app.use(express.json({ limit: "32kb" }));
app.use(rateLimit({ windowMs: 60000, limit: 60, standardHeaders: "draft-7", legacyHeaders: false }));

const cache = new Map();
const TTL = 60000;
function cacheGet(k) {
  const x = cache.get(k);
  if (!x) return null;
  if (Date.now() > x.expiresAt) { cache.delete(k); return null; }
  return x.value;
}
function cacheSet(k, value) {
  cache.set(k, { value, expiresAt: Date.now() + TTL });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
}
async function pokewallet(path, accept = "application/json") {
  const response = await fetch(API_BASE + path, {
    headers: { "X-API-Key": API_KEY, Accept: accept },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) {
    const err = new Error("PokéWallet HTTP " + response.status);
    err.status = response.status;
    throw err;
  }
  return response;
}
function safeId(v) { return typeof v === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(v); }
function requireDb(res) {
  if (!pool) { res.status(503).json({ error: "Katalogdatenbank ist noch nicht verbunden." }); return false; }
  return true;
}
function requireAdmin(req, res) {
  if (!CATALOG_SYNC_TOKEN || req.get("X-Catalog-Token") !== CATALOG_SYNC_TOKEN) {
    res.status(401).json({ error: "Nicht autorisiert." }); return false;
  }
  return true;
}
async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS catalog_sets (
      game_code TEXT NOT NULL DEFAULT 'pokemon',
      set_id TEXT NOT NULL,
      set_code TEXT,
      name TEXT NOT NULL,
      language TEXT,
      release_date TEXT,
      total_cards INTEGER,
      pages_imported INTEGER NOT NULL DEFAULT 0,
      raw JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (game_code, set_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_cards (
      game_code TEXT NOT NULL DEFAULT 'pokemon',
      card_id TEXT NOT NULL,
      set_id TEXT,
      set_code TEXT,
      card_name TEXT NOT NULL,
      card_number TEXT,
      rarity TEXT,
      product_type TEXT,
      language TEXT,
      cardmarket_avg NUMERIC(12,2),
      cardmarket_holo_avg NUMERIC(12,2),
      raw JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (game_code, card_id)
    );
    ALTER TABLE catalog_sets ADD COLUMN IF NOT EXISTS pages_imported INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS catalog_cards_name_idx ON catalog_cards (game_code, lower(card_name));
    CREATE INDEX IF NOT EXISTS catalog_cards_set_idx ON catalog_cards (game_code, set_id);
    CREATE TABLE IF NOT EXISTS catalog_sync_state (
      game_code TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'idle',
      phase TEXT,
      current_set_id TEXT,
      page INTEGER NOT NULL DEFAULT 1,
      requests_today INTEGER NOT NULL DEFAULT 0,
      day_bucket DATE NOT NULL DEFAULT CURRENT_DATE,
      sets_total INTEGER NOT NULL DEFAULT 0,
      sets_done INTEGER NOT NULL DEFAULT 0,
      cards_upserted BIGINT NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}
async function upsertSet(s) {
  const id = String(s.set_id ?? s.id ?? s.set_code ?? s.code ?? "");
  if (!id) return;
  await pool.query(`INSERT INTO catalog_sets(game_code,set_id,set_code,name,language,release_date,total_cards,raw,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW())
    ON CONFLICT(game_code,set_id) DO UPDATE SET set_code=EXCLUDED.set_code,name=EXCLUDED.name,
    language=EXCLUDED.language,release_date=EXCLUDED.release_date,total_cards=EXCLUDED.total_cards,raw=EXCLUDED.raw,updated_at=NOW()`,
    ["pokemon",id,s.set_code ?? null,s.name ?? "Unknown set",s.language ?? null,s.release_date ?? null,
     Number.isFinite(Number(s.card_count)) ? Number(s.card_count) : null,JSON.stringify(s)]);
}
function cardFields(row, set) {
  const info = row.card_info || row;
  const cm = info.cardmarket || row.cardmarket || {};
  const prices = Array.isArray(cm.prices) ? cm.prices : [];
  const normal = prices.find(p => p.variant_type === "normal" || p.variant === "normal") || prices[0] || {};
  const holo = prices.find(p => p.variant_type === "holo" || p.variant === "holo") || {};
  const asNum = x => x === null || x === undefined || x === "" || !Number.isFinite(Number(x)) ? null : Number(x);
  return {
    id: String(row.id || info.id || ""),
    setId: String(set.set_id || set.id || ""),
    setCode: set.set_code || null,
    name: String(info.name || row.name || "Unknown card"),
    number: String(row.card_number || info.number || info.card_number || ""),
    rarity: info.rarity || null,
    productType: info.product_type || "card",
    language: info.language || set.language || null,
    cmAvg: asNum(normal.avg ?? normal.average ?? info.cardmarket_avg),
    cmHolo: asNum(holo.avg ?? holo.average ?? info.cardmarket_holo_avg)
  };
}
async function upsertCards(rows, set) {
  let n = 0;
  for (const row of rows) {
    const c = cardFields(row, set);
    if (!c.id) continue;
    await pool.query(`INSERT INTO catalog_cards(game_code,card_id,set_id,set_code,card_name,card_number,rarity,product_type,language,cardmarket_avg,cardmarket_holo_avg,raw,updated_at)
      VALUES('pokemon',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
      ON CONFLICT(game_code,card_id) DO UPDATE SET set_id=EXCLUDED.set_id,set_code=EXCLUDED.set_code,
      card_name=EXCLUDED.card_name,card_number=EXCLUDED.card_number,rarity=EXCLUDED.rarity,
      product_type=EXCLUDED.product_type,language=EXCLUDED.language,cardmarket_avg=EXCLUDED.cardmarket_avg,
      cardmarket_holo_avg=EXCLUDED.cardmarket_holo_avg,raw=EXCLUDED.raw,updated_at=NOW()`,
      [c.id,c.setId,c.setCode,c.name,c.number,c.rarity,c.productType,c.language,c.cmAvg,c.cmHolo,JSON.stringify(row)]);
    n++;
  }
  return n;
}
let importRunning = false;
async function runPokemonBatch(maxRequests = 8) {
  if (importRunning) return;
  importRunning = true;
  try {
    await pool.query(`INSERT INTO catalog_sync_state(game_code,status,phase) VALUES('pokemon','running','sets')
      ON CONFLICT(game_code) DO UPDATE SET status='running',last_error=NULL,updated_at=NOW()`);
    let state = (await pool.query("SELECT * FROM catalog_sync_state WHERE game_code='pokemon'")).rows[0];
    const today = new Date().toISOString().slice(0,10);
    if (String(state.day_bucket).slice(0,10) !== today) {
      await pool.query("UPDATE catalog_sync_state SET requests_today=0,day_bucket=CURRENT_DATE WHERE game_code='pokemon'");
      state.requests_today = 0;
    }
    let used = 0;
    if (state.phase === "sets" || !state.phase) {
      const setsResponse = await pokewallet("/sets");
      const setsData = await setsResponse.json();
      const sets = Array.isArray(setsData.data) ? setsData.data : Array.isArray(setsData.sets) ? setsData.sets : [];
      for (const s of sets) await upsertSet(s);
      await pool.query("UPDATE catalog_sync_state SET phase='cards',sets_total=$1,updated_at=NOW() WHERE game_code='pokemon'", [sets.length]);
      state = (await pool.query("SELECT * FROM catalog_sync_state WHERE game_code='pokemon'")).rows[0];
      used++;
    }
    while (used < maxRequests && state.requests_today + used < 900) {
      const next = await pool.query(`SELECT s.* FROM catalog_sets s
        LEFT JOIN catalog_sync_state st ON st.game_code=s.game_code
        WHERE s.game_code='pokemon'
          AND (st.current_set_id IS NULL OR s.set_id > st.current_set_id)
        ORDER BY s.set_id LIMIT 1`);
      const set = next.rows[0];
      if (!set) {
        await pool.query("UPDATE catalog_sync_state SET status='complete',phase='complete',updated_at=NOW() WHERE game_code='pokemon'");
        break;
      }
      const page = 1;
      const params = new URLSearchParams({ page:String(page), limit:"200" });
      const response = await pokewallet("/sets/" + encodeURIComponent(set.set_id) + "?" + params.toString());
      const data = await response.json();
      const cards = Array.isArray(data.cards) ? data.cards : Array.isArray(data.data) ? data.data : [];
      const count = await upsertCards(cards, { ...set.raw, set_id:set.set_id, set_code:set.set_code });
      await pool.query(`UPDATE catalog_sync_state SET current_set_id=$1,sets_done=sets_done+1,
        cards_upserted=cards_upserted+$2,requests_today=requests_today+1,updated_at=NOW()
        WHERE game_code='pokemon'`, [set.set_id,count]);
      state = (await pool.query("SELECT * FROM catalog_sync_state WHERE game_code='pokemon'")).rows[0];
      used++;
      if (used < maxRequests) await new Promise(r => setTimeout(r, 37000));
    }
  } catch (e) {
    await pool.query("INSERT INTO catalog_sync_state(game_code,status,last_error) VALUES('pokemon','error',$1) ON CONFLICT(game_code) DO UPDATE SET status='error',last_error=EXCLUDED.last_error,updated_at=NOW()", [String(e.message).slice(0,500)]).catch(()=>{});
  } finally { importRunning = false; }
}
app.get("/health", async (_req,res) => {
  let db = "not_configured";
  if (pool) { try { await pool.query("SELECT 1"); db = "ok"; } catch { db = "error"; } }
  res.json({ status: "ok", service: "vickycards-pokewallet-backend", database: db });
});
app.get("/api/search", async (req,res,next) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2 || q.length > 100) return res.status(400).json({error:"Suchbegriff muss 2 bis 100 Zeichen lang sein."});
    const limit = Math.min(Math.max(parseInt(req.query.limit,10)||20,1),100);
    const page = Math.max(parseInt(req.query.page,10)||1,1);
    const lang = String(req.query.lang||"en").slice(0,5);
    const key = `search:${q}:${limit}:${page}:${lang}`;
    const cached = cacheGet(key); if (cached) return res.json(cached);
    const params = new URLSearchParams({q,limit:String(limit),page:String(page),lang});
    const upstream = await pokewallet("/search?"+params.toString());
    const data = await upstream.json(); cacheSet(key,data); res.json(data);
  } catch(e) { next(e); }
});
app.get("/api/cards/:id", async (req,res,next) => {
  try {
    if (!safeId(req.params.id)) return res.status(400).json({error:"Ungültige Karten-ID."});
    const upstream = await pokewallet("/cards/"+encodeURIComponent(req.params.id));
    res.json(await upstream.json());
  } catch(e) { next(e); }
});
app.get("/api/images/:id", async (req,res,next) => {
  try {
    if (!safeId(req.params.id)) return res.status(400).json({error:"Ungültige Bild-ID."});
    const params = new URLSearchParams({size:req.query.size==="low"?"low":"high",lang:String(req.query.lang||"de").slice(0,5)});
    const upstream = await pokewallet("/images/"+encodeURIComponent(req.params.id)+"?"+params,{accept:"image/jpeg, image/webp, */*"});
    const type = upstream.headers.get("content-type")||"image/jpeg";
    if (!type.startsWith("image/")) return res.status(502).json({error:"Kein Bild zurückgegeben."});
    res.set("Content-Type",type); res.set("Cache-Control","public, max-age=3600");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch(e) { next(e); }
});
app.post("/admin/catalog/init", async (req,res) => {
  if (!requireAdmin(req,res) || !requireDb(res)) return;
  try { await initDb(); res.json({status:"ready",message:"Katalogtabellen angelegt."}); }
  catch(e) { res.status(500).json({error:"Datenbankinitialisierung fehlgeschlagen."}); }
});
app.post("/admin/catalog/pokemon/import", async (req,res) => {
  if (!requireAdmin(req,res) || !requireDb(res)) return;
  try {
    await initDb();
    if (importRunning) return res.status(409).json({status:"running"});
    runPokemonBatch(8);
    res.status(202).json({status:"started",message:"Pokémon-Katalogimport gestartet. Bilder werden nicht geladen."});
  } catch(e) { res.status(500).json({error:"Import konnte nicht gestartet werden."}); }
});
app.get("/admin/catalog/status", async (req,res) => {
  if (!requireAdmin(req,res) || !requireDb(res)) return;
  try {
    const result = await pool.query("SELECT game_code,status,phase,current_set_id,requests_today,sets_total,sets_done,cards_upserted,last_error,updated_at FROM catalog_sync_state ORDER BY game_code");
    const counts = await pool.query("SELECT game_code,COUNT(*)::bigint AS cards FROM catalog_cards GROUP BY game_code");
    res.json({sync:result.rows,counts:counts.rows,importRunning});
  } catch(e) { res.status(500).json({error:"Status nicht verfügbar."}); }
});
app.use((err,_req,res,_next) => {
  console.error(err.message);
  res.status(err.status===404?404:err.status===429?429:502).json({error:"Anfrage konnte nicht verarbeitet werden.",upstreamStatus:err.status||null});
});
initDb().then(()=>console.log("Catalog database ready. Scheduled importer runs separately.")).catch(e=>console.error("Database initialization failed:",e.message));
app.listen(PORT,"0.0.0.0",()=>console.log("Vickycards PokéWallet backend listening on port "+PORT));
