import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OVERRIDES_PATH,
  PSN_ONLINE_ID,
  PUBLIC_DIR,
  TROPHY_SYNC_BATCH,
  TROPHY_SYNC_DELAY_MS,
  TROPHY_SYNC_MAX_REQUESTS,
  TROPHY_SYNC_REQUEST_DELAY_MS,
  preflight,
} from "./src/config.js";
import {
  enrichPlayed,
  enrichPurchased,
  getAuth,
  pullGameTrophies,
  pullProfileSummary,
  pullTrophyTitles,
  resolveAccountId,
  resolveNameClashes,
} from "./src/psn.js";
import {
  buildGamesExport,
  buildHighlightsExport,
  buildProfileExport,
  earnedSignature,
  isGameHidden,
  normalizeOverrides,
  parseNpCommId,
  selectGamesToSync,
  syncTrophyBatch,
} from "./src/exporter.js";
import { norm } from "./src/utils.js";

async function readJsonOptional(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function listTrophyFiles(trophiesDir) {
  const set = new Set();
  try {
    const entries = await readdir(trophiesDir);
    for (const file of entries) {
      if (file.endsWith(".json")) set.add(file.slice(0, -5));
    }
  } catch {
    // Pasta trophies/ ainda não existe.
  }
  return set;
}

async function main() {
  preflight();

  const trophiesDir = join(PUBLIC_DIR, "trophies");
  const manifestPath = join(PUBLIC_DIR, "trophies-manifest.json");
  const gamesPath = join(PUBLIC_DIR, "games.json");
  const profilePath = join(PUBLIC_DIR, "profile.json");
  const highlightsPath = join(PUBLIC_DIR, "highlights.json");

  await mkdir(trophiesDir, { recursive: true });

  const prevProfile = await readJsonOptional(profilePath, null);
  const rawOverrides = await readJsonOptional(OVERRIDES_PATH, { hidden: [], playing: [] });
  const overrides = normalizeOverrides(rawOverrides);

  const manifest = await readJsonOptional(manifestPath, { generatedAt: null, games: {} });
  if (!manifest.games) manifest.games = {};

  // Remove arquivos de jogos marcados em overrides.hidden (RN-03).
  for (const id of Object.keys(manifest.games)) {
    const entry = manifest.games[id];
    if (
      overrides.hiddenIds.has(id) ||
      (entry?.name && overrides.hiddenNames.has(norm(entry.name)))
    ) {
      delete manifest.games[id];
      await rm(join(trophiesDir, `${id}.json`), { force: true });
    }
  }
  for (const hiddenId of overrides.hiddenIds) {
    await rm(join(trophiesDir, `${hiddenId}.json`), { force: true });
  }

  const auth = await getAuth();
  const accountId = await resolveAccountId(auth, PSN_ONLINE_ID);
  const psnProfile = await pullProfileSummary(auth, accountId, PSN_ONLINE_ID);
  const games = await pullTrophyTitles(auth, accountId);
  await enrichPlayed(auth, games, accountId);
  await enrichPurchased(auth, games, accountId);
  resolveNameClashes(games);

  const titles = [...games.values()];

  // Remove também arquivos de jogos ocultos diretamente na PSN (hiddenFlag = true).
  for (const g of titles) {
    const npComm = parseNpCommId(g.npComm);
    if (npComm && isGameHidden(g, overrides)) {
      delete manifest.games[npComm];
      await rm(join(trophiesDir, `${npComm}.json`), { force: true });
    }
  }

  const existingFiles = await listTrophyFiles(trophiesDir);
  const toSync = selectGamesToSync({
    titles,
    overrides,
    manifestGames: manifest.games,
    existingFiles,
    batchSize: TROPHY_SYNC_BATCH,
  });

  const initialRequests = 2 + Math.ceil(titles.length / 100) * 2;
  console.log(
    `PSN direct sync: ${titles.length} titles found, ${toSync.length} queued for trophy details ` +
      `(batch=${TROPHY_SYNC_BATCH}, maxRequests=${TROPHY_SYNC_MAX_REQUESTS}).`
  );

  const { syncedCount, requestsUsed, stoppedReason } = await syncTrophyBatch({
    games: toSync,
    maxRequests: TROPHY_SYNC_MAX_REQUESTS,
    initialRequests,
    requestDelayMs: TROPHY_SYNC_REQUEST_DELAY_MS,
    gameDelayMs: TROPHY_SYNC_DELAY_MS,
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

  const availableTrophyFiles = await listTrophyFiles(trophiesDir);
  const gamesExport = buildGamesExport(titles, {
    generatedAt: now,
    overrides,
    availableTrophyFiles,
  });
  await writeFile(gamesPath, JSON.stringify(gamesExport, null, 2) + "\n", "utf8");

  const profileExport = buildProfileExport(psnProfile, gamesExport, now, prevProfile);
  await writeFile(profilePath, JSON.stringify(profileExport, null, 2) + "\n", "utf8");

  const gamesById = new Map(
    gamesExport.games
      .filter((g) => g.npCommunicationId)
      .map((g) => [g.npCommunicationId, g])
  );
  const trophyDetailsList = [];
  for (const npComm of availableTrophyFiles) {
    if (!gamesById.has(npComm)) continue;
    const detail = await readJsonOptional(join(trophiesDir, `${npComm}.json`), null);
    if (detail) trophyDetailsList.push(detail);
  }
  const highlightsExport = buildHighlightsExport(trophyDetailsList, gamesById, {
    generatedAt: now,
    totalGamesCount: gamesExport.totals.games,
  });
  await writeFile(highlightsPath, JSON.stringify(highlightsExport, null, 2) + "\n", "utf8");

  console.log(
    `Exported public JSONs: ${gamesExport.totals.games} games, ` +
      `${gamesExport.totals.platinums} platinums, level ${profileExport.trophyLevel ?? "?"}, ` +
      `${syncedCount} trophy file(s) updated, ${highlightsExport.totalEarnedIndexed} trophies indexed.`
  );
}

main().catch((e) => {
  console.error(`\nSync failed: ${e.message}\n`);
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
