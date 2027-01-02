// src/CoreBridgePanel.jsx
//
// The Bridge tab's form while one side is Core. Routes, amounts and
// transactions come from coreBridge.js; this file only shows and sends them.
//
// Every number is read again right before signing. Mango's fee is its own
// transaction, asked for only after the transfer is confirmed. A transfer is
// remembered on this device until it arrives, so closing the page loses nothing.
//
// The bridge carries USDT, USDC and ETH, not CORE itself. CORE is still in both
// token lists: picking it (`value.core`) says which swap comes first or after.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatUnits, parseUnits } from "viem";
import { useAccount } from "wagmi";
import { getPublicClient, sendTransaction, switchChain } from "wagmi/actions";
import { ChevronDown } from "lucide-react";
import { config } from "./wagmi.js";
import { DEV_FEE_PCT } from "./devFeeWallets.js";
import { AmountBox, BridgeCard, CtaButton, DetailRow, DetailsPanel, FeeRow, FlipArrow, FootNote, MaxButton } from "./swapUi.jsx";
import { CORE_ORANGE, Overlay } from "./CoreTokens.jsx";
import { CORE_CHAIN_ID, erc20Abi } from "./coreChain.js";
import {
  approvals, BRIDGE_CHAINS, bridgeCall, bridgeProblem, CORE_DROP, CORE_DROP_BELOW, CORE_TOKENS, deliveryStatus, feeCall, isContractWallet, readBridgeFee, readExit, receives, route, sentNumber, split, tokenLabel,
} from "./coreBridge.js";
import { GAIN } from "./theme.js";

const LOSS = "#D92D20";
const STORE = "mango:coreBridge";
const DAY = 86_400_000;
const clientFor = (chainId) => getPublicClient(config, { chainId });
const text = (raw, decimals) => {
  const n = Number(formatUnits(raw, decimals));
  return n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
};

const readStore = () => { try { return JSON.parse(localStorage.getItem(STORE)) ?? []; } catch { return []; } };
const writeStore = (list) => { try { localStorage.setItem(STORE, JSON.stringify(list.slice(0, 20))); } catch { /* private mode */ } };

/** Follows sent transfers until they arrive, also ones from an earlier visit. */
function useTransfers(onArrived) {
  const [list, setList] = useState(readStore);
  const latest = useRef(list);
  const done = useRef(onArrived);
  done.current = onArrived;
  function change(fn) { latest.current = fn(latest.current); writeStore(latest.current); setList(latest.current); }
  const patch = (hash, o) => change((l) => l.map((t) => (t.hash === hash ? { ...t, ...o } : t)));
  useEffect(() => {
    let gone = false;
    let timer = null;
    async function one(t) {
      const r = route(t.chain, t.sym, t.out);
      const src = clientFor(r.src.chainId);
      let { number } = t;
      if (!number) {
        const receipt = await src.getTransactionReceipt({ hash: t.hash }).catch(() => null);
        if (!receipt) return;
        if (receipt.status !== "success") return patch(t.hash, { status: "reverted" });
        const found = sentNumber(r, receipt.logs);
        if (found == null) return patch(t.hash, { status: "waiting" });
        number = String(found);
        patch(t.hash, { number, status: "waiting" });
      }
      const status = await deliveryStatus(clientFor(r.dst.chainId), r, BigInt(number));
      if (status === "waiting") return;
      patch(t.hash, { status });
      if (status === "arrived") done.current(t.hash);
    }
    async function run() {
      const open = latest.current.filter((t) => ["sent", "waiting"].includes(t.status) && Date.now() - t.at < 7 * DAY);
      if (document.visibilityState === "visible") await Promise.allSettled(open.map(one));
      if (!gone) timer = setTimeout(run, 12_000);
    }
    run();
    return () => { gone = true; clearTimeout(timer); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return { list, add: (t) => change((l) => [t, ...l]), remove: (hash) => change((l) => l.filter((t) => t.hash !== hash)) };
}

/** Everything the form needs from both chains, re-read every 20 seconds. */
function useNumbers(r, account, tick) {
  const key = `${r.src.chain}>${r.dst.chain}:${r.sym}:${account ?? ""}`;
  const [state, setState] = useState({ key: null });
  useEffect(() => {
    let gone = false;
    const src = clientFor(r.src.chainId);
    const core = clientFor(CORE_CHAIN_ID);
    async function load() {
      const who = account ?? "0x000000000000000000000000000000000000dEaD";
      const onCore = r.out || !account ? null : await core.getBalance({ address: account }).catch(() => 0n);
      const drop = !r.out && onCore != null && onCore < CORE_DROP_BELOW ? CORE_DROP : 0n;
      const [lzFee, gasPrice, native, token, exit] = await Promise.all([
        readBridgeFee(src, r, drop, who).catch(() => null),
        src.getGasPrice().catch(() => null),
        account ? src.getBalance({ address: account }).catch(() => null) : null,
        account && !r.src.native ? src.readContract({ address: r.src.token, abi: erc20Abi, functionName: "balanceOf", args: [account] }).catch(() => null) : null,
        r.out ? readExit(core, r).catch(() => null) : null,
      ]);
      if (gone) return;
      setState((s) => {
        const old = s.key === key ? s : {};
        const n = (v, k) => v ?? old[k] ?? null;
        return { key, drop, lzFee: n(lzFee, "lzFee"), gas: gasPrice != null ? gasPrice * 450_000n : old.gas ?? null, native: n(native, "native"), balance: r.src.native ? n(native, "native") : n(token, "balance"), exit: n(exit, "exit") };
      });
    }
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 20_000);
    return () => { gone = true; clearInterval(t); };
  }, [key, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  return state.key === key ? state : { drop: 0n };
}

function TokenSelect({ P, value, options, label, name = "Choose token", onChange, TokenIcon }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    const away = (e) => { if (!box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);
  return (
    <div className="relative shrink-0" ref={box}>
      <button onClick={() => setOpen((o) => !o)} aria-label={name} className="flex items-center gap-1.5 pl-2 pr-2.5 py-1.5 rounded-full" style={{ background: P.pillBg }}>
        <TokenIcon symbol={value} size={18} /><span className="text-[14px] font-semibold" style={{ color: P.textPrimary }}>{label(value)}</span><ChevronDown size={13} color={P.textMuted} />
      </button>
      {open && (
        <div className="absolute right-0 mt-1.5 rounded-xl py-1 shadow-lg min-w-[132px]" style={{ background: P.bg, border: `1px solid ${P.panelBorder}`, zIndex: 30 }}>
          {options.map((s) => (
            <button key={s} onClick={() => { onChange(s); setOpen(false); }} className="w-full flex items-center gap-2 px-3 py-2 text-[13.5px] font-medium" style={{ color: P.textPrimary, background: s === value ? P.pillBg : "transparent" }}>
              <TokenIcon symbol={s} size={18} />{label(s)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Transfer({ P, t, chainName, onTradeCore, onDismiss }) {
  const r = route(t.chain, t.sym, t.out);
  const to = chainName(r.dst.chain);
  const late = Date.now() - t.at > 45 * 60_000;
  const [colour, line] = {
    sent: [CORE_ORANGE, `Sent ${t.amount} ${r.src.symbol}. Waiting for ${chainName(r.src.chain)} to confirm it.`],
    waiting: [CORE_ORANGE, `${t.amount} ${r.src.symbol} is on its way to ${to}. ${late ? "This is taking longer than usual. The transfer is recorded on both chains and can still arrive." : "It usually takes a few minutes. You can close this page."}`],
    arrived: [GAIN, `${t.amount} ${r.dst.native ? "ETH" : r.dst.symbol} arrived on ${to}.`],
    failed: [LOSS, `${to} received the message but could not pay out yet. Your tokens are not lost, and the payout can be run again. Email mango@mangoprotocol.site with this transaction: ${t.hash.slice(0, 10)}…`],
    reverted: [LOSS, `${chainName(r.src.chain)} rejected the transfer. Your tokens stayed with you; only the network fee was spent.`],
  }[t.status];
  return (
    <div className="mt-3 rounded-xl px-3.5 py-3 text-[12.5px] flex flex-col gap-1.5" style={{ background: P.input, border: `1px solid ${colour}` }}>
      <div style={{ color: P.textPrimary }}>{line}</div>
      {t.status === "arrived" && !t.out && <button onClick={() => onTradeCore(CORE_TOKENS[t.sym].address.toLowerCase())} className="self-start px-3.5 py-1.5 rounded-full text-[12.5px] font-semibold" style={{ background: P.ctaBg, color: P.ctaText }}>Swap it for CORE</button>}
      <div className="flex gap-3">
        {t.status !== "reverted" && <a href={`https://layerzeroscan.com/tx/${t.hash}`} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" style={{ color: P.textSecondary }}>Track on LayerZero</a>}
        {!["sent", "waiting"].includes(t.status) && <button onClick={onDismiss} className="underline underline-offset-2" style={{ color: P.textMuted }}>Dismiss</button>}
      </div>
    </div>
  );
}

export default function CoreBridgePanel({ P, value, onChange, onPickFrom, onPickTo, onConnect, onSent, onArrived, onTradeCore, onBuyBridged, ChainPicker, fromOrder, toOrder, TokenIcon, chainName, ethUsd }) {
  const { chain, out } = value;
  const { address: account } = useAccount();
  const options = Object.keys(BRIDGE_CHAINS[chain].tokens);
  const [picked, setPicked] = useState("USDT");
  const sym = options.includes(picked) ? picked : "USDC";
  const r = useMemo(() => route(chain, sym, out), [chain, sym, out]);
  const [amount, setAmount] = useState("");
  const [tick, setTick] = useState(0);
  const numbers = useNumbers(r, account, tick);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [note, setNote] = useState(null);
  const transfers = useTransfers((hash) => { onArrived(hash); setTick((t) => t + 1); });
  const usd = sym === "ETH" ? ethUsd : 1;
  const { lzFee, gas, native, balance, exit, drop } = numbers;

  useEffect(() => { setAmount(""); }, [chain, sym, out]);

  const raw = useMemo(() => { try { const v = parseUnits(amount || "0", r.src.decimals); return v > 0n ? v : null; } catch { return null; } }, [amount, r]);
  const parts = raw ? split(raw, r, usd, account) : null;
  const arriving = parts ? receives(parts.send, r, exit?.bps ?? 0) : null;
  const spendable = balance == null ? null : !r.src.native ? balance : lzFee == null || gas == null ? null : balance > lzFee + gas ? balance - lzFee - gas : 0n;
  const label = (s) => (s === "CORE" ? "CORE" : out ? CORE_TOKENS[s].symbol : tokenLabel(chain, s));
  const gotSymbol = r.dst.native ? "ETH" : r.dst.symbol;
  const feeText = lzFee == null ? "…" : `${text(lzFee, 18)} ${r.src.gas}`;

  const blocker = !account ? null
    : !raw ? "Enter an amount"
      : !(parts.send > 0n) ? "This amount is too small"
        : spendable != null && raw > spendable ? `Not enough ${r.src.symbol}`
          : lzFee == null ? "Getting the bridge fee…"
            : native != null && !r.src.native && native < lzFee ? `You need ${feeText} for the bridge fee`
              : out && !exit ? "Checking the bridge…"
                : out && parts.send > exit.available ? `${chainName(chain)} can pay out at most ${text(exit.available, r.src.decimals)} ${r.dst.symbol} right now` : null;

  async function openConfirm() {
    if (!account) return onConnect();
    setConfirm({ status: "checking" });
    try {
      const src = clientFor(r.src.chainId);
      const core = clientFor(CORE_CHAIN_ID);
      const [code, onCore, allowance, freshExit] = await Promise.all([
        src.getCode({ address: account }),
        out ? null : core.getBalance({ address: account }).catch(() => 0n),
        out || r.src.native ? 0n : src.readContract({ address: r.src.token, abi: erc20Abi, functionName: "allowance", args: [account, r.src.bridge] }),
        out ? readExit(core, r) : null,
      ]);
      if (isContractWallet(code)) throw new Error("Your wallet is a smart contract, and it may not exist at the same address on the other chain. Use an ordinary wallet for this bridge.");
      if (freshExit && parts.send > freshExit.available) throw new Error(`${chainName(chain)} can pay out at most ${text(freshExit.available, r.src.decimals)} ${r.dst.symbol} right now.`);
      const freshDrop = onCore != null && onCore < CORE_DROP_BELOW ? CORE_DROP : 0n;
      const fee = await readBridgeFee(src, r, freshDrop, account);
      const first = approvals(r, parts.send, allowance);
      const plan = { r, account, ...parts, drop: freshDrop, lzFee: fee, first, arriving: receives(parts.send, r, freshExit?.bps ?? 0), entered: raw };
      if (!first.length) await tryOut(plan);
      setConfirm({ status: "ready", plan });
    } catch (e) {
      setConfirm({ status: "error", error: bridgeProblem(e, r.src.gas) ?? (e?.shortMessage ? "The bridge did not accept this transfer. Nothing was sent. Try again in a moment." : e.message) });
    }
  }
  const callOf = (plan) => bridgeCall(plan.r, { send: plan.send, lzFee: plan.lzFee, drop: plan.drop, wallet: plan.account });
  const tryOut = (plan) => { const c = callOf(plan); return clientFor(plan.r.src.chainId).call({ account: plan.account, to: c.to, data: c.data, value: c.value }); };
  const send = (plan, c) => sendTransaction(config, { account: plan.account, chainId: plan.r.src.chainId, to: c.to, data: c.data, value: c.value });

  async function sign() {
    let { plan } = confirm;
    const src = clientFor(plan.r.src.chainId);
    const step = (s) => setConfirm((c) => ({ ...c, status: "signing", step: s }));
    const total = plan.first.length + 1;
    let hash = null;
    try {
      step(`Switch your wallet to ${chainName(plan.r.src.chain)}`);
      await switchChain(config, { chainId: plan.r.src.chainId });
      for (const [i, c] of plan.first.entries()) {
        step(`Step ${i + 1} of ${total}: allow ${plan.r.src.symbol} in your wallet`);
        const h = await send(plan, c);
        step("Waiting for the approval to confirm…");
        const receipt = await src.waitForTransactionReceipt({ hash: h, timeout: 180_000 });
        if (receipt.status !== "success") throw new Error("The approval failed, so nothing was bridged.");
      }
      if (plan.first.length) {
        // The fee can move while the approval confirms, and some nodes see the approval a moment later.
        for (let n = 0; ; n++) {
          try { plan = { ...plan, lzFee: await readBridgeFee(src, plan.r, plan.drop, plan.account) }; await tryOut(plan); break; } catch (e) {
            const why = bridgeProblem(e, plan.r.src.gas);
            if (why) throw new Error(why);
            if (n >= 6) throw new Error("The bridge did not accept this transfer. Your tokens are still in your wallet. Try again in a moment.");
            await new Promise((ok) => setTimeout(ok, 1500));
          }
        }
      }
      step(total > 1 ? `Step ${total} of ${total}: confirm the transfer in your wallet` : "Confirm the transfer in your wallet");
      hash = await send(plan, callOf(plan));
      const shown = text(plan.send, plan.r.src.decimals);
      transfers.add({ hash, chain: plan.r.out ? plan.r.dst.chain : plan.r.src.chain, sym: plan.r.sym, out: plan.r.out, amount: shown, at: Date.now(), status: "sent", number: null });
      onSent({ hash, from: plan.r.src.chain, to: plan.r.dst.chain, amount: Number(formatUnits(plan.send, plan.r.src.decimals)), symbol: plan.r.src.symbol, toSymbol: plan.r.dst.native ? "ETH" : plan.r.dst.symbol });
      setConfirm(null);
      setAmount("");
      const receipt = await src.waitForTransactionReceipt({ hash, timeout: 300_000 });
      setTick((t) => t + 1);
      if (receipt.status === "success" && plan.fee > 0n) {
        setNote(`Your wallet now asks for Mango's fee: ${text(plan.fee, plan.r.src.decimals)} ${plan.r.src.symbol}.`);
        await send(plan, feeCall(plan.r, plan.fee));
        setTimeout(() => setTick((t) => t + 1), 5000);
      }
    } catch (e) {
      // Once the transfer is out, its own card says how it goes.
      if (!hash) setConfirm((c) => ({ ...c, status: "error", error: bridgeProblem(e, plan.r.src.gas) ?? (e?.shortMessage || e?.message || "The wallet couldn't send this.") }));
    } finally { setNote(null); }
  }

  const balanceText = account ? (balance == null ? "Loading balance…" : `Balance: ${text(balance, r.src.decimals)} ${r.src.symbol}`) : "";
  const plan = confirm?.plan;
  const shownTransfers = transfers.list.filter((t) => Date.now() - t.at < 7 * DAY).slice(0, 4);

  return (
    <div>
      <BridgeCard P={P} label="You send" right={balanceText}>
        <div className="flex items-center justify-between mb-3"><ChainPicker value={out ? "core" : chain} onChange={onPickFrom} P={P} chainOrder={fromOrder} /></div>
        <AmountBox P={P} danger={!!raw && spendable != null && raw > spendable}>
          <input value={amount} onChange={(e) => { const v = e.target.value.replace(",", "."); if (/^\d*\.?\d*$/.test(v)) setAmount(v); }} placeholder="0" inputMode="decimal" aria-label="Amount to bridge" className="font-display bg-transparent font-semibold w-full min-w-0" style={{ color: P.textPrimary, fontSize: amount.length > 12 ? 16 : 24 }} />
          <MaxButton P={P} disabled={spendable == null} onClick={() => setAmount(formatUnits(spendable, r.src.decimals))} />
          <TokenSelect P={P} value={sym} options={out ? ["CORE", ...options] : options} label={label} onChange={(s) => { onChange({ chain, out, core: s === "CORE" }); if (s !== "CORE") setPicked(s); }} TokenIcon={TokenIcon} />
        </AmountBox>
      </BridgeCard>

      <FlipArrow P={P} onClick={() => onChange({ chain, out: !out })} title="Swap direction" />

      <BridgeCard P={P} label="You receive" className="rounded-2xl p-4 mt-3 shadow-sm">
        <div className="flex items-center justify-between mb-3"><ChainPicker value={out ? chain : "core"} onChange={onPickTo} P={P} chainOrder={toOrder} /></div>
        <AmountBox P={P}>
          <span className="font-display text-[24px] font-semibold truncate" style={{ color: arriving ? P.textPrimary : P.textMuted }}>{arriving ? text(arriving, r.dst.decimals) : "0"}</span>
          {out
            ? <span className="flex items-center gap-1.5 pl-2 pr-3 py-1.5 rounded-full shrink-0" style={{ background: P.pillBg }}><TokenIcon symbol={sym} size={18} /><span className="text-[14px] font-semibold" style={{ color: P.textPrimary }}>{gotSymbol}</span></span>
            : <TokenSelect P={P} value={sym} options={["CORE", sym]} label={(s) => (s === "CORE" ? "CORE" : gotSymbol)} name="Choose token to receive" onChange={(s) => onChange({ chain, out, core: s === "CORE" })} TokenIcon={TokenIcon} />}
        </AmountBox>
        {drop > 0n && <div className="text-[12px] mt-2" style={{ color: P.textSecondary }}>Plus {text(drop, 18)} CORE, so you can pay network fees on Core.</div>}
      </BridgeCard>

      {value.core && (
        <div className="mt-3 rounded-xl px-3.5 py-3 text-[12.5px] flex flex-col gap-2" style={{ background: P.input, border: `1px solid ${CORE_ORANGE}`, color: P.textPrimary }}>
          {out
            ? <>
              <div>CORE can't cross the bridge itself. Swap it for {r.src.symbol} first, then bridge that to {chainName(chain)}.</div>
              <button onClick={() => onBuyBridged(CORE_TOKENS[sym].address.toLowerCase())} className="self-start px-3.5 py-1.5 rounded-full text-[12.5px] font-semibold" style={{ background: P.ctaBg, color: P.ctaText }}>Swap CORE for {r.src.symbol}</button>
            </>
            : <div>To get CORE: your {gotSymbol} arrives on Core first. Then tap "Swap it for CORE" here to turn it into CORE.</div>}
        </div>
      )}

      <FeeRow P={P} feeLabel={<>Bridge fee {feeText}</>} right="A few minutes" open={detailsOpen} onToggle={() => setDetailsOpen((o) => !o)} />
      {detailsOpen && (
        <DetailsPanel P={P}>
          <DetailRow P={P} label="Route" mono={false}>Core's official bridge (LayerZero)</DetailRow>
          <DetailRow P={P} label="Bridge fee">{feeText}</DetailRow>
          <DetailRow P={P} label={`Mango fee (${DEV_FEE_PCT * 100}%)`}>{!parts ? "—" : parts.fee > 0n ? `${text(parts.fee, r.src.decimals)} ${r.src.symbol}` : "None on this transfer"}</DetailRow>
          {out && exit && <DetailRow P={P} label={`Available on ${chainName(chain)}`}>{text(exit.available, r.src.decimals)} {r.dst.symbol}</DetailRow>}
          <div className="text-[11px]" style={{ color: P.textMuted }}>The bridge fee pays for delivery on the other chain. What isn't used comes back to your wallet. Your wallet also shows the normal network fee.</div>
        </DetailsPanel>
      )}

      <CtaButton P={P} disabled={!!blocker} onClick={openConfirm}>{!account ? "Connect wallet" : blocker ?? "Bridge"}</CtaButton>
      {note && <div className="mt-3 text-[12.5px] text-center" style={{ color: P.textSecondary }}>{note}</div>}
      {shownTransfers.map((t) => <Transfer key={t.hash} P={P} t={t} chainName={chainName} onTradeCore={onTradeCore} onDismiss={() => transfers.remove(t.hash)} />)}
      <FootNote P={P}>{out ? "Tokens go to your own address on the other chain." : "Tokens arrive at your own address on Core. Swap them for CORE on the Core tab to start trading."}</FootNote>

      {confirm && (
        <Overlay>
          <div role="dialog" aria-label="Confirm transfer" className="w-full max-w-sm rounded-2xl p-5 flex flex-col gap-3" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
            <div className="font-display text-[17px] font-semibold" style={{ color: P.textPrimary }}>Bridge to {chainName(r.dst.chain)}</div>
            {confirm.status === "checking" && <div className="text-[13px]" style={{ color: P.textSecondary }}>Checking the bridge…</div>}
            {plan && confirm.status !== "error" && (
              <div className="flex flex-col gap-2">
                <DetailRow P={P} label="You send">{text(plan.send + plan.fee, r.src.decimals)} {r.src.symbol}</DetailRow>
                <DetailRow P={P} label="You receive">{text(plan.arriving, r.dst.decimals)} {gotSymbol}</DetailRow>
                {plan.drop > 0n && <DetailRow P={P} label="Also">{text(plan.drop, 18)} CORE for network fees</DetailRow>}
                <DetailRow P={P} label="Bridge fee">{text(plan.lzFee, 18)} {r.src.gas}</DetailRow>
                <DetailRow P={P} label="Mango fee">{plan.fee > 0n ? `${text(plan.fee, r.src.decimals)} ${r.src.symbol}` : "None"}</DetailRow>
                <DetailRow P={P} label="To your address">{`${plan.account.slice(0, 6)}…${plan.account.slice(-4)}`}</DetailRow>
              </div>
            )}
            {confirm.status === "signing" && <div className="text-[13px] font-semibold" style={{ color: P.textPrimary }}>{confirm.step}</div>}
            {confirm.status === "error" && <div className="text-[13px]" style={{ color: LOSS }}>{confirm.error}</div>}
            <div className="flex gap-2">
              {confirm.status !== "signing" && <button onClick={() => setConfirm(null)} className="flex-1 py-2.5 rounded-full text-[13.5px] font-semibold" style={{ background: P.pillBg, color: P.textPrimary }}>{confirm.status === "error" ? "Close" : "Cancel"}</button>}
              {confirm.status === "ready" && <button onClick={sign} className="flex-1 py-2.5 rounded-full text-[13.5px] font-semibold" style={{ background: P.ctaBg, color: P.ctaText }}>Bridge now</button>}
            </div>
          </div>
        </Overlay>
      )}
    </div>
  );
}
