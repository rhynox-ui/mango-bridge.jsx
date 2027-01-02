// Every swap approves exactly what it spends, never an unlimited amount, so
// nothing is left for a contract to take later. The cost is an approval
// prompt on each trade.

const ERC20 = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
];
const PERMIT2 = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "token", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "spender", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }], outputs: [] },
];

export const PERMIT2_TTL_SECONDS = 30 * 60;

/** `io` is { read, write, wait }: wagmi's actions in the app, a test wallet in checks. */
export async function approveExact(io, { chainId, account, token, spender, amount }) {
  const current = await io.read({ address: token, abi: ERC20, functionName: "allowance", args: [account, spender], chainId });
  if (current >= amount) return;
  const approve = async (n) => io.wait({ hash: await io.write({ address: token, abi: ERC20, functionName: "approve", args: [spender, n], chainId }), chainId });
  // USDT refuses to change one non-zero approval into another.
  if (current > 0n) await approve(0n);
  await approve(amount);
}

/** Lets `spender` pull exactly `amount` through Permit2, for a short time. */
export async function approveExactViaPermit2(io, { chainId, account, token, permit2, spender, amount }) {
  await approveExact(io, { chainId, account, token, spender: permit2, amount });
  const [allowed, expiration] = await io.read({ address: permit2, abi: PERMIT2, functionName: "allowance", args: [account, token, spender], chainId });
  const now = Math.floor(Date.now() / 1000);
  // A minute of margin, so it can't run out while the swap is being confirmed.
  if (allowed >= amount && expiration > now + 60) return;
  const hash = await io.write({ address: permit2, abi: PERMIT2, functionName: "approve", args: [token, spender, amount, now + PERMIT2_TTL_SECONDS], chainId });
  await io.wait({ hash, chainId });
}
