// src/coreData.js
//
// Lists, charts and token details for Swap on Core. memeko's data comes from
// this app's own API (mango-api, core-market.js); ArcherSwap's pools straight
// from GeckoTerminal, the source the rest of this app's market data uses.
// Display only: trades are priced on-chain in coreChain.js.

import { DEFAULT_CORE_TOKEN, mergeCoreTokens, poolTokens, sortCoreTokens } from "./coreChain.js";

const GECKO = "https://api.geckoterminal.com/api/v2";
const memory = new Map();

/** One shared request per key; the last good answer stays when a refresh fails. */
async function cached(key, seconds, load) {
  const hit = memory.get(key);
  if (hit && (hit.pending || hit.until > Date.now())) return hit.promise;
  const promise = load().then(
    (value) => { memory.set(key, { promise: Promise.resolve(value), until: Date.now() + seconds * 1000, value }); return value; },
    (error) => {
      if (hit?.value === undefined) { memory.delete(key); throw error; }
      memory.set(key, { ...hit, until: Date.now() + 15_000 });
      return hit.value;
    },
  );
  memory.set(key, { promise, pending: true, value: hit?.value });
  return promise;
}
async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

export const fetchBonding = () => cached("bonding", 30, async () => (await getJson("/api/core/bonding")).tokens);
const fetchLogos = () => cached("logos", 300, async () => (await getJson("/api/core/logos")).logos);

const INCLUDE = "include=base_token,quote_token,dex";
const pools = (path) => getJson(`${GECKO}/networks/core${path}${path.includes("?") ? "&" : "?"}${INCLUDE}`).then(poolTokens);
/** ArcherSwap's busiest tokens, both of its exchanges. */
export const fetchArcher = () => cached("archer", 60, async () => {
  const lists = await Promise.allSettled([pools("/dexes/archerswap-new/pools?page=1"), pools("/dexes/archerswap/pools?page=1")]);
  const good = lists.flatMap((l) => (l.status === "fulfilled" ? [l.value] : []));
  if (!good.length) throw new Error("no pools");
  return mergeCoreTokens(good, await fetchLogos().catch(() => ({})));
});
export const searchArcher = (q) => cached(`search:${q.toLowerCase()}`, 60, async () =>
  mergeCoreTokens([poolTokens(await getJson(`${GECKO}/search/pools?query=${encodeURIComponent(q)}&network=core&${INCLUDE}`))], await fetchLogos().catch(() => ({}))));

/** { token, about }: memeko's own page about a token first, then ArcherSwap's pools. Either can be null. */
export const fetchCoreToken = (address) => cached(`token:${address}`, 12, async () => {
  const own = await getJson(`/api/core/token?address=${address}`).catch(() => ({ token: null, about: null }));
  if (own.token && (own.token.bonding != null || own.token.priceUsd)) return own;
  const listed = (await pools(`/tokens/${address}/pools`).catch(() => [])).find((t) => t.address === address) ?? null;
  const token = listed ?? own.token;
  return { about: own.about, token: token && mergeCoreTokens([[token]], await fetchLogos().catch(() => ({})))[0] };
});
/** For the short rows: the default token, then the tokens closest to graduating. */
export async function fetchFeatured(count) {
  const [first, bonding] = await Promise.all([fetchCoreToken(DEFAULT_CORE_TOKEN).then((r) => r.token, () => null), fetchBonding().catch(() => [])]);
  return [first, ...sortCoreTokens(bonding, "progress").filter((t) => t.address !== DEFAULT_CORE_TOKEN)].filter(Boolean).slice(0, count);
}
export const fetchCoreTrades = (address) => cached(`trades:${address}`, 12, async () => (await getJson(`/api/core/trades?address=${address}`)).trades);

const GECKO_INTERVAL = { "5m": "minute?aggregate=5", "15m": "minute?aggregate=15", "1h": "hour?aggregate=1", "4h": "hour?aggregate=4" };
async function geckoCandles(address, interval) {
  const list = await cached(`pools:${address}`, 600, () => getJson(`${GECKO}/networks/core/tokens/${address}/pools?page=1`));
  const pool = list.data?.[0]?.attributes?.address;
  if (!pool) return [];
  const body = await getJson(`${GECKO}/networks/core/pools/${pool}/ohlcv/${GECKO_INTERVAL[interval]}&limit=300&currency=usd&token=${address}`);
  return (body.data?.attributes?.ohlcv_list ?? []).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })).sort((a, b) => a.t - b.t);
}
const memekoCandles = async (address, interval) => (await getJson(`/api/core/candles?address=${address}&interval=${interval}`)).candles;
/** On the curve only memeko knows the price; afterwards the pool's candles lead. */
export const fetchCoreCandles = (address, interval, bonding) => cached(`candles:${address}:${interval}:${bonding}`, 25, async () => {
  if (bonding) return memekoCandles(address, interval);
  const rows = await geckoCandles(address, interval).catch(() => []);
  return rows.length > 3 ? rows : (await memekoCandles(address, interval).catch(() => [])) || rows;
});
