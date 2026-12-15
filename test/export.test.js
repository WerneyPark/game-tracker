import test from "node:test";
import assert from "node:assert/strict";
import { buildExport, parseNpCommId, slugifyGameId } from "../export-games-json.js";
import { isRateLimitError } from "../src/psn.js";
import {
  buildProfilePayload,
  buildSheetTotals,
  collectHiddenSet,
  selectGamesToSync,
  syncTrophyBatch,
} from "../export-psn-details.js";

const SAMPLE_HEADER = [
  "Cover",
  "Game",
  "Platform",
  "Source",
  "%",
  "B",
  "S",
  "G",
  "P",
  "Trophies",
  "Played",
  "Plays",
  "First played",
  "Last played",
  "Status",
  "Priority",
  "Rating",
  "Price paid",
  "Notes",
  "PSN ID",
  "Hide",
];

test("buildExport respects Hide, strips private fields, converts serial dates, and enriches totals", () => {
  const body = [
    [
      '=IMAGE("https://example.com/cover1.png", 1)',
      '=HYPERLINK("https://store.playstation.com/x", "Echoes of Aincrad")',
      "PS5",
      "Digital",
      "100",
      "40",
      "9",
      "2",
      "1",
      "52 / 52",
      "97.8",
      "14",
      "46190",
      "46370",
      "Platinum",
      "High",
      "5",
      "299.90",
      "Segredo pessoal",
      "NPWR11111_00",
      "FALSE",
    ],
    [
      '=IMAGE("https://example.com/cover2.png", 1)',
      '=HYPERLINK("https://store.playstation.com/y"; "Journey")',
      "PS4",
      "PS Plus",
      "100",
      "11",
      "2",
      "1",
      "0",
      "14 / 14",
      "4.5",
      "2",
      "2026-01-10",
      "2026-01-12",
      "100%",
      "Low",
      "4.5",
      "0",
      "Private note",
      "NPWR22222_00",
      "FALSE",
    ],
    [
      "",
      "Jogo Oculto",
      "PS5",
      "Digital",
      "50",
      "5",
      "1",
      "0",
      "0",
      "6 / 20",
      "10",
      "3",
      "46300",
      "46310",
      "Playing",
      "High",
      "3",
      "150",
      "Não mostrar",
      "NPWR99999_00",
      "TRUE",
    ],
  ];

  const manifest = {
    games: {
      NPWR11111_00: {
        definedTrophies: { bronze: 40, silver: 9, gold: 2, platinum: 1 },
      },
    },
  };
  const availableTrophyFiles = new Set(["NPWR11111_00"]);

  const exported = buildExport(SAMPLE_HEADER, body, "2026-12-14T23:00:00.000Z", {
    manifest,
    availableTrophyFiles,
  });

  assert.equal(exported.totals.games, 2);
  assert.equal(exported.totals.platinums, 1);
  assert.equal(exported.totals.psn100, 1);
  assert.equal(exported.totals.trophies, 66);
  assert.equal(exported.totals.hoursPlayed, 102.3);
  assert.equal(exported.totals.points, 300 + 3 * 90 + 11 * 30 + 51 * 15);

  const names = exported.games.map((g) => g.name);
  assert.deepEqual(names, ["Echoes of Aincrad", "Journey"]);

  const first = exported.games[0];
  assert.equal(first.id, "NPWR11111_00");
  assert.equal(first.npCommunicationId, "NPWR11111_00");
  assert.equal(first.firstPlayed, "2026-06-17");
  assert.equal(first.lastPlayed, "2026-12-14");
  assert.equal(first.plays, 14);
  assert.equal(first.hasTrophyDetails, true);
  assert.equal(first.isPsn100, false);

  const second = exported.games[1];
  assert.equal(second.isPsn100, true);
  assert.equal(second.hasTrophyDetails, false);

  // Garante que nenhum campo privado vaza no JSON.
  const serialized = JSON.stringify(exported);
  assert.equal(serialized.includes("Segredo pessoal"), false);
  assert.equal(serialized.includes("299.90"), false);
  assert.equal(serialized.includes("Jogo Oculto"), false);
  assert.equal(serialized.includes("NPWR99999_00"), false);
});

test("parseNpCommId and slugifyGameId handle edge cases", () => {
  assert.equal(parseNpCommId("npwr12345_00"), "NPWR12345_00");
  assert.equal(parseNpCommId("not-an-id"), null);
  assert.equal(slugifyGameId("Ódio & Ação!", "PS5"), "odio-acao-ps5");
});

test("collectHiddenSet and selectGamesToSync filter hidden games and prioritize recent updates", () => {
  const body = [
    ["", "Visible New", "PS5", "", "20", "1", "0", "0", "0", "", "2", "", "", "", "", "", "", "", "", "NPWR00001_00", "FALSE"],
    ["", "Hidden By Flag", "PS5", "", "90", "10", "0", "0", "0", "", "8", "", "", "", "", "", "", "", "", "NPWR00002_00", "TRUE"],
  ];

  const { hiddenIds, hiddenNames } = collectHiddenSet(SAMPLE_HEADER, body);
  assert.equal(hiddenIds.has("NPWR00002_00"), true);
  assert.equal(hiddenNames.has("hidden by flag"), true);

  const totals = buildSheetTotals(SAMPLE_HEADER, body);
  assert.equal(totals.games, 1);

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
        name: "Hidden By Flag",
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
    hiddenIds,
    hiddenNames,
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

test("buildProfilePayload computes official PSN points and totals", () => {
  const payload = buildProfilePayload(
    {
      onlineId: "WerneyPark",
      avatarUrl: "https://example.com/avatar.png",
      trophyLevel: 412,
      progress: 35,
      tier: 6,
      isPlus: true,
      earnedTrophies: { platinum: 112, gold: 400, silver: 1200, bronze: 5372 },
    },
    { games: 553, hoursPlayed: 11095, psn100: 12 },
    "2026-12-14T23:00:00.000Z"
  );

  assert.equal(payload.onlineId, "WerneyPark");
  assert.equal(payload.trophyLevel, 412);
  assert.equal(payload.trophies.total, 7084);
  assert.equal(payload.points, 112 * 300 + 400 * 90 + 1200 * 30 + 5372 * 15);
  assert.equal(payload.totals.games, 553);
  assert.equal(payload.totals.psn100, 12);
});

test("isRateLimitError detects 429 and ignores 404", () => {
  assert.equal(isRateLimitError({ status: 429 }), true);
  assert.equal(isRateLimitError({ response: { status: 429 } }), true);
  assert.equal(isRateLimitError(new Error("HTTP 429 Too Many Requests")), true);
  assert.equal(isRateLimitError({ status: 404, message: "Not Found" }), false);
});

test("syncTrophyBatch stops cleanly when request budget is reached", async () => {
  const games = [
    { npComm: "NPWR00001_00", name: "Game 1" },
    { npComm: "NPWR00002_00", name: "Game 2" },
    { npComm: "NPWR00003_00", name: "Game 3" },
  ];
  const saved = [];

  const result = await syncTrophyBatch({
    games,
    maxRequests: 6,
    initialRequests: 2,
    requestDelayMs: 0,
    gameDelayMs: 0,
    sleepFn: async () => {},
    fetchGameTrophies: async (game, { onRequest }) => {
      onRequest();
      onRequest();
      onRequest();
      return { titleName: game.name };
    },
    writeGameFile: async (game) => {
      saved.push(game.npComm);
    },
  });

  assert.equal(result.stoppedReason, "budget");
  assert.equal(result.syncedCount, 2);
  assert.equal(result.requestsUsed, 8);
  assert.deepEqual(saved, ["NPWR00001_00", "NPWR00002_00"]);
});

test("syncTrophyBatch stops immediately on 429 and preserves previously saved games", async () => {
  const games = [
    { npComm: "NPWR00001_00", name: "Game 1" },
    { npComm: "NPWR00002_00", name: "Game 2" },
    { npComm: "NPWR00003_00", name: "Game 3" },
  ];
  const saved = [];
  const called = [];

  const result = await syncTrophyBatch({
    games,
    maxRequests: 220,
    initialRequests: 0,
    requestDelayMs: 0,
    gameDelayMs: 0,
    sleepFn: async () => {},
    fetchGameTrophies: async (game, { onRequest }) => {
      called.push(game.npComm);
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
  assert.deepEqual(called, ["NPWR00001_00", "NPWR00002_00"]);
  assert.deepEqual(saved, ["NPWR00001_00"]);
});
