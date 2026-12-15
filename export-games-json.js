// Exporta um games.json público e curado a partir da planilha já sincronizada,
// para o hub pessoal (Meu Mundo Pessoal) ler sem expor segredos.
//
// Uso: node export-games-json.js
// Env: SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY (os mesmos secrets do sync),
//      SHEET_TAB (opcional, padrão "Games"),
//      GAMES_JSON_PATH (opcional, padrão "public/games.json").
//
// O que NÃO sai no JSON: Price paid, Notes, Priority, Source, accountId interno e
// qualquer jogo com a coluna Hide marcada.

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getSheetsClient, parseSpreadsheetId, readSheet } from "./src/sheets.js";
import { gameNameFromCell } from "./src/utils.js";

const num = (v) => {
  if (v === "" || v === undefined || v === null) return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

const coverFromCell = (v) => {
  if (typeof v !== "string") return null;
  const m = /^\s*=IMAGE\(\s*"([^"]+)"/i.exec(v);
  return m ? m[1] : null;
};

const isHidden = (v) => String(v ?? "").trim().toUpperCase() === "TRUE";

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

// A planilha guarda datas como número de série do Sheets (ex.: 46370).
// Converte para ISO (2026-12-14); texto já em ISO passa direto.
const dateOnly = (v) => {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const serial = Number(s);
  if (Number.isFinite(serial) && serial > 20000 && serial < 80000) {
    return new Date(Date.UTC(1899, 11, 30) + serial * 86400000)
      .toISOString()
      .slice(0, 10);
  }
  return s;
};

// Transforma header+body da planilha no objeto público. Função pura para
// poder testar sem Google nem PSN.
export function buildExport(
  header,
  body,
  generatedAt = new Date().toISOString(),
  options = {}
) {
  const { manifest = null, availableTrophyFiles = null } = options;
  const manifestGames = manifest?.games || {};

  const col = (name) => header.indexOf(name);
  const at = (row, name) => {
    const i = col(name);
    return i === -1 ? "" : row[i];
  };

  const games = [];
  const usedIds = new Set();

  for (const row of body) {
    const rawName = gameNameFromCell(at(row, "Game"));
    if (!rawName || typeof rawName !== "string" || !rawName.trim()) continue;
    if (isHidden(at(row, "Hide"))) continue;

    const name = rawName.trim();
    const platform = String(at(row, "Platform") || "").trim() || null;
    const npCommunicationId = parseNpCommId(at(row, "PSN ID"));

    let id = npCommunicationId || slugifyGameId(name, platform || "");
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);

    const trophies = {
      bronze: num(at(row, "B")) ?? 0,
      silver: num(at(row, "S")) ?? 0,
      gold: num(at(row, "G")) ?? 0,
      platinum: num(at(row, "P")) ?? 0,
    };
    const defined = /(\d+)\s*\/\s*(\d+)/.exec(String(at(row, "Trophies") || ""));
    const trophiesEarned = defined
      ? Number(defined[1])
      : trophies.bronze + trophies.silver + trophies.gold + trophies.platinum;
    const trophiesTotal = defined ? Number(defined[2]) : null;
    const progress = num(at(row, "%"));

    const manifestEntry = npCommunicationId ? manifestGames[npCommunicationId] : null;
    const definedTrophies = manifestEntry?.definedTrophies || null;
    const hasTrophyDetails = Boolean(
      npCommunicationId && availableTrophyFiles && availableTrophyFiles.has(npCommunicationId)
    );

    const hasPlatinum =
      trophies.platinum > 0 || (definedTrophies ? (definedTrophies.platinum || 0) > 0 : false);
    const isPsn100 = Boolean(
      !hasPlatinum &&
        progress !== null &&
        progress >= 100 &&
        ((trophiesTotal !== null && trophiesTotal > 0) || trophiesEarned > 0)
    );

    games.push({
      id,
      npCommunicationId,
      name,
      platform,
      cover: coverFromCell(at(row, "Cover")),
      status: String(at(row, "Status") || "").trim() || null,
      progress,
      trophies,
      definedTrophies,
      trophiesEarned,
      trophiesTotal,
      hoursPlayed: num(at(row, "Played")),
      plays: num(at(row, "Plays")),
      rating: num(at(row, "Rating")),
      firstPlayed: dateOnly(at(row, "First played")),
      lastPlayed: dateOnly(at(row, "Last played")),
      hasTrophyDetails,
      isPsn100,
    });
  }

  const byLastPlayed = [...games].sort((a, b) =>
    String(b.lastPlayed || "").localeCompare(String(a.lastPlayed || ""))
  );
  const sum = (fn) => games.reduce((acc, g) => acc + (fn(g) || 0), 0);

  const platinums = sum((g) => g.trophies.platinum);
  const gold = sum((g) => g.trophies.gold);
  const silver = sum((g) => g.trophies.silver);
  const bronze = sum((g) => g.trophies.bronze);
  const totalTrophies = bronze + silver + gold + platinums;
  const points = platinums * 300 + gold * 90 + silver * 30 + bronze * 15;
  const withProgress = games.filter((g) => typeof g.progress === "number");
  const averageProgress = withProgress.length
    ? Math.round((withProgress.reduce((acc, g) => acc + g.progress, 0) / withProgress.length) * 10) / 10
    : 0;

  return {
    generatedAt,
    totals: {
      games: games.length,
      platinums,
      gold,
      silver,
      bronze,
      trophies: totalTrophies,
      psn100: games.filter((g) => g.isPsn100).length,
      points,
      averageProgress,
      hoursPlayed: Math.round(sum((g) => g.hoursPlayed) * 10) / 10,
      backlog: games.filter((g) => g.status === "Backlog").length,
    },
    playing: byLastPlayed.filter((g) => g.status === "Playing" || g.status === "Ongoing"),
    recentPlatinums: byLastPlayed
      .filter((g) => g.trophies.platinum > 0 || g.status === "Platinum")
      .slice(0, 8),
    recentlyPlayed: byLastPlayed.filter((g) => g.lastPlayed).slice(0, 8),
    games: byLastPlayed,
  };
}

async function loadOptionalTrophyMetadata(outDir) {
  let manifest = null;
  const availableTrophyFiles = new Set();

  try {
    const raw = await readFile(join(outDir, "trophies-manifest.json"), "utf8");
    manifest = JSON.parse(raw);
  } catch {
    // Manifest é opcional na primeira execução.
  }

  try {
    const entries = await readdir(join(outDir, "trophies"));
    for (const file of entries) {
      if (file.endsWith(".json")) {
        availableTrophyFiles.add(file.slice(0, -5));
      }
    }
  } catch {
    // Pasta trophies/ é opcional na primeira execução.
  }

  return { manifest, availableTrophyFiles };
}

async function main() {
  for (const key of ["SHEET_ID", "GOOGLE_SERVICE_ACCOUNT_KEY"]) {
    if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
  }
  const sheets = getSheetsClient();
  const { header, body } = await readSheet(sheets, parseSpreadsheetId());
  const outPath = process.env.GAMES_JSON_PATH || "public/games.json";
  const outDir = dirname(outPath);
  const { manifest, availableTrophyFiles } = await loadOptionalTrophyMetadata(outDir);
  const data = buildExport(header, body, new Date().toISOString(), {
    manifest,
    availableTrophyFiles,
  });
  await mkdir(outDir, { recursive: true });
  await writeFile(outPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  console.log(
    `Wrote ${outPath}: ${data.totals.games} games, ${data.totals.platinums} platinums, ` +
      `${data.playing.length} playing.`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`\nExport failed: ${e.message}\n`);
    process.exit(1);
  });
}
