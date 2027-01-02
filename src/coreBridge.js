// src/coreBridge.js
//
// Bridging to and from Core through Core's own bridge (bridge.coredao.org):
// LayerZero messages, tokens locked in one contract per chain and matched 1:1
// by Core's USDT, USDC and WETH. Relay and the other routes in this app don't
// serve Core.
//
// Contract and token addresses are the ones Core publishes at
// docs.coredao.org/docs/Dev-Guide/core-bridge-resources. scripts/verify-core-bridge.mjs
// --live checks each of them against the chains: that both ends trust each
// other, that the tokens match, and what a transfer costs.
//
// Logic only, no React and no wallet.

import { concat, encodeFunctionData, encodePacked, getAddress, pad, parseAbi, parseEventLogs, parseUnits } from "viem";
import { buildCoreCalls, CORE_CHAIN_ID, CORE_GAS_RESERVE, erc20Abi, quoteCoreTrade } from "./coreChain.js";
import { DEV_FEE_MAX_USD, DEV_FEE_PCT, DEV_FEE_WALLET } from "./devFeeWallets.js";

export const CORE_SIDE = "0xA4218e1F39DA4AaDaC971066458Db56e901bcbdE";
export const CORE_LZ_ID = 153;
/** What Core calls each token. ETH arrives as WETH. */
export const CORE_TOKENS = {
  USDT: { symbol: "USDT", address: "0x900101d06A7426441Ae63e9AB3B9b0F63Be145F1", decimals: 6 },
  USDC: { symbol: "USDC", address: "0xa4151B2B3e269645181dCcF2D426cE75fcbDeca9", decimals: 6 },
  ETH: { symbol: "WETH", address: "0xeAB3aC417c4d6dF6b143346a46fEe1B847B50296", decimals: 18 },
};
const A = "0x52e75D318cFB31f9A2EdFa2DFee26B161255B233";
const B = "0x29d096cD18C0dA7500295f082da73316d704031A";
// Chain keys are this app's own. `remote` is the token as Core's side knows it.
export const BRIDGE_CHAINS = {
  ethereum: { chainId: 1, lz: 101, bridge: A, gas: "ETH", tokens: {
    USDT: ["0xdAC17F958D2ee523a2206206994597C13D831ec7", 6], USDC: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6], ETH: ["0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18] } },
  base: { chainId: 8453, lz: 184, bridge: "0x84FB2086Fed7b3c9b3a4Bc559f60fFaA91507879", gas: "ETH", tokens: {
    USDC: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6], ETH: ["0x4200000000000000000000000000000000000006", 18] } },
  bnb: { chainId: 56, lz: 102, bridge: A, gas: "BNB", tokens: {
    USDT: ["0x55d398326f99059fF775485246999027B3197955", 18], USDC: ["0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18] } },
  arbitrum: { chainId: 42161, lz: 110, bridge: B, gas: "ETH", tokens: {
    USDT: ["0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", 6], USDC: ["0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6] } },
  avalanche: { chainId: 43114, lz: 106, bridge: B, gas: "AVAX", tokens: {
    USDT: ["0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", 6], USDC: ["0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", 6] } },
  polygon: { chainId: 137, lz: 109, bridge: A, gas: "POL", tokens: {
    USDT: ["0xc2132D05D31c914a87C6611C10748AEb04B58e8F", 6], USDC: ["0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", 6] } },
  optimism: { chainId: 10, lz: 111, bridge: B, gas: "ETH", tokens: {
    USDT: ["0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", 6], USDC: ["0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", 6] } },
};
export const BRIDGE_CHAIN_ORDER = Object.keys(BRIDGE_CHAINS);
/** Polygon's bridge takes the older, bridged USDC. */
export const tokenLabel = (chain, sym) => (chain === "polygon" && sym === "USDC" ? "USDC.e" : sym);

const ZERO = "0x0000000000000000000000000000000000000000";
const DST_GAS = 200_000n; // the minimum both ends enforce
/** CORE sent along when the wallet has less than 1 on Core, so the arrived tokens can be moved or sold. */
export const CORE_DROP = 2n * 10n ** 18n;
export const CORE_DROP_BELOW = 10n ** 18n;

export const originAbi = parseAbi([
  "struct CallParams { address refundAddress; address zroPaymentAddress; }",
  "function bridge(address token, uint256 amountLD, address to, CallParams callParams, bytes adapterParams) payable",
  "function bridgeETH(uint256 amountLD, address to, CallParams callParams, bytes adapterParams) payable",
  "function estimateBridgeFee(bool useZro, bytes adapterParams) view returns (uint256 nativeFee, uint256 zroFee)",
  "function supportedTokens(address) view returns (bool)",
]);
export const wrappedAbi = parseAbi([
  "struct CallParams { address refundAddress; address zroPaymentAddress; }",
  "function bridge(address localToken, uint16 remoteChainId, uint256 amount, address to, bool unwrapWeth, CallParams callParams, bytes adapterParams) payable",
  "function estimateBridgeFee(uint16 remoteChainId, bool useZro, bytes adapterParams) view returns (uint256 nativeFee, uint256 zroFee)",
  "function totalValueLocked(uint16 remoteChainId, address remoteToken) view returns (uint256)",
  "function withdrawalFeeBps() view returns (uint16)",
  "function localToRemote(address localToken, uint16 remoteChainId) view returns (address)",
]);
export const lzAbi = parseAbi([
  "function lzEndpoint() view returns (address)",
  "function trustedRemoteLookup(uint16) view returns (bytes)",
  "function failedMessages(uint16, bytes, uint64) view returns (bytes32)",
  "function getInboundNonce(uint16 srcChainId, bytes path) view returns (uint64)",
]);

/** One transfer's two ends. `out` is true when leaving Core. */
export function route(chain, sym, out) {
  const c = BRIDGE_CHAINS[chain];
  const t = c?.tokens[sym];
  if (!t) throw new Error("This token can't be bridged between these chains.");
  const core = CORE_TOKENS[sym];
  const there = { chain, chainId: c.chainId, lz: c.lz, bridge: c.bridge, gas: c.gas, token: t[0], decimals: t[1], native: sym === "ETH", symbol: tokenLabel(chain, sym) };
  const here = { chain: "core", chainId: CORE_CHAIN_ID, lz: CORE_LZ_ID, bridge: CORE_SIDE, gas: "CORE", token: core.address, decimals: core.decimals, native: false, symbol: core.symbol };
  return { sym, out, src: out ? here : there, dst: out ? there : here };
}

/** Mango's fee in the token sent: 0.5%, at most $50, none under 5 cents and none for its own wallet. */
export function mangoBridgeFee(amount, decimals, usdPerToken, wallet) {
  if (wallet?.toLowerCase() === DEV_FEE_WALLET.toLowerCase()) return 0n;
  const units = (usd) => parseUnits((usd / usdPerToken).toFixed(Math.min(decimals, 8)), decimals);
  const fee = (amount * BigInt(Math.round(DEV_FEE_PCT * 10_000))) / 10_000n;
  if (!(usdPerToken > 0)) return fee;
  if (fee < units(0.05)) return 0n;
  const cap = units(DEV_FEE_MAX_USD);
  return fee > cap ? cap : fee;
}
/** The bridge carries at most 6 decimals of a stablecoin; anything finer stays in the wallet. */
export function split(amount, r, usdPerToken, wallet) {
  const fee = mangoBridgeFee(amount, r.src.decimals, usdPerToken, wallet);
  const step = 10n ** BigInt(Math.max(0, r.src.decimals - CORE_TOKENS[r.sym].decimals));
  const send = ((amount - fee) / step) * step;
  return { fee, send };
}
/** An amount written in another token's decimals. */
export const rescale = (n, from, to) => (to >= from ? n * 10n ** BigInt(to - from) : n / 10n ** BigInt(from - to));

export const adapterParams = (drop, to) => (drop > 0n
  ? encodePacked(["uint16", "uint256", "uint256", "address"], [2, DST_GAS, drop, to])
  : encodePacked(["uint16", "uint256"], [1, DST_GAS]));

/** LayerZero's fee, a little rounded up. What isn't used comes back in the same transaction. */
export async function readBridgeFee(client, r, drop, to) {
  const args = r.out ? [r.dst.lz, false, adapterParams(0n, to)] : [false, adapterParams(drop, to)];
  const [fee] = await client.readContract({ address: r.src.bridge, abi: r.out ? wrappedAbi : originAbi, functionName: "estimateBridgeFee", args });
  return (fee * 105n) / 100n;
}
/** Leaving Core: how much of the token is there to be paid out, in Core's decimals, and the bridge's own cut. */
export async function readExit(core, r) {
  const [available, bps] = await Promise.all([
    core.readContract({ address: CORE_SIDE, abi: wrappedAbi, functionName: "totalValueLocked", args: [r.dst.lz, r.dst.token] }),
    core.readContract({ address: CORE_SIDE, abi: wrappedAbi, functionName: "withdrawalFeeBps" }),
  ]);
  return { available, bps };
}

/** What arrives, in the destination token's decimals. */
export function receives(send, r, exitBps = 0) {
  return rescale(send - (send * BigInt(exitBps)) / 10_000n, r.src.decimals, r.dst.decimals);
}

// ---- CORE itself: the bridge doesn't carry it, so it is swapped on ArcherSwap in the same flow.
export const CORE_SWAP_SLIPPAGE_BPS = 100;
/** CORE that can be sent: what is left after the bridge fee and room for the network fees of both steps. */
export const spendableCore = (native, lzFee, gas) => { const left = native - lzFee - gas * 2n - CORE_GAS_RESERVE; return left > 0n ? left : 0n; };
/** CORE into the token that crosses. Mango's fee is taken once, on the transfer, so this swap is quoted without one. */
export const quoteCoreIn = (client, sym, amountIn) => quoteCoreTrade({ client, side: "buy", token: CORE_TOKENS[sym].address, decimals: CORE_TOKENS[sym].decimals, symbol: CORE_TOKENS[sym].symbol, amountIn, slippageBps: CORE_SWAP_SLIPPAGE_BPS, wallet: DEV_FEE_WALLET });
/** What arrives on Core, in CORE, once it is swapped there. An estimate: that swap is made later. */
export const quoteCoreBack = (client, sym, amountIn, wallet) => quoteCoreTrade({ client, side: "sell", token: CORE_TOKENS[sym].address, decimals: CORE_TOKENS[sym].decimals, symbol: CORE_TOKENS[sym].symbol, amountIn, wallet });
export const coreInCall = (quote, wallet, nowSeconds) => buildCoreCalls(quote, { from: wallet, nowSeconds })[0];
const transferEvent = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
/** What the swap really paid out, from its own receipt. */
export function swappedAmount(logs, token, wallet) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  return parseEventLogs({ abi: transferEvent, logs }).filter((l) => same(l.address, token) && same(l.args.to, wallet)).reduce((n, l) => n + l.args.value, 0n);
}

/** Approvals the transfer needs first. Core's bridge burns its own tokens, so leaving Core never needs one. */
export function approvals(r, send, allowance) {
  if (r.out || r.src.native || allowance >= send) return [];
  const to = (n) => ({ kind: "approve", to: r.src.token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [getAddress(r.src.bridge), n] }) });
  // USDT on Ethereum refuses to change an allowance that isn't zero.
  return r.src.chainId === 1 && r.sym === "USDT" && allowance > 0n ? [to(0n), to(send)] : [to(send)];
}
export function bridgeCall(r, { send, lzFee, drop, wallet }) {
  if (!(send > 0n)) throw new Error("This amount is too small to bridge.");
  const me = getAddress(wallet);
  const refund = { refundAddress: me, zroPaymentAddress: ZERO };
  const params = adapterParams(r.out ? 0n : drop, me);
  if (r.out) return { kind: "bridge", to: CORE_SIDE, value: lzFee, data: encodeFunctionData({ abi: wrappedAbi, functionName: "bridge", args: [r.src.token, r.dst.lz, send, me, r.dst.native, refund, params] }) };
  if (r.src.native) return { kind: "bridge", to: r.src.bridge, value: send + lzFee, data: encodeFunctionData({ abi: originAbi, functionName: "bridgeETH", args: [send, me, refund, params] }) };
  return { kind: "bridge", to: r.src.bridge, value: lzFee, data: encodeFunctionData({ abi: originAbi, functionName: "bridge", args: [r.src.token, send, me, refund, params] }) };
}
export function feeCall(r, fee) {
  if (r.src.native) return { kind: "fee", to: DEV_FEE_WALLET, value: fee, data: undefined };
  return { kind: "fee", to: r.src.token, value: 0n, data: encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [DEV_FEE_WALLET, fee] }) };
}

const packetAbi = parseAbi([
  "event Packet(bytes payload)",
  "event PacketSent(bytes encodedPayload, bytes options, uint256 nativeFee, uint256 lzTokenFee)",
]);
/**
 * LayerZero numbers the messages of each route and delivers them in order, so a
 * transfer has landed once the far end reaches its number. The number is read
 * from the transfer's own receipt: the endpoint's counter is one ahead on some
 * routes. Null when the receipt holds no message for this route.
 */
export function sentNumber(r, logs) {
  const ends = [r.src.lz, r.src.bridge, r.dst.lz, r.dst.bridge];
  // Older libraries: number (8 bytes), chain (2), address (20), chain (2), address (20), message.
  const old = encodePacked(["uint16", "address", "uint16", "address"], ends).toLowerCase().slice(2);
  // Newer ones: version (1), number (8), chain (4), address (32), chain (4), address (32), …
  const now = encodePacked(["uint32", "bytes32", "uint32", "bytes32"], [ends[0], pad(ends[1]), ends[2], pad(ends[3])]).toLowerCase().slice(2);
  for (const { eventName, args } of parseEventLogs({ abi: packetAbi, logs })) {
    const raw = (eventName === "Packet" ? args.payload : args.encodedPayload).toLowerCase().slice(2);
    if (eventName === "Packet" && raw.startsWith(old, 16)) return BigInt(`0x${raw.slice(0, 16)}`);
    if (eventName === "PacketSent" && raw.startsWith(`01`) && raw.startsWith(now, 18)) return BigInt(`0x${raw.slice(2, 18)}`);
  }
  return null;
}
/** "waiting", "arrived", or "failed" when Core's bridge accepted the message but could not pay it out yet. */
export async function deliveryStatus(client, r, number) {
  const path = concat([r.src.bridge, r.dst.bridge]);
  const endpoint = await client.readContract({ address: r.dst.bridge, abi: lzAbi, functionName: "lzEndpoint" });
  const got = await client.readContract({ address: endpoint, abi: lzAbi, functionName: "getInboundNonce", args: [r.src.lz, path] });
  if (got < number) return "waiting";
  const failed = await client.readContract({ address: r.dst.bridge, abi: lzAbi, functionName: "failedMessages", args: [r.src.lz, path, number] });
  return /[1-9a-f]/i.test(failed.slice(2)) ? "failed" : "arrived";
}

/** Smart-contract wallets may not exist at the same address on the other chain. Upgraded ordinary wallets (EIP-7702) do. */
export const isContractWallet = (code) => !!code && code !== "0x" && !code.toLowerCase().startsWith("0xef0100");

export function bridgeProblem(error, gas) {
  let text = "";
  for (let e = error, i = 0; e && i < 8; e = e.cause, i++) text += ` ${e.message ?? ""} ${e.details ?? ""}`;
  if (/reject|denied|cancell?ed/i.test(text)) return "You declined in your wallet. Nothing was sent.";
  if (/insufficient funds|exceeds the balance/i.test(text)) return `Not enough ${gas} for the bridge fee and the network fee.`;
  return null;
}
