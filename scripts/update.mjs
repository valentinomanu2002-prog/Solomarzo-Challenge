// Trae las partidas de Riot, guarda los datos crudos y recalcula la tabla.
// Uso: RIOT_API_KEY=xxx node scripts/update.mjs
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { summarizeMatch, computeStandings, compactMatch, dayKey } from './scoring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Limite de una personal key: 20 req/1s y 100 req/2min. Dejamos margen.
function makeLimiter(perSec = 15, per2Min = 90) {
  const stamps = [];
  return async function wait() {
    for (;;) {
      const now = Date.now();
      while (stamps.length && now - stamps[0] > 120000) stamps.shift();
      const lastSec = stamps.filter((t) => now - t < 1000).length;
      if (stamps.length < per2Min && lastSec < perSec) { stamps.push(now); return; }
      const waitMs = stamps.length >= per2Min ? 120000 - (now - stamps[0]) + 50 : 1000;
      await sleep(waitMs);
    }
  };
}

export function makeClient({ apiKey, fetchImpl = fetch, log = console.log }) {
  const limit = makeLimiter();
  return async function get(url) {
    for (let attempt = 0; attempt < 6; attempt++) {
      await limit();
      const res = await fetchImpl(url, { headers: { 'X-Riot-Token': apiKey } });
      if (res.status === 200) return res.json();
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get('retry-after')) || 2 ** attempt;
        log(`  ${res.status} en ${url.split('?')[0]}, reintento en ${ra}s`);
        await sleep(ra * 1000);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Riot respondio ${res.status}: la API key no es valida o vencio.`);
      }
      throw new Error(`Riot respondio ${res.status} en ${url.split('?')[0]}`);
    }
    throw new Error(`Demasiados reintentos en ${url.split('?')[0]}`);
  };
}

async function readJson(p, fallback) {
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fallback; }
}

export async function run({ apiKey, fetchImpl, now = Date.now(), log = console.log, root = ROOT } = {}) {
  const config = JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8'));
  const storePath = path.join(root, 'data', 'store.json');
  const dataPath = path.join(root, 'data', 'data.json');
  const store = await readJson(storePath, { players: {} });
  store.players ??= {};

  const get = makeClient({ apiKey, fetchImpl, log });
  const platform = `https://${config.platform}.api.riotgames.com`;
  const regional = `https://${config.regionalRouting}.api.riotgames.com`;
  const startTs = Date.parse(config.start);
  const endTs = Date.parse(config.end);
  const matchCache = new Map();

  for (const cfgP of config.players) {
    const id = cfgP.riotId;
    const st = (store.players[id] ??= { matches: {} });
    st.matches ??= {};
    st.error = null;
    log(`> ${id}`);
    try {
      if (!st.puuid) {
        const [gameName, tagLine] = id.split('#');
        if (!gameName || !tagLine) throw new Error('El Riot ID tiene que ser Nombre#TAG');
        const acc = await get(`${regional}/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`);
        if (!acc) throw new Error('No existe esa cuenta (revisar nombre y tag)');
        st.puuid = acc.puuid;
      }

      // Icono de perfil y nivel (solo para mostrar).
      const summ = await get(`${platform}/lol/summoner/v4/summoners/by-puuid/${st.puuid}`);
      if (summ) { st.icon = summ.profileIconId; st.level = summ.summonerLevel; }

      // Rango actual. Antes del inicio se va pisando la "foto" inicial.
      if (now <= endTs + 3 * 3600 * 1000) {
        const entries = (await get(`${platform}/lol/league/v4/entries/by-puuid/${st.puuid}`)) || [];
        const pick = (qt) => {
          const e = entries.find((x) => x.queueType === qt);
          return e ? { tier: e.tier, rank: e.rank, lp: e.leaguePoints, wins: e.wins, losses: e.losses } : null;
        };
        st.rank = { solo: pick('RANKED_SOLO_5x5'), flex: pick('RANKED_FLEX_SR'), at: now };
        // Historial de rango: se agrega un punto solo cuando cambia algo.
        st.rankHistory ??= [];
        const key = (r) => (r ? `${r.tier}-${r.rank}-${r.lp}` : '-');
        const last = st.rankHistory[st.rankHistory.length - 1];
        if (!last || key(last.solo) !== key(st.rank.solo) || key(last.flex) !== key(st.rank.flex)) {
          const slim = (r) => (r ? { tier: r.tier, rank: r.rank, lp: r.lp } : null);
          st.rankHistory.push({ t: now, solo: slim(st.rank.solo), flex: slim(st.rank.flex) });
        }
        st.baseline ??= { solo: null, flex: null };
        for (const k of ['solo', 'flex']) {
          if (now < startTs || !st.baseline[k]) st.baseline[k] = st.rank[k];
        }
        // Historial de rango: una foto por dia (la ultima del dia).
        if (now >= startTs) {
          st.rankHistory ??= {};
          const short = (r) => (r ? { tier: r.tier, rank: r.rank, lp: r.lp } : null);
          st.rankHistory[dayKey(now)] = { solo: short(st.rank.solo), flex: short(st.rank.flex) };
        }
      }

      if (now >= startTs) {
        const ids = [];
        for (let start = 0; ; start += 100) {
          const q = `startTime=${Math.floor(startTs / 1000)}&endTime=${Math.floor(endTs / 1000)}&type=ranked&start=${start}&count=100`;
          const page = (await get(`${regional}/lol/match/v5/matches/by-puuid/${st.puuid}/ids?${q}`)) || [];
          ids.push(...page);
          if (page.length < 100) break;
        }
        // Nuevas, o guardadas con un formato viejo (se vuelven a bajar para tener todos los datos).
        const nuevos = ids.filter((mid) => !st.matches[mid] || st.matches[mid].v !== SUMMARY_VERSION);
        log(`  ${ids.length} partidas en el periodo, ${nuevos.length} nuevas`);
        for (const mid of nuevos) {
          let match = matchCache.get(mid);
          if (!match) {
            match = await get(`${regional}/lol/match/v5/matches/${mid}`);
            if (!match) continue; // se reintenta en la proxima corrida
            matchCache.set(mid, match);
          }
          st.matches[mid] = summarizeMatch(match, st.puuid);
        }
      }
    } catch (e) {
      st.error = e.message;
      log(`  ERROR: ${e.message}`);
      if (/API key/.test(e.message)) throw e;
    }
  }

  // Detalle de cada partida (para abrirla en la pagina), un archivo por partida.
  const matchesDir = path.join(root, 'data', 'matches');
  await mkdir(matchesDir, { recursive: true });
  let backfill = 0;
  for (const st of Object.values(store.players)) {
    for (const [mid, m] of Object.entries(st.matches || {})) {
      if (!m || m.start < startTs || m.start > endTs) continue;
      const file = path.join(matchesDir, `${mid}.json`);
      if (existsSync(file)) continue;
      let match = matchCache.get(mid);
      if (!match) {
        if (backfill >= 60) continue; // el resto en la proxima corrida
        backfill++;
        try { match = await get(`${regional}/lol/match/v5/matches/${mid}`); } catch (e) { log(`  detalle ${mid}: ${e.message}`); }
        if (!match) continue;
        matchCache.set(mid, match);
      }
      await writeFile(file, JSON.stringify(compactMatch(match)));
    }
  }

  // Sacar del store jugadores que ya no estan en config.
  const ids = new Set(config.players.map((p) => p.riotId));
  for (const k of Object.keys(store.players)) if (!ids.has(k)) delete store.players[k];

  const standings = computeStandings(config, store, now);
  const out = {
    title: config.title,
    subtitle: config.subtitle || '',
    start: config.start,
    end: config.end,
    scoring: config.scoring,
    updatedAt: now,
    ...standings,
  };
  await mkdir(path.dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify(store));
  await writeFile(dataPath, JSON.stringify(out));
  log('Listo.');
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const apiKey = process.env.RIOT_API_KEY;
  if (!apiKey) { console.error('Falta RIOT_API_KEY'); process.exit(1); }
  run({ apiKey }).catch((e) => { console.error(e.message); process.exit(1); });
}
