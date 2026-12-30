// src/coreChain.js
//
// Trading on Core (CoreDAO, chain 1116). Two places, chosen by the chain itself:
//   - memeko.fun's bonding curve, while a token is still on it (CORE pairs only);
//   - ArcherSwap, for every other token and for memeko tokens once they graduate.
//
// No aggregator covers Core, so every price is read from the contracts and
// every transaction is built here. Nothing a server says ends up in one.
//
// Logic only, no React and no wallet, so scripts/verify-core.mjs runs it all.

import { encodeFunctionData, getAddress, parseAbi, parseAbiItem, parseEventLogs } from "viem";
import { appFeeBps, DEV_FEE_WALLET, DEV_FEE_MAX_USD } from "./devFeeWallets.js";

export const CORE_CHAIN_ID = 1116;
export const CORE_EXPLORER = "https://scan.coredao.org";
export const WCORE = "0x40375C92d9FAf44d2f9db9Bd9ba41a3317a2404f";
const CORE_USDT = "0x900101d06A7426441Ae63e9AB3B9b0F63Be145F1";
export const MEMEKO_CURVE = "0x8692374F762a228F14C9d8Fe83cBFc25262Ac0B1".toLowerCase();
// ArcherSwap runs two exchanges with the same functions. Graduated memeko
// tokens are only on the newer one, older tokens mostly on the first.
export const ARCHERSWAP_NEW_ROUTER = "0xf4579cd34c84ed8f10c11fd4a6ed51f4ac016b25";
export const ARCHERSWAP_OLD_ROUTER = "0x74F56a7560eF0C72Cf6D677e3f5f51C2D579fF15";
export const ARCHERSWAP_ROUTERS = [ARCHERSWAP_NEW_ROUTER, ARCHERSWAP_OLD_ROUTER];
/** NEKO, memeko's own token: what the Core tab opens on. Mango features no single project. */
export const DEFAULT_CORE_TOKEN = "0x63f571ef782f5cb558455d52bd6931877b2702ef";
export const KIVO_TOKEN = "0x3fc9604685deedf0a5ece1c4cfa9b41e84322aef";
/** CORE kept back on a buy, for Core's network fee. */
export const CORE_GAS_RESERVE = 5n * 10n ** 16n;
/** Below this, sending the fee would cost out of proportion, so Mango takes none. */
export const MIN_CORE_FEE = 5n * 10n ** 16n;
export const CORE_DEFAULT_SLIPPAGE_BPS = 300;

export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
]);
export const curveAbi = parseAbi([
  "function curves(address token) view returns (uint256 virtualCore, uint256 virtualTokens, uint256 realCore, uint256 tokensSold, uint256 tokensBurned, uint256 target, uint256 maxBuy, uint16 buyTaxBps, uint16 sellTaxBps, uint16 platformFeeBps, uint16 buybackBps, uint16 dividendsBps, bool graduated, address creator, address vault, uint256 curveSupply)",
  "function previewBuy(address token, uint256 coreIn) view returns (uint256 tokensOut, uint256 fee, uint256 tax, uint256 refund, bool graduates)",
  "function previewSell(address token, uint256 tokensIn) view returns (uint256 coreOut, uint256 fee, uint256 tax)",
  "function buy(address token, uint256 minTokensOut) payable",
  "function sell(address token, uint256 tokensIn, uint256 minCoreOut)",
]);
export const routerAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
const boughtEvent = parseAbiItem("event TokensPurchased(address indexed token, address indexed buyer, uint256 ethIn, uint256 tokensOut, uint256 platformFee, uint256 tax, uint256 buybackEth, uint256 tokensBurned, uint256 realEthReserve, uint256 tokensSold)");
const soldEvent = parseAbiItem("event TokensSold(address indexed token, address indexed seller, uint256 tokensIn, uint256 ethOut, uint256 platformFee, uint256 tax, uint256 buybackEth, uint256 tokensBurned, uint256 realEthReserve, uint256 tokensSold)");

export const isCoreAddress = (s) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s.trim());
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const zero = (n) => (n > 0n ? n : 0n);
const afterBps = (n, bps) => (n * BigInt(10_000 - bps)) / 10_000n;
export const minOut = (quoted, slippageBps) => afterBps(quoted, Math.max(0, Math.min(5_000, Math.round(slippageBps))));

/** Mango's fee in CORE on a trade worth this much CORE: 0.5%, never above the $50 cap, and none for Mango's own wallet. */
export function mangoCoreFee(core, coreUsd, wallet) {
  if (wallet && same(wallet, DEV_FEE_WALLET)) return 0n;
  let fee = (core * BigInt(appFeeBps())) / 10_000n;
  if (coreUsd > 0) {
    const cap = BigInt(Math.floor((DEV_FEE_MAX_USD / coreUsd) * 1e6)) * 10n ** 12n;
    if (fee > cap) fee = cap;
  }
  return fee >= MIN_CORE_FEE ? fee : 0n;
}

/** curves(token) by name, or null when the token isn't on memeko's CORE contract. */
export function toCurve(r) {
  if (!r || r[1] === 0n) return null;
  return { virtualCore: r[0], virtualTokens: r[1], realCore: r[2], tokensSold: r[3], target: r[5], maxBuy: r[6], buyTaxBps: r[7], sellTaxBps: r[8], platformFeeBps: r[9], graduated: r[12] };
}

/** Straight against CORE first, then through USDT for tokens that only have a USDT pool. */
export function corePaths(side, token) {
  const t = getAddress(token);
  const paths = [[WCORE, t]];
  if (!same(t, CORE_USDT)) paths.push([WCORE, CORE_USDT, t]);
  return side === "buy" ? paths : paths.map((p) => [...p].reverse());
}

/** Price impact in bps, comparing the trade's price with a tiny trade's. Fees and taxes are in both, so they cancel out. */
export function impactBps(amountIn, out, tinyIn, tinyOut) {
  if (!(amountIn > 0n) || !(tinyIn > 0n) || !(tinyOut > 0n)) return null;
  return Math.max(0, Math.round((1 - Number(out) / Number(amountIn) / (Number(tinyOut) / Number(tinyIn))) * 10_000));
}

function fmtWhole(raw, decimals) {
  return (Number(raw) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/**
 * The live price for one trade. `client` is a viem public client on Core.
 * `out` and `min` are what the user ends up with, after Mango's fee.
 */
export async function quoteCoreTrade({ client, side, token, decimals, symbol, amountIn, slippageBps = CORE_DEFAULT_SLIPPAGE_BPS, coreUsd = null, wallet }) {
  if (!(amountIn > 0n)) throw new Error("Enter an amount.");
  let curve;
  try {
    curve = toCurve(await client.readContract({ address: MEMEKO_CURVE, abi: curveAbi, functionName: "curves", args: [getAddress(token)] }));
  } catch {
    throw new Error("The Core network did not answer. Try again in a moment.");
  }
  // A buy's fee is kept back before the trade; a sell's is taken from the CORE it brings.
  const held = side === "buy" ? mangoCoreFee(amountIn, coreUsd, wallet) : 0n;
  const send = amountIn - held;
  const tiny = send / 1000n > 0n ? send / 1000n : 1n;
  const taxBps = curve ? (side === "buy" ? curve.buyTaxBps : curve.sellTaxBps) : 0;

  const finish = (q) => {
    const worst = minOut(q.gross, slippageBps);
    if (!(worst > 0n)) throw new Error("This amount is too small to trade.");
    const fee = side === "buy" ? held : mangoCoreFee(q.gross, coreUsd, wallet);
    return {
      side, token: getAddress(token), amountIn, send, slippageBps, taxBps, platformFeeBps: 0, refund: 0n, router: null, path: null, ...q,
      contractMin: worst, fee,
      out: side === "buy" ? q.gross : zero(q.gross - fee),
      min: side === "buy" ? worst : zero(worst - mangoCoreFee(worst, coreUsd, wallet)),
    };
  };

  if (curve && !curve.graduated) {
    const ask = (raw) => client.readContract({ address: MEMEKO_CURVE, abi: curveAbi, functionName: side === "buy" ? "previewBuy" : "previewSell", args: [getAddress(token), raw] });
    const [full, small] = await Promise.all([ask(send), ask(tiny).catch(() => null)]);
    const gross = full[0];
    if (!(gross > 0n)) throw new Error("This amount is too small to trade.");
    if (side === "buy" && curve.maxBuy > 0n && gross > curve.maxBuy) {
      throw new Error(`memeko allows at most ${fmtWhole(curve.maxBuy, 18)} ${symbol} in one buy. Enter a smaller amount.`);
    }
    // A buy that fills the curve gets the rest of its CORE back.
    const refund = side === "buy" ? full[3] ?? 0n : 0n;
    return finish({ venue: "memeko", gross, refund, platformFeeBps: curve.platformFeeBps, impactBps: small ? impactBps(zero(send - refund), gross, tiny, small[0]) : null });
  }

  // memeko tokens keep their buy and sell tax on ArcherSwap: a sell's comes off
  // the tokens that reach the pool, a buy's off the tokens received.
  const ask = async (router, path, raw) => {
    const amounts = await client.readContract({ address: router, abi: routerAbi, functionName: "getAmountsOut", args: [side === "sell" ? afterBps(raw, taxBps) : raw, path] });
    const got = amounts[amounts.length - 1];
    return side === "buy" ? afterBps(got, taxBps) : got;
  };
  const routes = ARCHERSWAP_ROUTERS.flatMap((router) => corePaths(side, token).map((path) => ({ router, path })));
  const offers = (await Promise.all(routes.map(async (r) => {
    try { return { ...r, gross: await ask(r.router, r.path, send) }; } catch { return null; }
  }))).filter((o) => o && o.gross > 0n);
  if (!offers.length) throw new Error(`No ArcherSwap pool can trade ${symbol} with CORE.`);
  const best = offers.reduce((a, b) => (b.gross > a.gross ? b : a));
  const small = await ask(best.router, best.path, tiny).catch(() => 0n);
  return finish({ venue: "archerswap", ...best, impactBps: impactBps(send, best.gross, tiny, small) });
}

/** Which contract must be allowed to move the tokens on a sell. */
export const coreSpender = (quote) => (quote.venue === "memeko" ? MEMEKO_CURVE : quote.router);

/** The transactions for a quote: an approval for exactly this amount when a sell needs one, then the trade. */
export function buildCoreCalls(quote, { from, allowance = 0n, nowSeconds }) {
  const { side, token, send, contractMin, path } = quote;
  if (!isCoreAddress(from)) throw new Error("Connect a wallet first.");
  if (!(contractMin > 0n) || !(send > 0n)) throw new Error("This amount is too small to trade.");
  const spender = coreSpender(quote);
  const calls = [];
  if (side === "sell" && allowance < send) {
    calls.push({ kind: "approve", to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [getAddress(spender), send] }) });
  }
  let data;
  if (quote.venue === "memeko") {
    data = side === "buy"
      ? encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [token, contractMin] })
      : encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [token, send, contractMin] });
  } else {
    const deadline = BigInt(nowSeconds + 300);
    data = side === "buy"
      ? encodeFunctionData({ abi: routerAbi, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [contractMin, path, getAddress(from), deadline] })
      : encodeFunctionData({ abi: routerAbi, functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens", args: [send, contractMin, path, getAddress(from), deadline] });
  }
  calls.push({ kind: "trade", to: getAddress(spender), value: side === "buy" ? send : 0n, data });
  return calls;
}

/** What a finished curve trade really paid and gave, from its own receipt. Null for ArcherSwap. */
export function curveResult(side, token, wallet, logs) {
  const mine = (l, who) => same(l.address, MEMEKO_CURVE) && same(l.args.token, token) && same(who, wallet);
  if (side === "buy") {
    const e = parseEventLogs({ abi: [boughtEvent], logs }).find((l) => mine(l, l.args.buyer));
    return e ? { core: e.args.ethIn, tokens: e.args.tokensOut } : null;
  }
  const e = parseEventLogs({ abi: [soldEvent], logs }).find((l) => mine(l, l.args.seller));
  return e ? { core: e.args.ethOut, tokens: e.args.tokensIn } : null;
}

/** The fee to send once the trade is done: what was quoted, or less when the curve used less CORE. */
export function settledFee(quote, real, coreUsd, wallet) {
  if (!real || quote.fee === 0n) return quote.fee;
  if (quote.side === "sell") return mangoCoreFee(real.core, coreUsd, wallet);
  return real.core < quote.send ? (quote.fee * real.core) / quote.send : quote.fee;
}

/** A trade that would fail, in plain words. Null when it's some other error. */
export function coreProblem(error, symbol) {
  let text = "";
  for (let e = error, i = 0; e && i < 8; e = e.cause, i++) text += ` ${e.message ?? ""} ${typeof e.data === "string" ? e.data : ""}`;
  if (text.includes("0x62133983")) return `memeko limits how many ${symbol} one buy can take. Enter a smaller amount.`;
  if (text.includes("0x2c19b8b8") || /INSUFFICIENT_OUTPUT_AMOUNT/i.test(text)) return "The price moved past your slippage limit, so nothing was traded. Try again or choose a higher slippage.";
  if (/insufficient funds/i.test(text)) return "Not enough CORE for this trade and the network fee.";
  if (/reject|denied|cancell?ed/i.test(text)) return "You declined in your wallet. Nothing was sent.";
  return null;
}

// ---- lists -----------------------------------------------------------------
export const CORE_SORTS = {
  progress: (t) => t.bonding ?? 0,
  new: (t) => t.createdAt ?? 0,
  volume: (t) => t.volumeUsd24h ?? 0,
};
/** Sorted by the chosen number only, except that look-alikes never sit above the real $KIVO. */
export function sortCoreTokens(tokens, by) {
  const n = CORE_SORTS[by];
  const out = [...tokens].sort((a, b) => n(b) - n(a) || (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0));
  const real = out.findIndex((t) => t.address === KIVO_TOKEN);
  const first = out.findIndex((t) => /^\$?kivo$/i.test(t.symbol.trim()));
  if (real > first && first >= 0) out.splice(first, 0, ...out.splice(real, 1));
  return out;
}
/** Several lists as one. The first list to mention a token wins, but a missing logo is filled in from `logos`. */
export function mergeCoreTokens(lists, logos = {}) {
  const seen = new Map();
  for (const t of lists.flat()) if (!seen.has(t.address)) seen.set(t.address, t);
  return [...seen.values()].map((t) => (t.logo ? t : { ...t, logo: logos[t.address] ?? null }));
}
export function searchCoreTokens(tokens, query) {
  const q = query.trim().toLowerCase().replace(/^\$/, "");
  return q ? tokens.filter((t) => t.address === q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q)) : tokens;
}

// Tokens named after a well-known coin at any other address are copies, and
// wrapped CORE is just CORE: neither belongs in a list to pick from.
const KNOWN_COINS = {
  USDT: CORE_USDT.toLowerCase(),
  USDC: "0xa4151b2b3e269645181dccf2d426ce75fcbdeca9",
  WETH: "0xeab3ac417c4d6df6b143346a46fee1b847b50296",
  WCORE: null,
  CORE: null,
};
export const isCopyCoin = (symbol, address) => {
  const key = String(symbol).trim().toUpperCase();
  return key in KNOWN_COINS && KNOWN_COINS[key] !== address.toLowerCase();
};
/** Tokens of ArcherSwap pools in a GeckoTerminal answer. */
export function poolTokens(body) {
  const num = (v) => { const n = v == null || v === "" ? NaN : Number(v); return Number.isFinite(n) ? n : null; };
  const inc = new Map((body?.included ?? []).map((x) => [x.id, x.attributes ?? {}]));
  const out = new Map();
  for (const pool of body?.data ?? []) {
    if (!["archerswap", "archerswap-new"].includes(pool.relationships?.dex?.data?.id)) continue;
    const a = pool.attributes ?? {};
    const tok = inc.get(pool.relationships?.base_token?.data?.id);
    const address = tok?.address?.toLowerCase();
    if (!isCoreAddress(address) || isCopyCoin(tok.symbol, address)) continue;
    const volume = num(a.volume_usd?.h24);
    const had = out.get(address);
    if (had) {
      had.volumeUsd24h = (had.volumeUsd24h ?? 0) + (volume ?? 0);
      had.liquidityUsd = (had.liquidityUsd ?? 0) + (num(a.reserve_in_usd) ?? 0);
      continue;
    }
    out.set(address, {
      address,
      symbol: String(tok.symbol ?? "?").slice(0, 24),
      name: String(tok.name ?? tok.symbol ?? "Token").slice(0, 64),
      logo: typeof tok.image_url === "string" && /^https:/.test(tok.image_url) && !/missing/i.test(tok.image_url) ? tok.image_url : null,
      decimals: num(tok.decimals),
      priceUsd: num(a.base_token_price_usd),
      change24h: num(a.price_change_percentage?.h24),
      marketCapUsd: num(a.market_cap_usd) ?? num(a.fdv_usd),
      liquidityUsd: num(a.reserve_in_usd),
      volumeUsd24h: volume,
      holders: null,
      bonding: null,
      createdAt: null,
    });
  }
  return [...out.values()];
}
