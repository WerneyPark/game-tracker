// Exporta um games.json público e curado a partir da planilha já sincronizada,
// para o hub pessoal (Meu Mundo Pessoal) ler sem expor segredos.
//
// Uso: node export-games-json.js
// Env: SHEET_ID, GOOGLE_SERVICE_ACCOUNT_KEY (os mesmos secrets do sync),
//      SHEET_TAB (opcional, padrão "Games"),
//      GAMES_JSON_PATH (opcional, padrão "public/games.json").
//
// O que NÃO sai no JSON: Price paid, Notes, Priority, PSN ID, Source e
// qualquer jogo com a coluna Hide marcada.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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
export function buildExport(header, body, generatedAt = new Date().toISOString()) {
  const col = (name) => header.indexOf(name);
  const at = (row, name) => {
    const i = col(name);
    return i === -1 ? "" : row[i];
  };

  const games = [];
  for (const row of body) {
    const name = gameNameFromCell(at(row, "Game"));
    if (!name || typeof name !== "string" || !name.trim()) continue;
    if (isHidden(at(row, "Hide"))) continue;

    const trophies = {
      bronze: num(at(row, "B")) ?? 0,
      silver: num(at(row, "S")) ?? 0,
      gold: num(at(row, "G")) ?? 0,
      platinum: num(at(row, "P")) ?? 0,
    };
    const defined = /(\d+)\s*\/\s*(\d+)/.exec(String(at(row, "Trophies") || ""));

    games.push({
      name: name.trim(),
      platform: String(at(row, "Platform") || "").trim() || null,
      cover: coverFromCell(at(row, "Cover")),
      status: String(at(row, "Status") || "").trim() || null,
      progress: num(at(row, "%")),
      trophies,
      trophiesEarned: defined ? Number(defined[1]) : null,
      trophiesTotal: defined ? Number(defined[2]) : null,
      hoursPlayed: num(at(row, "Played")),
      rating: num(at(row, "Rating")),
      firstPlayed: dateOnly(at(row, "First played")),
      lastPlayed: dateOnly(at(row, "Last played")),
    });
  }

  const byLastPlayed = [...games].sort((a, b) =>
    String(b.lastPlayed || "").localeCompare(String(a.lastPlayed || ""))
  );
  const sum = (fn) => games.reduce((acc, g) => acc + (fn(g) || 0), 0);

  return {
    generatedAt,
    totals: {
      games: games.length,
      platinums: sum((g) => g.trophies.platinum),
      trophies: sum(
        (g) => g.trophies.bronze + g.trophies.silver + g.trophies.gold + g.trophies.platinum
      ),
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

async function main() {
  for (const key of ["SHEET_ID", "GOOGLE_SERVICE_ACCOUNT_KEY"]) {
    if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
  }
  const sheets = getSheetsClient();
  const { header, body } = await readSheet(sheets, parseSpreadsheetId());
  const data = buildExport(header, body);
  const outPath = process.env.GAMES_JSON_PATH || "public/games.json";
  await mkdir(dirname(outPath), { recursive: true });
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
