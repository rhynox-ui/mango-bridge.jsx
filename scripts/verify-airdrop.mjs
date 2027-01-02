// Checks the $MANGO airdrop's list, address and transactions (src/airdrop.js).
// The contract itself is tested on a fork of Core: contracts/airdrop/test.mjs.
import { readFileSync } from "node:fs";
import { decodeFunctionData, getAddress, parseUnits } from "viem";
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
await check("once a wallet is in the contract, or claiming is open, only the contract answers", async () => {
  const d = (open) => ({ deployed: true, open });
  assert((await a.readWallet(fake({ entries: [0n, true, false] }), A, d(false))).amount === 0n, "removed wallet");
  assert((await a.readWallet(fake({ entries: [0n, false, false] }), A, d(false))).amount === E(7500), "not loaded yet");
  assert((await a.readWallet(fake({ entries: [0n, false, false] }), A, d(true))).amount === 0n, "open");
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
await check("the list is split into batches that carry every wallet", () => {
  const calls = a.allocationCalls(a.LIST.map((wallet) => ({ wallet, amount: E(7500) }))).map(decode);
  assert(calls.every((c) => c.functionName === "setAllocations" && c.args[0].length <= a.BATCH && c.args[1].length === 1));
  assert(calls.flatMap((c) => c.args[0]).map((w) => w.toLowerCase()).join() === a.LIST.join());
  const mixed = decode(a.allocationCalls([{ wallet: A, amount: 1n }, { wallet: X, amount: 2n }])[0]);
  assert(mixed.args[1].join() === "1,2");
});
await check("claim, open and close call the contract", () => {
  assert(decode(a.claimCall()).functionName === "claim" && a.claimCall().to === a.AIRDROP_ADDRESS);
  assert(decode(a.setOpenCall(true)).args[0] === true && decode(a.setOpenCall(false)).args[0] === false);
});
await check("the page is its own file, and only the docs link to it", () => {
  assert(/airdrop\.html/.test(read("../vite.config.js")) && /noindex/.test(read("../airdrop.html")));
  assert((read("../src/App.jsx").match(/href="\/airdrop"/g) ?? []).length === 1);
});

console.log(`${passed}/${passed + failures.length} checks passed`);
if (failures.length) { for (const f of failures) console.log(`FAIL ${f}`); process.exit(1); }
