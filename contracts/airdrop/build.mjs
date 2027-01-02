// Compiles MangoAirdrop.sol into src/airdropContract.json.
// Run with solc 0.8.28 and OpenZeppelin Contracts 5.6.1 in one node_modules folder:
//   MODULES=/path/to/node_modules node contracts/airdrop/build.mjs
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";

const solc = createRequire(import.meta.url)(`${process.env.MODULES}/solc`);
if (!solc.version().startsWith("0.8.28")) throw new Error(`solc 0.8.28 needed, found ${solc.version()}`);
const here = (p) => new URL(p, import.meta.url);
const input = {
  language: "Solidity",
  sources: { "MangoAirdrop.sol": { content: readFileSync(here("MangoAirdrop.sol"), "utf8") } },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris", metadata: { bytecodeHash: "none" }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const find = (path) => ({ contents: readFileSync(`${process.env.MODULES}/${path}`, "utf8") });
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: find }));
for (const e of out.errors ?? []) console.log(e.formattedMessage);
const c = out.contracts["MangoAirdrop.sol"].MangoAirdrop;
writeFileSync(here("../../src/airdropContract.json"), `${JSON.stringify({ abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` })}\n`);
console.log("bytes", c.evm.bytecode.object.length / 2);
