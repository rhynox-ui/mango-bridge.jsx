// scripts/verify-core.mjs
//
// Pins trading on Core (coreChain.js): which contract each trade goes to,
// the minimums, Mango's fee, and that Core never becomes a Bridge route.
//
// Run: node scripts/verify-core.mjs            (offline, fixed numbers)
//      node scripts/verify-core.mjs --live     (also reads the real contracts)

import { readFileSync } from "node:fs";
import { createPublicClient, decodeFunctionData, encodeAbiParameters, encodeEventTopics, http, parseAbiItem, parseUnits } from "viem";
import { coreDao } from "viem/chains";
import * as core from "../src/coreChain.js";
import { DEV_FEE_WALLET } from "../src/devFeeWallets.js";
import { MAINNET_CHAIN_IDS } from "../src/chainData.js";
import { WALLET_ONLY_CHAIN_ORDER, WALLET_ONLY_EVM_CHAINS, WALLET_ONLY_NATIVE_SYMBOL } from "../src/wallet/walletChains.js";

let passed = 0;
const failures = [];
const check = async (name, fn) => { try { await fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); } };
const assert = (c, m) => { if (!c) throw new Error(m ?? "assertion failed"); };
const fails = async (p, re) => { try { await p; } catch (e) { assert(re.test(e.message), `wrong message: ${e.message}`); return; } throw new Error("should have failed"); };

const TOKEN = core.KIVO_TOKEN;
const ME = "0x1111111111111111111111111111111111111111";
const E = (n) => parseUnits(String(n), 18);
const curve = (o = {}) => [E(1000), E(1_000_000_000), E(500), E(1_000_000), 0n, E(310_000), E(20_000_000), 300, 400, 100, 0, 0, o.graduated ?? false, ME, ME, E(1_000_000_000)];
const NONE = curve().map((v) => (typeof v === "bigint" ? 0n : v));
/** A Core node with fixed answers. */
function fake({ curves = curve(), perCore = 1000n, refund = 0n, routers = {} } = {}) {
  return {
    async readContract({ address, functionName, args }) {
      if (functionName === "curves") return curves;
      if (functionName === "previewBuy") return [args[1] * perCore, 0n, 0n, refund, false];
      if (functionName === "previewSell") return [args[1] / perCore, 0n, 0n];
      if (functionName === "getAmountsOut") {
        const rate = routers[address]?.[args[1].length];
        if (!rate) throw new Error("no pair");
        const [n, d] = rate;
        return [args[0], (args[0] * n) / d];
      }
      throw new Error(`unexpected ${functionName}`);
    },
  };
}
const ask = (o, client) => core.quoteCoreTrade({ client: client ?? fake(), side: "buy", token: TOKEN, decimals: 18, symbol: "KIVO", amountIn: E(100), slippageBps: 300, coreUsd: 0.02, wallet: ME, ...o });
const calls = (q, o = {}) => core.buildCoreCalls(q, { from: ME, allowance: 0n, nowSeconds: 1000, ...o });

await check("Core is chain 1116, first of the wallet chains, and not a hand-made Bridge chain", () => {
  assert(WALLET_ONLY_EVM_CHAINS.core.id === 1116 && WALLET_ONLY_CHAIN_ORDER[0] === "core" && WALLET_ONLY_NATIVE_SYMBOL.core === "CORE");
  assert(!("core" in MAINNET_CHAIN_IDS), "Relay does not serve Core");
});
await check("the wallet pop-up knows Core, but does not default to it", () => {
  const src = readFileSync(new URL("../src/appkit.js", import.meta.url), "utf8");
  assert(/const MAINNET_EVM_CHAINS = \[\.\.\.Object\.values\(CHAIN_KEY_TO_WAGMI_MAINNET\), WALLET_ONLY_EVM_CHAINS\.core\b/.test(src) && /networks: \[\.\.\.MAINNET_EVM_CHAINS, solana\]/.test(src));
});
await check("a token on the curve is bought on memeko, with the fee kept back and a minimum", async () => {
  const q = await ask();
  assert(q.venue === "memeko" && q.fee === E("0.5") && q.send === E("99.5"));
  assert(q.min === (q.out * 9700n) / 10000n);
  const [c, ...rest] = calls(q);
  assert(!rest.length && c.to.toLowerCase() === core.MEMEKO_CURVE && c.value === q.send);
  const d = decodeFunctionData({ abi: core.curveAbi, data: c.data });
  assert(d.functionName === "buy" && d.args[0].toLowerCase() === TOKEN && d.args[1] === q.min);
});
await check("a sell approves exactly the amount, only when needed, and names the full minimum on-chain", async () => {
  const q = await ask({ side: "sell", amountIn: E(1_000_000) });
  assert(q.fee === E(5) && q.out === E(995), `${q.fee} ${q.out}`);
  const [approve, trade] = calls(q);
  const a = decodeFunctionData({ abi: core.erc20Abi, data: approve.data });
  assert(approve.to.toLowerCase() === TOKEN && a.args[0].toLowerCase() === core.MEMEKO_CURVE && a.args[1] === E(1_000_000));
  const t = decodeFunctionData({ abi: core.curveAbi, data: trade.data });
  assert(t.functionName === "sell" && t.args[2] === E(970) && trade.value === 0n);
  assert(calls(q, { allowance: E(1_000_000) }).length === 1, "no second approval");
});
await check("over memeko's per-buy limit says so", () => fails(ask({ amountIn: E(30_000) }), /at most 20,000,000 KIVO/));
await check("an amount that gives nothing is refused", () => fails(ask({}, fake({ perCore: 0n })), /too small/));
await check("a graduated token goes to the ArcherSwap exchange that gives more, tax counted", async () => {
  const client = fake({ curves: curve({ graduated: true }), routers: { [core.ARCHERSWAP_NEW_ROUTER]: { 2: [1000n, 1n], 3: [900n, 1n] }, [core.ARCHERSWAP_OLD_ROUTER]: { 2: [800n, 1n] } } });
  const q = await ask({}, client);
  assert(q.venue === "archerswap" && q.router === core.ARCHERSWAP_NEW_ROUTER && q.path.length === 2);
  assert(q.out === (q.send * 1000n * 9700n) / 10000n, "3% buy tax");
  const [c] = calls(q);
  const d = decodeFunctionData({ abi: core.routerAbi, data: c.data });
  assert(d.functionName === "swapExactETHForTokensSupportingFeeOnTransferTokens" && d.args[2] === ME && d.args[0] === q.min && d.args[3] === 1300n);
  const s = await ask({ side: "sell", amountIn: E(1000) }, fake({ curves: curve({ graduated: true }), routers: { [core.ARCHERSWAP_OLD_ROUTER]: { 2: [1n, 1n] } } }));
  assert(s.contractMin === core.minOut(E(960), 300), "4% sell tax");
  assert(decodeFunctionData({ abi: core.erc20Abi, data: calls(s)[0].data }).args[0] === core.ARCHERSWAP_OLD_ROUTER, "the exchange used is the one approved");
});
await check("a token with only a USDT pool is routed through USDT; none at all is said plainly", async () => {
  const q = await ask({}, fake({ curves: NONE, routers: { [core.ARCHERSWAP_OLD_ROUTER]: { 3: [5n, 1n] } } }));
  assert(q.path.length === 3 && q.taxBps === 0);
  await fails(ask({}, fake({ curves: NONE })), /No ArcherSwap pool/);
});
await check("a node that doesn't answer is not mistaken for 'not on the curve'", () => fails(ask({}, { readContract: async () => { throw new Error("x"); } }), /did not answer/));
await check("Mango's fee: 0.5%, $50 cap, nothing tiny, none for its own wallet", () => {
  assert(core.mangoCoreFee(E(100), null, ME) === E("0.5"));
  assert(core.mangoCoreFee(E(10_000_000), 0.02, ME) === E(2500), "$50 at $0.02");
  assert(core.mangoCoreFee(E(9), 0.02, ME) === 0n);
  assert(core.mangoCoreFee(E(100), 0.02, DEV_FEE_WALLET.toUpperCase().replace("0X", "0x")) === 0n);
});
await check("a buy that fills the curve pays its fee only on the CORE used", async () => {
  const q = await ask({}, fake({ refund: E("49.75") }));
  assert(q.refund === E("49.75"));
  assert(core.settledFee(q, { core: E("49.75"), tokens: 1n }, 0.02, ME) === E("0.25"));
  assert(core.settledFee(q, null, 0.02, ME) === q.fee);
});
await check("a receipt's own numbers are read, and other people's trades ignored", () => {
  const event = parseAbiItem("event TokensPurchased(address indexed token, address indexed buyer, uint256 ethIn, uint256 tokensOut, uint256 platformFee, uint256 tax, uint256 buybackEth, uint256 tokensBurned, uint256 realEthReserve, uint256 tokensSold)");
  const log = (buyer) => ({ address: core.MEMEKO_CURVE, topics: encodeEventTopics({ abi: [event], eventName: "TokensPurchased", args: { token: TOKEN, buyer } }), data: encodeAbiParameters(Array(8).fill({ type: "uint256" }), [7n, 9n, 0n, 0n, 0n, 0n, 0n, 0n]) });
  const r = core.curveResult("buy", TOKEN, ME, [log(DEV_FEE_WALLET), log(ME)]);
  assert(r.core === 7n && r.tokens === 9n);
  assert(core.curveResult("buy", TOKEN, ME, [log(DEV_FEE_WALLET)]) === null);
});
await check("errors are put in plain words", () => {
  assert(/one buy/.test(core.coreProblem({ message: "x", cause: { data: "0x62133983" } }, "A")));
  assert(/slippage/.test(core.coreProblem({ message: "reverted: ArcherSwapRouter: INSUFFICIENT_OUTPUT_AMOUNT" }, "A")));
  assert(/declined/.test(core.coreProblem({ message: "User rejected the request." }, "A")));
  assert(core.coreProblem(new Error("other"), "A") === null);
});
await check("the Core tab opens on NEKO, and $KIVO gets no special place", () => {
  assert(core.DEFAULT_CORE_TOKEN === "0x63f571ef782f5cb558455d52bd6931877b2702ef");
  assert(/linkedToken\(\) \?\? DEFAULT_CORE_TOKEN/.test(readFileSync(new URL("../src/CoreSwapPanel.jsx", import.meta.url), "utf8")));
  const t = (address, symbol, bonding) => ({ address, symbol, name: "", logo: null, bonding });
  assert(core.sortCoreTokens([t(TOKEN, "KIVO", 50), t("0xa", "MCAT", 60), t("0xb", "KIVO", 55)], "progress").map((x) => x.address).join() === `0xa,${TOKEN},0xb`);
});
await check("the real $KIVO leads its look-alikes; lists merge without doubles and fill in logos", () => {
  const t = (address, o) => ({ address, symbol: "KIVO", name: "", logo: null, bonding: 1, ...o });
  assert(core.sortCoreTokens([t("0xa", { bonding: 99 }), t(TOKEN)], "progress")[0].address === TOKEN);
  const m = core.mergeCoreTokens([[t("0xa", { bonding: 5 })], [t("0xa", { bonding: 9 }), t("0xb")]], { "0xb": "https://l" });
  assert(m.length === 2 && m[0].bonding === 5 && m[1].logo === "https://l");
});
await check("copies of USDT and wrapped CORE stay out of the list", () => {
  assert(core.isCopyCoin("USDT", "0x81bcea03678d1cef4830942227720d542aa15817") && core.isCopyCoin("wCORE", core.WCORE));
  assert(!core.isCopyCoin("USDT", "0x900101d06A7426441Ae63e9AB3B9b0F63Be145F1") && !core.isCopyCoin("BOW", ME));
  const tok = (id, symbol, address) => ({ id, attributes: { symbol, name: symbol, address, decimals: 18 } });
  const pool = (base, dex) => ({ attributes: { reserve_in_usd: "10", volume_usd: { h24: "2" } }, relationships: { base_token: { data: { id: base } }, dex: { data: { id: dex } } } });
  const list = core.poolTokens({ data: [pool("a", "archerswap"), pool("a", "archerswap-new"), pool("b", "archerswap"), pool("c", "shadowswap")], included: [tok("a", "BOW", ME), tok("b", "USDT", DEV_FEE_WALLET), tok("c", "X", TOKEN)] });
  assert(list.length === 1 && list[0].volumeUsd24h === 4 && list[0].liquidityUsd === 20, JSON.stringify(list));
});

if (process.argv.includes("--live")) {
  const client = createPublicClient({ chain: coreDao, transport: http("https://rpc.coredao.org", { batch: true }) });
  const RICH = core.MEMEKO_CURVE; // holds plenty of CORE: buys can be tried out from it
  const cases = [["KIVO (curve or graduated)", TOKEN, 18], ["HOM (graduated)", "0x22edbdcdb3b80bd4484556fb6d1eb86a7a347b33", 18], ["BOW", "0x1a639e150d2210a4be4a5f0857a9151b241e7ae4", 18], ["NEKO", core.DEFAULT_CORE_TOKEN, 18], ["USDT", "0x900101d06A7426441Ae63e9AB3B9b0F63Be145F1", 6]];
  await Promise.all(cases.map(([name, token, decimals]) => check(`live: ${name}`, async () => {
    const buy = await core.quoteCoreTrade({ client, side: "buy", token, decimals, symbol: name, amountIn: E(50), wallet: ME, coreUsd: 0.007 });
    const [c] = core.buildCoreCalls(buy, { from: RICH, nowSeconds: Math.floor(Date.now() / 1000) });
    await client.call({ account: RICH, to: c.to, data: c.data, value: c.value });
    const sell = await core.quoteCoreTrade({ client, side: "sell", token, decimals, symbol: name, amountIn: buy.min, wallet: ME, coreUsd: 0.007 });
    console.log(`  ${name}: 50 CORE -> ${Number(buy.out) / 10 ** decimals} -> ${Number(sell.out) / 1e18} CORE, ${buy.venue}, impact ${buy.impactBps} bps, tax ${buy.taxBps}/${sell.taxBps} bps`);
    assert(sell.out > 0n && sell.out < E(50));
  })));
}

console.log(`${passed}/${passed + failures.length} checks passed`);
if (failures.length) { for (const f of failures) console.log(`FAIL ${f}`); process.exit(1); }
