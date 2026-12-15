import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGamesExport,
  buildHighlightsExport,
  buildProfileExport,
  isGameHidden,
  normalizeOverrides,
  parseNpCommId,
  selectGamesToSync,
  slugifyGameId,
  syncTrophyBatch,
} from "../src/exporter.js";
import { isRateLimitError } from "../src/psn.js";

test("isGameHidden respects PSN hiddenFlag and overrides.hidden by ID or name", () => {
  const overrides = normalizeOverrides({
    hidden: ["NPWR99999_00", "Secret Game"],
    playing: [],
  });

  assert.equal(isGameHidden({ name: "PSN Hidden", hidden: true }, overrides), true);
  assert.equal(
    isGameHidden({ name: "Visible Name", npComm: "NPWR99999_00", hidden: false }, overrides),
    true
  );
  assert.equal(
    isGameHidden({ name: "Secret Game™", npComm: "NPWR12345_00", hidden: false }, overrides),
    true
  );
  assert.equal(
    isGameHidden({ name: "Echoes of Aincrad", npComm: "NPWR43915_00", hidden: false }, overrides),
    false
  );
});

test("buildGamesExport filters hidden games, keeps cover fallback, computes totals and playing", () => {
  const overrides = normalizeOverrides({
    hidden: ["NPWR99999_00"],
    playing: ["NPWR11111_00"],
  });

  const games = [
    {
      name: "Echoes of Aincrad",
      platform: "PS5",
      npComm: "NPWR43915_00",
      coverUrl: "https://example.com/cover1.png",
      iconUrl: "https://example.com/icon1.png",
      progress: 100,
      trophies: { bronze: 40, silver: 9, gold: 2, platinum: 1 },
      definedTrophies: { bronze: 40, silver: 9, gold: 2, platinum: 1 },
      playtime: 97.8,
      playCount: 14,
      firstPlayed: "2026-06-17",
      lastPlayed: "2026-12-14",
      hidden: false,
    },
    {
      name: "Journey",
      platform: "PS4",
      npComm: "NPWR11111_00",
      coverUrl: "",
      iconUrl: "https://example.com/journey-icon.png",
      progress: 100,
      trophies: { bronze: 11, silver: 2, gold: 1, platinum: 0 },
      definedTrophies: { bronze: 11, silver: 2, gold: 1, platinum: 0 },
      playtime: 4.5,
      playCount: 2,
      firstPlayed: "2026-01-10",
      lastPlayed: "2026-01-12",
      hidden: false,
    },
    {
      name: "Oculto na PSN",
      platform: "PS5",
      npComm: "NPWR88888_00",
      progress: 50,
      trophies: { bronze: 5, silver: 0, gold: 0, platinum: 0 },
      hidden: true,
    },
    {
      name: "Oculto no Override",
      platform: "PS5",
      npComm: "NPWR99999_00",
      progress: 20,
      trophies: { bronze: 2, silver: 0, gold: 0, platinum: 0 },
      hidden: false,
    },
  ];

  const availableTrophyFiles = new Set(["NPWR43915_00"]);
  const exported = buildGamesExport(games, {
    generatedAt: "2026-12-15T00:00:00.000Z",
    overrides,
    availableTrophyFiles,
  });

  assert.equal(exported.totals.games, 2);
  assert.equal(exported.totals.platinums, 1);
  assert.equal(exported.totals.psn100, 1);
  assert.equal(exported.totals.trophies, 66);
  assert.equal(exported.totals.hoursPlayed, 102.3);
  assert.equal(exported.totals.points, 300 + 3 * 90 + 11 * 30 + 51 * 15);
  assert.equal(exported.playing.length, 1);
  assert.equal(exported.playing[0].id, "NPWR11111_00");
  assert.equal(exported.playing[0].cover, "https://example.com/journey-icon.png");

  const first = exported.games[0];
  assert.equal(first.id, "NPWR43915_00");
  assert.equal(first.hasTrophyDetails, true);
  assert.equal(first.plays, 14);
  assert.equal(first.status, null);

  const serialized = JSON.stringify(exported);
  assert.equal(serialized.includes("Oculto na PSN"), false);
  assert.equal(serialized.includes("Oculto no Override"), false);
});

test("parseNpCommId and slugifyGameId handle edge cases", () => {
  assert.equal(parseNpCommId("npwr12345_00"), "NPWR12345_00");
  assert.equal(parseNpCommId("not-an-id"), null);
  assert.equal(slugifyGameId("Ódio & Ação!", "PS5"), "odio-acao-ps5");
});

test("selectGamesToSync skips hidden and up-to-date games and sorts by most recent", () => {
  const overrides = normalizeOverrides({ hidden: ["NPWR00002_00"], playing: [] });

  const selected = selectGamesToSync({
    titles: [
      {
        npComm: "NPWR00001_00",
        name: "Visible New",
        progress: 20,
        trophies: { bronze: 1, silver: 0, gold: 0, platinum: 0 },
        lastUpdatedDateTime: "2026-12-10T10:00:00Z",
        hidden: false,
      },
      {
        npComm: "NPWR00002_00",
        name: "Hidden By Override",
        progress: 90,
        trophies: { bronze: 10, silver: 0, gold: 0, platinum: 0 },
        lastUpdatedDateTime: "2026-12-14T10:00:00Z",
        hidden: false,
      },
      {
        npComm: "NPWR00003_00",
        name: "Up To Date",
        progress: 100,
        trophies: { bronze: 10, silver: 2, gold: 1, platinum: 1 },
        lastUpdatedDateTime: "2026-12-01T10:00:00Z",
        hidden: false,
      },
      {
        npComm: "NPWR00004_00",
        name: "More Recent Unsynced",
        progress: 50,
        trophies: { bronze: 5, silver: 1, gold: 0, platinum: 0 },
        lastUpdatedDateTime: "2026-12-14T12:00:00Z",
        hidden: false,
      },
    ],
    overrides,
    manifestGames: {
      NPWR00003_00: {
        progress: 100,
        earnedSig: "10/2/1/1",
        lastUpdatedDateTime: "2026-12-01T10:00:00Z",
      },
    },
    existingFiles: new Set(["NPWR00003_00"]),
    batchSize: 10,
  });

  assert.deepEqual(
    selected.map((g) => g.npComm),
    ["NPWR00004_00", "NPWR00001_00"]
  );
});

test("buildProfileExport combines PSN profile with games totals", () => {
  const payload = buildProfileExport(
    {
      onlineId: "WerneyPark",
      avatarUrl: "https://example.com/avatar.png",
      trophyLevel: 516,
      progress: 60,
      tier: 6,
      isPlus: true,
      earnedTrophies: { platinum: 173, gold: 1279, silver: 2095, bronze: 5665 },
    },
    { totals: { games: 553, hoursPlayed: 11095, psn100: 21 } },
    "2026-12-15T00:00:00.000Z"
  );

  assert.equal(payload.onlineId, "WerneyPark");
  assert.equal(payload.trophyLevel, 516);
  assert.equal(payload.trophies.total, 9212);
  assert.equal(payload.totals.games, 553);
  assert.equal(payload.totals.psn100, 21);
});

test("isRateLimitError and syncTrophyBatch protect against 429 and request budget", async () => {
  assert.equal(isRateLimitError({ status: 429 }), true);
  assert.equal(isRateLimitError({ status: 404 }), false);

  const games = [
    { npComm: "NPWR00001_00", name: "Game 1" },
    { npComm: "NPWR00002_00", name: "Game 2" },
    { npComm: "NPWR00003_00", name: "Game 3" },
  ];
  const saved = [];

  const result = await syncTrophyBatch({
    games,
    maxRequests: 220,
    initialRequests: 0,
    requestDelayMs: 0,
    gameDelayMs: 0,
    sleepFn: async () => {},
    fetchGameTrophies: async (game, { onRequest }) => {
      onRequest();
      if (game.npComm === "NPWR00002_00") {
        const err = new Error("Too Many Requests");
        err.status = 429;
        throw err;
      }
      return { titleName: game.name };
    },
    writeGameFile: async (game) => {
      saved.push(game.npComm);
    },
  });

  assert.equal(result.stoppedReason, "rate_limit");
  assert.equal(result.syncedCount, 1);
  assert.deepEqual(saved, ["NPWR00001_00"]);
});

test("buildProfileExport computes lastDelta and preserves it when no new trophies earned", () => {
  const prev = {
    generatedAt: "2026-12-14T00:00:00.000Z",
    trophies: { platinum: 172, gold: 1278, silver: 2093, bronze: 5665, total: 9208 },
    lastDelta: null,
  };
  const current = buildProfileExport(
    {
      onlineId: "WerneyPark",
      trophyLevel: 516,
      earnedTrophies: { platinum: 173, gold: 1279, silver: 2095, bronze: 5665 },
    },
    { totals: { games: 553, hoursPlayed: 11095, psn100: 21 } },
    "2026-12-15T00:00:00.000Z",
    prev
  );
  assert.deepEqual(current.lastDelta, {
    trophies: 4,
    platinums: 1,
    since: "2026-12-14T00:00:00.000Z",
    at: "2026-12-15T00:00:00.000Z",
  });

  const unchanged = buildProfileExport(
    {
      onlineId: "WerneyPark",
      trophyLevel: 516,
      earnedTrophies: { platinum: 173, gold: 1279, silver: 2095, bronze: 5665 },
    },
    { totals: { games: 553, hoursPlayed: 11095, psn100: 21 } },
    "2026-12-16T00:00:00.000Z",
    current
  );
  assert.deepEqual(unchanged.lastDelta, current.lastDelta);
});

test("buildHighlightsExport extracts rarest, recent, and chronological milestones", () => {
  const gamesById = new Map([
    [
      "NPWR43915_00",
      { id: "NPWR43915_00", name: "Echoes of Aincrad", platform: "PS5", cover: "https://ex/c.png" },
    ],
  ]);
  const details = [
    {
      npCommunicationId: "NPWR43915_00",
      platform: "PS5",
      groups: [
        {
          id: "default",
          trophies: [
            {
              id: 1,
              type: "bronze",
              name: "First Step",
              detail: "Start",
              earned: true,
              earnedDateTime: "2026-07-10T01:01:00Z",
              rarity: { label: "Comum", percent: 90.0 },
            },
            {
              id: 0,
              type: "platinum",
              name: "Nameless Hero",
              detail: "All",
              earned: true,
              earnedDateTime: "2026-07-16T15:54:00Z",
              rarity: { label: "Ultra Raro", percent: 2.5 },
            },
          ],
        },
      ],
    },
  ];

  const h = buildHighlightsExport(details, gamesById, {
    generatedAt: "2026-12-15T00:00:00.000Z",
    totalGamesCount: 553,
  });

  assert.equal(h.syncedGamesCount, 1);
  assert.equal(h.totalEarnedIndexed, 2);
  assert.equal(h.rarestTrophies[0].name, "Nameless Hero");
  assert.equal(h.recentTrophies[0].name, "Nameless Hero");
  assert.deepEqual(
    h.milestones.map((m) => m.label),
    ["1º Troféu", "1ª Platina"]
  );
});
