import { isRateLimitError } from "./psn.js";
import { dateOnly, norm, sleep, totalTrophies } from "./utils.js";

export function parseNpCommId(v) {
  const s = String(v ?? "").trim();
  if (/^(NPWR\d+_\d+|[A-Z]{4}\d+_\d+)$/i.test(s)) return s.toUpperCase();
  return null;
}

export function slugifyGameId(name, platform = "") {
  const base = `${name || ""} ${platform || ""}`
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "jogo";
}

function toIntCounts(t) {
  if (!t) return { bronze: 0, silver: 0, gold: 0, platinum: 0 };
  return {
    bronze: Number(t.bronze || 0),
    silver: Number(t.silver || 0),
    gold: Number(t.gold || 0),
    platinum: Number(t.platinum || 0),
  };
}

function earnedSignature(trophies) {
  const c = toIntCounts(trophies);
  return `${c.bronze}/${c.silver}/${c.gold}/${c.platinum}`;
}

export function normalizeOverrides(raw) {
  const hiddenIds = new Set();
  const hiddenNames = new Set();
  const playingIds = new Set();
  const playingNames = new Set();

  for (const entry of Array.isArray(raw?.hidden) ? raw.hidden : []) {
    const id = parseNpCommId(entry);
    if (id) hiddenIds.add(id);
    const n = norm(entry);
    if (n) hiddenNames.add(n);
  }

  for (const entry of Array.isArray(raw?.playing) ? raw.playing : []) {
    const id = parseNpCommId(entry);
    if (id) playingIds.add(id);
    const n = norm(entry);
    if (n) playingNames.add(n);
  }

  return { hiddenIds, hiddenNames, playingIds, playingNames };
}

export function isGameHidden(game, overrides = normalizeOverrides()) {
  if (!game) return true;
  if (game.hidden === true) return true;
  const npComm = parseNpCommId(game.npComm || game.npCommunicationId);
  if (npComm && overrides.hiddenIds.has(npComm)) return true;
  const n = norm(game.name);
  if (n && overrides.hiddenNames.has(n)) return true;
  if (Array.isArray(game.aliases)) {
    for (const alias of game.aliases) {
      if (overrides.hiddenNames.has(norm(alias))) return true;
    }
  }
  return false;
}

function isGamePlaying(game, overrides) {
  const npComm = parseNpCommId(game.npComm || game.npCommunicationId);
  if (npComm && overrides.playingIds.has(npComm)) return true;
  const n = norm(game.name);
  return Boolean(n && overrides.playingNames.has(n));
}

export function buildGamesExport(
  gamesList,
  {
    generatedAt = new Date().toISOString(),
    overrides = normalizeOverrides(),
    availableTrophyFiles = new Set(),
  } = {}
) {
  const exported = [];
  const usedIds = new Set();

  for (const g of gamesList) {
    if (!g?.name || !String(g.name).trim()) continue;
    if (isGameHidden(g, overrides)) continue;

    const name = String(g.name).trim();
    const platform = g.platform ? String(g.platform).trim() : null;
    const npCommunicationId = parseNpCommId(g.npComm || g.npCommunicationId);

    let id = npCommunicationId || slugifyGameId(name, platform || "");
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const trophies = toIntCounts(g.trophies);
    const definedTrophies = g.definedTrophies ? toIntCounts(g.definedTrophies) : null;
    const trophiesEarned = totalTrophies(trophies);
    const trophiesTotal = definedTrophies ? totalTrophies(definedTrophies) : null;
    const progress = typeof g.progress === "number" ? g.progress : null;

    const hasPlatinum =
      trophies.platinum > 0 || (definedTrophies ? definedTrophies.platinum > 0 : false);
    const isPsn100 = Boolean(
      !hasPlatinum &&
        progress !== null &&
        progress >= 100 &&
        ((trophiesTotal !== null && trophiesTotal > 0) || trophiesEarned > 0)
    );

    const hoursPlayed =
      typeof g.playtime === "number" && Number.isFinite(g.playtime) ? g.playtime : null;
    const plays =
      typeof g.playCount === "number" && Number.isFinite(g.playCount) ? g.playCount : null;

    exported.push({
      id,
      npCommunicationId,
      name,
      platform,
      cover: g.coverUrl || g.iconUrl || null,
      status: isGamePlaying(g, overrides) ? "Playing" : null,
      progress,
      trophies,
      definedTrophies,
      trophiesEarned,
      trophiesTotal,
      hoursPlayed,
      plays,
      rating: null,
      firstPlayed: dateOnly(g.firstPlayed) || null,
      lastPlayed: dateOnly(g.lastPlayed) || null,
      hasTrophyDetails: Boolean(
        npCommunicationId && availableTrophyFiles.has(npCommunicationId)
      ),
      isPsn100,
      _sortUpdated: g.lastUpdatedDateTime || "",
    });
  }

  exported.sort((a, b) => {
    const byPlayed = String(b.lastPlayed || "").localeCompare(String(a.lastPlayed || ""));
    if (byPlayed !== 0) return byPlayed;
    return String(b._sortUpdated || "").localeCompare(String(a._sortUpdated || ""));
  });

  const cleanGames = exported.map(({ _sortUpdated, ...rest }) => rest);
  const sum = (fn) => cleanGames.reduce((acc, g) => acc + (fn(g) || 0), 0);

  const platinums = sum((g) => g.trophies.platinum);
  const gold = sum((g) => g.trophies.gold);
  const silver = sum((g) => g.trophies.silver);
  const bronze = sum((g) => g.trophies.bronze);
  const total = platinums + gold + silver + bronze;
  const points = platinums * 300 + gold * 90 + silver * 30 + bronze * 15;
  const withProgress = cleanGames.filter((g) => typeof g.progress === "number");
  const averageProgress = withProgress.length
    ? Math.round(
        (withProgress.reduce((acc, g) => acc + g.progress, 0) / withProgress.length) * 10
      ) / 10
    : 0;

  return {
    generatedAt,
    totals: {
      games: cleanGames.length,
      platinums,
      gold,
      silver,
      bronze,
      trophies: total,
      psn100: cleanGames.filter((g) => g.isPsn100).length,
      points,
      averageProgress,
      hoursPlayed: Math.round(sum((g) => g.hoursPlayed) * 10) / 10,
      backlog: 0,
    },
    playing: cleanGames.filter((g) => g.status === "Playing" || g.status === "Ongoing"),
    recentPlatinums: cleanGames
      .filter((g) => g.trophies.platinum > 0 || g.status === "Platinum")
      .slice(0, 8),
    recentlyPlayed: cleanGames.filter((g) => g.lastPlayed).slice(0, 8),
    games: cleanGames,
  };
}

export function buildProfileExport(
  psnProfile,
  gamesExport,
  generatedAt = new Date().toISOString(),
  prevProfile = null
) {
  const earned = psnProfile?.earnedTrophies || {};
  const trophies = {
    platinum: earned.platinum ?? gamesExport?.totals?.platinums ?? 0,
    gold: earned.gold ?? gamesExport?.totals?.gold ?? 0,
    silver: earned.silver ?? gamesExport?.totals?.silver ?? 0,
    bronze: earned.bronze ?? gamesExport?.totals?.bronze ?? 0,
  };
  trophies.total = trophies.platinum + trophies.gold + trophies.silver + trophies.bronze;
  const points =
    trophies.platinum * 300 +
    trophies.gold * 90 +
    trophies.silver * 30 +
    trophies.bronze * 15;

  let lastDelta = prevProfile?.lastDelta || null;
  if (prevProfile?.trophies) {
    const prevTotal =
      Number(prevProfile.trophies.total) ||
      Number(prevProfile.trophies.platinum || 0) +
        Number(prevProfile.trophies.gold || 0) +
        Number(prevProfile.trophies.silver || 0) +
        Number(prevProfile.trophies.bronze || 0);
    const prevPlat = Number(prevProfile.trophies.platinum || 0);
    const deltaTrophies = Math.max(0, trophies.total - prevTotal);
    const deltaPlatinums = Math.max(0, trophies.platinum - prevPlat);

    if (deltaTrophies > 0 || deltaPlatinums > 0) {
      lastDelta = {
        trophies: deltaTrophies,
        platinums: deltaPlatinums,
        since: prevProfile.generatedAt || null,
        at: generatedAt,
      };
    }
  }

  return {
    generatedAt,
    onlineId: psnProfile?.onlineId || "WerneyPark",
    avatarUrl: psnProfile?.avatarUrl || null,
    aboutMe: psnProfile?.aboutMe || null,
    isPlus: psnProfile?.isPlus ?? null,
    trophyLevel: psnProfile?.trophyLevel ?? null,
    levelProgress: psnProfile?.progress ?? null,
    tier: psnProfile?.tier ?? null,
    points,
    trophies,
    totals: {
      games: gamesExport?.totals?.games ?? 0,
      hoursPlayed: gamesExport?.totals?.hoursPlayed ?? 0,
      psn100: gamesExport?.totals?.psn100 ?? 0,
    },
    lastDelta,
  };
}

const TROPHY_MILESTONE_TARGETS = [1, 100, 500, 1000, 2500, 5000, 7500, 10000];
const PLATINUM_MILESTONE_TARGETS = [1, 10, 25, 50, 75, 100, 150, 200];

export function buildHighlightsExport(
  trophyDetailsList,
  gamesById,
  { generatedAt = new Date().toISOString(), totalGamesCount = 0 } = {}
) {
  const earnedEntries = [];

  for (const detail of trophyDetailsList) {
    if (!detail?.npCommunicationId || !Array.isArray(detail.groups)) continue;
    const gameMeta = gamesById.get(detail.npCommunicationId);
    if (!gameMeta) continue;

    for (const group of detail.groups) {
      for (const t of group.trophies || []) {
        if (!t?.earned) continue;
        const earnedMs = t.earnedDateTime ? Date.parse(t.earnedDateTime) : Number.NaN;
        earnedEntries.push({
          trophyId: t.id,
          type: String(t.type || "bronze").toLowerCase(),
          name: t.name || "",
          detail: t.detail || "",
          iconUrl: t.iconUrl || null,
          earnedDateTime: t.earnedDateTime || null,
          earnedMs: Number.isNaN(earnedMs) ? null : earnedMs,
          rarityPercent:
            t.rarity?.percent !== null && t.rarity?.percent !== undefined
              ? Number(t.rarity.percent)
              : null,
          rarityLabel: t.rarity?.label || null,
          gameId: gameMeta.id,
          gameName: gameMeta.name,
          platform: gameMeta.platform || detail.platform || null,
          gameCover: gameMeta.cover || detail.iconUrl || null,
        });
      }
    }
  }

  const rarestTrophies = [...earnedEntries]
    .filter((e) => e.rarityPercent !== null && Number.isFinite(e.rarityPercent))
    .sort((a, b) => {
      if (a.rarityPercent !== b.rarityPercent) return a.rarityPercent - b.rarityPercent;
      return (b.earnedMs ?? 0) - (a.earnedMs ?? 0);
    })
    .slice(0, 10)
    .map(({ earnedMs, ...rest }) => rest);

  const recentTrophies = [...earnedEntries]
    .filter((e) => e.earnedMs !== null)
    .sort((a, b) => b.earnedMs - a.earnedMs)
    .slice(0, 12)
    .map(({ earnedMs, ...rest }) => rest);

  const chronological = [...earnedEntries]
    .filter((e) => e.earnedMs !== null)
    .sort((a, b) => a.earnedMs - b.earnedMs);

  const milestones = [];
  for (const target of TROPHY_MILESTONE_TARGETS) {
    const item = chronological[target - 1];
    if (!item) break;
    const { earnedMs, ...clean } = item;
    milestones.push({
      kind: "trophy",
      index: target,
      label: target === 1 ? "1º Troféu" : `Troféu #${target.toLocaleString("pt-BR")}`,
      ...clean,
    });
  }

  const platinumsChrono = chronological.filter((e) => e.type === "platinum");
  for (const target of PLATINUM_MILESTONE_TARGETS) {
    const item = platinumsChrono[target - 1];
    if (!item) break;
    const { earnedMs, ...clean } = item;
    milestones.push({
      kind: "platinum",
      index: target,
      label: target === 1 ? "1ª Platina" : `Platina #${target}`,
      ...clean,
    });
  }

  milestones.sort((a, b) =>
    String(a.earnedDateTime || "").localeCompare(String(b.earnedDateTime || ""))
  );

  return {
    generatedAt,
    syncedGamesCount: trophyDetailsList.length,
    totalGamesCount,
    totalEarnedIndexed: earnedEntries.length,
    rarestTrophies,
    recentTrophies,
    milestones,
  };
}

export function selectGamesToSync({
  titles,
  overrides = normalizeOverrides(),
  manifestGames = {},
  existingFiles = new Set(),
  batchSize = 40,
}) {
  const visible = [];
  for (const t of titles) {
    const npComm = parseNpCommId(t.npComm);
    if (!npComm) continue;
    if (isGameHidden(t, overrides)) continue;
    visible.push({ ...t, npComm });
  }

  const pending = visible.filter((t) => {
    const prev = manifestGames[t.npComm];
    if (!prev || !existingFiles.has(t.npComm)) return true;
    if (prev.progress !== t.progress) return true;
    if (prev.earnedSig !== earnedSignature(t.trophies)) return true;
    if (t.lastUpdatedDateTime && prev.lastUpdatedDateTime !== t.lastUpdatedDateTime) {
      return true;
    }
    return false;
  });

  pending.sort((a, b) =>
    String(b.lastUpdatedDateTime || "").localeCompare(String(a.lastUpdatedDateTime || ""))
  );

  if (batchSize > 0) return pending.slice(0, batchSize);
  return pending;
}

export async function syncTrophyBatch({
  games,
  fetchGameTrophies,
  writeGameFile,
  onGameSynced,
  maxRequests = 220,
  initialRequests = 0,
  requestDelayMs = 450,
  gameDelayMs = 350,
  sleepFn = sleep,
}) {
  let requestsUsed = initialRequests;
  let syncedCount = 0;
  let stoppedReason = null;

  for (let i = 0; i < games.length; i += 1) {
    if (maxRequests > 0 && requestsUsed >= maxRequests) {
      stoppedReason = "budget";
      console.log(
        `PSN request budget reached (${requestsUsed}/${maxRequests}); stopping batch cleanly.`
      );
      break;
    }

    const game = games[i];
    try {
      const detail = await fetchGameTrophies(game, {
        requestDelayMs,
        onRequest: () => {
          requestsUsed += 1;
        },
      });
      await writeGameFile(game, detail);
      onGameSynced?.(game, detail);
      syncedCount += 1;
    } catch (err) {
      if (isRateLimitError(err)) {
        stoppedReason = "rate_limit";
        console.warn(
          `PSN rate limit (429) hit at ${game.npComm} (${game.name}); stopping cleanly with ${syncedCount} game(s) saved.`
        );
        break;
      }
      console.warn(`Skipped trophies for ${game.npComm} (${game.name}): ${err.message}`);
    }

    if (gameDelayMs > 0 && i < games.length - 1) {
      await sleepFn(gameDelayMs);
    }
  }

  return { syncedCount, requestsUsed, stoppedReason };
}

export { earnedSignature };
