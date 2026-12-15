// ---- Config ----------------------------------------------------------------
// Everything here is overridable by environment variable.
const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

// Target PlayStation Online ID (PSN username) to query, e.g. "WerneyPark".
// Allows authenticating with a secondary/bot NPSSO token while fetching data
// for your main account. Leave blank or "me" to query the NPSSO owner itself.
export const PSN_ONLINE_ID = (process.env.PSN_ONLINE_ID || "").trim();

export const TITLE_BRIDGE_ENABLED = process.env.TITLE_BRIDGE_ENABLED !== "0";
export const BRIDGE_BATCH = num("BRIDGE_BATCH", 5) || 5;
export const BRIDGE_DELAY_MS = num("BRIDGE_DELAY_MS", 300);
export const TROPHY_API = "https://m.np.playstation.com/api/trophy/v1";

export const PUBLIC_DIR = process.env.PUBLIC_DIR || "public";
export const OVERRIDES_PATH = process.env.OVERRIDES_PATH || "config/overrides.json";

export const TROPHY_SYNC_BATCH = num("TROPHY_SYNC_BATCH", 40);
export const TROPHY_SYNC_MAX_REQUESTS = num("TROPHY_SYNC_MAX_REQUESTS", 220);
export const TROPHY_SYNC_DELAY_MS = num("TROPHY_SYNC_DELAY_MS", 350);
export const TROPHY_SYNC_REQUEST_DELAY_MS = num("TROPHY_SYNC_REQUEST_DELAY_MS", 450);

export function preflight() {
  if (!process.env.NPSSO) {
    throw new Error(
      "Missing required environment variable: NPSSO. " +
        "Running locally? Copy .env.example to .env and run `node --env-file=.env sync.js`. " +
        "Running in GitHub Actions? Add NPSSO under Settings > Secrets and variables > Actions."
    );
  }
}
