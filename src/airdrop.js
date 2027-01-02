// src/airdrop.js
//
// The $MANGO airdrop: where its contract lives, who is on the list, and every
// transaction the claim page and its admin panel send. Logic only, no React.
//
// The contract is deployed through the standard CREATE2 deployer, so its address
// follows from the code and the owner below and is known before it exists.
// Whoever deploys it, the owner is the same wallet.
//
// Once a wallet is in the contract, the contract decides. The built-in list only
// answers for wallets that haven't been loaded into it yet.

import { concat, encodeDeployData, encodeFunctionData, formatUnits, getAddress, getContractAddress, isAddress, keccak256, parseAbi, parseUnits, toHex } from "viem";
import { erc20Abi } from "./coreChain.js";
import contract from "./airdropContract.json" with { type: "json" };
import builtIn from "./airdropList.json" with { type: "json" };

export const AIRDROP_ADMIN = "0x7215b29119821a4973594023bb17294a78180666";
export const AIRDROP_ABI = contract.abi;
export const DECIMALS = 18; // every memeko token has 18
/** Wallets per transaction: about a third of a Core block. */
export const BATCH = 190;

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

/** What the contract says about itself; `deployed: false` before it exists. */
export async function readDrop(client) {
  if (!(await client.getCode({ address: AIRDROP_ADDRESS }))) return { deployed: false, open: false };
  const [owner, token, open, unclaimed, totalClaimed, claimedCount, walletCount] = await Promise.all(["owner", "token", "isOpen", "unclaimed", "totalClaimed", "claimedCount", "walletCount"].map((f) => read(client, f)));
  const hasToken = BigInt(token) !== 0n;
  const [balance, symbol] = hasToken
    ? await Promise.all([client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [AIRDROP_ADDRESS] }), client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "?")])
    : [0n, null];
  return { deployed: true, owner: owner.toLowerCase(), token: hasToken ? token : null, symbol, balance, open, unclaimed, totalClaimed, claimedCount: Number(claimedCount), walletCount: Number(walletCount) };
}

/** { amount, claimed } for one wallet. */
export async function readWallet(client, address, drop) {
  const wallet = cleanAddress(address);
  const own = { amount: LISTED.has(wallet) ? LIST_AMOUNT : 0n, claimed: false };
  if (!drop.deployed) return own;
  const [amount, listed, claimed] = await read(client, "entries", [wallet]);
  return listed || drop.open ? { amount, claimed } : own;
}

/** The whole list as the contract has it. */
export async function readList(client, count) {
  const starts = Array.from({ length: Math.ceil(count / 500) }, (_, i) => i * 500);
  const parts = await Promise.all(starts.map((s) => read(client, "list", [BigInt(s), 500n])));
  return parts.flatMap(([wallets, amounts, claimed]) => wallets.map((w, i) => ({ wallet: w.toLowerCase(), amount: amounts[i], claimed: claimed[i] })));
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

// ---- transactions: { to, data }

const call = (functionName, args = []) => ({ to: AIRDROP_ADDRESS, data: encodeFunctionData({ abi: AIRDROP_ABI, functionName, args }) });
export const deployCall = () => ({ to: DEPLOYER, data: concat([SALT, INIT_CODE]) });
export const claimCall = () => call("claim");
export const setTokenCall = (token) => call("setToken", [getAddress(token.toLowerCase())]);
export const setOpenCall = (open) => call("setOpen", [open]);
export const withdrawCall = (token, amount) => call("withdraw", [token, amount]);
export const depositCall = (token, amount) => ({ to: token, data: encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [AIRDROP_ADDRESS, amount] }) });
export function allocationCalls(rows) {
  const calls = [];
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    const same = part.every((r) => r.amount === part[0].amount);
    calls.push(call("setAllocations", [part.map((r) => r.wallet), same ? [part[0].amount] : part.map((r) => r.amount)]));
  }
  return calls;
}

const REASONS = {
  ClaimsAreClosed: "Claiming is not open.",
  AlreadyClaimed: "This wallet already claimed.",
  NothingToClaim: "This wallet has nothing to claim.",
  NotEnoughTokens: "The contract does not hold enough tokens for everyone yet. Deposit first.",
  NoToken: "Set the token first.",
  ClaimsAreOpen: "Close claiming first.",
  ClaimsStarted: "Wallets have already claimed this token, so it can't be changed.",
  BadAddress: "That address is not a token contract on Core.",
  TransferFailed: "The token refused the transfer.",
  NotOwner: "Only the admin wallet can do this.",
};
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
const selectorOf = (name) => keccak256(toHex(`${name}()`)).slice(0, 10);
