// src/AirdropPage.jsx
//
// mangoprotocol.site/airdrop: check a wallet, and claim once claiming is open.
// Shared by link only, the app's menus don't show it. The owner's wallet also
// gets the admin panel. What can happen is decided by the contract (airdrop.js).

import React, { useCallback, useEffect, useState } from "react";
import { useAccount, useDisconnect } from "wagmi";
import { getPublicClient, sendTransaction, switchChain } from "wagmi/actions";
import { useAppKit } from "@reown/appkit/react";
import { Check, Loader2, Moon, Sun, X } from "lucide-react";
import { config } from "./wagmi.js";
import { GAIN, PALETTE } from "./theme.js";
import { MangoLogo } from "./MangoLogo.jsx";
import { CORE_CHAIN_ID, CORE_EXPLORER } from "./coreChain.js";
import { AIRDROP_ADDRESS, AIRDROP_ADMIN, confirmed, airdropProblem, amountText, claimCall, cleanAddress, readDrop, readWallet } from "./airdrop.js";
import AirdropAdmin from "./AirdropAdmin.jsx";

const ORANGE = "#FF9211";
const LOSS = "#D92D20";
const THEME = "mango:theme";
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const client = () => getPublicClient(config, { chainId: CORE_CHAIN_ID });

/** Tries a transaction out, sends it from the connected wallet and waits for it. */
export async function sendOnCore(account, call, onStep) {
  const c = client();
  await c.call({ account, to: call.to, data: call.data });
  onStep("Switch your wallet to Core");
  await switchChain(config, { chainId: CORE_CHAIN_ID });
  onStep("Confirm in your wallet");
  const hash = await sendTransaction(config, { account, chainId: CORE_CHAIN_ID, to: call.to, data: call.data });
  onStep("Waiting for Core to confirm…");
  const receipt = await confirmed(c, hash);
  if (receipt.status !== "success") throw new Error("Core rejected the transaction.");
  return hash;
}

export default function AirdropPage() {
  const [theme, setTheme] = useState(() => { try { return JSON.parse(localStorage.getItem(THEME)) === "dark" ? "dark" : "light"; } catch { return "light"; } });
  const P = PALETTE[theme];
  const { address: account } = useAccount();
  const { disconnect } = useDisconnect();
  const { open: openWallets } = useAppKit();
  const [drop, setDrop] = useState(null);
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState(null); // { wallet, amount, claimed } | { error } | { busy }
  const [claim, setClaim] = useState(null); // { step } | { error } | { hash }

  const refresh = useCallback(async () => {
    try { const d = await readDrop(client()); setDrop(d); return d; } catch { return null; }
  }, []);
  useEffect(() => {
    refresh();
    const t = setInterval(() => document.visibilityState === "visible" && refresh(), 20_000);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => { document.body.style.background = P.bg; }, [P]);

  const check = useCallback(async (text) => {
    const wallet = cleanAddress(text);
    setClaim(null);
    if (!wallet) return setResult({ error: "Paste a full wallet address. It starts with 0x and has 42 characters." });
    setResult({ busy: true });
    try { const d = await readDrop(client()); const r = await readWallet(client(), wallet, d); setDrop(d); setResult({ wallet, ...r }); } catch { setResult({ error: "Couldn't reach Core. Try again in a moment." }); }
  }, []);
  // A connected wallet is checked by itself.
  useEffect(() => { if (account) { setTyped(account); check(account); } }, [account, check]);
  // Claiming opens or closes while someone is looking: read their result again.
  useEffect(() => { if (result?.wallet && drop) readWallet(client(), result.wallet, drop).then((r) => setResult((now) => (now?.wallet === result.wallet ? { ...now, ...r } : now))).catch(() => {}); }, [drop?.open, drop?.root]); // eslint-disable-line react-hooks/exhaustive-deps

  async function doClaim() {
    try {
      const now = await readDrop(client()); // the newest list, so the proof fits
      const hash = await sendOnCore(account, claimCall(now, account.toLowerCase()), (step) => setClaim({ step }));
      setClaim({ hash });
      setResult((r) => ({ ...r, claimed: true }));
      refresh();
    } catch (e) { setClaim({ error: airdropProblem(e) }); }
  }

  const symbol = `$${drop?.symbol ?? "MANGO"}`;
  // Closed again after people claimed: paused or over, no longer "soon".
  const wasOpen = !!drop && !drop.open && drop.claimedCount > 0;
  const mine = result?.wallet && account?.toLowerCase() === result.wallet;
  const isAdmin = account && account.toLowerCase() === (drop?.owner ?? AIRDROP_ADMIN);
  const button = { background: P.ctaBg, color: P.ctaText };
  const quiet = { background: P.pillBg, color: P.textPrimary };

  return (
    <div className="min-h-screen flex flex-col" style={{ background: P.bg, color: P.textPrimary }}>
      <header className="flex items-center justify-between gap-2 px-4 md:px-6 h-16" style={{ borderBottom: `1px solid ${P.divider}` }}>
        <a href="/" className="flex items-center gap-2 min-w-0"><MangoLogo size={24} color={P.textPrimary} /><span className="font-display text-[15px] font-semibold truncate">Mango Protocol</span></a>
        <div className="flex items-center gap-2 shrink-0">
          <button aria-label="Light or dark" onClick={() => { const next = theme === "dark" ? "light" : "dark"; setTheme(next); try { localStorage.setItem(THEME, JSON.stringify(next)); } catch { /* private mode */ } }} className="w-9 h-9 rounded-full flex items-center justify-center" style={{ background: P.pillBg }}>{theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}</button>
          {account
            ? <button onClick={() => { disconnect(); setResult(null); setTyped(""); setClaim(null); }} title="Disconnect" className="h-9 px-3.5 rounded-full text-[13px] font-semibold font-mono" style={quiet}>{short(account)}</button>
            : <button onClick={() => openWallets({ view: "Connect" })} className="h-9 px-4 rounded-full text-[13px] font-semibold" style={button}>Connect</button>}
        </div>
      </header>

      <main className="w-full max-w-[460px] mx-auto px-4 pt-10 pb-16 flex-1">
        <span className="w-14 h-14 mb-5 rounded-full flex items-center justify-center" style={{ background: "#FFFFFF", border: `1px solid ${P.panelBorder}` }}><MangoLogo size={34} color="#0A0A0B" /></span>
        <h1 className="font-display text-[34px] leading-[1.1] font-bold">{symbol} airdrop</h1>
        <p className="text-[14.5px] leading-relaxed mt-3" style={{ color: P.textSecondary }}>For Core community members who left their wallet address under our launch post on X. Check yours below.</p>

        <div className="mt-6 rounded-2xl p-4" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
          <form onSubmit={(e) => { e.preventDefault(); check(typed); }}>
            <label htmlFor="wallet" className="text-[13px] font-medium" style={{ color: P.textSecondary }}>Your Core wallet address</label>
            <input id="wallet" value={typed} onChange={(e) => { setTyped(e.target.value); setResult(null); setClaim(null); }} placeholder="0x…" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} className="mt-2 w-full rounded-xl px-3.5 py-3 text-[14px] font-mono" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }} />
            <button type="submit" disabled={!typed.trim() || result?.busy} className="mt-3 w-full h-12 rounded-full text-[15px] font-semibold flex items-center justify-center gap-2" style={typed.trim() ? button : { background: P.ctaDisabledBg, color: P.ctaDisabledText }}>
              {result?.busy ? <><Loader2 size={16} className="animate-spin" /> Checking…</> : "Check eligibility"}
            </button>
          </form>

          {result?.error && <p role="alert" className="mt-3 text-[13px]" style={{ color: LOSS }}>{result.error}</p>}
          {result?.wallet && result.amount === 0n && (
            <div role="status" className="mt-4 rounded-xl p-4" style={{ background: P.input, border: `1px solid ${P.panelBorder}` }}>
              <div className="flex items-center gap-2 text-[15px] font-semibold"><X size={17} color={LOSS} /> Not on the list</div>
              <p className="text-[13px] mt-1" style={{ color: P.textSecondary }}>{short(result.wallet)} is not eligible. If you commented with another wallet, check that one.{drop?.open || wasOpen ? "" : " We are still adding wallets, so you can also check again later."}</p>
            </div>
          )}
          {result?.amount > 0n && (
            <div role="status" className="mt-4 rounded-xl p-4" style={{ background: P.input, border: `1px solid ${GAIN}` }}>
              {result.claimed
                ? <div className="flex items-center gap-2 text-[15px] font-semibold"><Check size={17} color={GAIN} /> Claimed</div>
                : <><div className="font-display text-[20px] font-bold">Congratulations! 🎉</div><p className="text-[14px] mt-1">You are eligible for the {symbol} airdrop.</p></>}
              <div className="font-display text-[30px] font-bold mt-2 leading-none">{amountText(result.amount)} <span className="text-[17px]">{symbol}</span></div>
              <p className="text-[12.5px] mt-1.5 font-mono" style={{ color: P.textSecondary }}>{short(result.wallet)}</p>
              {claim?.hash && <a href={`${CORE_EXPLORER}/tx/${claim.hash}`} target="_blank" rel="noopener noreferrer" className="inline-block mt-2 text-[13px] underline underline-offset-2">View transaction</a>}
              {!result.claimed && (!drop?.open
                ? <div className="mt-4 w-full h-12 rounded-full text-[15px] font-semibold flex items-center justify-center" style={{ border: `1px solid ${ORANGE}`, color: P.textPrimary }}>{wasOpen ? "Claiming is closed" : "Claim opens soon"}</div>
                : <button onClick={mine ? doClaim : () => openWallets({ view: account ? "Account" : "Connect" })} disabled={!!claim?.step} className="mt-4 w-full h-12 rounded-full text-[15px] font-semibold flex items-center justify-center gap-2" style={button}>
                    {claim?.step ? <><Loader2 size={16} className="animate-spin" /> {claim.step}</> : mine ? `Claim ${amountText(result.amount)} ${symbol}` : `Connect ${short(result.wallet)} to claim`}
                  </button>)}
              {claim?.error && <p role="alert" className="mt-3 text-[13px]" style={{ color: LOSS }}>{claim.error}</p>}
            </div>
          )}
        </div>

        <ul className="mt-5 flex flex-col gap-2 text-[13px] leading-relaxed" style={{ color: P.textSecondary }}>
          <li>Checking is free and needs no wallet connection.</li>
          <li>{drop?.open ? "Claiming is open. You need a little CORE for the network fee." : wasOpen ? "Claiming is closed." : <>We'll announce when claiming opens on <a href="https://x.com/Mango_protocol" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" style={{ color: P.textPrimary }}>@Mango_protocol</a>.</>}</li>
          <li>Claim only on mangoprotocol.site/airdrop.</li>
          {drop?.token && <li className="break-all">Token: <a href={`${CORE_EXPLORER}/token/${drop.token}`} target="_blank" rel="noopener noreferrer" className="font-mono underline underline-offset-2" style={{ color: P.textPrimary }}>{drop.token}</a></li>}
          {drop?.deployed && <li className="break-all">Airdrop contract: <a href={`${CORE_EXPLORER}/address/${AIRDROP_ADDRESS}`} target="_blank" rel="noopener noreferrer" className="font-mono underline underline-offset-2" style={{ color: P.textPrimary }}>{AIRDROP_ADDRESS}</a></li>}
        </ul>

        {isAdmin && drop && <AirdropAdmin P={P} account={account} drop={drop} refresh={refresh} client={client} send={sendOnCore} />}
      </main>
    </div>
  );
}
