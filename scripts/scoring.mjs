// Sistema de puntos y estadisticas del challenge.
// Todo se recalcula desde los datos crudos en cada corrida, asi que si
// cambian las reglas en config.json se aplican a todas las partidas.

export const QUEUE_SOLO = 420;
export const QUEUE_FLEX = 440;
export const SUMMARY_VERSION = 3;
const uid = (puuid) => String(puuid || '').slice(0, 16);

const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const DIVS = { IV: 0, III: 1, II: 2, I: 3 };

// Valor numerico de un rango: cada division vale 1. Master+ no tiene divisiones.
export function divisionValue(entry) {
  if (!entry || !entry.tier) return null;
  const t = TIERS.indexOf(entry.tier);
  if (t < 0) return null;
  if (t >= 7) return 28;
  return t * 4 + (DIVS[entry.rank] ?? 0);
}

// Rango como numero continuo (100 por division + LP) para graficar.
export function rankScore(entry) {
  const dv = divisionValue(entry);
  if (dv == null) return null;
  return dv * 100 + (entry.lp ?? 0);
}

// Argentina no tiene horario de verano: UTC-3 fijo.
export function dayKey(ts) {
  return new Date(ts - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

// Extrae de una partida de match-v5 lo que necesitamos para un jugador.
export function summarizeMatch(match, puuid) {
  const info = match.info;
  const parts = info.participants;
  const p = parts.find((x) => x.puuid === puuid);
  if (!p) return null;
  const teamKills = (teamId) => parts.filter((y) => y.teamId === teamId).reduce((s, y) => s + y.kills, 0);
  const metrics = (x) => ({
    kda: (x.kills + x.assists) / Math.max(1, x.deaths),
    kp: (x.kills + x.assists) / Math.max(1, teamKills(x.teamId)),
    vision: x.visionScore ?? 0,
    impact:
      (x.totalDamageDealtToChampions ?? 0) +
      (x.totalHealsOnTeammates ?? 0) +
      (x.totalDamageShieldedOnTeammates ?? 0) +
      0.25 * (x.damageSelfMitigated ?? 0),
  });
  const enemies = parts.filter((x) => x.teamId !== p.teamId);
  const pos = p.teamPosition || '';
  const opp = pos ? enemies.find((x) => x.teamPosition === pos) : null;
  let oppMetrics;
  if (opp) {
    oppMetrics = metrics(opp);
  } else {
    const all = enemies.map(metrics);
    oppMetrics = {};
    for (const k of ['kda', 'kp', 'vision', 'impact']) oppMetrics[k] = all.reduce((s, m) => s + m[k], 0) / all.length;
  }
  const cs = (x) => (x.totalMinionsKilled ?? 0) + (x.neutralMinionsKilled ?? 0);
  return {
    v: SUMMARY_VERSION,
    id: match.metadata.matchId,
    queue: info.queueId,
    start: info.gameStartTimestamp ?? info.gameCreation,
    duration: info.gameDuration,
    remake: !!p.gameEndedInEarlySurrender,
    win: !!p.win,
    champion: p.championName,
    position: pos,
    k: p.kills,
    d: p.deaths,
    a: p.assists,
    cs: cs(p),
    gold: p.goldEarned ?? 0,
    dmg: p.totalDamageDealtToChampions ?? 0,
    taken: p.totalDamageTaken ?? 0,
    heal: (p.totalHealsOnTeammates ?? 0) + (p.totalDamageShieldedOnTeammates ?? 0),
    vision: p.visionScore ?? 0,
    wards: p.wardsPlaced ?? 0,
    level: p.champLevel ?? 0,
    multi: p.largestMultiKill ?? 0,
    pentas: p.pentaKills ?? 0,
    firstBlood: !!(p.firstBloodKill || p.firstBloodAssist),
    items: [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5, p.item6].map((x) => x ?? 0),
    me: metrics(p),
    opp: oppMetrics,
    oppChampion: opp ? opp.championName : null,
    teams: parts.map((x) => ({
      c: x.championName,
      n: x.riotIdGameName || x.summonerName || '',
      t: x.teamId === p.teamId ? 1 : 2,
      p: x.teamPosition || '',
      k: x.kills,
      d: x.deaths,
      a: x.assists,
      dmg: x.totalDamageDealtToChampions ?? 0,
      cs: cs(x),
      g: x.goldEarned ?? 0,
      me: x.puuid === puuid ? 1 : 0,
      u: uid(x.puuid),
    })),
  };
}

function performanceBonus(m, s) {
  let bonus = 0;
  const detail = {};
  for (const k of ['kda', 'kp', 'vision', 'impact']) {
    const a = m.me[k];
    const b = m.opp[k];
    let v;
    if (a > b + 1e-9) v = s.metricWin;
    else if (a < b - 1e-9) v = s.metricLose;
    else v = s.metricTie ?? 0;
    detail[k] = v;
    bonus += v;
  }
  return { bonus, detail };
}

const round2 = (x) => Math.round(x * 100) / 100;

export function computeStandings(config, store, now = Date.now()) {
  const s = config.scoring;
  const startTs = Date.parse(config.start);
  const endTs = Date.parse(config.end);
  const days = [];
  const lastTs = Math.min(endTs, now);
  for (let t = startTs; dayKey(t) <= dayKey(lastTs); t += 86400000) days.push(dayKey(t));

  const players = config.players.map((cfgP, slot) => {
    const st = store.players[cfgP.riotId] || {};
    const raw = Object.values(st.matches || {})
      .filter((m) => m && !m.remake && m.duration >= 600 && m.start >= startTs && m.start <= endTs && (m.queue === QUEUE_SOLO || m.queue === QUEUE_FLEX))
      .sort((a, b) => a.start - b.start);

    // Deteccion de duo en Solo/Duo (Riot no informa si jugaste en grupo):
    // 1) seguro: un compañero de equipo es otro jugador del challenge;
    // 2) probable: el mismo compañero aparece en otra partida de Solo/Duo tuya dentro de 6 horas.
    // Las partidas listadas en config.notDuo nunca cuentan como duo probable.
    const notDuo = new Set(config.notDuo || []);
    const friendIds = new Map(config.players.filter((o) => o.riotId !== cfgP.riotId).map((o) => [uid(store.players[o.riotId]?.puuid), o.nick || o.riotId.split('#')[0]]));
    const soloList = raw.filter((m) => m.queue === QUEUE_SOLO && m.teams && !notDuo.has(m.id));
    for (const m of raw) {
      m.duo = null;
      if (m.queue !== QUEUE_SOLO || !m.teams) continue;
      const mates = m.teams.filter((x) => x.t === 1 && !x.me && x.u);
      const friend = mates.find((x) => friendIds.has(x.u));
      if (friend) { m.duo = { with: friendIds.get(friend.u), sure: true }; continue; }
      if (notDuo.has(m.id)) continue;
      const ids = new Set(mates.map((x) => x.u));
      const other = soloList.find((o) => o !== m && Math.abs(o.start - m.start) <= 6 * 3600 * 1000 && o.teams.some((x) => x.t === 1 && !x.me && ids.has(x.u)));
      if (other) {
        const mate = other.teams.find((x) => x.t === 1 && !x.me && ids.has(x.u));
        m.duo = { with: m.teams.find((x) => x.u === mate.u)?.n || 'alguien', sure: false };
      }
    }

    const perDay = {};
    let countedSoFar = 0;
    let streak = 0;
    const scored = [];
    for (const m of raw) {
      const dk = dayKey(m.start);
      perDay[dk] = (perDay[dk] || 0) + 1;
      let counted = s.maxGamesPerDay == null || perDay[dk] <= s.maxGamesPerDay;
      let reason = counted ? null : 'day';
      if (counted && s.maxGamesTotal != null && countedSoFar >= s.maxGamesTotal) { counted = false; reason = 'total'; }
      if (counted) countedSoFar++;
      if (counted) streak = m.win ? Math.max(1, streak + 1) : Math.min(-1, streak - 1);
      const base = m.win ? s.win : s.loss;
      const { bonus, detail } = performanceBonus(m, s);
      const streakPts = counted && m.win && streak >= s.streakFrom ? s.streakBonus : 0;
      const mult = m.duo ? (s.duoMultiplier ?? 1) : (s.queueMultiplier[String(m.queue)] ?? 1);
      const points = counted ? round2((base + bonus + streakPts) * mult) : 0;
      scored.push({ ...m, day: dk, counted, reason, base, bonus, bonusDetail: detail, streak, streakPts, mult, points });
    }
    const cnt = scored.filter((m) => m.counted);

    // Bonus por divisiones netas ganadas/perdidas desde el inicio.
    const rankInfo = {};
    let rankPts = 0;
    for (const q of [QUEUE_SOLO, QUEUE_FLEX]) {
      const key = q === QUEUE_SOLO ? 'solo' : 'flex';
      const cur = st.rank?.[key] || null;
      const base = st.baseline?.[key] || null;
      const dv = divisionValue(cur) != null && divisionValue(base) != null ? divisionValue(cur) - divisionValue(base) : 0;
      const pts = dv * (s.divisionPoints[String(q)] ?? 0);
      rankPts += pts;
      rankInfo[key] = { current: cur, baseline: base, divisions: dv, points: pts };
    }

    const games = cnt.length;
    const wins = cnt.filter((m) => m.win).length;
    const sum = (f) => cnt.reduce((a, m) => a + (f(m) || 0), 0);
    const mins = sum((m) => m.duration / 60);
    const matchPts = round2(sum((m) => m.points));
    const total = round2(matchPts + rankPts);

    // Series diarias: puntos acumulados, winrate acumulado, V y D del dia.
    let acc = 0, w = 0, g = 0;
    const daily = [], dailyWr = [], dailyW = [], dailyL = [];
    for (const d of days) {
      const today = cnt.filter((m) => m.day === d);
      acc += today.reduce((a, m) => a + m.points, 0);
      w += today.filter((m) => m.win).length;
      g += today.length;
      daily.push(round2(acc));
      dailyWr.push(g ? round2((w / g) * 100) : null);
      dailyW.push(today.filter((m) => m.win).length);
      dailyL.push(today.filter((m) => !m.win).length);
    }

    let maxStreak = 0, cur = 0;
    for (const m of cnt) { cur = m.win ? cur + 1 : 0; maxStreak = Math.max(maxStreak, cur); }

    // Campeones y roles.
    const champs = {};
    for (const m of cnt) {
      const c = (champs[m.champion] ??= { champion: m.champion, games: 0, wins: 0, k: 0, d: 0, a: 0, points: 0 });
      c.games++; c.wins += m.win ? 1 : 0; c.k += m.k; c.d += m.d; c.a += m.a; c.points += m.points;
    }
    const roles = {};
    for (const m of cnt) roles[m.position || 'OTRO'] = (roles[m.position || 'OTRO'] || 0) + 1;

    // Historial de rango (desde el inicio del challenge).
    // Incluye el ultimo registro anterior al inicio, para que el grafico arranque con el rango inicial.
    const allRh = Array.isArray(st.rankHistory) ? st.rankHistory : [];
    const before = allRh.filter((h) => h.t < startTs);
    const rh = [...(before.length ? [before[before.length - 1]] : []), ...allRh.filter((h) => h.t >= startTs && h.t <= endTs + 3 * 3600 * 1000)];

    return {
      riotId: cfgP.riotId,
      slot,
      nick: cfgP.nick || cfgP.riotId.split('#')[0],
      error: st.error || null,
      icon: st.icon ?? null,
      level: st.level ?? null,
      games,
      allGames: scored.length,
      wins,
      losses: games - wins,
      winrate: games ? wins / games : 0,
      soloGames: cnt.filter((m) => m.queue === QUEUE_SOLO).length,
      duoGames: cnt.filter((m) => m.duo).length,
      flexGames: cnt.filter((m) => m.queue === QUEUE_FLEX).length,
      soloWins: cnt.filter((m) => m.queue === QUEUE_SOLO && m.win).length,
      flexWins: cnt.filter((m) => m.queue === QUEUE_FLEX && m.win).length,
      kda: (sum((m) => m.k) + sum((m) => m.a)) / Math.max(1, sum((m) => m.d)),
      avgK: games ? sum((m) => m.k) / games : 0,
      avgD: games ? sum((m) => m.d) / games : 0,
      avgA: games ? sum((m) => m.a) / games : 0,
      avgBonus: games ? sum((m) => m.bonus) / games : 0,
      kp: games ? sum((m) => m.me.kp) / games : 0,
      csMin: mins ? sum((m) => m.cs) / mins : 0,
      dmgMin: mins ? sum((m) => m.dmg) / mins : 0,
      goldMin: mins ? sum((m) => m.gold) / mins : 0,
      visionMin: mins ? sum((m) => m.vision) / mins : 0,
      avgDuration: games ? (mins * 60) / games : 0,
      kills: sum((m) => m.k),
      deaths: sum((m) => m.d),
      pentas: sum((m) => m.pentas),
      firstBloods: cnt.filter((m) => m.firstBlood).length,
      maxStreak,
      perGame: games ? round2(matchPts / games) : 0,
      matchPoints: matchPts,
      rankPoints: rankPts,
      streakPoints: round2(sum((m) => m.streakPts * m.mult)),
      bonusPoints: round2(sum((m) => m.bonus * m.mult)),
      total,
      eligible: games >= s.minGames,
      rank: rankInfo,
      rankHistory: rh,
      champions: Object.values(champs).sort((a, b) => b.games - a.games || b.wins - a.wins),
      roles,
      daily,
      dailyWr,
      dailyW,
      dailyL,
      matches: scored.slice().reverse(),
    };
  });

  players.sort((a, b) => (b.eligible - a.eligible) || (b.total - a.total) || (b.winrate - a.winrate));
  return { days, players };
}
