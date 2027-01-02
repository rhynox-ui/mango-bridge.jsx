// Checks the $MANGO airdrop's list, address and transactions (src/airdrop.js).
// The contract itself is tested on a fork of Core: contracts/airdrop/test.mjs.
import { readFileSync } from "node:fs";
import { decodeFunctionData, getAddress, parseUnits, toFunctionSelector } from "viem";
import * as a from "../src/airdrop.js";

let passed = 0;
const failures = [];
const assert = (ok, why = "assertion failed") => { if (!ok) throw new Error(why); };
const check = async (name, fn) => { try { await fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); } };
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const A = a.LIST[0];
const X = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const E = (n) => parseUnits(String(n), 18);
const decode = (c) => decodeFunctionData({ abi: a.AIRDROP_ABI, data: c.data });
const fake = (answers, code = "0x01") => ({ getCode: async () => code, readContract: async ({ functionName }) => answers[functionName] });

await check("every listed wallet is a real address, once, in lower case, with 7,500 each", () => {
  assert(a.LIST.length >= 377 && new Set(a.LIST).size === a.LIST.length);
  assert(a.LIST.every((w) => a.cleanAddress(w) === w) && a.LIST_AMOUNT === E(7500));
});
await check("the owner is the admin wallet, and is part of the contract's address", () => {
  assert(a.AIRDROP_ADMIN === "0x7215b29119821a4973594023bb17294a78180666");
  assert(a.deployCall().data.endsWith(a.AIRDROP_ADMIN.slice(2)));
  assert(getAddress(a.AIRDROP_ADDRESS) === a.AIRDROP_ADDRESS);
});
await check("addresses are accepted with spaces or wrong capitals, and refused when incomplete", () => {
  assert(a.cleanAddress(` ${A.toUpperCase().replace("0X", "0x")} `) === A);
  assert(!a.cleanAddress("0x12") && !a.cleanAddress("") && !a.cleanAddress(`${A}0`));
});
await check("before the contract exists the built-in list answers", async () => {
  const drop = await a.readDrop(fake({}, null));
  assert(drop.deployed === false && drop.open === false);
  assert((await a.readWallet(fake({}), A, drop)).amount === E(7500) && (await a.readWallet(fake({}), X, drop)).amount === 0n);
});
const listed = (rows, open) => { const entries = new Map(rows); return { deployed: true, open, entries, tree: a.merkleTree(entries) }; };
await check("once a wallet is in the contract, or claiming is open, only the contract answers", async () => {
  const c = fake({ hasClaimed: false });
  assert((await a.readWallet(c, A, listed([[A, 0n]], false))).amount === 0n, "removed wallet");
  assert((await a.readWallet(c, A, listed([], false))).amount === E(7500), "not loaded yet");
  assert((await a.readWallet(c, A, listed([], true))).amount === 0n, "open");
  const r = await a.readWallet(fake({ hasClaimed: true }), A, listed([[A, 5n]], true));
  assert(r.amount === 5n && r.claimed === true);
});
await check("the tree is the one OpenZeppelin's StandardMerkleTree makes", () => {
  const t = a.merkleTree(new Map([[A, E(7500)], [X, E(1)], [a.LIST[1], 0n], [a.LIST[2], E(3)]]));
  assert(t.root === "0x2af47f830a148c67c1de8f7ca6e7a42c6b63fa5a242d553743dd00c0e82f5117", t.root);
  assert(t.total === E(7504) && t.proof(A).join() === "0x48b89d46ac36bc91cff52fda8f367663966eeb47da22a76a3f52c1ed976504ee,0xad331ef0f626ba9933b16f214148757da246112bbcd2cf6fba1aa152bb6cb5b4" && t.proof(a.LIST[1]) === null, t.proof(A).join());
});
await check("pasted lists: own amounts, the standard amount, doubles, and lines that can't be read", () => {
  const { rows, bad } = a.parseList(`${A}\n\n${X} 10000\n${A},5\n0x123\nhello\n${X} -1\n${X} 1 2`, "7500");
  assert(rows.length === 2 && rows[0].amount === E(5) && rows[1].amount === E(10000) && bad.length === 4, JSON.stringify(bad));
});
await check("only real changes are sent; claimed wallets are left alone", () => {
  const on = [{ wallet: A, amount: E(7500), claimed: false }, { wallet: X, amount: E(1), claimed: true }];
  assert(a.changedRows([{ wallet: A, amount: E(7500) }, { wallet: X, amount: E(9) }], on).length === 0);
  assert(a.changedRows([{ wallet: A, amount: 0n }], on).length === 1 && a.changedRows([{ wallet: a.LIST[1], amount: 0n }], on).length === 0);
});
await check("the first load: the list plus what the owner pasted, each wallet once, pasted amounts win", () => {
  const sum = (r) => r.reduce((t, x) => t + x.amount, 0n);
  assert(a.toLoad([], []).length === a.LIST.length);
  const r = a.toLoad([{ wallet: X, amount: E(7500) }, { wallet: A, amount: E(10000) }, { wallet: a.LIST[1], amount: 0n }], []);
  assert(r.length === a.LIST.length && new Set(r.map((x) => x.wallet)).size === r.length);
  assert(r.find((x) => x.wallet === A).amount === E(10000) && r.find((x) => x.wallet === X).amount === E(7500) && !r.some((x) => x.wallet === a.LIST[1]));
  const on = a.LIST.slice(5).map((wallet) => ({ wallet, amount: E(7500), claimed: false }));
  const rest = a.toLoad([{ wallet: a.LIST[9], amount: E(7500) }, { wallet: a.LIST[8], amount: E(1) }], on);
  assert(rest.length === 6 && sum(rest) === E(5 * 7500 + 1), `${rest.length}`);
});
await check("loading and changing the list: the published list, its root and its total agree at every step", () => {
  const rows = Array.from({ length: 950 }, (_, i) => ({ wallet: `0x${(i + 1).toString(16).padStart(40, "0")}`, amount: E(i % 3 ? 7500 : 12.5) }));
  const first = [{ wallet: A, amount: E(7500) }, { wallet: rows[0].wallet, amount: E(1) }];
  let data = decode(a.listCalls(first)[0]).args[2];
  const calls = a.listCalls(rows, a.unpackList(data)).map(decode);
  assert(calls.length === 3);
  for (const { functionName, args: [root, total, changes] } of calls) {
    data += changes.slice(2);
    const t = a.merkleTree(a.unpackList(data));
    assert(functionName === "setList" && t.root === root && t.total === total);
  }
  const all = a.unpackList(data);
  assert(all.size === 951 && all.get(A) === E(7500) && all.get(rows[0].wallet) === E(12.5));
  const gone = decode(a.listCalls([{ wallet: A, amount: 0n }], new Map([[A, 1n]]))[0]);
  assert(gone.args[1] === 0n && gone.args[0] === a.merkleTree(new Map()).root, "emptied list");
  assert(a.BATCH * 7_400 * 3.06 * 75e9 < 0.9e18, "a part could go over the 1 CORE fee cap of Core's RPC");
});
await check("a list that doesn't match its root is not shown", async () => {
  const rows = [{ wallet: A, amount: E(7500) }];
  const [root, total, listData] = decode(a.listCalls(rows)[0]).args;
  const has = { owner: a.AIRDROP_ADMIN, token: `0x${"0".repeat(40)}`, isOpen: false, unclaimed: total, totalClaimed: 0n, claimedCount: 0, merkleRoot: root, listData };
  assert((await a.readDrop(fake(has))).entries.get(A) === E(7500));
  let refused = false;
  await a.readDrop(fake({ ...has, merkleRoot: `0x${"12".repeat(32)}` })).catch(() => { refused = true; });
  assert(refused);
});
await check("claim, open and close call the contract", () => {
  const d = listed([[A, E(7500)], [X, E(1)]], true);
  const c = decode(a.claimCall(d, A));
  assert(c.functionName === "claim" && a.claimCall(d, A).to === a.AIRDROP_ADDRESS && c.args[0] === E(7500) && c.args[1][0] === a.leafOf(X, E(1)));
  assert(decode(a.setOpenCall(true)).args[0] === true && decode(a.setOpenCall(false)).args[0] === false);
});
await check("the contract's refusals are explained", () => {
  for (const e of a.AIRDROP_ABI.filter((x) => x.type === "error" && ["BadProof", "AlreadyClaimed", "ClaimsAreClosed", "NotEnoughTokens", "OwnableUnauthorizedAccount", "SafeERC20FailedOperation"].includes(x.name)))
    assert(!/Something went wrong/.test(a.airdropProblem(new Error(`reverted ${toFunctionSelector(`${e.name}(${e.inputs.map((i) => i.type)})`)}`))), e.name);
});
await check("the page is its own file, and only the docs link to it", () => {
  assert(/airdrop\.html/.test(read("../vite.config.js")) && /noindex/.test(read("../airdrop.html")));
  assert((read("../src/App.jsx").match(/href="\/airdrop"/g) ?? []).length === 1);
});
await check("a transaction Core never received is reported, a mined or slow one is not", async () => {
  const no = async () => { throw new Error("not found"); };
  const t = { patience: 20, limit: 80, every: 5 };
  const why = (c) => a.confirmed(c, "0x1", t).then((r) => r.status, a.airdropProblem);
  assert(/never reached Core/.test(await why({ getTransactionReceipt: no, getTransaction: no })));
  assert(/taking long/.test(await why({ getTransactionReceipt: no, getTransaction: async () => ({}) })));
  let n = 0;
  assert((await why({ getTransactionReceipt: async () => { if (++n < 3) throw new Error("not yet"); return { status: "success" }; }, getTransaction: no })) === "success");
});

console.log(`${passed}/${passed + failures.length} checks passed`);
if (failures.length) { for (const f of failures) console.log(`FAIL ${f}`); process.exit(1); }
