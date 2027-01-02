// scripts/verify-core-bridge.mjs
//
// Pins the Core bridge (coreBridge.js): which contract each transfer goes to,
// who receives it, the amounts, Mango's fee, and how arrival is recognised.
//
// Run: node scripts/verify-core-bridge.mjs            (offline)
//      node scripts/verify-core-bridge.mjs --live [chain …]     (also reads the real contracts)

import { readFileSync } from "node:fs";
import { concat, createPublicClient, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodePacked, formatUnits, http, pad, parseAbi, parseUnits } from "viem";
import * as b from "../src/coreBridge.js";
import { erc20Abi } from "../src/coreChain.js";
import { DEV_FEE_WALLET } from "../src/devFeeWallets.js";

let passed = 0;
const failures = [];
const check = async (name, fn) => { try { await fn(); passed++; } catch (e) { failures.push(`${name}: ${e.shortMessage ?? e.message}`); } };
const assert = (c, m) => { if (!c) throw new Error(m ?? "assertion failed"); };
const packet = parseAbi(["event Packet(bytes payload)"]);
const packetSent = parseAbi(["event PacketSent(bytes encodedPayload, bytes options, uint256 nativeFee, uint256 lzTokenFee)"]);
const ME = "0x1111111111111111111111111111111111111111";
const same = (x, y) => x.toLowerCase() === y.toLowerCase();
const U = (n, d) => parseUnits(String(n), d);

await check("to Core: the chain's own bridge, the right token, only ever to the sender", () => {
  for (const [chain, c] of Object.entries(b.BRIDGE_CHAINS)) for (const sym of Object.keys(c.tokens)) {
    const r = b.route(chain, sym, false);
    const call = b.bridgeCall(r, { send: 1_000_000_000_000_000_000n, lzFee: 7n, drop: b.CORE_DROP, wallet: ME });
    const d = decodeFunctionData({ abi: b.originAbi, data: call.data });
    assert(same(call.to, c.bridge), chain);
    if (sym === "ETH") assert(d.functionName === "bridgeETH" && d.args[1] === ME && d.args[2].refundAddress === ME && call.value === d.args[0] + 7n);
    else assert(d.functionName === "bridge" && same(d.args[0], c.tokens[sym][0]) && d.args[2] === ME && d.args[3].refundAddress === ME && call.value === 7n);
  }
});
await check("from Core: Core's bridge, the right chain number, ETH unwrapped, no approval", () => {
  for (const sym of ["USDC", "ETH"]) {
    const r = b.route("base", sym, true);
    const call = b.bridgeCall(r, { send: 5n, lzFee: 7n, drop: b.CORE_DROP, wallet: ME });
    const d = decodeFunctionData({ abi: b.wrappedAbi, data: call.data });
    assert(call.to === b.CORE_SIDE && call.value === 7n && d.functionName === "bridge");
    assert(d.args[0] === b.CORE_TOKENS[sym].address && d.args[1] === 184 && d.args[2] === 5n && d.args[3] === ME && d.args[4] === (sym === "ETH"));
    assert(d.args[6] === b.adapterParams(0n, ME), "no CORE is ever sent away from Core");
    assert(!b.approvals(r, 5n, 0n).length);
  }
});
await check("CORE: swapped first, without a second Mango fee, for the sender only", async () => {
  const quote = { side: "buy", venue: "archerswap", token: b.CORE_TOKENS.USDT.address, send: U(1000, 18), contractMin: 6_600_000n, router: "0x74F56a7560eF0C72Cf6D677e3f5f51C2D579fF15", path: ["0x40375C92d9FAf44d2f9db9Bd9ba41a3317a2404f", b.CORE_TOKENS.USDT.address] };
  const c = b.coreInCall(quote, ME, 1000);
  assert(c.kind === "trade" && same(c.to, quote.router) && c.value === U(1000, 18) && c.data.toLowerCase().includes(ME.slice(2)));
  const client = { readContract: async ({ functionName, args }) => { if (functionName === "curves") return [0n, 0n]; return [args[0], args[0] / 147_000_000_000_000n]; } };
  const q = await b.quoteCoreIn(client, "USDT", U(1000, 18));
  assert(q.fee === 0n && q.send === U(1000, 18), "no fee on the swap leg");
  assert(q.contractMin === (q.gross * 9900n) / 10000n, "1% slippage");
});
await check("CORE: what can be sent leaves the bridge fee and network fees", () => {
  assert(b.spendableCore(U(1000, 18), U(280, 18), U(1, 17)) === U(1000, 18) - U(280, 18) - U(2, 17) - U(5, 16));
  assert(b.spendableCore(U(100, 18), U(280, 18), 1n) === 0n);
});
await check("CORE: the swapped amount is only what this wallet got of this token", () => {
  const ev = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const OTHER = "0x2222222222222222222222222222222222222222";
  const log = (address, to, n) => ({ address, topics: encodeEventTopics({ abi: ev, eventName: "Transfer", args: { from: OTHER, to } }), data: encodeAbiParameters([{ type: "uint256" }], [n]) });
  const T = b.CORE_TOKENS.USDT.address;
  assert(b.swappedAmount([log(T, ME, 5n), log(T, OTHER, 7n), log(b.CORE_TOKENS.USDC.address, ME, 9n)], T, ME) === 5n);
});
await check("approvals are for the exact amount, and only when needed", () => {
  const r = b.route("bnb", "USDT", false);
  const [a, ...rest] = b.approvals(r, 5n, 0n);
  const d = decodeFunctionData({ abi: erc20Abi, data: a.data });
  assert(!rest.length && same(a.to, r.src.token) && same(d.args[0], r.src.bridge) && d.args[1] === 5n);
  assert(!b.approvals(r, 5n, 5n).length && !b.approvals(b.route("base", "ETH", false), 5n, 0n).length);
  const eth = b.approvals(b.route("ethereum", "USDT", false), 5n, 1n).map((c) => decodeFunctionData({ abi: erc20Abi, data: c.data }).args[1]);
  assert(eth.join() === "0,5", "Ethereum's USDT is reset first");
});
await check("BNB Chain's 18 decimals are cut to the 6 the bridge carries; the rest stays in the wallet", () => {
  const r = b.route("bnb", "USDT", false);
  const { fee, send } = b.split(U("10.123456789", 18), r, 1, ME);
  assert(send % 10n ** 12n === 0n && send + fee <= U("10.123456789", 18) && U("10.123456789", 18) - send - fee < 10n ** 12n);
  assert(b.receives(send, r) === send / 10n ** 12n);
  assert(b.receives(U(5, 6), b.route("bnb", "USDT", true)) === U(5, 18));
  assert(b.receives(U(100, 6), b.route("base", "USDC", true), 50) === U("99.5", 6));
});
await check("Mango's fee: 0.5%, $50 cap, none when tiny, none for its own wallet", () => {
  assert(b.mangoBridgeFee(U(1000, 6), 6, 1, ME) === U(5, 6));
  assert(b.mangoBridgeFee(U(1_000_000, 6), 6, 1, ME) === U(50, 6));
  assert(b.mangoBridgeFee(U(9, 6), 6, 1, ME) === 0n);
  assert(b.mangoBridgeFee(U(100, 18), 18, 2500, ME) === U("0.02", 18), "$50 of ETH");
  assert(b.mangoBridgeFee(U(1000, 6), 6, 1, DEV_FEE_WALLET) === 0n);
  const c = b.feeCall(b.route("base", "USDC", false), 5n);
  assert(c.value === 0n && c.data.toLowerCase().includes(DEV_FEE_WALLET.slice(2)));
  assert(b.feeCall(b.route("base", "ETH", false), 5n).to === DEV_FEE_WALLET);
});
await check("arrival: only when the far end reached this transfer's number, and a refused payout is not called arrived", async () => {
  const r = b.route("base", "USDC", false);
  const node = (got, failed = "0x" + "0".repeat(64)) => ({ readContract: async ({ functionName, args }) => {
    if (functionName === "lzEndpoint") return ME;
    if (functionName === "getInboundNonce") { assert(args[0] === 184 && args[1] === concat([r.src.bridge, b.CORE_SIDE])); return got; }
    return failed;
  } });
  assert(await b.deliveryStatus(node(4n), r, 5n) === "waiting");
  assert(await b.deliveryStatus(node(5n), r, 5n) === "arrived");
  assert(await b.deliveryStatus(node(6n, "0x" + "ab".repeat(32)), r, 5n) === "failed");
});
await check("a transfer's number comes from its own receipt, and other routes' messages are ignored", () => {
  const r = b.route("bnb", "USDT", true);
  const log = (from, to, n) => ({ address: ME, topics: encodeEventTopics({ abi: packet }), data: encodeAbiParameters([{ type: "bytes" }], [encodePacked(["uint64", "uint16", "address", "uint16", "address", "bytes"], [n, from.lz, from.bridge, to.lz, to.bridge, "0x1234"])]) });
  assert(b.sentNumber(r, [log(r.dst, r.src, 4n), log(r.src, r.dst, 942989n)]) === 942989n);
  assert(b.sentNumber(r, [log(r.dst, r.src, 4n)]) === null);
  const newer = (from, to, n) => ({ address: ME, topics: encodeEventTopics({ abi: packetSent }), data: encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }, { type: "uint256" }, { type: "uint256" }], [encodePacked(["uint8", "uint64", "uint32", "bytes32", "uint32", "bytes32", "bytes"], [1, n, from.lz, pad(from.bridge), to.lz, pad(to.bridge), "0x1234"]), "0x", 0n, 0n]) });
  assert(b.sentNumber(r, [newer(r.dst, r.src, 4n), newer(r.src, r.dst, 7n)]) === 7n);
});
await check("contract wallets are recognised, upgraded ordinary wallets are not mistaken for one", () => {
  assert(b.isContractWallet("0x6080") && !b.isContractWallet("0xef0100" + ME.slice(2)) && !b.isContractWallet(undefined) && !b.isContractWallet("0x"));
});
await check("errors in plain words", () => {
  assert(/declined/.test(b.bridgeProblem({ message: "User rejected" }, "ETH")) && /ETH/.test(b.bridgeProblem({ message: "x", cause: { message: "insufficient funds for gas" } }, "ETH")) && b.bridgeProblem(new Error("x"), "ETH") === null);
});
await check("CORE is in every token list of the Bridge and Swap tabs", () => {
  const app = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  const mounts = app.split("<AssetDropdown").slice(1).map((m) => m.slice(0, m.indexOf("/>\n")));
  assert(mounts.length === 6 && mounts.every((m) => m.includes("onCore={")), `${mounts.filter((m) => !m.includes("onCore={")).length} without CORE`);
  assert((readFileSync(new URL("../src/CoreBridgePanel.jsx", import.meta.url), "utf8").match(/\["CORE", /g) ?? []).length === 2);
});
await check("every chain the bridge switches a wallet to is known to the wallet pop-up", () => {
  const src = readFileSync(new URL("../src/appkit.js", import.meta.url), "utf8");
  for (const k of ["core", "polygon", "optimism"]) assert(src.includes(`WALLET_ONLY_EVM_CHAINS.${k}`), k);
});

if (process.argv.includes("--live")) {
  const URLS = { ethereum: "https://ethereum.publicnode.com", base: "https://base.drpc.org", bnb: "https://bsc-dataseed.bnbchain.org", arbitrum: "https://arbitrum.publicnode.com", avalanche: "https://avalanche.publicnode.com/ext/bc/C/rpc", polygon: "https://polygon.publicnode.com", optimism: "https://optimism.publicnode.com" };
  const asked = process.argv.slice(process.argv.indexOf("--live") + 1);
  const chains = Object.entries(b.BRIDGE_CHAINS).filter(([k]) => !asked.length || asked.includes(k));
  const mk = (u) => createPublicClient({ transport: http(u, { batch: { batchSize: 3 }, retryCount: 4, retryDelay: 400, timeout: 8000 }) });
  const core = mk("https://rpc.coredao.org");
  await Promise.all(chains.map(([chain, c]) => check(`live: ${chain}`, async () => {
    const client = mk(URLS[chain]);
    assert((await client.getChainId()) === c.chainId, "wrong chain");
    const [there, here] = await Promise.all([
      client.readContract({ address: c.bridge, abi: b.lzAbi, functionName: "trustedRemoteLookup", args: [b.CORE_LZ_ID] }),
      core.readContract({ address: b.CORE_SIDE, abi: b.lzAbi, functionName: "trustedRemoteLookup", args: [c.lz] }),
    ]);
    assert(same(there, concat([b.CORE_SIDE, c.bridge])) && same(here, concat([c.bridge, b.CORE_SIDE])), "the two ends don't point at each other");
    const said = [];
    for (const [sym, [token, decimals]] of Object.entries(c.tokens)) {
      const inn = b.route(chain, sym, false), out = b.route(chain, sym, true);
      const [ok, d, remote, coreD, inFee, outFee, exit] = await Promise.all([
        client.readContract({ address: c.bridge, abi: b.originAbi, functionName: "supportedTokens", args: [token] }),
        client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
        core.readContract({ address: b.CORE_SIDE, abi: b.wrappedAbi, functionName: "localToRemote", args: [b.CORE_TOKENS[sym].address, c.lz] }),
        core.readContract({ address: b.CORE_TOKENS[sym].address, abi: erc20Abi, functionName: "decimals" }),
        b.readBridgeFee(client, inn, b.CORE_DROP, ME), b.readBridgeFee(core, out, 0n, ME), b.readExit(core, out),
      ]);
      assert(ok && d === decimals && coreD === b.CORE_TOKENS[sym].decimals && same(remote, token), `${sym} doesn't match`);
      assert(inFee > 0n && outFee > 0n);
      said.push(`${sym} in ${Number(formatUnits(inFee, 18)).toPrecision(3)} ${c.gas}, out ${Math.round(Number(formatUnits(outFee, 18)))} CORE, there ${Math.round(Number(formatUnits(exit.available, coreD)) * 100) / 100}`);
    }
    console.log(`  ${chain}: ${said.join("; ")}`);
  })));
  // The latest real transfer that left Core on each route must be recognised as arrived.
  const left = parseAbi(["event UnwrapToken(address localToken, address remoteToken, uint16 remoteChainId, address to, uint256 amount)"]);
  const head = await core.getBlockNumber();
  const logs = (await Promise.all(Array.from({ length: 50 }, (_, i) => core.getLogs({ address: b.CORE_SIDE, event: left[0], fromBlock: head - BigInt((i + 1) * 5000) + 1n, toBlock: head - BigInt(i * 5000) }).catch(() => [])))).flat();
  await Promise.all(chains.map(([chain, c]) => check(`live: arrival on ${chain}`, async () => {
    const last = logs.filter((l) => l.args.remoteChainId === c.lz).sort((x, y) => Number(y.blockNumber - x.blockNumber))[0];
    if (!last) return;
    const r = b.route(chain, "USDC", true);
    const number = b.sentNumber(r, (await core.getTransactionReceipt({ hash: last.transactionHash })).logs);
    const status = await b.deliveryStatus(mk(URLS[chain]), r, number);
    console.log(`  ${chain}: transfer ${number} ${status}`);
    assert(status === "arrived", `${number} ${status}`);
  })));
  // A real ETH transfer, tried out without sending it.
  if (chains.some(([k]) => k === "ethereum")) await check("live: bridgeETH on Ethereum", async () => {
    const client = mk(URLS.ethereum), r = b.route("ethereum", "ETH", false), rich = "0x00000000219ab540356cBB839Cbe05303d7705Fa";
    const call = b.bridgeCall(r, { send: U("0.01", 18), lzFee: await b.readBridgeFee(client, r, b.CORE_DROP, ME), drop: b.CORE_DROP, wallet: ME });
    await client.call({ account: rich, ...call });
  });
}

console.log(`${passed}/${passed + failures.length} checks passed`);
if (failures.length) { for (const f of failures) console.log(`FAIL ${f}`); process.exit(1); }
