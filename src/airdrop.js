// src/airdrop.js
//
// The $MANGO airdrop: where its contract lives, who is on the list, and every
// transaction the claim page and its admin panel send. Logic only, no React.
//
// The contract is deployed through the standard CREATE2 deployer, so its address
// follows from the code and the owner below and is known before it exists.
// Whoever deploys it, the owner is the same wallet.
//
// A standard Merkle airdrop: the contract keeps the root of the list, a claim
// carries the proof. The list is published in the contract too, so the page
// needs no server to build proofs.
//
// Once a wallet is in the contract, the contract decides. The built-in list only
// answers for wallets that haven't been loaded into it yet.

import { concat, encodeAbiParameters, encodeDeployData, encodeFunctionData, encodePacked, formatUnits, getAddress, getContractAddress, isAddress, keccak256, parseAbi, parseUnits, toHex } from "viem";
import { erc20Abi } from "./coreChain.js";
import contract from "./airdropContract.json" with { type: "json" };
import builtIn from "./airdropList.json" with { type: "json" };

export const AIRDROP_ADMIN = "0x7215b29119821a4973594023bb17294a78180666";
export const AIRDROP_ABI = contract.abi;
export const DECIMALS = 18; // every memeko token has 18
/**
 * Wallets per transaction. Core's public RPC refuses a transaction whose
 * highest possible fee (gas limit x gas price) is above 1 CORE, and some
 * wallets set the gas limit to three times what is needed. 400 wallets use
 * about 3M gas, so even tripled at 75 gwei they stay near 0.7 CORE.
 */
export const BATCH = 400;

const DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = keccak256(toHex("mango-airdrop-1"));
const INIT_CODE = encodeDeployData({ abi: AIRDROP_ABI, bytecode: contract.bytecode, args: [AIRDROP_ADMIN] });
export const AIRDROP_ADDRESS = getContractAddress({ opcode: "CREATE2", from: DEPLOYER, salt: SALT, bytecode: INIT_CODE });

export const LIST_AMOUNT = parseUnits(builtIn.amount, DECIMALS);
export const LIST = builtIn.wallets;
const LISTED = new Set(LIST);

export const amountText = (raw) => Number(formatUnits(raw, DECIMALS)).toLocaleString("en-US", { maximumFractionDigits: 4 });
const read = (client, functionName, args = []) => client.readContract({ address: AIRDROP_ADDRESS, abi: AIRDROP_ABI, functionName, args });

/** A pasted address in lower case, or null. Wrong capitals are accepted: many lists have them. */
export function cleanAddress(text) {
  const a = String(text ?? "").trim().toLowerCase();
  return isAddress(a) ? a : null;
}

// ---- the list and its Merkle tree, the same as OpenZeppelin's StandardMerkleTree

const EMPTY_ROOT = `0x${"ff".repeat(32)}`; // nobody can prove being on it
const pairHash = (a, b) => keccak256(a < b ? concat([a, b]) : concat([b, a]));
export const leafOf = (wallet, amount) => keccak256(keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [wallet, amount])));

/** `entries`: a Map of wallet to amount; zero amounts are not on the list. */
export function merkleTree(entries) {
  const leaves = [...entries].filter(([, amount]) => amount > 0n).map(([w, amount]) => leafOf(w, amount)).sort();
  if (!leaves.length) return { root: EMPTY_ROOT, total: 0n, proof: () => null };
  const tree = new Array(2 * leaves.length - 1);
  leaves.forEach((leaf, i) => { tree[tree.length - 1 - i] = leaf; });
  for (let i = tree.length - 1 - leaves.length; i >= 0; i--) tree[i] = pairHash(tree[2 * i + 1], tree[2 * i + 2]);
  return {
    root: tree[0],
    total: [...entries.values()].reduce((a, b) => a + b, 0n),
    proof(wallet) {
      const amount = entries.get(wallet);
      if (!amount) return null;
      const out = [];
      for (let i = tree.lastIndexOf(leafOf(wallet, amount)); i > 0; i = (i - 1) >> 1) out.push(tree[i % 2 ? i + 1 : i - 1]);
      return out;
    },
  };
}

/** What setList publishes: address (20 bytes) and amount (12 bytes) per wallet. */
export const packList = (rows) => concat(rows.map((r) => encodePacked(["address", "uint96"], [r.wallet, r.amount])));
export function unpackList(data) {
  const entries = new Map();
  for (let i = 2; i < data.length; i += 64) entries.set(`0x${data.slice(i, i + 40).toLowerCase()}`, BigInt(`0x${data.slice(i + 40, i + 64)}`));
  return entries;
}

// The last list read, by its root, so a check doesn't download it again.
const lists = new Map();
async function listOf(client, root) {
  if (BigInt(root) === 0n) return { entries: new Map(), tree: null };
  if (!lists.has(root)) {
    const entries = unpackList(await read(client, "listData"));
    const tree = merkleTree(entries);
    // Happens for a moment when the list changes between the two reads.
    if (tree.root !== root) throw new Error("The list doesn't match its root yet.");
    lists.clear();
    lists.set(root, { entries, tree });
  }
  return lists.get(root);
}

/** What the contract says about itself; `deployed: false` before it exists. */
export async function readDrop(client) {
  if (!(await client.getCode({ address: AIRDROP_ADDRESS }))) return { deployed: false, open: false };
  const [owner, token, open, unclaimed, totalClaimed, claimedCount, root] = await Promise.all(["owner", "token", "isOpen", "unclaimed", "totalClaimed", "claimedCount", "merkleRoot"].map((f) => read(client, f)));
  const { entries, tree } = await listOf(client, root);
  const hasToken = BigInt(token) !== 0n;
  const [balance, symbol] = hasToken
    ? await Promise.all([client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [AIRDROP_ADDRESS] }), client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "?")])
    : [0n, null];
  return { deployed: true, owner: owner.toLowerCase(), token: hasToken ? token : null, symbol, balance, open, unclaimed, totalClaimed, claimedCount: Number(claimedCount), root, entries, tree };
}

/** { amount, claimed } for one wallet. */
export async function readWallet(client, address, drop) {
  const wallet = cleanAddress(address);
  const own = { amount: LISTED.has(wallet) ? LIST_AMOUNT : 0n, claimed: false };
  if (!drop.deployed) return own;
  if (!drop.entries.has(wallet) && !drop.open) return own;
  return { amount: drop.entries.get(wallet) ?? 0n, claimed: await read(client, "hasClaimed", [wallet]) };
}

/** The whole list as the contract has it, with who claimed. */
export async function readList(client, drop) {
  const rows = [...drop.entries].map(([wallet, amount]) => ({ wallet, amount }));
  const out = [];
  for (let i = 0; i < rows.length; i += 500) {
    const part = rows.slice(i, i + 500);
    const claimed = await read(client, "claimedOf", [part.map((r) => r.wallet)]);
    out.push(...part.map((r, k) => ({ ...r, claimed: claimed[k] })));
  }
  return out;
}

/**
 * Reads pasted lines: an address, or an address and an amount ("0x… 7500",
 * "0x…,7500"). Lines without an amount get `standard`. A wallet counts once;
 * its last line wins.
 */
export function parseList(text, standard) {
  const rows = new Map();
  const bad = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [first, second, ...more] = line.trim().split(/[\s,;]+/).filter(Boolean);
    const wallet = cleanAddress(first);
    const amount = second ?? standard;
    if (!wallet || more.length || !/^\d{1,15}(\.\d{1,18})?$/.test(amount ?? "")) { bad.push(line.trim()); continue; }
    rows.set(wallet, parseUnits(amount, DECIMALS));
  }
  return { rows: [...rows].map(([wallet, amount]) => ({ wallet, amount })), bad };
}

/** The rows that differ from what the contract already has. */
export function changedRows(rows, onChain) {
  const has = new Map(onChain.map((e) => [e.wallet, e]));
  return rows.filter(({ wallet, amount }) => { const e = has.get(wallet); return e ? !e.claimed && e.amount !== amount : amount > 0n; });
}

/** What still has to be loaded: the built-in list plus the pasted wallets. A pasted amount wins. */
export function toLoad(pasted, onChain) {
  const known = new Set(onChain.map((e) => e.wallet));
  const rows = new Map(LIST.filter((w) => !known.has(w)).map((w) => [w, LIST_AMOUNT]));
  for (const { wallet, amount } of pasted) if (rows.has(wallet)) { if (amount > 0n) rows.set(wallet, amount); else rows.delete(wallet); }
  for (const { wallet, amount } of changedRows(pasted.filter((r) => !rows.has(r.wallet) && (known.has(r.wallet) || !LISTED.has(r.wallet))), onChain)) rows.set(wallet, amount);
  return [...rows].map(([wallet, amount]) => ({ wallet, amount }));
}

// ---- transactions: { to, data }

const call = (functionName, args = []) => ({ to: AIRDROP_ADDRESS, data: encodeFunctionData({ abi: AIRDROP_ABI, functionName, args }) });
export const deployCall = () => ({ to: DEPLOYER, data: concat([SALT, INIT_CODE]) });
export const claimCall = (drop, wallet) => call("claim", [drop.entries.get(wallet), drop.tree.proof(wallet)]);
export const setTokenCall = (token) => call("setToken", [getAddress(token.toLowerCase())]);
export const setOpenCall = (open) => call("setOpen", [open]);
export const withdrawCall = (token, amount) => call("withdraw", [token, amount]);
export const depositCall = (token, amount) => ({ to: token, data: encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [AIRDROP_ADDRESS, amount] }) });
/** Adds `rows` to the list the contract has. Every step leaves a complete, valid list behind. */
export function listCalls(rows, onChain = new Map()) {
  const entries = new Map(onChain);
  const calls = [];
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    for (const r of part) entries.set(r.wallet, r.amount);
    const { root, total } = merkleTree(entries);
    calls.push(call("setList", [root, total, packList(part)]));
  }
  return calls;
}

const REASONS = {
  ClaimsAreClosed: "Claiming is not open.",
  AlreadyClaimed: "This wallet already claimed.",
  BadProof: "The list has just changed. Check your wallet again.",
  NotEnoughTokens: "The contract does not hold enough tokens for everyone yet. Deposit first.",
  NoToken: "Set the token first.",
  ClaimsAreOpen: "Close claiming first.",
  ClaimsStarted: "Wallets have already claimed this token, so it can't be changed.",
  BadAddress: "That address is not a token contract on Core.",
  SafeERC20FailedOperation: "The token refused the transfer.",
  OwnableUnauthorizedAccount: "Only the admin wallet can do this.",
};
/**
 * Waits for a sent transaction. Some wallets hand back a hash even when Core
 * refused the transaction, so one Core has never heard of is reported after
 * `patience` instead of being waited for.
 */
export async function confirmed(client, hash, { patience = 45_000, limit = 180_000, every = 3_000 } = {}) {
  const start = Date.now();
  let seen = false;
  while (Date.now() - start < limit) {
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
    if (receipt) return receipt;
    if (!seen) seen = Boolean(await client.getTransaction({ hash }).catch(() => null));
    if (!seen && Date.now() - start > patience) break;
    await new Promise((r) => setTimeout(r, every));
  }
  const e = new Error("not confirmed");
  e.shortMessage = seen
    ? "Core is taking long to confirm this. Wait a minute, then reload the page."
    : "This transaction never reached Core, so nothing was charged. If your wallet still shows it as pending, cancel it there, then try again.";
  throw e;
}
/** A plain sentence for what went wrong. */
export function airdropProblem(e) {
  const text = [];
  for (let x = e; x; x = x.cause) text.push(x.data?.errorName ?? "", x.message ?? "");
  const all = text.join(" ");
  if (/user (rejected|denied)|rejected the request/i.test(all)) return "You declined in your wallet. Nothing was sent.";
  for (const [name, line] of Object.entries(REASONS)) if (all.includes(name) || all.includes(selectorOf(name))) return line;
  if (/insufficient funds|exceeds the balance|doesn't have enough funds/i.test(all)) return "You need a little CORE in this wallet for the network fee.";
  return e?.shortMessage || "Something went wrong. Try again in a moment.";
}
const ARGS = { OwnableUnauthorizedAccount: "address", SafeERC20FailedOperation: "address" };
const selectorOf = (name) => keccak256(toHex(`${name}(${ARGS[name] ?? ""})`)).slice(0, 10);
