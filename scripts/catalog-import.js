const { Pool } = require("pg");

const API = "https://api.pokewallet.io";
const KEY = process.env.POKEWALLET_API_KEY;
const DB = process.env.DATABASE_URL;
const MAX_REQUESTS = Math.min(Number(process.env.CATALOG_REQUESTS_PER_RUN || 25), 30);
const DELAY_MS = Number(process.env.CATALOG_REQUEST_DELAY_MS || 1200);
if (!KEY || !DB) { console.error("Missing POKEWALLET_API_KEY or DATABASE_URL"); process.exit(1); }
const pool = new Pool({ connectionString: DB, ssl: { rejectUnauthorized: false }, max: 2 });
let requests = 0;

async function api(path) {
  if (requests >= MAX_REQUESTS) throw Object.assign(new Error("BATCH_LIMIT"), { code: "BATCH_LIMIT" });
  const r = await fetch(API + path, { headers: { "X-API-Key": KEY, Accept: "application/json" }, signal: AbortSignal.timeout(25000) });
  requests++;
  if (!r.ok) {
    const body = await r.text();
    throw new Error("PokéWallet " + r.status + " for " + path + ": " + body.slice(0,250));
  }
  await new Promise(resolve => setTimeout(resolve, DELAY_MS));
  return r.json();
}
const arr = x => Array.isArray(x) ? x : Array.isArray(x?.data) ? x.data : Array.isArray(x?.sets) ? x.sets : [];
function gameRegistry(data) {
  const games = [
    { code:"pokemon", name:"Pokémon TCG", setsPath:"/sets", setPath:"/sets/:set" },
    { code:"op", name:"One Piece Card Game", setsPath:"/op/sets", setPath:"/op/sets/:set" }
  ];
  for (const g of arr(data)) {
    if (!g.code || !g.endpoints?.sets || !g.endpoints?.set) continue;
    games.push({ code:g.code, name:g.name || g.code, setsPath:g.endpoints.sets, setPath:g.endpoints.set });
  }
  const unique = new Map(games.map(g => [g.code,g]));
  return [...unique.values()];
}
async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS catalog_sets (
      game_code TEXT NOT NULL, set_id TEXT NOT NULL, set_code TEXT, name TEXT NOT NULL,
      language TEXT, release_date TEXT, total_cards INTEGER,
      pages_imported INTEGER NOT NULL DEFAULT 0, raw JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(game_code,set_id)
    );
    ALTER TABLE catalog_sets ADD COLUMN IF NOT EXISTS pages_imported INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS catalog_cards (
      game_code TEXT NOT NULL, card_id TEXT NOT NULL, set_id TEXT, set_code TEXT,
      card_name TEXT NOT NULL, card_number TEXT, rarity TEXT, product_type TEXT, language TEXT,
      cardmarket_avg NUMERIC(12,2), cardmarket_holo_avg NUMERIC(12,2), raw JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(game_code,card_id)
    );
    CREATE INDEX IF NOT EXISTS catalog_cards_name_idx ON catalog_cards(game_code,lower(card_name));
    CREATE INDEX IF NOT EXISTS catalog_cards_set_idx ON catalog_cards(game_code,set_id);
    CREATE TABLE IF NOT EXISTS catalog_sync_state (
      game_code TEXT PRIMARY KEY, game_name TEXT, status TEXT NOT NULL DEFAULT 'idle', phase TEXT,
      sets_total INTEGER NOT NULL DEFAULT 0, sets_done INTEGER NOT NULL DEFAULT 0,
      cards_upserted BIGINT NOT NULL DEFAULT 0, last_error TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE catalog_sync_state ADD COLUMN IF NOT EXISTS game_name TEXT;
  `);
}
async function saveSets(game, list) {
  for (const x of list) {
    const id = String(x.set_id ?? x.id ?? x.set_code ?? x.code ?? "");
    if (!id) continue;
    const total = Number(x.card_count ?? ((Number(x.card_count)||0)+(Number(x.sealed_count)||0)));
    await pool.query(`INSERT INTO catalog_sets(game_code,set_id,set_code,name,language,release_date,total_cards,raw)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(game_code,set_id) DO UPDATE SET set_code=EXCLUDED.set_code,name=EXCLUDED.name,
      language=EXCLUDED.language,release_date=EXCLUDED.release_date,
      total_cards=CASE WHEN EXCLUDED.total_cards>0 THEN EXCLUDED.total_cards ELSE catalog_sets.total_cards END,
      raw=EXCLUDED.raw,updated_at=NOW()`,
      [game.code,id,x.set_code ?? null,x.name ?? "Unknown set",x.language ?? null,x.release_date ?? null,
       Number.isFinite(total)&&total>0?total:null,JSON.stringify(x)]);
  }
  await pool.query(`INSERT INTO catalog_sync_state(game_code,game_name,status,phase,sets_total)
    VALUES($1,$2,'running','cards',$3)
    ON CONFLICT(game_code) DO UPDATE SET game_name=EXCLUDED.game_name,
    status=CASE WHEN catalog_sync_state.status='complete' THEN 'running' ELSE catalog_sync_state.status END,
    phase='cards',sets_total=EXCLUDED.sets_total,last_error=NULL,updated_at=NOW()`,
    [game.code,game.name,list.length]);
}
function cardFields(row,set) {
  const info=row.card_info || row.card || row;
  const cm=info.cardmarket || row.cardmarket || {};
  const prices=Array.isArray(cm.prices)?cm.prices:[];
  const normal=prices.find(p=>["normal","regular"].includes(String(p.variant_type||p.variant).toLowerCase()))||prices[0]||{};
  const holo=prices.find(p=>String(p.variant_type||p.variant).toLowerCase().includes("holo"))||{};
  const num=v=>v==null||v===""||!Number.isFinite(Number(v))?null:Number(v);
  return {
    id:String(row.id ?? info.id ?? row.card_id ?? ""),
    name:String(info.name ?? row.name ?? "Unknown card"),
    number:String(row.card_number ?? info.number ?? info.card_number ?? ""),
    rarity:info.rarity ?? row.rarity ?? null,
    type:info.product_type ?? row.product_type ?? "card",
    lang:info.language ?? row.language ?? set.language ?? null,
    avg:num(normal.avg ?? normal.average ?? info.cardmarket_avg ?? row.cardmarket_avg),
    holo:num(holo.avg ?? holo.average ?? info.cardmarket_holo_avg ?? row.cardmarket_holo_avg)
  };
}
async function saveCards(game,set,rows) {
  let n=0;
  for(const row of rows) {
    const c=cardFields(row,set); if(!c.id) continue;
    await pool.query(`INSERT INTO catalog_cards(game_code,card_id,set_id,set_code,card_name,card_number,rarity,product_type,language,cardmarket_avg,cardmarket_holo_avg,raw)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT(game_code,card_id) DO UPDATE SET set_id=EXCLUDED.set_id,set_code=EXCLUDED.set_code,
      card_name=EXCLUDED.card_name,card_number=EXCLUDED.card_number,rarity=EXCLUDED.rarity,
      product_type=EXCLUDED.product_type,language=EXCLUDED.language,cardmarket_avg=EXCLUDED.cardmarket_avg,
      cardmarket_holo_avg=EXCLUDED.cardmarket_holo_avg,raw=EXCLUDED.raw,updated_at=NOW()`,
      [game.code,c.id,set.set_id,set.set_code,c.name,c.number,c.rarity,c.type,c.lang,c.avg,c.holo,JSON.stringify(row)]);
    n++;
  }
  return n;
}
async function main() {
  await init();
  const gamesData=await api("/games");
  const games=gameRegistry(gamesData);
  console.log("Detected games:",games.map(g=>g.code).join(", "));
  for(const game of games) {
    if(requests>=MAX_REQUESTS) break;
    const existing=await pool.query("SELECT COUNT(*)::int AS n FROM catalog_sets WHERE game_code=$1",[game.code]);
    if(!existing.rows[0].n) {
      const setsData=await api(game.setsPath);
      const sets=arr(setsData);
      await saveSets(game,sets);
      console.log(game.code+": stored "+sets.length+" sets");
    } else {
      await pool.query("INSERT INTO catalog_sync_state(game_code,game_name,status,phase,sets_total) VALUES($1,$2,'running','cards',$3) ON CONFLICT(game_code) DO UPDATE SET game_name=EXCLUDED.game_name,phase='cards',updated_at=NOW()",
        [game.code,game.name,existing.rows[0].n]);
    }
  }
  for(const game of games) {
    while(requests<MAX_REQUESTS) {
      const result=await pool.query(`SELECT * FROM catalog_sets WHERE game_code=$1
        AND (total_cards IS NULL OR total_cards>pages_imported*200)
        ORDER BY release_date NULLS FIRST,set_id LIMIT 1`,[game.code]);
      const set=result.rows[0]; if(!set) break;
      const state=await pool.query("SELECT status FROM catalog_sync_state WHERE game_code=$1",[game.code]);
      const page=Number(set.pages_imported||0)+1;
      const path=game.setPath.replace(":set",encodeURIComponent(set.set_id));
      const data=await api(path+"?page="+page+"&limit=200");
      const setInfo=data.set || data.data?.set || {};
      const cards=Array.isArray(data.cards)?data.cards:Array.isArray(data.data?.cards)?data.data.cards:Array.isArray(data.data)?data.data:[];
      const total=Number(setInfo.total_cards||set.total_cards||cards.length);
      const saved=await saveCards(game,set,cards);
      const done=(page*200>=total)||cards.length===0;
      await pool.query("UPDATE catalog_sets SET total_cards=$3,pages_imported=$4,updated_at=NOW() WHERE game_code=$1 AND set_id=$2",
        [game.code,set.set_id,total,page]);
      await pool.query(`UPDATE catalog_sync_state SET cards_upserted=cards_upserted+$2,
        sets_done=sets_done+$3,status='running',phase='cards',last_error=NULL,updated_at=NOW() WHERE game_code=$1`,
        [game.code,saved,done?1:0]);
      console.log(game.code+"/"+set.set_id+" page "+page+": "+saved+" cards"+(done?" (set complete)":""));
    }
    const pending=await pool.query("SELECT COUNT(*)::int AS n FROM catalog_sets WHERE game_code=$1 AND COALESCE(total_cards,0)>pages_imported*200",[game.code]);
    if(!pending.rows[0].n) {
      await pool.query("UPDATE catalog_sync_state SET status='complete',phase='complete',updated_at=NOW() WHERE game_code=$1",[game.code]);
      console.log(game.code+": import complete");
    }
  }
  console.log("Batch finished. API requests:",requests,"/",MAX_REQUESTS);
}
main().catch(async e=>{
  console.error("Catalog batch failed:",e.message);
  if(e.code!=="BATCH_LIMIT") {
    await pool.query(`UPDATE catalog_sync_state SET status='error',last_error=$1,updated_at=NOW()
      WHERE game_code=(SELECT game_code FROM catalog_sync_state ORDER BY updated_at DESC LIMIT 1)`,
      [String(e.message).slice(0,450)]).catch(()=>{});
    process.exitCode=1;
  }
}).finally(()=>pool.end());
