// src/CoreSwapPanel.jsx
//
// The Core tab: buy and sell any Core token with CORE, from the connected
// wallet. Prices and transactions come from coreChain.js; the form is built
// from the same controls as Swap on every other chain (swapUi.jsx).
//
// The price is read again right before signing, a sell approves exactly the
// amount being sold, and a trade that would fail is caught before the wallet
// opens. Mango's fee is its own transaction, sent only after the trade worked.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPublicClient, formatUnits, http, parseUnits } from "viem";
import { coreDao } from "viem/chains";
import { useAccount } from "wagmi";
import { sendTransaction, switchChain } from "wagmi/actions";
import { Copy, Search } from "lucide-react";
import { config } from "./wagmi.js";
import { DEV_FEE_PCT, DEV_FEE_WALLET } from "./devFeeWallets.js";
import { BuySellRow, PillHint, PercentRow, SwapSideCard, TokenPill, FeeRow, DetailsPanel, DetailRow, FootNote } from "./swapUi.jsx";
import CoreChart from "./CoreChart.jsx";
import { BondingBar, BRIDGED, Change, CoreIcon, CoreTokenLogo, CoreTokenPicker, CORE_ORANGE, Overlay, priceUsd, shortAddress, usdShort } from "./CoreTokens.jsx";
import { fetchArcher, fetchFeatured, fetchCoreToken, fetchCoreTrades } from "./coreData.js";
import {
  buildCoreCalls, CORE_CHAIN_ID, CORE_DEFAULT_SLIPPAGE_BPS, CORE_EXPLORER, CORE_GAS_RESERVE, coreProblem, coreSpender, curveResult, DEFAULT_CORE_TOKEN, erc20Abi, isCoreAddress, KIVO_TOKEN, quoteCoreTrade, settledFee,
} from "./coreChain.js";
import { GAIN, timeAgo } from "./theme.js";

const client = createPublicClient({ chain: coreDao, transport: http("https://rpc.coredao.org", { timeout: 10_000, retryCount: 1, batch: true }) });
const SLIPPAGES = [100, 300, 500, 1000];
const LOSS = "#D92D20";
const REFRESH_MS = 20_000;

function amountText(raw, decimals, max = 6) {
  const n = Number(formatUnits(raw, decimals));
  if (n === 0) return "0";
  return n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : n.toLocaleString("en-US", { maximumSignificantDigits: max });
}
const pct = (bps) => `${bps / 100}%`;
const venueName = (q) => (q.venue === "memeko" ? "memeko" : "ArcherSwap");

/** The address from ?core=0x…, so a link can open one token. */
function linkedToken() {
  const a = new URLSearchParams(window.location.search).get("core");
  return isCoreAddress(a) ? a.toLowerCase() : null;
}

function useCoreToken(address) {
  const [state, setState] = useState({ address: null, token: null, about: null, status: "loading" });
  useEffect(() => {
    let gone = false;
    setState({ address, token: null, about: null, status: "loading" });
    async function load(first) {
      try {
        const [found, decimals, symbol, name] = await Promise.all([
          fetchCoreToken(address),
          first ? client.readContract({ address, abi: erc20Abi, functionName: "decimals" }) : null,
          first ? client.readContract({ address, abi: erc20Abi, functionName: "symbol" }).catch(() => "?") : null,
          first ? client.readContract({ address, abi: erc20Abi, functionName: "name" }).catch(() => "") : null,
        ]);
        if (gone) return;
        setState((s) => {
          const base = s.token ?? { address, symbol: String(symbol).slice(0, 24), name: String(name).slice(0, 64), logo: null, decimals };
          // The contract's own decimals always win: amounts depend on them.
          return { address, status: "ok", about: found.about ?? s.about, token: { ...base, ...(found.token ?? {}), decimals: base.decimals } };
        });
      } catch {
        if (!gone && first) setState((s) => ({ ...s, status: "error" }));
      }
    }
    load(true);
    const t = setInterval(() => document.visibilityState === "visible" && load(false), REFRESH_MS);
    return () => { gone = true; clearInterval(t); };
  }, [address]);
  return state;
}

function useBalances(account, address, tick) {
  const [state, setState] = useState({ key: null, core: null, token: null });
  const key = account ? `${account}:${address}` : null;
  useEffect(() => {
    if (!key) return;
    let gone = false;
    let tries = 0;
    let retry = null;
    async function load() {
      try {
        const [core, token] = await Promise.all([
          client.getBalance({ address: account }),
          client.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
        ]);
        if (!gone) setState({ key, core, token });
      } catch {
        if (!gone && ++tries < 4) retry = setTimeout(load, 2000);
      }
    }
    load();
    return () => { gone = true; clearTimeout(retry); };
  }, [key, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  return state.key === key ? state : { core: null, token: null };
}

function useCoreUsd() {
  const [usd, setUsd] = useState(null);
  useEffect(() => {
    let gone = false;
    const load = () => client.readContract({
      address: "0xd24f5b6fa3064022a07c0d5dbe875a0e1afb4354", // ArcherSwap CORE/USDT
      abi: [{ type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] }],
      functionName: "getReserves",
    }).then(([a, b]) => { const p = Number(b) / 1e6 / (Number(a) / 1e18); if (!gone && p > 0) setUsd(p); }, () => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { gone = true; clearInterval(t); };
  }, []);
  return usd;
}

/** Long amounts get smaller instead of being cut off. */
const fitSize = (text) => (text.length > 18 ? 11 : text.length > 13 ? 14 : 19);

function Stat({ P, label, children }) {
  return (
    <div className="min-w-0">
      <div className="text-[10.5px]" style={{ color: P.textMuted }}>{label}</div>
      <div className="text-[13px] font-semibold font-mono truncate" style={{ color: P.textPrimary }}>{children}</div>
    </div>
  );
}

function Strip({ P, current, onPick }) {
  const [tokens, setTokens] = useState([]);
  useEffect(() => {
    let gone = false;
    const load = () => fetchFeatured(12).then((t) => !gone && setTokens(t), () => {});
    load();
    const t = setInterval(load, 60_000);
    return () => { gone = true; clearInterval(t); };
  }, []);
  if (!tokens.length) return <div className="h-[34px] mb-3" />;
  return (
    <div className="flex gap-1.5 overflow-x-auto mb-3 h-[34px]" style={{ scrollbarWidth: "none" }}>
      {tokens.map((t) => (
        <button key={t.address} onClick={() => onPick(t)} className="flex items-center gap-1.5 rounded-full pl-1.5 pr-3 shrink-0" style={{ background: P.panel, border: `1px solid ${t.address === current ? CORE_ORANGE : P.panelBorder}` }}>
          <CoreTokenLogo token={t} size={20} P={P} />
          <span className="text-[12px] font-semibold" style={{ color: P.textPrimary }}>{t.symbol}</span>
          {t.bonding != null && <span className="text-[11px] font-mono" style={{ color: P.textSecondary }}>{t.bonding.toFixed(0)}%</span>}
        </button>
      ))}
    </div>
  );
}

function About({ P, token, about }) {
  if (!about) return null;
  const row = (label, value) => value && (
    <div className="flex justify-between gap-3 text-[12.5px]"><span style={{ color: P.textSecondary }}>{label}</span><span className="font-mono text-right" style={{ color: P.textPrimary }}>{value}</span></div>
  );
  const l = about.lanes;
  const n = (v) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const memeko = l ? Math.max(0, Math.round((100 - l.creator - l.buyback - l.holders - l.liquidity) * 100) / 100) : 0;
  const lanes = l && (about.buyTaxBps || about.sellTaxBps) ? [["creator", l.creator], ["buyback and burn", l.buyback], ["holders", l.holders], ["liquidity", l.liquidity], ["memeko", memeko]].filter(([, v]) => v > 0) : [];
  const links = [["Website", about.website], ["X", about.x], ["Telegram", about.telegram]].filter(([, u]) => u);
  return (
    <div className="rounded-2xl p-4 mt-3 flex flex-col gap-2" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="font-display text-[14px] font-semibold" style={{ color: P.textPrimary }}>About {token.symbol}</div>
      {about.description && <div className="text-[12.5px] break-words" style={{ color: P.textSecondary }}>{about.description}</div>}
      {!about.graduated && about.pair !== "CORE" && <div className="text-[12.5px]" style={{ color: P.textPrimary }}>This token is paired with {about.pair} on memeko, so it can only be traded here after it graduates.</div>}
      {row("Buy tax", about.buyTaxBps != null && pct(about.buyTaxBps))}
      {row("Sell tax", about.sellTaxBps != null && pct(about.sellTaxBps))}
      {!about.graduated && about.target > 0 && row("On the curve", `${n(about.raised ?? 0)} / ${n(about.target)} ${about.pair}`)}
      {l?.holders > 0 && about.minHold > 0 && row("Hold for rewards", `${n(about.minHold)} ${token.symbol}`)}
      {l?.holders > 0 && about.paidToHolders > 0 && row("Paid to holders", `${n(about.paidToHolders)} ${about.pair}`)}
      {lanes.length > 0 && <div className="text-[12px]" style={{ color: P.textSecondary }}>The tax goes to: {lanes.map(([k, v]) => `${k} ${v}%`).join(", ")}.</div>}
      {links.length > 0 && (
        <div className="flex gap-3 text-[12.5px] font-medium">
          {links.map(([k, u]) => <a key={k} href={u} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-2" style={{ color: P.textPrimary }}>{k}</a>)}
        </div>
      )}
      <div className="text-[11px]" style={{ color: P.textMuted }}>The description and links come from the token's creator. Mango has not checked them.</div>
    </div>
  );
}

function Trades({ P, address }) {
  const [trades, setTrades] = useState([]);
  useEffect(() => {
    let gone = false;
    setTrades([]);
    const load = () => fetchCoreTrades(address).then((t) => !gone && setTrades(t), () => {});
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), REFRESH_MS);
    return () => { gone = true; clearInterval(t); };
  }, [address]);
  if (!trades.length) return null;
  return (
    <div className="rounded-2xl p-4 mt-3" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="font-display text-[14px] font-semibold mb-1.5" style={{ color: P.textPrimary }}>Latest trades</div>
      {trades.slice(0, 10).map((t, i) => (
        <a key={`${t.hash}${i}`} href={`${CORE_EXPLORER}/tx/${t.hash}`} target="_blank" rel="noopener noreferrer" className="flex items-center justify-between py-1.5 text-[12px] font-mono">
          <span className="w-10 font-semibold" style={{ color: t.buy ? GAIN : LOSS }}>{t.buy ? "Buy" : "Sell"}</span>
          <span className="flex-1" style={{ color: P.textPrimary }}>{t.core.toLocaleString("en-US", { maximumFractionDigits: 2 })} CORE</span>
          <span style={{ color: P.textSecondary }}>{usdShort(t.usd)}</span>
          <span className="w-20 text-right" style={{ color: P.textMuted }}>{timeAgo(t.at)}</span>
        </a>
      ))}
    </div>
  );
}

export default function CoreSwapPanel({ P, openToken, onConnect, onTrade, onBridge, ChainPicker, chainOrder, onChainPick }) {
  const { address: account } = useAccount();
  const [address, setAddress] = useState(() => openToken?.address ?? linkedToken() ?? DEFAULT_CORE_TOKEN);
  const { token, about, status } = useCoreToken(address);
  const [tick, setTick] = useState(0);
  const balances = useBalances(account, address, tick);
  const coreUsd = useCoreUsd();
  const [picking, setPicking] = useState(false);
  const [side, setSide] = useState("buy");
  const [amount, setAmount] = useState("");
  const [percent, setPercent] = useState(null);
  const [slippageBps, setSlippageBps] = useState(CORE_DEFAULT_SLIPPAGE_BPS);
  const [quote, setQuote] = useState({ status: "idle" });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState(false);
  const seq = useRef(0);

  useEffect(() => { setAmount(""); setPercent(null); setSide("buy"); }, [address]);
  useEffect(() => { if (openToken?.address) { setAddress(openToken.address); if (openToken.address === address) setSide(openToken.side ?? "buy"); } }, [openToken]); // eslint-disable-line react-hooks/exhaustive-deps
  // After the reset above: a link can also open a token's sell side.
  useEffect(() => { if (openToken?.side === "sell" && openToken.address === address) setSide("sell"); }, [openToken, address]);
  // Warm the token list so the picker opens full.
  useEffect(() => { fetchArcher().catch(() => {}); }, []);

  const ready = status === "ok" && token?.address === address;
  const symbol = ready ? token.symbol : "…";
  const inDecimals = side === "buy" ? 18 : token?.decimals ?? 18;
  const outDecimals = side === "buy" ? token?.decimals ?? 18 : 18;
  const inSymbol = side === "buy" ? "CORE" : symbol;
  const outSymbol = side === "buy" ? symbol : "CORE";
  const bonding = ready && token.bonding != null;
  const bridged = BRIDGED.has(address);
  const notTradable = ready && about && !about.graduated && about.pair !== "CORE";

  const amountRaw = useMemo(() => {
    if (!ready || !amount) return null;
    try { const v = parseUnits(amount, inDecimals); return v > 0n ? v : null; } catch { return null; }
  }, [amount, inDecimals, ready]);
  const spendable = side === "sell" ? balances.token : balances.core == null ? null : balances.core > CORE_GAS_RESERVE ? balances.core - CORE_GAS_RESERVE : 0n;
  const insufficient = amountRaw != null && spendable != null && amountRaw > spendable;

  const ask = () => quoteCoreTrade({ client, side, token: address, decimals: token.decimals, symbol, amountIn: amountRaw, slippageBps, coreUsd, wallet: account });
  useEffect(() => {
    if (!amountRaw || notTradable) return setQuote({ status: "idle" });
    const id = ++seq.current;
    setQuote({ status: "loading" });
    const run = () => ask().then(
      (q) => id === seq.current && setQuote({ status: "ok", ...q }),
      (e) => id === seq.current && setQuote({ status: "error", error: coreProblem(e, symbol) ?? (e?.shortMessage ? "Couldn't get a price. Try again in a moment." : e.message) }),
    );
    const first = setTimeout(run, 350);
    const again = setInterval(() => document.visibilityState === "visible" && run(), REFRESH_MS);
    return () => { seq.current++; clearTimeout(first); clearInterval(again); };
  }, [amountRaw, side, address, slippageBps, account, coreUsd == null, notTradable]); // eslint-disable-line react-hooks/exhaustive-deps

  function pickPercent(p) {
    if (spendable == null) return;
    setAmount(formatUnits(p === 100 ? spendable : (spendable * BigInt(p)) / 100n, inDecimals));
    setPercent(p);
  }
  function flip() {
    setSide(side === "buy" ? "sell" : "buy");
    setAmount("");
    setPercent(null);
  }

  const blocker = !ready ? (status === "error" ? "This token did not load" : "Loading token…")
    : notTradable ? `Paired with ${about.pair}, not CORE`
      : !account ? null
        : !amountRaw ? "Enter an amount"
          : insufficient ? (side === "buy" ? "Not enough CORE (0.05 is kept for network fees)" : `Not enough ${symbol}`)
            : quote.status === "error" ? quote.error
              : quote.status !== "ok" ? "Getting a price…" : null;

  async function openConfirm() {
    if (!account) return onConnect();
    setConfirm({ status: "checking" });
    try {
      const fresh = await ask();
      const allowance = side === "sell" ? await client.readContract({ address, abi: erc20Abi, functionName: "allowance", args: [account, coreSpender(fresh)] }) : 0n;
      const calls = buildCoreCalls(fresh, { from: account, allowance, nowSeconds: Math.floor(Date.now() / 1000) });
      // Without an approval in front, the trade can be tried out before anyone signs.
      if (calls.length === 1) await tryOut(account, calls[0]);
      setConfirm({ status: "ready", quote: fresh, calls, account, symbol, token });
    } catch (e) {
      setConfirm({ status: "error", error: coreProblem(e, symbol) ?? (e?.shortMessage ? "Core refused this trade. Try a smaller amount or a higher slippage." : e.message) });
    }
  }
  const tryOut = (from, c) => client.call({ account: from, to: c.to, data: c.data, value: c.value });
  const send = (from, c) => sendTransaction(config, { account: from, chainId: CORE_CHAIN_ID, to: c.to, data: c.data, value: c.value });
  async function settle(hash) {
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    return receipt;
  }

  async function sign() {
    const { quote: q, calls, account: from } = confirm;
    const step = (text) => setConfirm((c) => ({ ...c, status: "signing", step: text }));
    let hash = null;
    let trade = false;
    try {
      step("Switch your wallet to Core");
      await switchChain(config, { chainId: CORE_CHAIN_ID });
      for (const [i, c] of calls.entries()) {
        trade = c.kind === "trade";
        step(calls.length === 2 ? `Step ${i + 1} of 2: confirm the ${trade ? "trade" : "approval"} in your wallet` : "Confirm the trade in your wallet");
        hash = null;
        hash = await send(from, c);
        step("Waiting for Core to confirm…");
        const receipt = await settle(hash);
        if (receipt.status !== "success") {
          setResult({ ok: false, hash, text: trade ? "Core rejected the trade, usually because the price moved. Your tokens stayed with you; only the network fee was spent." : "The approval failed, so no trade was made." });
          setConfirm(null);
          return;
        }
        if (!trade) {
          // Some Core nodes see the approval a moment later: try the trade out before asking for it.
          for (let n = 0; n < 6; n++) {
            try { await tryOut(from, calls[i + 1]); break; } catch (e) {
              const why = coreProblem(e, q.side === "sell" ? inSymbol : outSymbol);
              if (why) throw new Error(why);
              await new Promise((r) => setTimeout(r, 1500));
            }
          }
          continue;
        }
        const real = q.venue === "memeko" ? curveResult(q.side, q.token, from, receipt.logs) : null;
        const fee = settledFee(q, real, coreUsd, from);
        const got = !real ? q.out : q.side === "buy" ? real.tokens : real.core - fee;
        const paid = real && q.side === "buy" ? real.core + fee : q.amountIn;
        onTrade({ hash, amount: Number(formatUnits(paid, inDecimals)), symbol: inSymbol, toSymbol: outSymbol });
        setResult({ ok: true, hash, text: `${q.side === "buy" ? "Bought" : "Sold"}: ${amountText(paid, inDecimals)} ${inSymbol} for ${real ? "" : "about "}${amountText(got, outDecimals)} ${outSymbol}.` });
        setConfirm(null);
        setAmount("");
        setPercent(null);
        setTick((t) => t + 1);
        if (fee > 0n) {
          setResult((r) => ({ ...r, note: `Your wallet now asks for Mango's fee: ${amountText(fee, 18)} CORE.` }));
          await send(from, { to: DEV_FEE_WALLET, value: fee }).catch(() => {});
          setResult((r) => r && { ...r, note: null });
          setTimeout(() => setTick((t) => t + 1), 4000);
        }
      }
    } catch (e) {
      const why = coreProblem(e, symbol) ?? (e?.shortMessage || e?.message || "The wallet couldn't send this.");
      if (hash) {
        setResult({ ok: false, neutral: true, hash, text: "It was sent, but Core has not confirmed it yet. Check the transaction before trying again." });
        setConfirm(null);
      } else setConfirm((c) => ({ ...c, status: "error", error: why }));
    }
  }

  function copyAddress() {
    navigator.clipboard?.writeText(address).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {});
  }

  const valueUsd = side === "buy" ? (amountRaw && coreUsd ? Number(formatUnits(amountRaw, 18)) * coreUsd : null) : quote.status === "ok" && coreUsd ? Number(formatUnits(quote.out, 18)) * coreUsd : null;
  const corePill = <span className="flex items-center gap-1.5 pl-2 pr-3 py-1.5 rounded-full shrink-0" style={{ background: P.pillBg }}><CoreIcon size={18} /><span className="text-[14px] font-semibold" style={{ color: P.textPrimary }}>CORE</span></span>;
  const tokenPill = <TokenPill P={P} onClick={() => setPicking(true)} symbol={<span className="inline-block max-w-[72px] truncate align-bottom">{symbol}</span>} icon={ready ? <CoreTokenLogo token={token} size={18} P={P} /> : <CoreIcon size={18} />} />;
  // A percentage can leave 18 decimals; the box shows four of them, the trade uses them all.
  const shown = percent !== null && !amount.startsWith("0.") ? amount.replace(/(\.\d{4})\d+$/, "$1") : amount;
  const receiving = quote.status === "ok" ? amountText(quote.out, outDecimals, 5) : quote.status === "loading" ? "…" : "—";
  const badImpact = quote.status === "ok" && quote.impactBps > 500;

  return (
    <div>
      <div className="flex items-center gap-1.5 mb-3">
        <div className="flex items-center gap-1.5 rounded-full px-2.5 py-1 shrink-0" style={{ background: P.pillBg }}>
          <span className="text-[10.5px] whitespace-nowrap" style={{ color: P.textMuted }}>Swap on</span>
          <ChainPicker value="core" onChange={onChainPick} P={P} chainOrder={chainOrder} />
        </div>
        <button onClick={() => setPicking(true)} className="flex-1 min-w-0 flex items-center gap-1.5 h-[30px] rounded-full px-3" style={{ background: P.pillBg }}>
          <Search size={12} color={P.textSecondary} />
          <span className="text-[11.5px] font-medium truncate" style={{ color: P.textSecondary }}>Search Core tokens</span>
        </button>
      </div>
      <Strip P={P} current={address} onPick={(t) => setAddress(t.address)} />

      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_420px] lg:grid-rows-[auto_1fr] lg:gap-x-6 lg:items-start">
        <div className="min-w-0">
          <div className="flex items-center gap-3 mb-3">
            {ready ? <CoreTokenLogo token={token} size={42} P={P} /> : <span className="rounded-full" style={{ width: 42, height: 42, background: P.pillBg }} />}
            <div className="flex-1 min-w-0">
              <div className="font-display text-[18px] font-semibold truncate" style={{ color: P.textPrimary }}>{symbol}</div>
              <button onClick={copyAddress} className="flex items-center gap-1 text-[11.5px] font-mono" style={{ color: P.textSecondary }} aria-label="Copy token address">
                {copied ? "Copied" : shortAddress(address)} <Copy size={11} />
              </button>
            </div>
            <div className="text-right">
              <div className="text-[16px] font-semibold font-mono" style={{ color: P.textPrimary }}>{ready ? priceUsd(token.priceUsd) : "—"}</div>
              <div className="text-[12px] font-mono">{ready && <Change value={token.change24h} />}</div>
            </div>
          </div>
          {ready && address !== KIVO_TOKEN && /^\$?kivo$/i.test(symbol.trim()) && (
            <div className="rounded-xl px-3 py-2.5 mb-3 text-[12px]" style={{ background: P.warningBg, border: `1px solid ${P.warningBorder}`, color: P.warningText }}>
              This is not the original $KIVO; it only uses the same name. <button onClick={() => setAddress(KIVO_TOKEN)} className="underline font-semibold">Open the original</button>
            </div>
          )}
          {bridged ? (
            <div className="rounded-xl px-3.5 py-3 mb-3 text-[12.5px]" style={{ background: P.panel, border: `1px solid ${P.panelBorder}`, color: P.textSecondary }}>
              This is the {symbol} that Core's official bridge brings in. Trades here are paid in CORE, so sell it for CORE first, then pick the token you want.
            </div>
          ) : (<>
          <div className="grid grid-cols-4 gap-2 mb-3">
            <Stat P={P} label="Market cap">{usdShort(ready ? token.marketCapUsd : null)}</Stat>
            <Stat P={P} label="24h volume">{usdShort(ready ? token.volumeUsd24h : null)}</Stat>
            <Stat P={P} label="Liquidity">{usdShort(ready ? token.liquidityUsd : null)}</Stat>
            <Stat P={P} label="Holders">{ready && token.holders != null ? token.holders.toLocaleString("en-US") : "—"}</Stat>
          </div>
          {bonding && (
            <div className="mb-3">
              <div className="flex justify-between text-[12px] mb-1"><span style={{ color: P.textSecondary }}>memeko bonding curve</span><span className="font-mono font-semibold" style={{ color: P.textPrimary }}>{token.bonding.toFixed(2)}%</span></div>
              <BondingBar value={token.bonding} P={P} />
            </div>
          )}
          <CoreChart P={P} address={address} bonding={bonding} />
          </>)}
        </div>

        <div className="min-w-0 mt-3 lg:mt-0 lg:row-span-2">
          <BuySellRow P={P} isBuySide={side === "buy"} ready={account ? !blocker : ready && !notTradable} onSubmit={openConfirm} onFlip={flip} className="flex gap-2 mb-2" />
          <PillHint P={P} text={!account && ready && !notTradable ? "Connect your wallet to trade" : blocker} />
          <PercentRow P={P} selectedPercent={percent} disabled={spendable == null} onPick={pickPercent} customActive={percent === null && !!amountRaw} />
          <div className="flex gap-2">
            <SwapSideCard P={P} label="You pay" danger={insufficient}>
              <div className="flex flex-col items-start gap-1.5">
                {side === "buy" ? corePill : tokenPill}
                <input
                  value={shown}
                  onChange={(e) => {
                    const v = e.target.value.replace(",", ".");
                    if (!/^\d*\.?\d*$/.test(v)) return;
                    setAmount(v);
                    setPercent(null);
                  }}
                  placeholder="0" inputMode="decimal" aria-label="Amount to pay"
                  className="font-display bg-transparent font-semibold w-full text-right min-w-0" style={{ color: P.textPrimary, fontSize: fitSize(shown), height: 28 }}
                />
              </div>
              <div className="flex justify-between gap-1.5 mt-1 text-[10px]" style={{ color: P.textMuted }}>
                <span>{side === "buy" && valueUsd != null ? usdShort(valueUsd) : ""}</span>
                <span className="truncate">{spendable != null ? `${amountText(spendable, inDecimals, 5)} avail.` : ""}</span>
              </div>
            </SwapSideCard>
            <SwapSideCard P={P} label="You receive">
              <div className="flex flex-col items-start gap-1.5">
                {side === "buy" ? tokenPill : corePill}
                <span className="font-display font-semibold truncate w-full text-right" style={{ color: quote.status === "ok" ? P.textPrimary : P.textMuted, fontSize: fitSize(receiving), height: 28, lineHeight: "28px" }}>{receiving}</span>
              </div>
              <div className="flex justify-between gap-1.5 mt-1 text-[10px]" style={{ color: P.textMuted }}>
                <span>{side === "sell" && valueUsd != null ? usdShort(valueUsd) : ""}</span>
                <span className="truncate">{account && (side === "buy" ? balances.token : balances.core) != null ? `${amountText(side === "buy" ? balances.token : balances.core, outDecimals, 5)} held` : ""}</span>
              </div>
            </SwapSideCard>
          </div>
          {badImpact && <div className="text-[11.5px] mt-1.5" style={{ color: quote.impactBps > 1500 ? LOSS : P.warningText }}>This trade moves the price by {pct(quote.impactBps)}. A smaller amount gets a better price.</div>}

          {side === "buy" && (!account || (balances.core != null && balances.core < CORE_GAS_RESERVE * 20n)) && (
            <button onClick={onBridge} className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 mt-2 text-left text-[12.5px]" style={{ background: P.panel, border: `1px solid ${CORE_ORANGE}`, color: P.textPrimary }}>
              <span>No CORE yet? Bridge USDT, USDC or ETH to Core.</span><span className="font-semibold shrink-0">Bridge</span>
            </button>
          )}

          <div className="flex items-center gap-1.5 mt-3">
            <span className="text-[11.5px] mr-auto" style={{ color: P.textSecondary }}>Max slippage</span>
            {SLIPPAGES.map((b) => (
              <button key={b} onClick={() => setSlippageBps(b)} className="px-2.5 py-1 rounded-full text-[11.5px] font-semibold" style={{ background: b === slippageBps ? P.ctaBg : P.pillBg, color: b === slippageBps ? P.ctaText : P.textSecondary }}>{pct(b)}</button>
            ))}
          </div>
          <FeeRow P={P} feeLabel={`Fee ${DEV_FEE_PCT * 100}%`} right={quote.status === "ok" ? `via ${venueName(quote)}` : bonding ? "via memeko" : "via ArcherSwap"} open={detailsOpen} onToggle={() => setDetailsOpen((o) => !o)} />
          {detailsOpen && (
            <DetailsPanel P={P}>
              <DetailRow P={P} label={`Minimum received (${pct(slippageBps)} slippage)`}>{quote.status === "ok" ? `${amountText(quote.min, outDecimals)} ${outSymbol}` : "—"}</DetailRow>
              <DetailRow P={P} label="Price impact">{quote.status === "ok" && quote.impactBps != null ? pct(quote.impactBps) : "—"}</DetailRow>
              <DetailRow P={P} label="Token tax">{quote.status === "ok" ? pct(quote.taxBps) : "—"}</DetailRow>
              {(quote.platformFeeBps > 0 || bonding) && <DetailRow P={P} label="memeko fee">{quote.status === "ok" ? pct(quote.platformFeeBps) : "—"}</DetailRow>}
              <DetailRow P={P} label="Mango fee">{quote.status === "ok" ? (quote.fee > 0n ? `${amountText(quote.fee, 18)} CORE` : "None on this trade") : "—"}</DetailRow>
              <div className="text-[11px]" style={{ color: P.textMuted }}>The amount you receive already has all of these taken off.</div>
            </DetailsPanel>
          )}

          {result && (
            <div className="mt-3 rounded-xl px-3.5 py-3 text-[12.5px] flex flex-col gap-1" style={{ background: P.input, border: `1px solid ${result.ok ? GAIN : result.neutral ? P.panelBorder : LOSS}` }}>
              <div style={{ color: P.textPrimary }}>{result.text}</div>
              {result.note && <div style={{ color: P.textSecondary }}>{result.note}</div>}
              <a href={`${CORE_EXPLORER}/tx/${result.hash}`} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" style={{ color: P.textPrimary }}>View on Core Scan</a>
              <button onClick={() => setResult(null)} className="self-start text-[11.5px] underline mt-1" style={{ color: P.textMuted }}>Dismiss</button>
            </div>
          )}
          {bonding && <div className="text-[12px] mt-3" style={{ color: P.textSecondary }}>{symbol} is still on memeko's bonding curve. At 100% it moves to ArcherSwap and you keep trading it here. New tokens can lose almost all their value quickly.</div>}
          {ready && <About P={P} token={token} about={about} />}
        </div>
        <div className="min-w-0 lg:col-start-1">{about && <Trades P={P} address={address} />}</div>
      </div>

      <FootNote P={P}>Trades go straight to memeko and ArcherSwap from your own wallet.</FootNote>

      {picking && <CoreTokenPicker P={P} onClose={() => setPicking(false)} onPick={(t) => { setAddress(t.address); setPicking(false); }} />}

      {confirm && (
        <Overlay>
          <div role="dialog" aria-label="Confirm trade" className="w-full max-w-sm rounded-2xl p-5 flex flex-col gap-3" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
            <div className="font-display text-[17px] font-semibold" style={{ color: P.textPrimary }}>{side === "buy" ? "Buy" : "Sell"} {symbol}</div>
            {confirm.status === "checking" && <div className="text-[13px]" style={{ color: P.textSecondary }}>Getting a fresh price…</div>}
            {confirm.quote && confirm.status !== "error" && (
              <div className="flex flex-col gap-2">
                <DetailRow P={P} label="You pay">{amountText(confirm.quote.amountIn, inDecimals)} {inSymbol}</DetailRow>
                <DetailRow P={P} label="You receive about">{amountText(confirm.quote.out, outDecimals)} {outSymbol}</DetailRow>
                <DetailRow P={P} label="At least">{amountText(confirm.quote.min, outDecimals)} {outSymbol}</DetailRow>
                <DetailRow P={P} label="Through" mono={false}>{venueName(confirm.quote)}</DetailRow>
                {confirm.quote.fee > 0n && <DetailRow P={P} label="Mango fee">{amountText(confirm.quote.fee, 18)} CORE</DetailRow>}
                {confirm.quote.refund > 0n && <div className="text-[12px]" style={{ color: P.textSecondary }}>This buy fills the curve. About {amountText(confirm.quote.refund, 18)} CORE comes back to you.</div>}
                {confirm.quote.impactBps > 500 && <div className="text-[12px]" style={{ color: confirm.quote.impactBps > 1500 ? LOSS : P.warningText }}>This trade moves the price by {pct(confirm.quote.impactBps)}.</div>}
                <div className="text-[11.5px]" style={{ color: P.textMuted }}>
                  {confirm.calls.length === 2 ? `Your wallet asks twice: to allow exactly this amount of ${inSymbol}, then for the trade.` : "Your wallet asks you to confirm the trade."}
                  {confirm.quote.fee > 0n ? " Once it has gone through, it asks for Mango's fee." : ""}
                </div>
              </div>
            )}
            {confirm.status === "signing" && <div className="text-[13px] font-medium" style={{ color: P.textPrimary }}>{confirm.step}</div>}
            {confirm.status === "error" && <div className="text-[12.5px]" style={{ color: LOSS }}>{confirm.error}</div>}
            <div className="flex gap-2 mt-1">
              <button onClick={() => setConfirm(null)} disabled={confirm.status === "signing"} className="flex-1 py-3 rounded-full text-[14px] font-semibold" style={{ background: P.input, color: P.textPrimary, border: `1px solid ${P.panelBorder}`, opacity: confirm.status === "signing" ? 0.5 : 1 }}>{confirm.status === "error" ? "Close" : "Cancel"}</button>
              {confirm.status !== "error" && (
                <button onClick={sign} disabled={confirm.status !== "ready"} className="flex-1 py-3 rounded-full text-[14px] font-semibold" style={{ background: confirm.status === "ready" ? P.ctaBg : P.ctaDisabledBg, color: confirm.status === "ready" ? P.ctaText : P.ctaDisabledText }}>{confirm.status === "signing" ? "In progress…" : side === "buy" ? "Buy" : "Sell"}</button>
              )}
            </div>
          </div>
        </Overlay>
      )}
    </div>
  );
}
