// Sistema de puntos del challenge.
// Todo se recalcula desde los datos crudos en cada corrida, asi que si
// cambian las reglas en config.json se aplican a todas las partidas.

export const QUEUE_SOLO = 420;
export const QUEUE_FLEX = 440;

const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const DIVS = { IV: 0, III: 1, II: 2, I: 3 };

// Valor numerico de un rango: cada division vale 1. Master+ no tiene divisiones.
export function divisionValue(entry) {
  if (!entry || !entry.tier) return null;
  const t = TIERS.indexOf(entry.tier);
  if (t < 0) return null;
  if (t >= 7) return 28 + (t - 7);
  return t * 4 + (DIVS[entry.rank] ?? 0);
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
  const metrics = (x) => {
    const teamKills = parts.filter((y) => y.teamId === x.teamId).reduce((s, y) => s + y.kills, 0);
    return {
      kda: (x.kills + x.assists) / Math.max(1, x.deaths),
      kp: (x.kills + x.assists) / Math.max(1, teamKills),
      vision: x.visionScore ?? 0,
      impact:
        (x.totalDamageDealtToChampions ?? 0) +
        (x.totalHealsOnTeammates ?? 0) +
        (x.totalDamageShieldedOnTeammates ?? 0) +
        0.25 * (x.damageSelfMitigated ?? 0),
    };
  };
  const enemies = parts.filter((x) => x.teamId !== p.teamId);
  const pos = p.teamPosition || '';
  const opp = pos ? enemies.find((x) => x.teamPosition === pos) : null;
  let oppMetrics;
  if (opp) {
    oppMetrics = metrics(opp);
  } else {
    // Sin rival de linea identificable: promedio del equipo rival.
    const all = enemies.map(metrics);
    oppMetrics = {};
    for (const k of ['kda', 'kp', 'vision', 'impact']) oppMetrics[k] = all.reduce((s, m) => s + m[k], 0) / all.length;
  }
  return {
    id: match.metadata.matchId,
    queue: info.queueId,
    start: info.gameStartTimestamp ?? info.gameCreation,
    duration: info.gameDuration,
    remake: !!(p.gameEndedInEarlySurrender),
    win: !!p.win,
    champion: p.championName,
    position: pos,
    k: p.kills,
    d: p.deaths,
    a: p.assists,
    cs: (p.totalMinionsKilled ?? 0) + (p.neutralMinionsKilled ?? 0),
    me: metrics(p),
    opp: oppMetrics,
    oppChampion: opp ? opp.championName : null,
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
      .filter((m) => m && !m.remake && m.duration >= 300 && m.start >= startTs && m.start <= endTs && (m.queue === QUEUE_SOLO || m.queue === QUEUE_FLEX))
      .sort((a, b) => a.start - b.start);

    const perDay = {};
    let streak = 0;
    const scored = [];
    for (const m of raw) {
      const dk = dayKey(m.start);
      perDay[dk] = (perDay[dk] || 0) + 1;
      const counted = s.maxGamesPerDay == null || perDay[dk] <= s.maxGamesPerDay;
      streak = m.win ? Math.max(1, streak + 1) : Math.min(-1, streak - 1);
      const base = m.win ? s.win : s.loss;
      const { bonus, detail } = performanceBonus(m, s);
      const streakPts = m.win && streak >= s.streakFrom ? s.streakBonus : 0;
      const mult = s.queueMultiplier[String(m.queue)] ?? 1;
      const points = counted ? round2((base + bonus + streakPts) * mult) : 0;
      scored.push({ ...m, day: dk, counted, base, bonus, bonusDetail: detail, streak, streakPts, mult, points });
    }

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

    const games = scored.length;
    const wins = scored.filter((m) => m.win).length;
    const sumK = scored.reduce((a, m) => a + m.k, 0);
    const sumD = scored.reduce((a, m) => a + m.d, 0);
    const sumA = scored.reduce((a, m) => a + m.a, 0);
    const matchPts = round2(scored.reduce((a, m) => a + m.points, 0));
    const total = round2(matchPts + rankPts);

    // Puntos acumulados por dia (sin el bonus de rango, que se suma al final).
    let acc = 0;
    const daily = days.map((d) => {
      acc += scored.filter((m) => m.day === d).reduce((a, m) => a + m.points, 0);
      return round2(acc);
    });

    let maxStreak = 0, cur = 0;
    for (const m of scored) { cur = m.win ? cur + 1 : 0; maxStreak = Math.max(maxStreak, cur); }

    return {
      riotId: cfgP.riotId,
      slot,
      nick: cfgP.nick || cfgP.riotId.split('#')[0],
      error: st.error || null,
      icon: st.icon ?? null,
      level: st.level ?? null,
      games,
      wins,
      losses: games - wins,
      winrate: games ? wins / games : 0,
      soloGames: scored.filter((m) => m.queue === QUEUE_SOLO).length,
      flexGames: scored.filter((m) => m.queue === QUEUE_FLEX).length,
      kda: (sumK + sumA) / Math.max(1, sumD),
      avgK: games ? sumK / games : 0,
      avgD: games ? sumD / games : 0,
      avgA: games ? sumA / games : 0,
      avgBonus: games ? scored.reduce((a, m) => a + m.bonus, 0) / games : 0,
      maxStreak,
      perGame: games ? round2(matchPts / games) : 0,
      matchPoints: matchPts,
      rankPoints: rankPts,
      total,
      eligible: games >= s.minGames,
      rank: rankInfo,
      daily,
      matches: scored.slice().reverse(),
    };
  });

  players.sort((a, b) => (b.eligible - a.eligible) || (b.total - a.total) || (b.winrate - a.winrate));
  return { days, players };
}
