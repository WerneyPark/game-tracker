// Exporta public/profile.json, public/trophies/<npCommunicationId>.json e
// public/trophies-manifest.json de forma incremental e curada.
//
// Regras:
// - Respeita Hide (planilha) e hiddenFlag (PSN): nunca exporta jogos ocultos
//   e remove arquivos remanescentes de jogos ocultados.
// - Atualiza apenas jogos novos, alterados ou sem arquivo local, priorizando
//   os mais recentes e respeitando TROPHY_SYNC_BATCH (padrão 40; 0 = sem limite).
// - Segredos (NPSSO, SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY) nunca vão para os JSONs.

import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PSN_ONLINE_ID } from "./src/config.js";
import {
  getAuth,
  isRateLimitError,
  pullGameTrophies,
  pullProfileSummary,
  pullTrophyTitles,
  resolveAccountId,
} from "./src/psn.js";
import { getSheetsClient, parseSpreadsheetId, readSheet } from "./src/sheets.js";
import { gameNameFromCell, norm, sleep } from "./src/utils.js";
import { parseNpCommId } from "./export-games-json.js";

const num = (v) => {
  if (v === "" || v === undefined || v === null) return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

const isHiddenFlag = (v) => String(v ?? "").trim().toUpperCase() === "TRUE";

export function collectHiddenSet(header, body) {
  const hiddenIds = new Set();
  const hiddenNames = new Set();

  const gameCol = header.indexOf("Game");
  const hideCol = header.indexOf("Hide");
  const psnIdCol = header.indexOf("PSN ID");

  if (hideCol === -1) return { hiddenIds, hiddenNames };

  for (const row of body) {
    if (!isHiddenFlag(row[hideCol])) continue;
    const psnId = psnIdCol !== -1 ? parseNpCommId(row[psnIdCol]) : null;
    if (psnId) hiddenIds.add(psnId);
    const name = gameCol !== -1 ? gameNameFromCell(row[gameCol]) : "";
    const key = norm(name);
    if (key) hiddenNames.add(key);
  }

  return { hiddenIds, hiddenNames };
}

export function buildSheetTotals(header, body) {
  const gameCol = header.indexOf("Game");
  const hideCol = header.indexOf("Hide");
  const playedCol = header.indexOf("Played");
  const percentCol = header.indexOf("%");
  const pCol = header.indexOf("P");
  const gCol = header.indexOf("G");
  const sCol = header.indexOf("S");
  const bCol = header.indexOf("B");

  let games = 0;
  let hoursPlayed = 0;
  let psn100 = 0;
  let platinum = 0;
  let gold = 0;
  let silver = 0;
  let bronze = 0;

  for (const row of body) {
    const name = gameCol !== -1 ? gameNameFromCell(row[gameCol]) : "";
    if (!name || typeof name !== "string" || !name.trim()) continue;
    if (hideCol !== -1 && isHiddenFlag(row[hideCol])) continue;

    games += 1;
    hoursPlayed += num(playedCol !== -1 ? row[playedCol] : 0) || 0;
    const p = num(pCol !== -1 ? row[pCol] : 0) || 0;
    const g = num(gCol !== -1 ? row[gCol] : 0) || 0;
    const s = num(sCol !== -1 ? row[sCol] : 0) || 0;
    const b = num(bCol !== -1 ? row[bCol] : 0) || 0;
    const pct = num(percentCol !== -1 ? row[percentCol] : null);

    platinum += p;
    gold += g;
    silver += s;
    bronze += b;
    if (p === 0 && pct !== null && pct >= 100 && g + s + b > 0) {
      psn100 += 1;
    }
  }

  return {
    games,
    hoursPlayed: Math.round(hoursPlayed * 10) / 10,
    psn100,
    trophies: {
      platinum,
      gold,
      silver,
      bronze,
      total: platinum + gold + silver + bronze,
    },
  };
}

export function buildProfilePayload(
  psnProfile,
  sheetTotals,
  generatedAt = new Date().toISOString()
) {
  const earned = psnProfile?.earnedTrophies || {};
  const trophies = {
    platinum: earned.platinum ?? sheetTotals?.trophies?.platinum ?? 0,
    gold: earned.gold ?? sheetTotals?.trophies?.gold ?? 0,
    silver: earned.silver ?? sheetTotals?.trophies?.silver ?? 0,
    bronze: earned.bronze ?? sheetTotals?.trophies?.bronze ?? 0,
  };
  trophies.total = trophies.platinum + trophies.gold + trophies.silver + trophies.bronze;
  const points =
    trophies.platinum * 300 +
    trophies.gold * 90 +
    trophies.silver * 30 +
    trophies.bronze * 15;

  return {
    generatedAt,
    onlineId: psnProfile?.onlineId || PSN_ONLINE_ID || "WerneyPark",
    avatarUrl: psnProfile?.avatarUrl || null,
    aboutMe: psnProfile?.aboutMe || null,
    isPlus: psnProfile?.isPlus ?? null,
    trophyLevel: psnProfile?.trophyLevel ?? null,
    levelProgress: psnProfile?.progress ?? null,
    tier: psnProfile?.tier ?? null,
    points,
    trophies,
    totals: {
      games: sheetTotals?.games ?? 0,
      hoursPlayed: sheetTotals?.hoursPlayed ?? 0,
      psn100: sheetTotals?.psn100 ?? 0,
    },
  };
}

function earnedSignature(trophies) {
  if (!trophies) return "0/0/0/0";
  return `${trophies.bronze || 0}/${trophies.silver || 0}/${trophies.gold || 0}/${trophies.platinum || 0}`;
}

export function selectGamesToSync({
  titles,
  hiddenIds = new Set(),
  hiddenNames = new Set(),
  manifestGames = {},
  existingFiles = new Set(),
  batchSize = 40,
}) {
  const visible = [];
  for (const t of titles) {
    const npComm = parseNpCommId(t.npComm);
    if (!npComm) continue;
    if (t.hidden) continue;
    if (hiddenIds.has(npComm) || hiddenNames.has(norm(t.name))) continue;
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

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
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

async function main() {
  for (const key of ["NPSSO", "SHEET_ID", "GOOGLE_SERVICE_ACCOUNT_KEY"]) {
    if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
  }

  const outDir = process.env.PUBLIC_DIR || "public";
  const trophiesDir = join(outDir, "trophies");
  const manifestPath = join(outDir, "trophies-manifest.json");
  const profilePath = join(outDir, "profile.json");

  await mkdir(trophiesDir, { recursive: true });

  const sheets = getSheetsClient();
  const { header, body } = await readSheet(sheets, parseSpreadsheetId());
  const { hiddenIds, hiddenNames } = collectHiddenSet(header, body);
  const sheetTotals = buildSheetTotals(header, body);

  let manifest = { generatedAt: null, games: {} };
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!manifest.games) manifest.games = {};
  } catch {
    // Primeiro sync sem manifest.
  }

  // RN-03: remove arquivos e entradas de jogos marcados com Hide na planilha.
  for (const id of Object.keys(manifest.games)) {
    const entry = manifest.games[id];
    if (hiddenIds.has(id) || (entry?.name && hiddenNames.has(norm(entry.name)))) {
      delete manifest.games[id];
      await rm(join(trophiesDir, `${id}.json`), { force: true });
    }
  }
  for (const hiddenId of hiddenIds) {
    await rm(join(trophiesDir, `${hiddenId}.json`), { force: true });
  }

  const auth = await getAuth();
  const accountId = await resolveAccountId(auth, PSN_ONLINE_ID);
  const psnProfile = await pullProfileSummary(auth, accountId, PSN_ONLINE_ID);
  const titlesMap = await pullTrophyTitles(auth, accountId);
  const titles = [...titlesMap.values()];

  // Remove também jogos marcados como ocultos diretamente na PSN.
  for (const t of titles) {
    const npComm = parseNpCommId(t.npComm);
    if (t.hidden && npComm) {
      delete manifest.games[npComm];
      await rm(join(trophiesDir, `${npComm}.json`), { force: true });
    }
  }

  const existingFiles = new Set();
  for (const t of titles) {
    const npComm = parseNpCommId(t.npComm);
    if (npComm && (await fileExists(join(trophiesDir, `${npComm}.json`)))) {
      existingFiles.add(npComm);
    }
  }

  const batchRaw = Number(process.env.TROPHY_SYNC_BATCH ?? 40);
  const batchSize = Number.isFinite(batchRaw) && batchRaw >= 0 ? batchRaw : 40;
  const delayRaw = Number(process.env.TROPHY_SYNC_DELAY_MS ?? 350);
  const delayMs = Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : 350;
  const maxReqRaw = Number(process.env.TROPHY_SYNC_MAX_REQUESTS ?? 220);
  const maxRequests = Number.isFinite(maxReqRaw) && maxReqRaw >= 0 ? maxReqRaw : 220;
  const reqDelayRaw = Number(process.env.TROPHY_SYNC_REQUEST_DELAY_MS ?? 450);
  const requestDelayMs = Number.isFinite(reqDelayRaw) && reqDelayRaw >= 0 ? reqDelayRaw : 450;

  const toSync = selectGamesToSync({
    titles,
    hiddenIds,
    hiddenNames,
    manifestGames: manifest.games,
    existingFiles,
    batchSize,
  });

  const initialRequests = 2 + Math.ceil(titles.length / 100);
  console.log(
    `PSN trophy details: ${titles.length} titles found, ${toSync.length} queued for sync (batch=${batchSize}, maxRequests=${maxRequests}).`
  );

  const { syncedCount, requestsUsed, stoppedReason } = await syncTrophyBatch({
    games: toSync,
    maxRequests,
    initialRequests,
    requestDelayMs,
    gameDelayMs: delayMs,
    fetchGameTrophies: (game, opts) =>
      pullGameTrophies(auth, accountId, game.npComm, {
        npServiceName: game.npServiceName,
        platform: game.platform,
        ...opts,
      }),
    writeGameFile: (game, detail) =>
      writeFile(
        join(trophiesDir, `${game.npComm}.json`),
        JSON.stringify(detail, null, 2) + "\n",
        "utf8"
      ),
    onGameSynced: (game, detail) => {
      manifest.games[game.npComm] = {
        name: game.name,
        platform: detail.platform || game.platform || null,
        progress: game.progress,
        earnedSig: earnedSignature(game.trophies),
        lastUpdatedDateTime: game.lastUpdatedDateTime || null,
        definedTrophies: detail.definedTrophies,
        earnedTrophies: detail.earnedTrophies,
        syncedAt: detail.generatedAt,
      };
    },
  });

  if (stoppedReason) {
    console.log(`Batch ended early (${stoppedReason}) after ~${requestsUsed} PSN requests.`);
  }

  const now = new Date().toISOString();
  manifest.generatedAt = now;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const profilePayload = buildProfilePayload(psnProfile, sheetTotals, now);
  await writeFile(profilePath, JSON.stringify(profilePayload, null, 2) + "\n", "utf8");

  console.log(
    `Wrote ${profilePath} (level ${profilePayload.trophyLevel ?? "?"}) and synced ${syncedCount} game trophy file(s).`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`\nPSN details export failed: ${e.message}\n`);
    process.exit(1);
  });
}
