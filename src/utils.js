// ---- Helpers ----------------------------------------------------------------

const ROMAN_NUMERALS = [
  "i", "ii", "iii", "iv", "v", "vi",
  "vii", "viii", "ix", "x", "xi", "xii",
];

export const romanToAscii = (s) =>
  s.replace(/[\u2160-\u216B\u2170-\u217B]/g, (ch) => {
    const cp = ch.codePointAt(0);
    const base = cp >= 0x2170 ? 0x2170 : 0x2160;
    return ROMAN_NUMERALS[cp - base];
  });

const ROMAN_TO_NUM = Object.fromEntries(
  ROMAN_NUMERALS.map((r, i) => [r, i + 1])
);

const PLATFORM_NOISE = /\b(?:playstation|ps)\s*[345]\b/g;
const YEAR_RANGE = /\byears?(?:\s+\d+)+/g;

export const seriesTokens = (normalisedName) =>
  normalisedName
    .replace(PLATFORM_NOISE, " ")
    .replace(YEAR_RANGE, " ")
    .split(/\s+/)
    .filter(Boolean);

export const numbersIn = (tokens) => {
  const found = [];
  for (const t of tokens) {
    if (ROMAN_TO_NUM[t]) {
      found.push(ROMAN_TO_NUM[t]);
      continue;
    }
    for (const m of t.matchAll(/(?<!\d)\d{1,2}(?!\d)/g)) found.push(Number(m[0]));
  }
  return found.sort((a, b) => a - b).join(",");
};

export const sameSeriesEntry = (a, b) => numbersIn(seriesTokens(a)) === numbersIn(seriesTokens(b));

export const norm = (s) =>
  romanToAscii((s || "").toString())
    .replace(/[™®©:]/g, " ")
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+(trophies|trophy set)$/, "");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const totalTrophies = (t) =>
  t ? (t.bronze || 0) + (t.silver || 0) + (t.gold || 0) + (t.platinum || 0) : 0;

export function durationToHours(iso) {
  if (!iso) return "";
  const m = /P(?:([\d.]+)D)?T?(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?/.exec(iso);
  if (!m) return "";
  const [, d, h, min, sec] = m.map((x) => (x ? parseFloat(x) : 0));
  const hours = (d || 0) * 24 + (h || 0) + (min || 0) / 60 + (sec || 0) / 3600;
  return hours ? Math.round(hours * 10) / 10 : "";
}

export const dateOnly = (iso) => (iso ? String(iso).slice(0, 10) : "");

export function platformFromCategory(cat) {
  if (!cat) return "";
  if (cat.includes("ps5")) return "PS5";
  if (cat.includes("ps4")) return "PS4";
  if (cat.includes("ps3")) return "PS3";
  if (cat.includes("vita")) return "PS Vita";
  return "";
}

export function pickCover(title) {
  const imgs = title && title.concept && title.concept.media && title.concept.media.images;
  if (!Array.isArray(imgs) || imgs.length === 0) return "";
  const prefer = ["MASTER", "KEYART", "KEY_ART", "COVER", "PORTRAIT"];
  for (const p of prefer) {
    const hit = imgs.find((im) => im && im.url && (im.type || "").toUpperCase().includes(p));
    if (hit) return hit.url;
  }
  const bad = /BACKGROUND|SCREENSHOT|PROMO|LOGO|BANNER/i;
  const nice = imgs.find((im) => im && im.url && !bad.test(im.type || ""));
  return ((nice || imgs[0]) || {}).url || "";
}
