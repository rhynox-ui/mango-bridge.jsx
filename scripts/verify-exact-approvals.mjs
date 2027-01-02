// Swaps approve exactly what they spend. Run: node scripts/verify-exact-approvals.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { approveExact, approveExactViaPermit2, PERMIT2_TTL_SECONDS } from "../src/exactApproval.js";

const now = () => Math.floor(Date.now() / 1000);
function wallet({ erc20 = 0n, permit = [0n, 0, 0] } = {}) {
  const sent = [];
  return { sent, io: {
    read: async (c) => (c.args.length === 2 ? erc20 : permit),
    write: async (c) => { sent.push(c.args); return "0x1"; },
    wait: async () => {},
  } };
}
const base = { chainId: 1, account: "A", token: "T", amount: 50n };
let n = 0;
const check = async (name, fn) => { await fn(); n += 1; console.log("ok", name); };

await check("approves the exact amount", async () => { const w = wallet(); await approveExact(w.io, { ...base, spender: "S" }); assert.deepEqual(w.sent, [["S", 50n]]); });
await check("asks for nothing when enough is approved", async () => { const w = wallet({ erc20: 50n }); await approveExact(w.io, { ...base, spender: "S" }); assert.equal(w.sent.length, 0); });
await check("clears a smaller old approval first (USDT)", async () => { const w = wallet({ erc20: 9n }); await approveExact(w.io, { ...base, spender: "S" }); assert.deepEqual(w.sent, [["S", 0n], ["S", 50n]]); });
await check("Permit2 gets the exact amount for a short time", async () => {
  const w = wallet(); await approveExactViaPermit2(w.io, { ...base, permit2: "P", spender: "R" });
  assert.deepEqual(w.sent[0], ["P", 50n]); assert.deepEqual(w.sent[1].slice(0, 3), ["T", "R", 50n]);
  assert.ok(Math.abs(w.sent[1][3] - now() - PERMIT2_TTL_SECONDS) < 5);
});
await check("an expired Permit2 approval is renewed", async () => { const w = wallet({ erc20: 50n, permit: [50n, now() - 1, 0] }); await approveExactViaPermit2(w.io, { ...base, permit2: "P", spender: "R" }); assert.equal(w.sent.length, 1); });
await check("no source file asks for an unlimited approval", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of readdirSync(dir, { recursive: true }).filter((f) => /\.jsx?$/.test(f)))
    assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /MAX_UINT|maxUint(160|256)|2n\s*\*\*\s*(160|256)n/, f);
});
console.log(`${n}/6 checks passed`);
