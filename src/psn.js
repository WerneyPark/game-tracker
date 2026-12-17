import {
  call,
  exchangeNpssoForAccessCode,
  exchangeAccessCodeForAuthTokens,
  getUserTitles,
  getUserPlayedGames,
  getPurchasedGames,
  makeUniversalSearch,
  getProfileFromUserName,
  getProfileFromAccountId,
  getUserTrophyProfileSummary,
  getTitleTrophyGroups,
  getTitleTrophies,
  getUserTrophiesEarnedForTitle,
} from "psn-api";
import {
  TITLE_BRIDGE_ENABLED,
  BRIDGE_BATCH,
  BRIDGE_DELAY_MS,
  TROPHY_API,
} from "./config.js";
import {
  norm,
  sameSeriesEntry,
  sleep,
  durationToHours,
  dateOnly,
  platformFromCategory,
  pickCover,
} from "./utils.js";

// ---- PSN pulls --------------------------------------------------------------
export async function getAuth() {
  const npsso = process.env.NPSSO;
  try {
    const accessCode = await exchangeNpssoForAccessCode(npsso);
    return await exchangeAccessCodeForAuthTokens(accessCode);
  } catch {
    // Overwhelmingly the cause: NPSSO tokens expire roughly every two months.
    throw new Error(
      "PSN sign-in failed — your NPSSO token has expired or is invalid. Log in " +
        "at playstation.com, open https://ca.account.sony.com/api/v1/ssocookie, " +
        "and update the NPSSO secret with the fresh value."
    );
  }
}

// Resolve a PSN Online ID (username, e.g. "WerneyPark") to its numeric
// accountId so a secondary/bot NPSSO token can query a target account instead
// of "me". Returns "me" when onlineId is omitted or explicitly set to "me".
export async function resolveAccountId(auth, onlineId) {
  const target = (onlineId || "").trim();
  if (!target || target.toLowerCase() === "me") {
    console.log('PSN target: using authenticated account ("me").');
    return "me";
  }
  if (/^\d+$/.test(target)) {
    console.log(`PSN target: using numeric accountId ${target}.`);
    return target;
  }

  try {
    const searchRes = await makeUniversalSearch(
      { accessToken: auth.accessToken },
      target,
      "SocialAllAccounts"
    );
    const results = searchRes?.domainResponses?.[0]?.results || [];
    const exact = results.find(
      (r) =>
        r?.socialMetadata?.onlineId &&
        r.socialMetadata.onlineId.toLowerCase() === target.toLowerCase()
    );
    const picked = exact?.socialMetadata || results[0]?.socialMetadata;
    if (picked?.accountId) {
      console.log(
        `PSN target: resolved Online ID "${picked.onlineId || target}" -> accountId ${picked.accountId}.`
      );
      return String(picked.accountId);
    }
  } catch (e) {
    console.warn(
      `Universal search failed for "${target}", trying profile lookup:`,
      e.message
    );
  }

  try {
    const profileRes = await getProfileFromUserName(
      { accessToken: auth.accessToken },
      target
    );
    const accountId = profileRes?.profile?.accountId;
    if (accountId) {
      console.log(
        `PSN target: resolved Online ID "${profileRes.profile.onlineId || target}" -> accountId ${accountId}.`
      );
      return String(accountId);
    }
  } catch {
    // Handled by the error thrown below.
  }

  throw new Error(
    `Could not find PSN accountId for Online ID "${target}". ` +
      `Check the PSN_ONLINE_ID spelling and ensure the account is searchable.`
  );
}

export function addTrophyTitleToMap(games, t) {
  if (!t) return null;
  const npComm = String(t.npCommunicationId || "").trim().toUpperCase();
  const baseKey = norm(t.trophyTitleName);
  const key = npComm || baseKey;
  if (!key) return null;

  games.set(key, {
    name: t.trophyTitleName || npComm,
    trophyName: t.trophyTitleName || npComm,
    platform: t.trophyTitlePlatform || "",
    progress: typeof t.progress === "number" ? t.progress : "",
    playtime: "",
    lastPlayed: "",
    iconUrl: t.trophyTitleIconUrl || "",
    coverUrl: "",
    // PSN reports platinum as 0 or 1 — a title has at most one.
    trophies: t.earnedTrophies || null,
    definedTrophies: t.definedTrophies || null,
    npComm,
    npServiceName: t.npServiceName || "",
    lastUpdatedDateTime: t.lastUpdatedDateTime || "",
    // Games hidden on the PSN profile itself.
    hidden: t.hiddenFlag === true,
  });
  return key;
}

export async function pullTrophyTitles(auth, accountId = "me") {
  const games = new Map();
  const limit = 100;
  let offset = 0;
  let totalItemCount = null;
  let hiddenCount = 0;

  for (let page = 0; page < 100; page++) {
    const res = await getUserTitles(
      { accessToken: auth.accessToken },
      accountId,
      { limit, offset }
    );
    if (typeof res?.totalItemCount === "number") {
      totalItemCount = res.totalItemCount;
    }
    const titles = res?.trophyTitles || [];
    for (const t of titles) {
      if (t?.hiddenFlag === true) hiddenCount += 1;
      addTrophyTitleToMap(games, t);
    }

    if (typeof res?.nextOffset === "number" && res.nextOffset > offset) {
      offset = res.nextOffset;
    } else if (
      res?.nextOffset === undefined &&
      titles.length > 0 &&
      ((totalItemCount !== null && offset + titles.length < totalItemCount) ||
        (totalItemCount === null && titles.length === limit))
    ) {
      offset += titles.length;
    } else {
      break;
    }
  }

  console.log(
    `PSN trophy titles: ${games.size} trophy list(s)` +
      (totalItemCount !== null ? ` (API totalItemCount=${totalItemCount})` : "") +
      (hiddenCount > 0 ? `, ${hiddenCount} hidden on PSN` : "")
  );
  return games;
}

// Ask the trophy service which trophy set each store title belongs to.
// Returns a Map of npTitleId -> npCommunicationId. Any failure returns what it
// has so far: a missing bridge just means falling back to name matching.
export async function bridgeTitleIds(auth, titleIds, accountId = "me") {
  const found = new Map();
  if (!TITLE_BRIDGE_ENABLED || titleIds.length === 0) return found;

  let shapeLogged = false;
  for (let i = 0; i < titleIds.length; i += BRIDGE_BATCH) {
    const slice = titleIds.slice(i, i + BRIDGE_BATCH);
    try {
      const res = await call(
        {
          url: `${TROPHY_API}/users/${accountId}/titles/trophyTitles?npTitleIds=${slice.join(",")}`,
        },
        { accessToken: auth.accessToken }
      );

      // Undocumented endpoint: accept either shape it might return, and print
      // the raw keys once so an unexpected response is diagnosable from the log
      // rather than silently yielding nothing.
      const rows = res.titles || res.trophyTitles || [];
      if (!shapeLogged) {
        shapeLogged = true;
        if (!Array.isArray(rows) || rows.length === 0) {
          console.warn(
            "Title bridge: unrecognised response shape, keys =",
            Object.keys(res || {}).join(",") || "(none)"
          );
        }
      }

      for (const row of rows) {
        const npTitleId = row.npTitleId || row.npTitleIds;
        const sets = row.trophyTitles || (row.npCommunicationId ? [row] : []);
        // A store title can map to several trophy sets. Keep them all so the
        // merge step can reject one and try the next.
        const ids = sets.map((s) => s && s.npCommunicationId).filter(Boolean);
        if (npTitleId && ids.length) found.set(npTitleId, ids);
      }
    } catch (e) {
      console.warn(`Title bridge stopped after ${found.size} matches:`, e.message);
      return found;
    }
    await sleep(BRIDGE_DELAY_MS);
  }
  return found;
}

function buildTrophyLookups(games) {
  const byNpComm = new Map();
  const byNormName = new Map();
  const addNameKey = (name, key) => {
    const n = norm(name);
    if (!n) return;
    if (!byNormName.has(n)) byNormName.set(n, []);
    const list = byNormName.get(n);
    if (!list.includes(key)) list.push(key);
  };

  for (const [key, g] of games) {
    if (g.npComm) byNpComm.set(String(g.npComm).trim().toUpperCase(), key);
    addNameKey(g.name, key);
    if (g.trophyName && g.trophyName !== g.name) addNameKey(g.trophyName, key);
  }
  return { byNpComm, byNormName };
}

function findDirectMatch(t, games, byNormName) {
  const n = norm(t?.name);
  if (!n) return null;
  const candidates = byNormName.get(n) || [];
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const playedPlat = platformFromCategory(t.category).toUpperCase();
    if (playedPlat) {
      const platMatches = candidates.filter((key) => {
        const g = games.get(key);
        const plats = String(g?.platform || "")
          .toUpperCase()
          .split(",")
          .map((p) => p.trim());
        return plats.includes(playedPlat);
      });
      if (platMatches.length === 1) return platMatches[0];
    }
  }
  return null;
}

export function applyPlayedToGames(games, played, bridged = new Map()) {
  const { byNpComm, byNormName } = buildTrophyLookups(games);
  const merges = [];
  const rejected = [];
  const contributions = new Map();
  let skippedNoTrophyList = 0;

  for (const t of played) {
    let key = findDirectMatch(t, games, byNormName);
    if (!key && t?.titleId) {
      // The same game under the store's name rather than the trophy set's.
      for (const npComm of bridged.get(t.titleId) || []) {
        const existingKey = byNpComm.get(String(npComm).trim().toUpperCase());
        if (!existingKey) continue;
        const target = games.get(existingKey);
        const targetName = (target && target.name) || existingKey;
        if (!sameSeriesEntry(norm(t.name), norm(targetName))) {
          rejected.push([t.name, targetName]);
          continue;
        }
        merges.push([t.name, targetName]);
        if (target) (target.aliases ||= []).push(t.name);
        key = existingKey;
        break;
      }
    }

    // Ignore apps and items without a linked trophy list (e.g. YouTube, Prime Video).
    if (!key || !games.has(key)) {
      skippedNoTrophyList += 1;
      continue;
    }

    const entry = games.get(key);
    // When one game arrives under two names, show the plainer one. The trophy
    // set is often named for a mode or an edition ("Fortnite: Save the World",
    // "Control Ultimate Edition") where the store simply calls it "Fortnite".
    if (t.name && entry.name && t.name.length < entry.name.length) {
      entry.name = t.name;
    }
    // A game can arrive as several PSN entries — a PS4 and a PS5 edition, say —
    // that all land on one row. Accumulate hours and launches across entries.
    const hrs = durationToHours(t.playDuration);
    if (hrs !== "") {
      const running = typeof entry.playtime === "number" ? entry.playtime : 0;
      entry.playtime = Math.round((running + hrs) * 10) / 10;
    }
    const lastSeen = dateOnly(t.lastPlayedDateTime);
    if (lastSeen && (!entry.lastPlayed || lastSeen > entry.lastPlayed)) {
      entry.lastPlayed = lastSeen;
    }
    const firstSeen = dateOnly(t.firstPlayedDateTime);
    if (firstSeen && (!entry.firstPlayed || firstSeen < entry.firstPlayed)) {
      entry.firstPlayed = firstSeen;
    }
    // Owning a game outright beats having it through the subscription.
    if (t.service && entry.service !== "none_purchased") entry.service = t.service;
    if (typeof t.playCount === "number") {
      entry.playCount = (entry.playCount || 0) + t.playCount;
    }
    if (t.concept && t.concept.id) entry.conceptId = t.concept.id;
    if (!entry.platform) entry.platform = platformFromCategory(t.category);
    const cov = pickCover(t);
    if (cov) entry.coverUrl = cov; // high-res PSN key art
    games.set(key, entry);
    contributions.set(key, (contributions.get(key) || 0) + 1);
  }

  return { merges, rejected, contributions, skippedNoTrophyList };
}

export async function enrichPlayed(auth, games, accountId = "me") {
  let played = [];
  try {
    const limit = 100;
    let offset = 0;
    for (let page = 0; page < 100; page++) {
      const res = await getUserPlayedGames(
        { accessToken: auth.accessToken },
        accountId,
        { limit, offset }
      );
      const titles = res?.titles || [];
      played.push(...titles);

      if (typeof res?.nextOffset === "number" && res.nextOffset > offset) {
        offset = res.nextOffset;
      } else if (
        res?.nextOffset === undefined &&
        titles.length > 0 &&
        ((typeof res?.totalItemCount === "number" &&
          offset + titles.length < res.totalItemCount) ||
          (typeof res?.totalItemCount !== "number" && titles.length === limit))
      ) {
        offset += titles.length;
      } else {
        break;
      }
    }
  } catch (e) {
    console.warn("Playtime pull skipped:", e.message);
    return;
  }

  // Where the name already matches a trophy title uniquely there's nothing to
  // resolve, so only the leftovers go through the bridge.
  const { byNormName } = buildTrophyLookups(games);
  const unmatched = played.filter(
    (t) => t.name && !findDirectMatch(t, games, byNormName) && t.titleId
  );
  const bridged = await bridgeTitleIds(
    auth,
    unmatched.map((t) => t.titleId),
    accountId
  );

  const { merges, rejected, contributions, skippedNoTrophyList } =
    applyPlayedToGames(games, played, bridged);

  if (TITLE_BRIDGE_ENABLED) {
    console.log(
      `Title bridge: resolved ${bridged.size} of ${unmatched.length} unmatched ` +
        `titles, merging ${merges.length} into an existing trophy set ` +
        `(${skippedNoTrophyList} non-trophy item(s) skipped).`
    );
    for (const [from, to] of merges) {
      console.log(`  merged "${from}"  ->  "${to}"`);
    }
    for (const [from, to] of rejected) {
      console.log(`  refused "${from}"  ->  "${to}" (different entry in the series)`);
    }
  }

  const combined = [...contributions].filter(([, n]) => n > 1);
  if (combined.length) {
    console.log(`${combined.length} game(s) built from several PlayStation entries:`);
    for (const [key, n] of combined) {
      const g = games.get(key);
      console.log(
        `  ${g.name}: ${n} entries -> ${g.playtime}h, ${g.playCount ?? 0} plays, ` +
          `first ${g.firstPlayed || "?"}, last ${g.lastPlayed || "?"}`
      );
    }
  }
}

// Preferring the plainer name can hand two different games the same one: the
// PS4 and PS5 trophy lists for Minecraft both became "Minecraft". Where that
// happens, each goes back to its own trophy-list name, which tells them apart.
export function resolveNameClashes(games) {
  const byName = new Map();
  for (const g of games.values()) {
    const k = norm(g.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(g);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    for (const g of group) if (g.trophyName) g.name = g.trophyName;
  }
}

export async function enrichPurchased(auth, games, accountId = "me") {
  // Sony's purchasedTitlesRetrieve endpoint only returns store purchases for
  // the token owner ("me") and does not accept an accountId. Skip when querying
  // another account via a bot NPSSO so the bot's library is never mixed in.
  if (accountId !== "me") {
    console.log(
      "Purchased-games pull skipped: only available when querying own account (\"me\")."
    );
    return;
  }

  try {
    const { byNormName } = buildTrophyLookups(games);
    const limit = 100;
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const res = await getPurchasedGames(
        { accessToken: auth.accessToken },
        { limit, offset }
      );
      const titles = res.titles || [];
      for (const t of titles) {
        const key = findDirectMatch(t, games, byNormName);
        if (!key) continue;
        const existing = games.get(key);
        if (!existing) continue;
        if (t.membership === "PS_PLUS") existing.plusClaim = true;
        else existing.owned = true;
        if (!existing.conceptId && t.concept && t.concept.id) {
          existing.conceptId = t.concept.id;
        }
        if (!existing.coverUrl) {
          const c = pickCover(t);
          if (c) existing.coverUrl = c;
        }
      }
      if (titles.length < limit) break;
      offset += limit;
    }
  } catch (e) {
    console.warn("Purchased-games pull skipped:", e.message);
  }
}

export function mapTrophyRareLabel(code) {
  switch (Number(code)) {
    case 0:
      return "Ultra Raro";
    case 1:
      return "Muito Raro";
    case 2:
      return "Raro";
    case 3:
      return "Comum";
    default:
      return "Indefinido";
  }
}

function normalizePsnAssetUrl(url) {
  if (typeof url !== "string") return null;
  const s = url.trim();
  if (!s) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      if (host.endsWith(".playstation.net") || host.endsWith(".playstation.com")) {
        parsed.protocol = "https:";
        return parsed.toString();
      }
    }
    return parsed.toString();
  } catch {
    return s;
  }
}

function pickAvatarUrl(avatars) {
  if (!Array.isArray(avatars) || avatars.length === 0) return null;
  const order = { xl: 4, l: 3, m: 2, s: 1 };
  const sorted = [...avatars].sort(
    (a, b) => (order[String(b?.size || "").toLowerCase()] || 0) - (order[String(a?.size || "").toLowerCase()] || 0)
  );
  return normalizePsnAssetUrl(sorted[0]?.url || sorted[0]?.avatarUrl || null);
}

export async function pullProfileSummary(auth, accountId = "me", onlineId = "") {
  const token = { accessToken: auth.accessToken };
  const summary = await getUserTrophyProfileSummary(token, accountId);

  let avatarUrl = null;
  let aboutMe = null;
  let isPlus = null;
  let resolvedOnlineId = (onlineId || "").trim() || null;

  try {
    const profileResp =
      resolvedOnlineId && resolvedOnlineId.toLowerCase() !== "me"
        ? await getProfileFromUserName(token, resolvedOnlineId)
        : accountId !== "me"
          ? await getProfileFromAccountId(token, accountId)
          : null;

    const prof = profileResp?.profile || profileResp;
    if (prof) {
      resolvedOnlineId = prof.onlineId || resolvedOnlineId;
      avatarUrl = pickAvatarUrl(prof.avatars || prof.avatarUrls);
      aboutMe = prof.aboutMe || null;
      if (typeof prof.plus === "number") isPlus = prof.plus > 0;
      else if (typeof prof.isPlus === "boolean") isPlus = prof.isPlus;
    }
  } catch (e) {
    console.warn("Profile metadata lookup skipped:", e.message);
  }

  return {
    onlineId: resolvedOnlineId,
    avatarUrl,
    aboutMe,
    isPlus,
    trophyLevel: summary?.trophyLevel ?? null,
    progress: summary?.progress ?? null,
    tier: summary?.tier ?? null,
    earnedTrophies: summary?.earnedTrophies || null,
  };
}

function serviceOrderForGame({ npServiceName, platform }) {
  if (npServiceName === "trophy2") return ["trophy2", "trophy"];
  if (npServiceName === "trophy") return ["trophy", "trophy2"];
  const plat = String(platform || "").toUpperCase();
  const ps5Only = plat.includes("PS5") && !plat.includes("PS4") && !plat.includes("PS3") && !plat.includes("VITA");
  return ps5Only ? ["trophy2", "trophy"] : ["trophy", "trophy2"];
}

function zeroCounts() {
  return { bronze: 0, silver: 0, gold: 0, platinum: 0 };
}

function countByType(trophies, onlyEarned = false) {
  const counts = zeroCounts();
  for (const t of trophies) {
    if (onlyEarned && !t.earned) continue;
    const key = String(t.type || "bronze").toLowerCase();
    if (key in counts) counts[key] += 1;
  }
  return counts;
}

export function isRateLimitError(err) {
  if (!err) return false;
  const status = err.status ?? err.statusCode ?? err.response?.status ?? err.code;
  if (Number(status) === 429) return true;
  const msg = String(err.message || "");
  return /\b429\b|too many requests|rate.?limit|quota/i.test(msg);
}

export async function pullGameTrophies(
  auth,
  accountId = "me",
  npCommunicationId,
  { npServiceName = "", platform = "", requestDelayMs = 0, onRequest = null } = {}
) {
  const token = { accessToken: auth.accessToken };
  const services = serviceOrderForGame({ npServiceName, platform });
  let lastError = null;

  const runReq = async (fn) => {
    onRequest?.();
    const res = await fn();
    if (requestDelayMs > 0) await sleep(requestDelayMs);
    return res;
  };

  for (const service of services) {
    try {
      const groupsResp = await runReq(() =>
        getTitleTrophyGroups(token, npCommunicationId, {
          npServiceName: service,
        })
      );
      const rawGroups = groupsResp?.trophyGroups || [];
      const groupIds = rawGroups.length
        ? rawGroups.map((g) => g.trophyGroupId).filter(Boolean)
        : ["default"];

      const defsById = new Map();
      for (const gid of groupIds) {
        const defsResp = await runReq(() =>
          getTitleTrophies(token, npCommunicationId, gid, {
            npServiceName: service,
          })
        );
        for (const t of defsResp?.trophies || []) {
          defsById.set(t.trophyId, { ...t, trophyGroupId: gid });
        }
      }

      const earnedResp = await runReq(() =>
        getUserTrophiesEarnedForTitle(token, accountId, npCommunicationId, "all", {
          npServiceName: service,
        })
      );
      const earnedById = new Map(
        (earnedResp?.trophies || []).map((t) => [t.trophyId, t])
      );

      const groupMetaById = new Map(rawGroups.map((g) => [g.trophyGroupId, g]));
      const groups = groupIds.map((gid) => {
        const meta = groupMetaById.get(gid) || {};
        const groupDefs = [...defsById.values()].filter((t) => t.trophyGroupId === gid);
        const trophies = groupDefs.map((def) => {
          const user = earnedById.get(def.trophyId) || {};
          const rarityCode = user.trophyRare ?? def.trophyRare ?? null;
          const rarityPercentRaw = user.trophyEarnedRate ?? def.trophyEarnedRate ?? null;
          const rarityPercent =
            rarityPercentRaw !== null && rarityPercentRaw !== undefined
              ? Number(rarityPercentRaw)
              : null;

          const targetRaw = def.trophyProgressTargetValue ?? user.trophyProgressTargetValue ?? null;
          const currentRaw = user.progress ?? null;
          const rateRaw = user.progressRate ?? null;

          return {
            id: def.trophyId,
            type: String(def.trophyType || "bronze").toLowerCase(),
            name: def.trophyName || `Troféu #${def.trophyId}`,
            detail: def.trophyDetail || "",
            iconUrl: def.trophyIconUrl || null,
            hidden: Boolean(user.trophyHidden ?? def.trophyHidden),
            earned: Boolean(user.earned),
            earnedDateTime: user.earnedDateTime || null,
            rarity: {
              code: rarityCode !== null && rarityCode !== undefined ? Number(rarityCode) : null,
              label: mapTrophyRareLabel(rarityCode),
              percent: Number.isFinite(rarityPercent) ? rarityPercent : null,
            },
            progress: {
              current: currentRaw !== null && currentRaw !== undefined ? Number(currentRaw) : null,
              target: targetRaw !== null && targetRaw !== undefined ? Number(targetRaw) : null,
              rate: rateRaw !== null && rateRaw !== undefined ? Number(rateRaw) : null,
            },
          };
        });

        return {
          id: gid,
          name: meta.trophyGroupName || (gid === "default" ? "Jogo Base" : gid),
          detail: meta.trophyGroupDetail || "",
          iconUrl: meta.trophyGroupIconUrl || groupsResp?.trophyTitleIconUrl || null,
          definedTrophies: meta.definedTrophies || countByType(trophies, false),
          earnedTrophies: countByType(trophies, true),
          trophies,
        };
      });

      const allTrophies = groups.flatMap((g) => g.trophies);
      return {
        generatedAt: new Date().toISOString(),
        npCommunicationId,
        npServiceName: service,
        titleName: groupsResp?.trophyTitleName || "",
        platform: groupsResp?.trophyTitlePlatform || platform || "",
        iconUrl: groupsResp?.trophyTitleIconUrl || null,
        definedTrophies: groupsResp?.definedTrophies || countByType(allTrophies, false),
        earnedTrophies: countByType(allTrophies, true),
        groups,
      };
    } catch (err) {
      if (isRateLimitError(err)) throw err;
      lastError = err;
    }
  }

  throw lastError || new Error(`Could not fetch trophies for ${npCommunicationId}`);
}
