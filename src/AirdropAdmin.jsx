// src/AirdropAdmin.jsx
//
// The owner's part of the airdrop page, in the order things have to happen:
// deploy, load the list, set the token, deposit, open. Only the owner's wallet
// sees it, and the contract refuses every one of these from any other wallet.

import React, { useEffect, useMemo, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { erc20Abi } from "./coreChain.js";
import {
  airdropProblem, listCalls, amountText, changedRows, cleanAddress, depositCall, deployCall, LIST, LIST_AMOUNT, parseList, readList, setOpenCall, setTokenCall, toLoad, withdrawCall,
} from "./airdrop.js";

const ORANGE = "#FF9211";
const LOSS = "#D92D20";
const BUILT_IN = new Set(LIST);
const DRAFT = "mango:airdrop-wallets"; // wallets pasted but not sent yet
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function Step({ P, n, title, done, children }) {
  return (
    <section className="rounded-2xl p-4" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <h3 className="flex items-center gap-2 text-[15px] font-semibold">
        <span className="w-6 h-6 rounded-full flex items-center justify-center text-[12px] shrink-0" style={{ background: done ? "#00A863" : P.pillBg, color: done ? "#FFFFFF" : P.textPrimary }}>{done ? <Check size={14} /> : n}</span>{title}
      </h3>
      <div className="mt-2 text-[13px] leading-relaxed flex flex-col gap-2.5" style={{ color: P.textSecondary }}>{children}</div>
    </section>
  );
}

export default function AirdropAdmin({ P, account, drop, refresh, client, send }) {
  const [list, setList] = useState([]);
  const [job, setJob] = useState(null); // { id, step } | { id, error } | { id, ok }
  const [token, setToken] = useState("");
  const [info, setInfo] = useState(null);
  const [text, setText] = useState(() => { try { return localStorage.getItem(DRAFT) ?? ""; } catch { return ""; } });
  const [standard, setStandard] = useState("7500");
  const [find, setFind] = useState("");
  const [wallet, setWallet] = useState(null); // the admin wallet's own balance of the token
  const [sure, setSure] = useState(false);

  useEffect(() => { try { if (text) localStorage.setItem(DRAFT, text); else localStorage.removeItem(DRAFT); } catch { /* private mode */ } }, [text]);
  const loadList = async (d = drop) => { if (d?.deployed) setList(await readList(client(), d)); };
  useEffect(() => { loadList().catch(() => {}); }, [drop.deployed, drop.root, drop.claimedCount]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (drop.token) client().readContract({ address: drop.token, abi: erc20Abi, functionName: "balanceOf", args: [account] }).then(setWallet, () => {}); }, [drop, account]); // eslint-disable-line react-hooks/exhaustive-deps

  // The pasted token: show what it is before it is set.
  useEffect(() => {
    const a = cleanAddress(token);
    setInfo(null);
    if (!a) return undefined;
    let gone = false;
    Promise.all(["name", "symbol", "decimals"].map((functionName) => client().readContract({ address: a, abi: erc20Abi, functionName })))
      .then(([name, symbol, decimals]) => !gone && setInfo({ address: a, name, symbol, decimals: Number(decimals) }), () => !gone && setInfo({ error: "No token at this address on Core." }));
    return () => { gone = true; };
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(id, calls, ok) {
    setJob({ id, step: "Preparing…" });
    try {
      for (const [i, c] of calls.entries()) await send(account, c, (s) => setJob({ id, step: calls.length > 1 ? `${i + 1} of ${calls.length}: ${s}` : s }));
      const now = await refresh();
      if (now) await loadList(now).catch(() => {});
      setJob({ id, ok });
      return true;
    } catch (e) {
      await refresh();
      setJob({ id, error: airdropProblem(e) });
      return false;
    }
  }

  async function endAirdrop() {
    if (drop.open && !(await run("end", [setOpenCall(false)], "Claiming is closed."))) return;
    // Someone may have claimed just before it closed, so the amount is read again.
    const now = await refresh();
    if (!now) return setJob({ id: "end", error: "Claiming is closed, but the balance couldn't be read. Press End airdrop again." });
    if (now.balance === 0n || (await run("end", [withdrawCall(now.token, now.balance)], "The airdrop has ended. The unclaimed tokens are in your wallet."))) setSure(false);
  }

  const busy = !!job?.step;
  const Note = ({ id }) => (job?.id === id && (job.error || job.ok) ? <p role="status" style={{ color: job.error ? LOSS : "#00A863" }}>{job.error ?? job.ok}</p> : null);
  const Button = ({ id, children, disabled, onClick, plain }) => (
    <button disabled={disabled || busy} onClick={onClick} className="w-full min-h-[44px] px-4 py-2.5 rounded-full text-[14px] font-semibold flex items-center justify-center gap-2" style={disabled ? { background: P.ctaDisabledBg, color: P.ctaDisabledText } : plain ? { background: P.pillBg, color: P.textPrimary } : { background: P.ctaBg, color: P.ctaText }}>
      {busy && job.id === id ? <><Loader2 size={15} className="animate-spin shrink-0" /> {job.step}</> : children}
    </button>
  );
  const field = { background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary };

  const known = useMemo(() => new Set(list.map((e) => e.wallet)), [list]);
  const loaded = drop.deployed && list.length === drop.entries.size && LIST.every((w) => known.has(w));
  const pasted = useMemo(() => parseList(text, standard), [text, standard]);
  // Until the list is loaded, pasted wallets go in together with it.
  const rows = useMemo(() => (loaded ? [] : toLoad(pasted.rows, list)), [loaded, pasted, list]);
  const loadCalls = useMemo(() => listCalls(rows, drop.deployed ? drop.entries : undefined), [rows, drop.root, drop.deployed]); // eslint-disable-line react-hooks/exhaustive-deps
  const added = rows.filter((r) => !BUILT_IN.has(r.wallet)).length;
  const changes = changedRows(pasted.rows, list);
  const fresh = changes.filter((r) => !drop.entries.has(r.wallet)).length;
  const short_ = drop.deployed ? (drop.unclaimed > drop.balance ? drop.unclaimed - drop.balance : 0n) : 0n;
  const funded = !!drop.token && drop.unclaimed > 0n && short_ === 0n;
  const active = `${list.filter((e) => e.amount > 0n).length} wallets`;
  const pasteBox = (
    <>
      <label className="flex items-center gap-2">Amount when a line has none <input aria-label="Standard amount" value={standard} onChange={(e) => setStandard(e.target.value.trim())} inputMode="decimal" className="w-24 rounded-lg px-2 py-1.5 font-mono" style={field} /></label>
      <textarea aria-label="Wallets to change" value={text} onChange={(e) => setText(e.target.value)} rows={5} spellCheck={false} autoCapitalize="none" placeholder={"0x…\n0x… 10000"} className="w-full rounded-xl px-3 py-2.5 text-[12.5px] font-mono" style={field} />
      {pasted.bad.length > 0 && <p className="break-all" style={{ color: LOSS }}>Can't read {pasted.bad.length === 1 ? "this line" : `${pasted.bad.length} lines`}: {pasted.bad.slice(0, 3).join(" · ")}</p>}
    </>
  );
  const shown = list.filter((e) => e.amount > 0n && (!find.trim() || e.wallet.includes(find.trim().toLowerCase())));

  return (
    <div className="mt-12 flex flex-col gap-3" aria-label="Admin">
      <div>
        <h2 className="font-display text-[22px] font-bold">Admin</h2>
        <p className="text-[13px] mt-1" style={{ color: P.textSecondary }}>Only this wallet sees this part. Do the steps in order. Each one is confirmed in your wallet and costs a little CORE.</p>
      </div>

      <Step P={P} n={1} title="Deploy the contract" done={drop.deployed}>
        {drop.deployed ? <p>The contract is live on Core.</p> : <><p>This creates the contract that holds the tokens. Your wallet is its owner. You do this once.</p><Button id="deploy" onClick={() => run("deploy", [deployCall()], "Deployed.")}>Deploy contract</Button></>}
        <Note id="deploy" />
      </Step>

      <Step P={P} n={2} title="Load the wallets" done={loaded}>
        {loaded
          ? <p>{list.filter((e) => e.amount > 0n).length} wallets are in the contract.</p>
          : (
            <>
              <p>{rows.length} wallets{added ? `, ${added} of them added by you below` : ""}, {amountText(rows.reduce((t, r) => t + r.amount, 0n))} tokens in total.</p>
              <p><b style={{ color: P.textPrimary }}>More wallets to add?</b> Paste them here, one per line. To give a different amount, write it after the address: <span className="font-mono">0x… 10000</span>. You can also add more later, at any time.</p>
              {pasteBox}
              <p>{loadCalls.length === 1 ? "One confirmation" : `${loadCalls.length} confirmations`}. The network fee is about {(0.01 + rows.length * 0.00055).toFixed(2)} CORE. Your wallet may show a higher maximum.</p>
              <Button id="load" disabled={!drop.deployed || list.length !== drop.entries.size || !rows.length || pasted.bad.length > 0} onClick={async () => { if (await run("load", loadCalls, "All wallets are loaded.")) setText(""); }}>Load {rows.length} wallets</Button>
              {!drop.deployed && <p>Deploy the contract first. What you paste here stays on this phone until then.</p>}
            </>
          )}
        <Note id="load" />
      </Step>

      {loaded && (
        <section className="rounded-2xl p-4 flex flex-col gap-2.5 text-[13px] leading-relaxed" style={{ background: P.panel, border: `1px solid ${P.panelBorder}`, color: P.textSecondary }}>
          <h3 className="text-[15px] font-semibold" style={{ color: P.textPrimary }}>Add more wallets</h3>
          <p>Paste new wallets here, one per line. To give a different amount, write it after the address: <span className="font-mono">0x… 10000</span>. This also changes a wallet that is already in; 0 removes it. Wallets that already claimed stay as they are.</p>
          {pasteBox}
          {pasted.rows.length > 0 && <p>{fresh} new{changes.length > fresh ? `, ${changes.length - fresh} changed` : ""}{pasted.rows.length > changes.length ? `, ${pasted.rows.length - changes.length} already in` : ""}.</p>}
          {drop.open && <p>Claiming is open, so the contract must already hold enough for what you add.</p>}
          <Button id="change" disabled={!changes.length || pasted.bad.length > 0} onClick={async () => { if (await run("change", listCalls(changes, drop.entries), fresh === changes.length ? (fresh === 1 ? "1 wallet added." : `${fresh} wallets added.`) : "Saved.")) setText(""); }}>{changes.length && fresh < changes.length ? "Save changes" : fresh === 1 ? "Add 1 wallet" : fresh ? `Add ${fresh} wallets` : "Add wallets"}</Button>
          <Note id="change" />
        </section>
      )}

      <Step P={P} n={3} title="Set the token" done={!!drop.token}>
        {drop.token && <p className="break-all">Now: <b style={{ color: P.textPrimary }}>{drop.symbol}</b> <span className="font-mono">{drop.token}</span></p>}
        {drop.claimedCount > 0 ? <p>Wallets have claimed this token, so it can't be changed.</p> : (
          <>
            <input aria-label="Token contract address" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Paste the $MANGO contract address" autoCapitalize="none" autoCorrect="off" spellCheck={false} className="w-full rounded-xl px-3 py-2.5 text-[13px] font-mono" style={field} />
            {info?.error && <p style={{ color: LOSS }}>{info.error}</p>}
            {info?.symbol && <p>This is <b style={{ color: P.textPrimary }}>{info.name} ({info.symbol})</b>. Anyone can use the same name, so compare the address with your own launch page.</p>}
            {info?.symbol && info.decimals !== 18 && <p style={{ color: LOSS }}>This token has {info.decimals} decimals. The airdrop needs 18.</p>}
            <Button id="token" plain={!!drop.token} disabled={!drop.deployed || drop.open || !info?.symbol || info.decimals !== 18} onClick={async () => { if (await run("token", [setTokenCall(info.address)], "Token set.")) setToken(""); }}>{drop.token ? "Change token" : "Set token"}</Button>
          </>
        )}
        <Note id="token" />
      </Step>

      <Step P={P} n={4} title="Deposit the tokens" done={funded}>
        {!drop.token ? <p>Set the token first.</p> : (
          <>
            <p>In the contract: <b style={{ color: P.textPrimary }}>{amountText(drop.balance)}</b>. Needed for everyone who hasn't claimed: <b style={{ color: P.textPrimary }}>{amountText(drop.unclaimed)}</b>.</p>
            {short_ > 0n && wallet != null && wallet < short_ && <p style={{ color: LOSS }}>Your wallet has {amountText(wallet)} {drop.symbol}. You need {amountText(short_)}.</p>}
            {short_ > 0n && <Button id="deposit" disabled={wallet == null || wallet < short_} onClick={() => run("deposit", [depositCall(drop.token, short_)], "Deposited.")}>Deposit {amountText(short_)} {drop.symbol}</Button>}
          </>
        )}
        <Note id="deposit" />
      </Step>

      <Step P={P} n={5} title={drop.open ? "Claiming is open" : "Open claiming"} done={drop.open}>
        <p>{drop.open ? `Claimed so far: ${amountText(drop.totalClaimed)}, by ${drop.claimedCount} of ${active}.` : drop.claimedCount > 0 ? `Claiming is closed. Claimed so far: ${amountText(drop.totalClaimed)}, by ${drop.claimedCount} of ${active}.` : "Until you open it, people can only check if they are eligible."}</p>
        {drop.open
          ? <Button id="open" plain onClick={() => run("open", [setOpenCall(false)], "Claiming is closed.")}>Close claiming</Button>
          : <Button id="open" disabled={!funded || !loaded} onClick={() => run("open", [setOpenCall(true)], "Claiming is open.")}>Open claiming</Button>}
        {!drop.open && !(funded && loaded) && <p>Finish the steps above first.</p>}
        <Note id="open" />
      </Step>

      {drop.deployed && drop.entries.size > 0 && (
        <section className="rounded-2xl p-4 text-[13px]" style={{ background: P.panel, border: `1px solid ${P.panelBorder}`, color: P.textSecondary }}>
          <h3 className="text-[15px] font-semibold" style={{ color: P.textPrimary }}>Wallets ({list.filter((e) => e.amount > 0n).length})</h3>
          <input aria-label="Find a wallet" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find a wallet" autoCapitalize="none" className="mt-2 w-full rounded-xl px-3 py-2.5 text-[13px] font-mono" style={field} />
          <div className="mt-2 max-h-72 overflow-y-auto">
            {shown.map((e) => (
              <button key={e.wallet} title="Edit" disabled={e.claimed} onClick={() => setText((t) => `${t.trim() ? `${t.trim()}\n` : ""}${e.wallet} ${amountText(e.amount).replace(/,/g, "")}`)} className="w-full flex items-center justify-between py-2" style={{ borderBottom: `1px solid ${P.divider}` }}>
                <span className="font-mono">{short(e.wallet)}</span><span style={{ color: P.textPrimary }}>{amountText(e.amount)}{e.claimed ? " · claimed" : ""}</span>
              </button>
            ))}
            {shown.length === 0 && <p className="py-2">No wallet found.</p>}
          </div>
          <p className="mt-2">Tap a wallet to edit its amount above.</p>
        </section>
      )}

      {drop.token && (drop.open || drop.balance > 0n) && (
        <section className="rounded-2xl p-4 flex flex-col gap-2.5 text-[13px] leading-relaxed" style={{ border: `1px solid ${ORANGE}`, color: P.textSecondary }}>
          <h3 className="text-[15px] font-semibold" style={{ color: P.textPrimary }}>End the airdrop</h3>
          <p>{drop.open ? "Closes claiming, then sends" : "Sends"} every unclaimed token ({amountText(drop.balance)} {drop.symbol}) back to your wallet. Nobody can claim after that, unless you deposit and open again.</p>
          <label className="flex items-center gap-2"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> Yes, end it</label>
          <Button id="end" plain disabled={!sure} onClick={endAirdrop}>End airdrop</Button>
        </section>
      )}
      <Note id="end" />
    </div>
  );
}
