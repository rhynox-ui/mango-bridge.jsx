// src/CoreTokens.jsx
//
// The Core token list (search, memeko's bonding tokens, ArcherSwap's tokens),
// the token logo, and the Core spotlight shown on the Bridge tab.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Search, X } from "lucide-react";
import { TokenETH, TokenUSDC, TokenUSDT } from "@web3icons/react";
import { CORE_TOKENS } from "./coreBridge.js";
import { GAIN } from "./theme.js";
import { isCoreAddress, mergeCoreTokens, searchCoreTokens, sortCoreTokens } from "./coreChain.js";
import { fetchArcher, fetchBonding, fetchFeatured, searchArcher } from "./coreData.js";

export const CORE_ORANGE = "#FF9211";
const LOSS = "#D92D20";

export const usdShort = (n) => {
  if (n == null || !(n >= 0)) return "—";
  for (const [size, unit] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]]) if (n >= size) return `$${(n / size).toFixed(2)}${unit}`;
  return `$${n.toFixed(2)}`;
};
export function priceUsd(n) {
  if (!(n > 0)) return "—";
  if (n >= 0.01) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
  return `$${n.toFixed(Math.min(18, 3 - Math.floor(Math.log10(n))))}`;
}
export const shortAddress = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function CoreIcon({ size = 18 }) {
  return <img src="/core.png" alt="" className="rounded-full shrink-0" style={{ width: size, height: size }} />;
}
/** The token's own picture; its first letter when there is none or it doesn't load. */
/** USDT, USDC and WETH as Core's bridge issues them, by address. */
export const BRIDGED = new Map([["USDT", TokenUSDT], ["USDC", TokenUSDC], ["ETH", TokenETH]].map(([k, Icon]) => [CORE_TOKENS[k].address.toLowerCase(), Icon]));

export function CoreTokenLogo({ token, size = 32, P }) {
  const [failed, setFailed] = useState(null);
  if (token.logo && failed !== token.logo) {
    return <img src={token.logo} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(token.logo)} className="rounded-full object-cover shrink-0" style={{ width: size, height: size, background: P.pillBg }} />;
  }
  const Bridged = BRIDGED.get(token.address?.toLowerCase());
  if (Bridged) return <span className="rounded-full shrink-0 overflow-hidden" style={{ width: size, height: size }}><Bridged variant="background" size={size} /></span>;
  return <span className="rounded-full shrink-0 flex items-center justify-center font-semibold uppercase" style={{ width: size, height: size, background: P.pillBg, color: P.textSecondary, fontSize: size * 0.42 }}>{token.symbol.slice(0, 1)}</span>;
}
export function Change({ value }) {
  if (value == null) return null;
  return <span style={{ color: value >= 0 ? GAIN : LOSS }}>{value >= 0 ? "+" : ""}{value.toFixed(2)}%</span>;
}
export function BondingBar({ value, P, width }) {
  return (
    <span className="inline-block h-1.5 rounded-full overflow-hidden align-middle" style={{ width: width ?? "100%", background: P.pillBg }}>
      <span className="block h-full rounded-full" style={{ width: `${Math.max(2, value)}%`, background: CORE_ORANGE }} />
    </span>
  );
}

/** A window over the whole page, menu bar included. */
export function Overlay({ children, onClose, className = "items-center justify-center p-4" }) {
  return createPortal(
    <div className={`fixed inset-0 flex ${className}`} style={{ background: "rgba(4,5,7,0.6)", zIndex: 60, fontFamily: "'Inter', sans-serif" }} onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      {children}
    </div>,
    document.body,
  );
}

function TokenRow({ token, onPick, P }) {
  return (
    <button onClick={() => onPick(token)} className="w-full flex items-center gap-2.5 px-2 py-2.5 rounded-xl text-left">
      <CoreTokenLogo token={token} size={36} P={P} />
      <span className="flex-1 min-w-0">
        <span className="flex items-baseline gap-1.5">
          <span className="text-[13.5px] font-semibold truncate" style={{ color: P.textPrimary }}>{token.symbol}</span>
          <span className="text-[11px] truncate" style={{ color: P.textMuted }}>{token.name}</span>
        </span>
        <span className="block text-[11px] truncate" style={{ color: P.textSecondary }}>
          MC {usdShort(token.marketCapUsd)} · Vol {usdShort(token.volumeUsd24h)}
        </span>
        {token.bonding != null && (
          <span className="flex items-center gap-1.5 mt-1 text-[10.5px] font-medium" style={{ color: P.textSecondary }}>
            <BondingBar value={token.bonding} P={P} width={64} /> {token.bonding.toFixed(1)}% bonded
          </span>
        )}
      </span>
      <span className="text-right shrink-0">
        <span className="block text-[12px] font-mono" style={{ color: P.textPrimary }}>{priceUsd(token.priceUsd)}</span>
        <span className="block text-[11px] font-mono"><Change value={token.change24h} /></span>
        <span className="block text-[10px] font-mono" style={{ color: P.textMuted }}>{shortAddress(token.address)}</span>
      </span>
    </button>
  );
}

const LISTS = [
  { id: "progress", label: "Bonding" },
  { id: "new", label: "New" },
  { id: "archer", label: "ArcherSwap" },
];

export function CoreTokenPicker({ P, onPick, onClose }) {
  const [list, setList] = useState("progress");
  const [query, setQuery] = useState("");
  const [bonding, setBonding] = useState(null);
  const [archer, setArcher] = useState(null);
  const [found, setFound] = useState({ q: "", tokens: [] });
  const [problem, setProblem] = useState({});
  const box = useRef(null);

  useEffect(() => {
    let gone = false;
    fetchBonding().then((t) => !gone && setBonding(t), () => !gone && setProblem((p) => ({ ...p, bonding: true })));
    fetchArcher().then((t) => !gone && setArcher(t), () => !gone && setProblem((p) => ({ ...p, archer: true })));
    const onKey = (e) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    box.current?.focus({ preventScroll: true });
    return () => { gone = true; document.removeEventListener("keydown", onKey); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const q = query.trim();
  useEffect(() => {
    if (q.length < 2 || isCoreAddress(q)) return;
    let gone = false;
    const t = setTimeout(() => searchArcher(q).then((tokens) => !gone && setFound({ q, tokens }), () => {}), 400);
    return () => { gone = true; clearTimeout(t); };
  }, [q]);

  const rows = useMemo(() => {
    if (q) return sortCoreTokens(mergeCoreTokens([searchCoreTokens(bonding ?? [], q), searchCoreTokens(archer ?? [], q), found.q === q ? found.tokens : []]), "volume");
    if (list === "archer") return archer && [...archer].sort((a, b) => (b.volumeUsd24h ?? 0) - (a.volumeUsd24h ?? 0));
    return bonding && sortCoreTokens(bonding, list);
  }, [q, list, bonding, archer, found]);
  const failed = !q && problem[list === "archer" ? "archer" : "bonding"];

  return (
    <Overlay onClose={onClose} className="items-end sm:items-center justify-center sm:p-4">
      <div role="dialog" aria-label="Pick a Core token" className="w-full max-w-md rounded-t-2xl sm:rounded-2xl p-4 flex flex-col" style={{ background: P.bg, border: `1px solid ${P.panelBorder}`, height: "min(85vh, 640px)" }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[16px] font-semibold flex items-center gap-2" style={{ color: P.textPrimary }}><CoreIcon size={20} /> Core tokens</span>
          <button onClick={onClose} aria-label="Close"><X size={18} color={P.textMuted} /></button>
        </div>
        <label className="flex items-center gap-2 rounded-xl px-3 py-2.5" style={{ background: P.input, border: `1px solid ${P.panelBorder}` }}>
          <Search size={14} color={P.textMuted} />
          <input ref={box} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, symbol or token address" spellCheck={false} autoCapitalize="none" className="bg-transparent w-full text-[14px]" style={{ color: P.textPrimary }} />
        </label>
        {!q && (
          <div className="flex gap-1.5 mt-3">
            {LISTS.map((l) => (
              <button key={l.id} onClick={() => setList(l.id)} className="px-3 py-1.5 rounded-full text-[12px] font-semibold" style={{ background: list === l.id ? P.ctaBg : P.pillBg, color: list === l.id ? P.ctaText : P.textSecondary }}>{l.label}</button>
            ))}
          </div>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto mt-2 -mx-2">
          {isCoreAddress(q) && !rows?.length ? (
            <button onClick={() => onPick({ address: q.toLowerCase() })} className="w-full px-3 py-3 text-left text-[13px] font-semibold" style={{ color: P.textPrimary }}>Open {shortAddress(q)}</button>
          ) : rows?.length ? (
            rows.slice(0, 120).map((t) => <TokenRow key={t.address} token={t} onPick={onPick} P={P} />)
          ) : (
            <div className="py-10 px-6 text-center text-[12.5px]" style={{ color: P.textMuted }}>
              {failed ? "This list did not load. Close it and try again in a moment." : rows ? "No Core token matches. You can paste its address." : "Loading tokens…"}
            </div>
          )}
        </div>
      </div>
    </Overlay>
  );
}

/** Core, first on the Bridge tab: what it is and three live tokens, one tap from trading them. */
export function CoreSpotlight({ P, onOpen }) {
  const [tokens, setTokens] = useState([]);
  useEffect(() => {
    let gone = false;
    fetchFeatured(3).then((t) => !gone && setTokens(t), () => {});
    return () => { gone = true; };
  }, []);
  return (
    <div className="rounded-2xl p-3.5 mb-4" style={{ background: "#0E0E10", border: `1px solid ${CORE_ORANGE}` }}>
      <button onClick={() => onOpen(null)} className="w-full flex items-center gap-3 text-left">
        <CoreIcon size={38} />
        <span className="flex-1 min-w-0">
          <span className="block font-display text-[15px] font-semibold" style={{ color: "#FFFFFF" }}>Trade on Core</span>
          <span className="block text-[12px]" style={{ color: "#B9B9BF" }}>memeko.fun bonding tokens and ArcherSwap, paid in CORE</span>
        </span>
        <ChevronRight size={18} color={CORE_ORANGE} />
      </button>
      {tokens.length > 0 && (
        <div className="flex gap-1.5 mt-3">
          {tokens.map((t) => (
            <button key={t.address} onClick={() => onOpen(t.address)} className="flex-1 min-w-0 flex items-center gap-1.5 rounded-full pl-1 pr-2 py-1" style={{ background: "#1F1F22" }}>
              <CoreTokenLogo token={t} size={20} P={P} />
              <span className="text-[11.5px] font-semibold truncate" style={{ color: "#FFFFFF" }}>{t.symbol}</span>
              {t.bonding != null && <span className="text-[10.5px] font-mono ml-auto" style={{ color: CORE_ORANGE }}>{Math.round(t.bonding)}%</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
