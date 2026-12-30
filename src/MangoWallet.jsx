// src/MangoWallet.jsx
//
// Mango Wallet: a genuinely self-custodial wallet. The recovery phrase is
// generated, encrypted, and stored ENTIRELY in the browser — src/wallet/
// keys.js and src/wallet/vault.js never make a network call, and nothing
// here ever sends a mnemonic, private key, or derived signing material to
// Mango's backend in any form. That's a deliberate, different trust
// model from the Telegram bot's wallet (which is necessarily custodial —
// see mango-telegram-bot's wallet.service.ts).
//
// This component now runs in TWO places, deliberately not offering the
// same thing in both:
//   - The browser extension (extension/) — the real wallet. Its popup
//     bundles this exact file (extension/build.mjs redirects its
//     walletRpc.js import to extension/src/rpc.js, a Vite-independent
//     equivalent) and renders it in full: onboarding, multi-wallet/
//     account management, balances, send. The extension is also the
//     ONLY place a dApp can actually connect to Mango Wallet — a plain
//     browser tab has no way to inject window.ethereum/window.solana
//     into other pages, only an installed extension can.
//   - The main site — a pointer to the extension, not a second wallet.
//     isExtensionPage() (near MangoWalletTab, below) is what tells the
//     two apart: it's only ever true on the extension's own chrome-
//     extension:// pages. A separate in-site wallet with no dApp
//     connectivity would just be a second wallet a visitor could mistake
//     for the same one, with no real advantage over the extension's own —
//     so the site shows "install the extension" (or, once it's
//     installed, "open it") instead of running its own onboarding here.
//
// STATUS:
// - Real: create/import a BIP-39 wallet, password-encrypted local storage
//   (AES-256-GCM via Web Crypto, PBKDF2-SHA256/600k), one EVM address
//   (valid across all 27 EVM chains this wallet supports — 14 shared with
//   the Bridge, 13 wallet-only, see walletChains.js) + one Solana address,
//   derived from a single seed (same derivation paths MetaMask/Phantom
//   use — see src/wallet/keys.js for why that matters); live native AND
//   token balance display (ERC-20 on EVM, SPL on Solana, both restricted
//   to addresses this project has independently verified — never a
//   guessed contract/mint address); real USD price display for assets
//   with a confidently-verified CoinGecko id (walletPrices.js); password-
//   gated reveal of the recovery phrase; wallet reset; sending native and
//   token transfers on both chain families with a real fee estimate
//   shown before confirming; unlimited HD-derived accounts under one seed
//   (same "Add account" model OKX Wallet uses — see keys.js's
//   deriveAccountAtIndex); multiple independent seed-phrase WALLETS too
//   (OKX's separate "Add wallet" — a different seed entirely, new or
//   imported, each with its own unlimited accounts, all under the one
//   password set at onboarding); standalone private-key import/export as
//   a separate, single-chain concept from either (matching OKX's own
//   restriction: a raw imported key has no seed to derive siblings from);
//   custom names for wallets, HD accounts, and imported keys alike. All
//   of this is offline-verified (real transaction construction/signing/
//   encoding, checked against this sandbox's own tools) but NOT
//   broadcast-tested against a live network — this sandbox's egress
//   proxy blocks RPC and price-API traffic entirely (confirmed via direct
//   curl, same limitation documented in solana-program/README.md for the
//   Solana program side of this project) — needs real-world testing on
//   the deployed site before WALLET_LIVE flips to true.
// - Also real, but a separate deliverable from this file: a browser
//   extension (extension/) injecting a real EIP-1193 provider
//   (window.ethereum) and a Phantom-compatible Solana provider
//   (window.solana) into every page, with EIP-6963 discovery, so any
//   dApp can connect to Mango Wallet like it would MetaMask or Phantom.
//   Its own vault is separate from this tab's (different browser
//   origin — see extension/README.md) and its signing logic
//   (extension/src/signing.js) is independently offline-verified in
//   scripts/verify-extension-signing.mjs, same real-crypto-recovery
//   discipline as this file's own send/sign paths.
// - Not yet built: an aggregate portfolio USD total (needs balance state
//   lifted out of each independent row).

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { balanceCacheKey, getCachedBalance, setCachedBalance } from "./wallet/balanceCache.js";
import { buildAggregatedRows } from "./wallet/assetAggregation.js";
// Resolved by each bundler: Vite emits a hashed /assets URL for the
// site, esbuild inlines it as a data URI for the extension popup (see
// extension/build.mjs). Importing rather than hardcoding a path is what
// lets ONE component serve both without a broken image in one of them.
import mangoHeroUrl from "./assets/mango-hero.png";
// Static, named imports only — same convention App.jsx's AssetIcon/ChainIcon
// already established for this package. A namespace import with dynamic
// property access (Web3Icons[name]) defeats tree-shaking and can pull the
// entire icon library into the bundle; these 13 are exactly what's used.
import {
  NetworkPolygon, NetworkOptimism, NetworkZksync, NetworkLinea, NetworkScroll, NetworkGnosis,
  NetworkMonad, NetworkSonic, NetworkMantle, NetworkBlast, NetworkBerachain, NetworkWorld, NetworkSeiNetwork,
  NetworkCelo, NetworkFantom, NetworkMoonbeam, NetworkCronos, NetworkMetisAndromeda, NetworkMode,
  NetworkZora, NetworkMantaPacific, NetworkTaiko, NetworkPolygonZkevm, NetworkFraxtal,
} from "@web3icons/react";
import { Wallet, Eye, EyeOff, Copy, Check, AlertTriangle, Lock, Plus, Download, RefreshCw, Trash2, ArrowLeft, ShieldAlert, ShieldCheck, ExternalLink, ChevronDown, Send as SendIcon, Pencil, Puzzle, QrCode, X as XIcon, Sun, Moon, Settings as SettingsIcon, FileText, Key as KeyIcon, Clock, Info } from "lucide-react";
import { isAddress, parseUnits } from "viem";
import { PublicKey } from "@solana/web3.js";
import jsQR from "jsqr";
import { PALETTE, fmt } from "./theme.js";
import { ChainBadge } from "./chainBadges.jsx";
import { MAINNET_CHAIN_IDS } from "./chainData.js";
import { generateMnemonic, isValidMnemonic, deriveAccountAtIndex, normalizeMnemonic, suggestBip39Words } from "./wallet/keys.js";
import { encryptSecret, decryptSecret, saveVault, loadVault, clearVault, deriveFullVaultSession } from "./wallet/vault.js";
import { parseImportedPrivateKey, KeyImportError } from "./wallet/walletKeyImport.js";
import {
  fetchWalletNativeBalance, fetchWalletSolanaBalance, fetchWalletTokenBalance, fetchWalletSplTokenBalance,
  getWalletChain, fetchErc20TokenMetadata, fetchSplMintDecimals, fetchSplTokenSymbol,
} from "./wallet/walletRpc.js";
import {
  estimateEvmSendFee, sendEvmNative, estimateSolanaSendFee, sendSolanaNative,
  estimateEvmTokenSendFee, sendEvmToken, estimateSplSendFee, sendSplToken,
} from "./wallet/sendTransaction.js";
import { tokensForWalletChain } from "./wallet/walletTokens.js";
import { MangoLogo } from "./MangoLogo.jsx";
import { SPL_TOKENS } from "./wallet/walletSplTokens.js";
import { fetchWalletPrices } from "./wallet/walletPrices.js";
import {
  WALLET_ONLY_CHAIN_ORDER, WALLET_ONLY_CHAIN_LABEL, WALLET_ONLY_NATIVE_SYMBOL,
} from "./wallet/walletChains.js";
import { loadCustomNetworks, addCustomNetwork, removeCustomNetwork } from "./wallet/customNetworks.js";
import { loadCustomTokens, addCustomToken, removeCustomToken } from "./wallet/customTokens.js";

const SOLANA_EXPLORER_TX_URL = "https://solscan.io/tx/";

function isValidChainAddress(chainKey, address) {
  if (!address || !address.trim()) return false;
  if (chainKey === "solana") {
    try { new PublicKey(address.trim()); return true; } catch { return false; }
  }
  return isAddress(address.trim());
}

// A scanned QR can be a bare address, an EIP-681 URI ("ethereum:0xAddr" or
// "ethereum:0xAddr@1?value=..."), or a Solana Pay URI
// ("solana:Addr?amount=..."). Real wallets (MetaMask, Phantom) accept all
// three shapes from a scanned code, not just a bare address, so this
// strips the scheme/chain-id/query portion down to the address itself
// rather than rejecting anything that isn't already plain text.
function parseScannedAddress(raw) {
  const text = (raw || "").trim();
  const schemeMatch = text.match(/^(ethereum|solana|bitcoin):(.+)$/i);
  const afterScheme = schemeMatch ? schemeMatch[2] : text;
  const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : null;
  const address = afterScheme.split(/[?@]/)[0].trim();
  return { address, isEvmScheme: scheme === "ethereum", isSolanaScheme: scheme === "solana" };
}

// Every chain the Bridge already supports, PLUS the wallet-only additions
// from walletChains.js — see that file for why those stay wallet-scoped
// rather than also being added to the Bridge's own chain list.
// Core leads, everywhere Mango lists its chains.
const WALLET_CHAIN_ORDER = [...new Set(["core", ...Object.keys(MAINNET_CHAIN_IDS), ...WALLET_ONLY_CHAIN_ORDER])];
const CHAIN_LABEL = {
  ethereum: "Ethereum", base: "Base", bnb: "BNB Chain", robinhood: "Robinhood Chain",
  stable: "Stable", solana: "Solana", arbitrum: "Arbitrum One", avalanche: "Avalanche",
  abstract: "Abstract", hyperevm: "HyperEVM", ink: "Ink", plasma: "Plasma",
  unichain: "Unichain", xlayer: "X Layer", arc: "Arc",
  ...WALLET_ONLY_CHAIN_LABEL,
};
const NATIVE_SYMBOL_BY_CHAIN = {
  ethereum: "ETH", base: "ETH", bnb: "BNB", robinhood: "ETH", stable: "USDT0", solana: "SOL",
  arbitrum: "ETH", avalanche: "AVAX", abstract: "ETH", hyperevm: "HYPE",
  ink: "ETH", plasma: "XPL", unichain: "ETH", xlayer: "OKB", arc: "USDC",
  ...WALLET_ONLY_NATIVE_SYMBOL,
};
const MIN_PASSWORD_LENGTH = 8;

// User-added custom EVM networks (OKX/MetaMask's "Add network") merged
// straight into CHAIN_LABEL/NATIVE_SYMBOL_BY_CHAIN above so every existing
// lookup by chain key across this file (balance rows, the send chain
// picker, address placeholders) picks a custom network up with no further
// changes — WalletChainBadge already renders an honest "?" circle for a
// chain id it doesn't recognize (chainBadges.jsx), which is exactly the
// right badge for a network Mango hasn't reviewed.
function registerCustomNetworkLabels(networks) {
  for (const net of networks) {
    CHAIN_LABEL[net.chainKey] = net.name;
    NATIVE_SYMBOL_BY_CHAIN[net.chainKey] = net.symbol;
  }
}
registerCustomNetworkLabels(loadCustomNetworks());

/** Built-in chain order plus whatever custom networks are currently saved — read fresh on every call so a just-added network shows up without a reload. */
function getWalletChainOrder() {
  return [...WALLET_CHAIN_ORDER, ...loadCustomNetworks().map((n) => n.chainKey)];
}

/** Every token this wallet shows for a chain: the project's own verified list plus whatever the user has imported by contract address/mint. */
function allTokensForChain(chainKey) {
  const verified = (chainKey === "solana" ? SPL_TOKENS : tokensForWalletChain(chainKey)).map((t) => ({ ...t, isCustom: false }));
  const custom = loadCustomTokens(chainKey).map((t) => ({ ...t, isCustom: true }));
  return [...verified, ...custom];
}

// App.jsx's ChainBadge only knows the Bridge's own chain set — for the
// wallet-only additions, render the verified @web3icons/react icon
// directly instead. Keyed by chain id rather than by the export-name
// string from walletChains.js, so the icon components above stay real
// static imports (see the import comment) rather than a dynamic lookup.
const WALLET_ONLY_ICON = {
  polygon: NetworkPolygon, optimism: NetworkOptimism, zksync: NetworkZksync,
  linea: NetworkLinea, scroll: NetworkScroll, gnosis: NetworkGnosis,
  monad: NetworkMonad, sonic: NetworkSonic, mantle: NetworkMantle,
  blast: NetworkBlast, berachain: NetworkBerachain, worldchain: NetworkWorld, sei: NetworkSeiNetwork,
  celo: NetworkCelo, fantom: NetworkFantom, moonbeam: NetworkMoonbeam, cronos: NetworkCronos,
  metis: NetworkMetisAndromeda, mode: NetworkMode, zora: NetworkZora, manta: NetworkMantaPacific,
  taiko: NetworkTaiko, polygonzkevm: NetworkPolygonZkevm, fraxtal: NetworkFraxtal,
};
// opBNB has no matching icon anywhere in @web3icons/react (checked the
// installed package directly, both the branded and mono sets) — same gap
// mango-mobile's own NetworkIcon.tsx already documents and works around
// the same way: a plain tinted circle in BNB's real brand yellow, since
// opBNB is a BNB Chain L2, rather than a generic "?" fallback that implies
// an unrecognized chain.
function WalletChainBadge({ id, size = 18 }) {
  if (id === "opbnb") {
    return (
      <span className="flex items-center justify-center rounded-full shrink-0" style={{ width: size, height: size, background: "#F0B90B22", border: "1px solid #F0B90B55" }}>
        <span style={{ fontSize: size * 0.42, fontWeight: 700, color: "#F0B90B" }}>BNB</span>
      </span>
    );
  }
  const Icon = WALLET_ONLY_ICON[id];
  if (!Icon) return <ChainBadge id={id} size={size} />;
  return (
    <span className="flex items-center justify-center rounded-full shrink-0 overflow-hidden" style={{ width: size, height: size }}>
      <Icon variant="branded" size={size} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// Small shared building blocks
// ---------------------------------------------------------------------------

// Every attribute here exists for one reason: browser/password-manager
// extensions (LastPass, 1Password, Bitwarden, Dashlane, browser-native
// autofill) actively scan password-type inputs and offer to capture and
// cloud-sync whatever's typed into them — which for a recovery-phrase or
// wallet-password field is exactly the kind of secret that must never end
// up in a third party's cloud vault. autoComplete="off"/"new-password"
// stops the browser's own save-password prompt; the data-* attributes are
// each manager's own documented opt-out signal.
const NO_CAPTURE_ATTRS = {
  autoComplete: "off",
  autoCorrect: "off",
  autoCapitalize: "off",
  spellCheck: false,
  "data-lpignore": "true", // LastPass
  "data-1p-ignore": "true", // 1Password
  "data-bwignore": "true", // Bitwarden
  "data-form-type": "other", // Dashlane
};

function PasswordField({ value, onChange, placeholder, P, autoFocus }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoFocus={autoFocus}
        {...NO_CAPTURE_ATTRS}
        className="w-full px-3.5 py-3 pr-10 rounded-xl text-[14px]"
        style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
      />
      <button type="button" onClick={() => setVisible((v) => !v)} className="absolute right-3 top-1/2 -translate-y-1/2" style={{ color: P.textMuted }}>
        {visible ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}

function ScreenShell({ title, onBack, P, children }) {
  return (
    <div className="rounded-2xl p-5" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="flex items-center gap-2 mb-4">
        {onBack && (
          <button onClick={onBack} style={{ color: P.textMuted }}>
            <ArrowLeft size={16} />
          </button>
        )}
        <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>{title}</span>
      </div>
      {children}
    </div>
  );
}

function PrimaryButton({ onClick, disabled, children, P }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="w-full py-3 rounded-full font-display font-semibold text-[14px]"
      style={{ background: disabled ? P.ctaDisabledBg : P.ctaBg, color: disabled ? P.ctaDisabledText : P.ctaText, cursor: disabled ? "not-allowed" : "pointer" }}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------

// Real USD price for one symbol, or null if walletPrices.js has no
// confidently-verified id for it (see that file for which assets that
// covers and why) — a row simply omits its USD line in that case, rather
// than showing a guessed value.
function useUsdPrice(symbol) {
  const [price, setPrice] = useState(null);
  useEffect(() => {
    let cancelled = false;
    fetchWalletPrices()
      .then((prices) => { if (!cancelled) setPrice(prices[symbol] ?? null); })
      .catch(() => { if (!cancelled) setPrice(null); });
    return () => { cancelled = true; };
  }, [symbol]);
  return price;
}

function UsdSubtext({ balance, price, P }) {
  if (balance === null || price === null) return null;
  return <div className="text-[10.5px] text-right" style={{ color: P.textMuted }}>${fmt(balance * price, 2)}</div>;
}

function EvmBalanceRow({ chainKey, evmAddress, P, isFirst, forceFresh, onOpen, onValue }) {
  // Uses walletRpc.js's own independent viem client — deliberately not
  // wagmi's shared useBalance/config, which the Bridge tab's connected-wallet
  // flows use. See walletRpc.js for why: keeps this tab's 13-chain balance
  // polling from contending with real bridge activity for the same RPC
  // endpoints. forceFresh (true only right after the manual refresh button)
  // bypasses walletRpc.js's 15s cache; every other mount reads through it.
  // Cache-first: show the last known balance immediately instead of "…"
  // while the real fetch runs. Matters most in the extension popup,
  // which is destroyed and rebuilt on every icon click — see
  // wallet/balanceCache.js. The fetch below still always runs and always
  // wins; this only changes what is on screen while it is in flight.
  const cacheKey = balanceCacheKey(chainKey, "native", evmAddress);
  const [balance, setBalance] = useState(() => getCachedBalance(cacheKey));
  const [loading, setLoading] = useState(() => getCachedBalance(cacheKey) === null);
  useEffect(() => {
    let cancelled = false;
    const cached = getCachedBalance(cacheKey);
    if (cached !== null) setBalance(cached);
    setLoading(cached === null);
    fetchWalletNativeBalance(chainKey, evmAddress, { forceFresh })
      .then((b) => { if (!cancelled) { setBalance(b); setLoading(false); setCachedBalance(cacheKey, b); } })
      // A failed refresh keeps the cached number rather than blanking a
      // balance the user already saw — a transient RPC error should not
      // read as "your funds are gone".
      .catch(() => { if (!cancelled) { if (cached === null) setBalance(null); setLoading(false); } });
    return () => { cancelled = true; };
  }, [chainKey, evmAddress, forceFresh, cacheKey]);
  const price = useUsdPrice(NATIVE_SYMBOL_BY_CHAIN[chainKey]);
  // Reports this row's own USD value up to WalletDashboard so it can sort
  // chains you actually hold something on above ones you don't — see that
  // component's own comment on why. Deliberately omits onValue from the
  // dependency array: it's a fresh closure every parent render, and this
  // should only refire when the actual balance/price change, not on every
  // unrelated re-render.
  useEffect(() => {
    onValue?.(balance != null ? balance * (price ?? 0) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [balance, price]);
  return (
    <button
      onClick={onOpen}
      className="w-full flex items-center justify-between px-4 py-3 text-left"
      style={{ borderTop: isFirst ? "none" : `1px solid ${P.divider}` }}
    >
      <div className="flex items-center gap-2.5">
        <WalletChainBadge id={chainKey} size={24} />
        <span className="text-[13px] font-medium" style={{ color: P.textPrimary }}>{CHAIN_LABEL[chainKey]}</span>
      </div>
      <div>
        <div className="flex items-center gap-1.5 text-[13px] font-mono font-medium" style={{ color: P.textPrimary }}>
          <span>{loading ? "…" : balance !== null ? balance.toFixed(4) : "—"}</span>
          <span className="text-[11px] font-sans" style={{ color: P.textMuted }}>{NATIVE_SYMBOL_BY_CHAIN[chainKey]}</span>
        </div>
        <UsdSubtext balance={balance} price={price} P={P} />
      </div>
    </button>
  );
}

function TokenBalanceRow({ chainKey, token, evmAddress, P, forceFresh, onRemove, onOpen, onValue }) {
  // Cache-first — see EvmBalanceRow above and wallet/balanceCache.js.
  const cacheKey = balanceCacheKey(chainKey, token.address, evmAddress);
  const [balance, setBalance] = useState(() => getCachedBalance(cacheKey));
  const [loading, setLoading] = useState(() => getCachedBalance(cacheKey) === null);
  useEffect(() => {
    let cancelled = false;
    const cached = getCachedBalance(cacheKey);
    if (cached !== null) setBalance(cached);
    setLoading(cached === null);
    fetchWalletTokenBalance(chainKey, token.address, token.decimals, evmAddress, { forceFresh })
      .then((b) => { if (!cancelled) { setBalance(b); setLoading(false); setCachedBalance(cacheKey, b); } })
      .catch(() => { if (!cancelled) { if (cached === null) setBalance(null); setLoading(false); } });
    return () => { cancelled = true; };
  }, [chainKey, token.address, token.decimals, evmAddress, forceFresh, cacheKey]);
  const price = useUsdPrice(token.symbol);
  useEffect(() => {
    onValue?.(balance != null ? balance * (price ?? 0) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [balance, price]);
  return (
    <button onClick={onOpen} className="w-full flex items-center justify-between px-4 py-2 pl-11 text-left" style={{ borderTop: `1px solid ${P.divider}` }}>
      <span className="flex items-center gap-1.5 text-[11.5px]" style={{ color: P.textMuted }}>
        {token.symbol}
        {onRemove && (
          <span onClick={(e) => { e.stopPropagation(); onRemove(); }} style={{ color: P.textMuted }} title="Remove custom token">
            <Trash2 size={11} />
          </span>
        )}
      </span>
      <div>
        <div className="flex items-center gap-1.5 text-[12px] font-mono" style={{ color: P.textSecondary }}>
          <span>{loading ? "…" : balance !== null ? fmt(balance, balance < 1 ? 4 : 2) : "—"}</span>
        </div>
        <UsdSubtext balance={balance} price={price} P={P} />
      </div>
    </button>
  );
}

function SplTokenBalanceRow({ token, solanaAddress, P, forceFresh, onRemove, onOpen, onValue }) {
  // Cache-first — see EvmBalanceRow above and wallet/balanceCache.js.
  const cacheKey = balanceCacheKey("solana", token.mint, solanaAddress);
  const [balance, setBalance] = useState(() => getCachedBalance(cacheKey));
  const [loading, setLoading] = useState(() => getCachedBalance(cacheKey) === null);
  useEffect(() => {
    let cancelled = false;
    const cached = getCachedBalance(cacheKey);
    if (cached !== null) setBalance(cached);
    setLoading(cached === null);
    fetchWalletSplTokenBalance(token.mint, token.decimals, solanaAddress, { forceFresh })
      .then((b) => { if (!cancelled) { setBalance(b); setLoading(false); setCachedBalance(cacheKey, b); } })
      .catch(() => { if (!cancelled) { if (cached === null) setBalance(null); setLoading(false); } });
    return () => { cancelled = true; };
  }, [token.mint, token.decimals, solanaAddress, forceFresh, cacheKey]);
  const price = useUsdPrice(token.symbol);
  useEffect(() => {
    onValue?.(balance != null ? balance * (price ?? 0) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [balance, price]);
  return (
    <button onClick={onOpen} className="w-full flex items-center justify-between px-4 py-2 pl-11 text-left" style={{ borderTop: `1px solid ${P.divider}` }}>
      <span className="flex items-center gap-1.5 text-[11.5px]" style={{ color: P.textMuted }}>
        {token.symbol}
        {onRemove && (
          <span onClick={(e) => { e.stopPropagation(); onRemove(); }} style={{ color: P.textMuted }} title="Remove custom token">
            <Trash2 size={11} />
          </span>
        )}
      </span>
      <div>
        <div className="flex items-center gap-1.5 text-[12px] font-mono" style={{ color: P.textSecondary }}>
          <span>{loading ? "…" : balance !== null ? fmt(balance, balance < 1 ? 4 : 2) : "—"}</span>
        </div>
        <UsdSubtext balance={balance} price={price} P={P} />
      </div>
    </button>
  );
}

/**
 * One combined row for an asset that lives on several chains — the real
 * summed total plus "N networks".
 *
 * Fetches every source itself and writes each result into the SAME
 * shared cache the per-chain rows use (wallet/balanceCache.js, same key
 * shape), because those rows no longer mount once their chain is folded
 * in here. That keeps two things working unchanged: the chain sort,
 * which reads the cache and does not care who populated it, and the
 * per-chain detail view, which opens on an already-fresh value instead
 * of flashing a re-fetch.
 *
 * Same cache-first behaviour as every other row: cached sources show
 * immediately, the real fetches still run and still win, and a failed
 * refresh keeps what was already there rather than blanking it.
 */
function AggregatedBalanceRow({ symbol, sources, evmAddress, P, isFirst, forceFresh, onOpen, onValue }) {
  const keyFor = (src) =>
    src.kind === "evm-native"
      ? balanceCacheKey(src.chainKey, "native", evmAddress)
      : balanceCacheKey(src.chainKey, src.token.address, evmAddress);

  const [balances, setBalances] = useState(() => {
    const seed = {};
    for (const src of sources) {
      const cached = getCachedBalance(keyFor(src));
      if (cached !== null) seed[src.chainKey] = cached;
    }
    return seed;
  });

  const sourceSig = sources.map((src) => `${src.chainKey}:${src.kind === "evm-native" ? "native" : src.token.address}`).join(",");
  useEffect(() => {
    let cancelled = false;
    for (const src of sources) {
      const cacheKey = keyFor(src);
      const fetchOne =
        src.kind === "evm-native"
          ? fetchWalletNativeBalance(src.chainKey, evmAddress, { forceFresh })
          : fetchWalletTokenBalance(src.chainKey, src.token.address, src.token.decimals, evmAddress, { forceFresh });
      fetchOne
        .then((b) => {
          if (cancelled) return;
          setCachedBalance(cacheKey, b);
          setBalances((prev) => (prev[src.chainKey] === b ? prev : { ...prev, [src.chainKey]: b }));
        })
        // A source that fails keeps whatever it already had. One dead RPC
        // must not make the whole combined total read lower than it is.
        .catch(() => {});
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceSig, evmAddress, forceFresh]);

  const total = useMemo(
    () => Object.values(balances).reduce((sum, v) => sum + (typeof v === "number" && Number.isFinite(v) ? v : 0), 0),
    [balances],
  );
  const fundedCount = useMemo(() => Object.values(balances).filter((v) => v > 0).length, [balances]);
  const price = useUsdPrice(symbol);
  const loading = Object.keys(balances).length === 0;

  useEffect(() => {
    onValue?.(loading ? null : total * (price ?? 0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [total, price, loading]);

  return (
    <button
      onClick={onOpen}
      className="w-full flex items-center justify-between px-4 py-3 text-left"
      style={{ borderTop: isFirst ? "none" : `1px solid ${P.divider}` }}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <WalletChainBadge id={sources[0].chainKey} size={24} />
        <div className="min-w-0">
          <div className="text-[13px] font-medium truncate" style={{ color: P.textPrimary }}>{symbol}</div>
          <div className="text-[10.5px]" style={{ color: P.textMuted }}>
            {fundedCount > 0 ? `${fundedCount} of ${sources.length} networks` : `${sources.length} networks`}
          </div>
        </div>
      </div>
      <div>
        <div className="flex items-center gap-1.5 text-[13px] font-mono font-medium" style={{ color: P.textPrimary }}>
          <span>{loading ? "…" : total.toFixed(4)}</span>
          <span className="text-[11px] font-sans" style={{ color: P.textMuted }}>{symbol}</span>
        </div>
        <UsdSubtext balance={loading ? null : total} price={price} P={P} />
      </div>
    </button>
  );
}

function SolanaBalanceRow({ solanaAddress, P, forceFresh, onOpen, onValue }) {
  // Cache-first — see EvmBalanceRow above and wallet/balanceCache.js.
  const cacheKey = balanceCacheKey("solana", "native", solanaAddress);
  const [balance, setBalance] = useState(() => getCachedBalance(cacheKey));
  const [loading, setLoading] = useState(() => getCachedBalance(cacheKey) === null);
  useEffect(() => {
    let cancelled = false;
    const cached = getCachedBalance(cacheKey);
    if (cached !== null) setBalance(cached);
    setLoading(cached === null);
    fetchWalletSolanaBalance(solanaAddress, { forceFresh })
      .then((b) => { if (!cancelled) { setBalance(b); setLoading(false); setCachedBalance(cacheKey, b); } })
      .catch(() => { if (!cancelled) { if (cached === null) setBalance(null); setLoading(false); } });
    return () => { cancelled = true; };
  }, [solanaAddress, forceFresh, cacheKey]);
  const price = useUsdPrice("SOL");
  useEffect(() => {
    onValue?.(balance != null ? balance * (price ?? 0) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [balance, price]);
  return (
    <button onClick={onOpen} className="w-full flex items-center justify-between px-4 py-3 text-left" style={{ borderTop: `1px solid ${P.divider}` }}>
      <div className="flex items-center gap-2.5">
        <ChainBadge id="solana" size={24} />
        <span className="text-[13px] font-medium" style={{ color: P.textPrimary }}>Solana</span>
      </div>
      <div>
        <div className="flex items-center gap-1.5 text-[13px] font-mono font-medium" style={{ color: P.textPrimary }}>
          <span>{loading ? "…" : fmt(balance ?? 0, 4)}</span>
          <span className="text-[11px] font-sans" style={{ color: P.textMuted }}>SOL</span>
        </div>
        <UsdSubtext balance={balance} price={price} P={P} />
      </div>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Onboarding: welcome
// ---------------------------------------------------------------------------

// Now a real Chrome Web Store listing (nphpjgifdodfhachompmknpdjnhomkcc) —
// links straight there instead of the earlier unpacked-.zip/"Load
// unpacked" flow this used before the store review finished. One link
// covers every Chromium-based browser (Chrome, Brave, Edge, Arc all
// install directly from the Chrome Web Store), so the manual-unzip path
// is no longer needed here.
const CHROME_WEB_STORE_URL = "https://chromewebstore.google.com/detail/nphpjgifdodfhachompmknpdjnhomkcc";

function ExtensionModal({ onClose, P }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Mango Wallet extension</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <div className="text-[12px] mb-4" style={{ color: P.textMuted }}>
          A browser extension so any dApp — not just Mango — can connect to your Mango Wallet, the same way it would MetaMask or Phantom. It's a separate wallet from this one (a browser extension can't share this site's storage), so you'll create or import a recovery phrase again once it's installed.
        </div>
        <a
          href={CHROME_WEB_STORE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="w-full py-3 rounded-full font-display font-semibold text-[14px] flex items-center justify-center gap-2"
          style={{ background: P.ctaBg, color: P.ctaText }}
        >
          Get it from the Chrome Web Store
        </a>
      </div>
    </div>
  );
}

// Detects the REAL installed extension — the same rdns it announces via
// EIP-6963 in inpage.js — never just assumed from the browser. Requests
// a fresh announcement on mount (the standard's own handshake) since the
// extension's content script may finish injecting a beat after this
// component's first render.
function useExtensionInstalled() {
  const [installed, setInstalled] = useState(() => typeof window !== "undefined" && window.ethereum?.isMangoWallet === true);
  useEffect(() => {
    if (installed || typeof window === "undefined") return;
    function onAnnounce(e) {
      if (e.detail?.info?.rdns === "app.mango.wallet") setInstalled(true);
    }
    window.addEventListener("eip6963:announceProvider", onAnnounce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const recheckTimer = setTimeout(() => { if (window.ethereum?.isMangoWallet) setInstalled(true); }, 400);
    return () => { window.removeEventListener("eip6963:announceProvider", onAnnounce); clearTimeout(recheckTimer); };
  }, [installed]);
  return installed;
}

/**
 * Wallet onboarding, built to the supplied reference design and matching
 * mango-mobile's own welcome screen so the two products read as one
 * wallet.
 *
 * This is the screen BOTH the site's Wallet tab and the browser
 * extension popup show — the extension renders this very component (see
 * extension/build.mjs), which is why restyling extension/src/popup.js's
 * plain-DOM renderWelcome did not change what users saw: that path is
 * only reached through a pending dApp request.
 *
 * The custody paragraph is not lost, only shortened: "Self-custodial.
 * You control your keys." carries the same promise in the design's own
 * words, and the full explanation still appears on the password step
 * where it is load-bearing. The extension-detected badge and the "Get
 * the browser extension" affordance are kept — the design has no
 * opinion about them and they are real, working features of this
 * screen, not decoration.
 */
function WelcomeScreen({ onCreate, onImport, P }) {
  const [showExtension, setShowExtension] = useState(false);
  const extensionInstalled = useExtensionInstalled();

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div className="pt-6 pb-1">
        <h1 className="font-display font-extrabold tracking-tight text-[34px] leading-[38px] mb-3" style={{ color: P.textPrimary }}>
          Start your journey
        </h1>
        <div className="text-[15px] leading-[24px]" style={{ color: P.textSecondary }}>New here? Let&rsquo;s build your wallet.</div>
        <div className="text-[15px] leading-[24px]" style={{ color: P.textSecondary }}>Already have one? Just import it.</div>
      </div>

      {/* Grows into whatever space is left and shrinks on a short popup
          rather than pushing the buttons off the bottom — the extension
          popup is capped at 600px tall. The art is drawn on a light
          ground (its contact shadow is "white, darkened", not an object
          with its own colour), so on a dark theme it is given that
          ground back instead of glowing. */}
      <div className="flex-1 min-h-0 flex items-center justify-center py-3">
        <div
          className="w-full max-w-[240px] flex items-center justify-center rounded-[22px]"
          style={{ background: P.bg === "#FFFFFF" || P.bg === "#FAFAFA" ? "transparent" : "#F5F5F6" }}
        >
          <img src={mangoHeroUrl} alt="" className="w-full block" />
        </div>
      </div>

      <div className="w-full flex flex-col gap-2.5 shrink-0">
        {extensionInstalled && (
          <div className="flex items-center justify-center gap-1.5 text-[11.5px]" style={{ color: P.ctaBg }}>
            <Check size={12} /> Browser extension detected
          </div>
        )}
        <button
          onClick={onCreate}
          className="w-full h-[46px] rounded-full text-[15px] font-bold"
          style={{ background: P.ctaBg, color: P.ctaText, border: `1px solid ${P.ctaBg}` }}
        >
          Create new wallet
        </button>
        <button
          onClick={onImport}
          className="w-full h-[46px] rounded-full text-[15px] font-bold"
          style={{ background: "transparent", color: P.textPrimary, border: `1px solid ${P.panelBorder}` }}
        >
          Import existing wallet
        </button>
        <div className="flex items-center justify-center gap-1.5 text-[13px] pt-0.5" style={{ color: P.textSecondary }}>
          <ShieldCheck size={14} />
          <span>Self-custodial. You control your keys.</span>
        </div>
        {!extensionInstalled && (
          <button onClick={() => setShowExtension(true)} className="w-full text-[12px] font-medium flex items-center justify-center gap-1.5" style={{ color: P.textMuted }}>
            <Puzzle size={12} /> Get the browser extension
          </button>
        )}
      </div>
      {showExtension && <ExtensionModal onClose={() => setShowExtension(false)} P={P} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Onboarding: create
// ---------------------------------------------------------------------------

function CreateRevealStep({ mnemonic, onNext, onBack, P }) {
  const [revealed, setRevealed] = useState(false);
  const [acked, setAcked] = useState(false);
  const words = mnemonic.split(" ");
  return (
    <ScreenShell title="Your recovery phrase" onBack={onBack} P={P}>
      <div className="text-[12px] mb-3 flex items-start gap-2" style={{ color: P.textMuted }}>
        <ShieldAlert size={14} className="shrink-0 mt-0.5" color="#D92D20" />
        <span>Write these 12 words down in order and keep them somewhere offline. Anyone with this phrase has full control of every asset in this wallet, on every chain. Mango has no copy of it and cannot recover it for you.</span>
      </div>
      <div className="relative">
        <div className="grid grid-cols-3 gap-2 p-3 rounded-xl mb-3" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, filter: revealed ? "none" : "blur(6px)" }}>
          {words.map((w, i) => (
            <div key={i} className="flex items-center gap-1.5 text-[12.5px] font-mono" style={{ color: P.textPrimary }}>
              <span style={{ color: P.textMuted }}>{i + 1}.</span>{w}
            </div>
          ))}
        </div>
        {!revealed && (
          <button onClick={() => setRevealed(true)} className="absolute inset-0 flex items-center justify-center gap-1.5 text-[12.5px] font-semibold rounded-xl" style={{ color: P.textPrimary }}>
            <Eye size={14} /> Tap to reveal
          </button>
        )}
      </div>
      <label className="flex items-start gap-2.5 cursor-pointer mb-4">
        <input type="checkbox" checked={acked} onChange={(e) => setAcked(e.target.checked)} className="w-4 h-4 rounded mt-0.5" style={{ accentColor: P.ctaBg }} />
        <span className="text-[12px]" style={{ color: P.textSecondary }}>I've written down my recovery phrase and understand it's the only way to recover this wallet.</span>
      </label>
      <PrimaryButton onClick={onNext} disabled={!revealed || !acked} P={P}>Continue</PrimaryButton>
    </ScreenShell>
  );
}

// Real BIP-39 word autocomplete — the same 2048-word list bip39 itself
// validates a phrase against (see keys.js's suggestBip39Words), not a
// guessed or partial word list. Shared by every screen that takes typed
// recovery-phrase words: importing a phrase, and confirming it during
// wallet creation.
function WordSuggestionRow({ suggestions, onPick, P }) {
  if (suggestions.length === 0) return null;
  return (
    <div className="flex items-center gap-1.5 flex-wrap mb-2">
      {suggestions.map((word) => (
        <button
          key={word}
          type="button"
          onMouseDown={(e) => e.preventDefault()} // keeps the input/textarea focused through the click, so typing can continue right after picking a word
          onClick={() => onPick(word)}
          className="px-2.5 py-1 rounded-full text-[12px] font-mono font-medium"
          style={{ background: P.pillBg, color: P.textPrimary }}
        >
          {word}
        </button>
      ))}
    </div>
  );
}

function CreateConfirmStep({ mnemonic, onConfirmed, onBack, P }) {
  const words = mnemonic.split(" ");
  // Three random, distinct positions — same real purpose as MetaMask/Phantom's
  // re-entry step: proves the phrase was actually written down, not just
  // clicked past. Picked once per mount so it doesn't reshuffle on re-render.
  const checkIndices = useRef(
    Array.from({ length: 12 }, (_, i) => i).sort(() => Math.random() - 0.5).slice(0, 3).sort((a, b) => a - b)
  ).current;
  const [inputs, setInputs] = useState({});
  const [error, setError] = useState("");

  function handleSubmit() {
    const allCorrect = checkIndices.every((i) => (inputs[i] || "").trim().toLowerCase() === words[i]);
    if (!allCorrect) { setError("One or more words don't match — check your written-down copy and try again."); return; }
    setError("");
    onConfirmed();
  }

  return (
    <ScreenShell title="Confirm your phrase" onBack={onBack} P={P}>
      <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>Enter the requested words from what you wrote down.</div>
      <div className="flex flex-col gap-2.5 mb-4">
        {checkIndices.map((i) => (
          <div key={i}>
            <div className="flex items-center gap-2.5">
              <span className="text-[12px] w-16 shrink-0" style={{ color: P.textMuted }}>Word #{i + 1}</span>
              <input
                value={inputs[i] || ""}
                onChange={(e) => setInputs((s) => ({ ...s, [i]: e.target.value }))}
                {...NO_CAPTURE_ATTRS}
                className="flex-1 px-3 py-2 rounded-lg text-[13px] font-mono"
                style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
              />
            </div>
            <div className="pl-[76px] mt-1.5">
              <WordSuggestionRow
                suggestions={suggestBip39Words(inputs[i] || "", 4)}
                onPick={(word) => setInputs((s) => ({ ...s, [i]: word }))}
                P={P}
              />
            </div>
          </div>
        ))}
      </div>
      {error && <div className="text-[11.5px] mb-3" style={{ color: "#D92D20" }}>{error}</div>}
      <PrimaryButton onClick={handleSubmit} disabled={checkIndices.some((i) => !(inputs[i] || "").trim())} P={P}>Confirm</PrimaryButton>
    </ScreenShell>
  );
}

function SetPasswordStep({ onSet, onBack, P, title, helpText }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const tooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const mismatch = confirm.length > 0 && password !== confirm;
  const valid = password.length >= MIN_PASSWORD_LENGTH && password === confirm;
  return (
    <ScreenShell title={title} onBack={onBack} P={P}>
      <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>{helpText}</div>
      <div className="flex flex-col gap-2.5 mb-1">
        <PasswordField value={password} onChange={setPassword} placeholder="Password" P={P} autoFocus />
        <PasswordField value={confirm} onChange={setConfirm} placeholder="Confirm password" P={P} />
      </div>
      {tooShort && <div className="text-[11.5px] mt-1.5 mb-2" style={{ color: "#D92D20" }}>At least {MIN_PASSWORD_LENGTH} characters.</div>}
      {mismatch && <div className="text-[11.5px] mt-1.5 mb-2" style={{ color: "#D92D20" }}>Passwords don't match.</div>}
      <div className="mt-3">
        <PrimaryButton onClick={() => onSet(password)} disabled={!valid} P={P}>Set password</PrimaryButton>
      </div>
    </ScreenShell>
  );
}

// Used when finishing "Add wallet" — unlike SetPasswordStep (onboarding
// the very first wallet), every later wallet is encrypted under the
// password that already protects this browser's vault, so this just
// verifies it rather than setting a new one.
function VerifyPasswordStep({ title, helpText, buttonLabel, onVerify, onBack, P }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function handleSubmit() {
    setBusy(true);
    setError("");
    const ok = await onVerify(password);
    setBusy(false);
    if (!ok) setError("Incorrect password.");
  }

  return (
    <ScreenShell title={title} onBack={onBack} P={P}>
      <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>{helpText}</div>
      <PasswordField value={password} onChange={setPassword} placeholder="Password" P={P} autoFocus />
      {error && <div className="text-[11.5px] mt-2" style={{ color: "#D92D20" }}>{error}</div>}
      <div className="mt-3">
        <PrimaryButton onClick={handleSubmit} disabled={!password || busy} P={P}>{busy ? "Adding…" : buttonLabel}</PrimaryButton>
      </div>
    </ScreenShell>
  );
}

// The word currently being typed in a phrase textarea — the trailing
// non-whitespace run, or "" if the text is empty or ends in whitespace
// (the user just finished a word, nothing partial to suggest yet).
function currentWordBeingTyped(text) {
  if (text === "" || /\s$/.test(text)) return "";
  return text.match(/(\S+)$/)?.[1] ?? "";
}
// Swaps just the trailing partial word for a full one, keeping everything
// typed before it, and appends a trailing space so typing continues
// straight into the next word.
function replaceCurrentWord(text, word) {
  return text.replace(/\S+$/, "") + word + " ";
}

function ImportPhraseStep({ onImported, onBack, P }) {
  const [phrase, setPhrase] = useState("");
  const [error, setError] = useState("");
  const textareaRef = useRef(null);
  const normalized = normalizeMnemonic(phrase);
  const wordCount = phrase.trim() ? normalized.split(" ").length : 0;
  const suggestions = suggestBip39Words(currentWordBeingTyped(phrase), 5);

  function handleContinue() {
    if (!isValidMnemonic(normalized)) { setError("That doesn't look like a valid recovery phrase — check the word order and spelling."); return; }
    setError("");
    onImported(normalized);
  }

  function handlePickSuggestion(word) {
    setPhrase((prev) => replaceCurrentWord(prev, word));
    textareaRef.current?.focus();
  }

  return (
    <ScreenShell title="Import wallet" onBack={onBack} P={P}>
      <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>Enter your 12 or 24-word recovery phrase, separated by spaces.</div>
      <textarea
        ref={textareaRef}
        value={phrase}
        onChange={(e) => setPhrase(e.target.value)}
        placeholder="word1 word2 word3 ..."
        rows={3}
        {...NO_CAPTURE_ATTRS}
        className="w-full px-3.5 py-3 rounded-xl text-[13px] font-mono resize-none mb-2"
        style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
      />
      <WordSuggestionRow suggestions={suggestions} onPick={handlePickSuggestion} P={P} />
      <div className="text-[11px] mb-3" style={{ color: P.textMuted }}>{wordCount > 0 ? `${wordCount} words` : " "}</div>
      {error && <div className="text-[11.5px] mb-3" style={{ color: "#D92D20" }}>{error}</div>}
      <PrimaryButton onClick={handleContinue} disabled={!phrase.trim()} P={P}>Continue</PrimaryButton>
    </ScreenShell>
  );
}

// ---------------------------------------------------------------------------
// Locked / unlock
// ---------------------------------------------------------------------------

function LockedScreen({ onUnlock, P }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function handleUnlock() {
    setBusy(true);
    setError("");
    const ok = await onUnlock(password);
    setBusy(false);
    if (!ok) setError("Incorrect password.");
  }

  return (
    <div className="rounded-2xl p-6 flex flex-col items-center text-center gap-3" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: P.pillBg }}>
        <Lock size={18} color={P.textSecondary} />
      </div>
      <div className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Unlock Mango Wallet</div>
      <div className="w-full flex flex-col gap-2.5">
        <PasswordField value={password} onChange={setPassword} placeholder="Password" P={P} autoFocus />
        {error && <div className="text-[11.5px]" style={{ color: "#D92D20" }}>{error}</div>}
        <PrimaryButton onClick={handleUnlock} disabled={!password || busy} P={P}>{busy ? "Unlocking…" : "Unlock"}</PrimaryButton>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Unlocked dashboard
// ---------------------------------------------------------------------------

function RevealPhraseModal({ walletId, onClose, P }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [phrase, setPhrase] = useState(null);

  async function handleReveal() {
    const vault = loadVault();
    try {
      const walletEntry = vault.wallets.find((w) => w.id === walletId);
      const decrypted = await decryptSecret(walletEntry.mnemonicRecord, password);
      setPhrase(decrypted);
      setError("");
    } catch {
      setError("Incorrect password.");
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Reveal recovery phrase</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        {!phrase ? (
          <>
            <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>Re-enter your password to view it. Make sure nobody can see your screen.</div>
            <PasswordField value={password} onChange={setPassword} placeholder="Password" P={P} autoFocus />
            {error && <div className="text-[11.5px] mt-2" style={{ color: "#D92D20" }}>{error}</div>}
            <div className="mt-3"><PrimaryButton onClick={handleReveal} disabled={!password} P={P}>Reveal</PrimaryButton></div>
          </>
        ) : (
          <div className="grid grid-cols-3 gap-2 p-3 rounded-xl" style={{ background: P.input, border: `1px solid ${P.panelBorder}` }}>
            {phrase.split(" ").map((w, i) => (
              <div key={i} className="flex items-center gap-1.5 text-[12.5px] font-mono" style={{ color: P.textPrimary }}>
                <span style={{ color: P.textMuted }}>{i + 1}.</span>{w}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function RevealPrivateKeyModal({ session, activeKey, onClose, P }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [revealed, setRevealed] = useState(false);

  async function handleReveal() {
    const vault = loadVault();
    try {
      if (activeKey.type === "hd") {
        const walletEntry = vault.wallets.find((w) => w.id === activeKey.walletId);
        await decryptSecret(walletEntry.mnemonicRecord, password); // just confirms the password — the key itself is already in session, derived at unlock
      } else {
        const entry = (vault.importedKeys ?? []).find((k) => k.id === activeKey.id);
        await decryptSecret(entry.record, password);
      }
      setRevealed(true);
      setError("");
    } catch {
      setError("Incorrect password.");
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Export private key</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        {!revealed ? (
          <>
            <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>
              Anyone with this key has full control of every asset it can access. Re-enter your password to view it.
            </div>
            <PasswordField value={password} onChange={setPassword} placeholder="Password" P={P} autoFocus />
            {error && <div className="text-[11.5px] mt-2" style={{ color: "#D92D20" }}>{error}</div>}
            <div className="mt-3"><PrimaryButton onClick={handleReveal} disabled={!password} P={P}>Reveal</PrimaryButton></div>
          </>
        ) : (
          <div className="flex flex-col gap-3">
            {session.evm && (
              <div>
                <div className="text-[11px] mb-1" style={{ color: P.textMuted }}>EVM (all chains)</div>
                <div className="p-3 rounded-xl text-[12px] font-mono break-all" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}>
                  {session.evm.privateKey}
                </div>
              </div>
            )}
            {session.solana && (
              <div>
                <div className="text-[11px] mb-1" style={{ color: P.textMuted }}>Solana</div>
                <div className="p-3 rounded-xl text-[12px] font-mono break-all" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}>
                  {session.solana.privateKey}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ImportKeyModal({ onClose, onImport, P }) {
  const [rawKey, setRawKey] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function handleSubmit() {
    setBusy(true);
    setError("");
    try {
      await onImport(rawKey, password);
      onClose();
    } catch (err) {
      setError(err instanceof KeyImportError ? err.message : "Incorrect password.");
    }
    setBusy(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Import private key</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>
          An EVM (0x…) or Solana (base58) private key. This account is separate from your recovery phrase — losing this specific key means losing access to it, even if you still have your phrase.
        </div>
        <textarea
          value={rawKey}
          onChange={(e) => setRawKey(e.target.value)}
          placeholder="Private key"
          rows={2}
          {...NO_CAPTURE_ATTRS}
          className="w-full px-3.5 py-3 rounded-xl text-[13px] font-mono resize-none mb-2.5"
          style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
        />
        <PasswordField value={password} onChange={setPassword} placeholder="Your wallet password" P={P} />
        {error && <div className="text-[11.5px] mt-2" style={{ color: "#D92D20" }}>{error}</div>}
        <div className="mt-3"><PrimaryButton onClick={handleSubmit} disabled={!rawKey.trim() || !password || busy} P={P}>{busy ? "Importing…" : "Import"}</PrimaryButton></div>
      </div>
    </div>
  );
}

function ResetWalletModal({ onClose, onConfirmReset, P }) {
  const [confirmText, setConfirmText] = useState("");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center gap-2 mb-3">
          <AlertTriangle size={16} color="#D92D20" />
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Remove all wallets</span>
        </div>
        <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>
          This deletes every wallet and imported key stored in this browser, not just the active one. If you haven't backed up each recovery phrase and private key, everything is lost permanently — Mango cannot recover it. Type REMOVE to confirm.
        </div>
        <input
          value={confirmText}
          onChange={(e) => setConfirmText(e.target.value)}
          placeholder="REMOVE"
          className="w-full px-3.5 py-2.5 rounded-lg text-[13px] font-mono mb-3"
          style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
        />
        <div className="flex gap-2">
          <button onClick={onClose} className="flex-1 py-2.5 rounded-full text-[13px] font-medium" style={{ background: P.pillBg, color: P.textPrimary }}>Cancel</button>
          <button
            onClick={onConfirmReset}
            disabled={confirmText !== "REMOVE"}
            className="flex-1 py-2.5 rounded-full text-[13px] font-semibold"
            style={{ background: confirmText === "REMOVE" ? "#D92D20" : P.ctaDisabledBg, color: confirmText === "REMOVE" ? "#FFFFFF" : P.ctaDisabledText, cursor: confirmText === "REMOVE" ? "pointer" : "not-allowed" }}
          >
            Delete wallet
          </button>
        </div>
      </div>
    </div>
  );
}

// Re-encrypts every wallet's mnemonic AND every imported key's private
// key under a new password — one password unlocks the whole vault (see
// handleAddWallet's own comment on that), so changing it has to touch
// every encrypted blob in one pass, not just the active account's. The
// current password is verified against the first wallet's mnemonic
// before anything is decrypted — same "prove you already know it" check
// handleAddWallet/handleImportPrivateKey already use elsewhere.
function ChangePasswordModal({ onClose, P }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function handleChange() {
    setError("");
    if (newPassword.length < 8) { setError("New password must be at least 8 characters."); return; }
    if (newPassword !== confirmPassword) { setError("New passwords don't match."); return; }
    setBusy(true);
    try {
      const vault = loadVault();
      await decryptSecret(vault.wallets[0].mnemonicRecord, currentPassword); // throws on a wrong current password
      const nextWallets = await Promise.all(
        vault.wallets.map(async (w) => {
          const mnemonic = await decryptSecret(w.mnemonicRecord, currentPassword);
          return { ...w, mnemonicRecord: await encryptSecret(mnemonic, newPassword) };
        })
      );
      const nextImportedKeys = await Promise.all(
        (vault.importedKeys ?? []).map(async (entry) => {
          const privateKey = await decryptSecret(entry.record, currentPassword);
          return { ...entry, record: await encryptSecret(privateKey, newPassword) };
        })
      );
      saveVault({ wallets: nextWallets, importedKeys: nextImportedKeys });
      setDone(true);
    } catch {
      setError("Incorrect current password.");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
        <div className="w-full max-w-sm rounded-2xl p-5 flex flex-col items-center text-center gap-2" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
          <Check size={22} color={P.ctaBg} />
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Password changed</span>
          <div className="w-full mt-2"><PrimaryButton onClick={onClose} P={P}>Done</PrimaryButton></div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Change password</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>
          Re-encrypts every wallet and imported key stored here under a new password. Your recovery phrases and private keys never change.
        </div>
        <div className="flex flex-col gap-2">
          <PasswordField value={currentPassword} onChange={setCurrentPassword} placeholder="Current password" P={P} autoFocus />
          <PasswordField value={newPassword} onChange={setNewPassword} placeholder="New password" P={P} />
          <PasswordField value={confirmPassword} onChange={setConfirmPassword} placeholder="Confirm new password" P={P} />
        </div>
        {error && <div className="text-[11.5px] mt-2" style={{ color: "#D92D20" }}>{error}</div>}
        <div className="mt-3">
          <PrimaryButton onClick={handleChange} disabled={busy || !currentPassword || !newPassword || !confirmPassword} P={P}>
            {busy ? "Changing…" : "Change password"}
          </PrimaryButton>
        </div>
      </div>
    </div>
  );
}

// "Add custom token" — OKX's own paste-a-contract-address flow. EVM
// tokens verify themselves entirely on-chain (symbol()/decimals() are a
// real part of the ERC-20 standard); an SPL mint only has decimals
// on-chain, so its symbol/name comes from fetchSplTokenSymbol
// (walletRpc.js — DexScreener's public tokens API, the same source this
// app already trusts for custom-token icons). A mint DexScreener has no
// indexed pair for yet — the common case for a pump.fun token before it
// graduates to a real DEX pool — falls back to asking the user for a
// symbol instead of blocking the add: decimals already confirmed it's a
// real mint, there's just no live name for it yet.
function AddCustomTokenScreen({ chains, onBack, onAdded, onClose, P }) {
  const [chainKey, setChainKey] = useState(chains[0]);
  const [address, setAddress] = useState("");
  const [manualSymbol, setManualSymbol] = useState("");
  const [needsManualSymbol, setNeedsManualSymbol] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isSolana = chainKey === "solana";

  function resetManualSymbol() {
    setNeedsManualSymbol(false);
    setManualSymbol("");
  }

  async function handleSubmit() {
    setBusy(true);
    setError("");
    try {
      const trimmed = address.trim();
      if (!isValidChainAddress(chainKey, trimmed)) {
        throw new Error(isSolana ? "Enter a valid mint address." : "Enter a valid contract address.");
      }
      if (isSolana) {
        const decimals = await fetchSplMintDecimals(trimmed);
        if (needsManualSymbol) {
          if (!manualSymbol.trim()) throw new Error("Enter a symbol/ticker for this token.");
          addCustomToken("solana", { symbol: manualSymbol.trim().toUpperCase(), mint: trimmed, decimals });
        } else {
          try {
            const { symbol } = await fetchSplTokenSymbol(trimmed);
            addCustomToken("solana", { symbol, mint: trimmed, decimals });
          } catch {
            // Real mint, no live listing to name it from — reveal the
            // manual field and let the user resubmit with a symbol,
            // rather than failing this attempt outright.
            setNeedsManualSymbol(true);
            setBusy(false);
            return;
          }
        }
      } else {
        const { symbol, decimals } = await fetchErc20TokenMetadata(chainKey, trimmed);
        addCustomToken(chainKey, { symbol, address: trimmed, decimals });
      }
      onAdded();
      onClose();
    } catch (err) {
      setError(err?.message || "Couldn't verify this token — check the address and network.");
    }
    setBusy(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center gap-2 mb-3">
          <button onClick={onBack} style={{ color: P.textMuted }}><ArrowLeft size={15} /></button>
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Add custom token</span>
        </div>
        <div className="text-[11.5px] mb-3" style={{ color: P.textMuted }}>
          Paste a token's contract address (or mint, for Solana). Mango hasn't reviewed this token — trade at your own risk, especially with new or low-liquidity coins.
        </div>
        <div className="mb-2.5">
          <SendChainPicker value={chainKey} onChange={(k) => { setChainKey(k); setError(""); resetManualSymbol(); }} chains={chains} P={P} />
        </div>
        <input
          value={address}
          onChange={(e) => { setAddress(e.target.value); resetManualSymbol(); }}
          placeholder={isSolana ? "Token mint address" : "Contract address (0x…)"}
          {...NO_CAPTURE_ATTRS}
          className="w-full px-3.5 py-3 rounded-xl text-[13px] font-mono mb-2.5"
          style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
        />
        {needsManualSymbol && (
          <>
            <input
              value={manualSymbol}
              onChange={(e) => setManualSymbol(e.target.value)}
              placeholder="Symbol, e.g. BONK"
              className="w-full px-3.5 py-3 rounded-xl text-[13px] mb-2.5"
              style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
            />
            <div className="text-[11.5px] mb-2.5" style={{ color: P.textMuted }}>
              No live listing found for this mint yet (common for a token that hasn't hit a real DEX pool) — enter its symbol yourself.
            </div>
          </>
        )}
        {error && <div className="text-[11.5px] mb-2.5" style={{ color: "#D92D20" }}>{error}</div>}
        <PrimaryButton onClick={handleSubmit} disabled={!address.trim() || busy || (needsManualSymbol && !manualSymbol.trim())} P={P}>
          {busy ? "Verifying…" : "Add token"}
        </PrimaryButton>
      </div>
    </div>
  );
}

// "Add network" — the same custom-RPC concept MetaMask/OKX both offer.
// Deliberately EVM-only: an RPC URL + chain ID is exactly what an EVM
// chain needs to be usable here (see customNetworks.js's viemChainForCustomNetwork);
// Solana has no equivalent "point at a different chain ID" concept.
function AddCustomNetworkScreen({ onBack, onAdded, onClose, P }) {
  const [name, setName] = useState("");
  const [rpcUrl, setRpcUrl] = useState("");
  const [chainId, setChainId] = useState("");
  const [symbol, setSymbol] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function handleSubmit() {
    setBusy(true);
    setError("");
    try {
      const entry = addCustomNetwork({ name, rpcUrl, chainId, symbol });
      registerCustomNetworkLabels([entry]);
      onAdded();
      onClose();
    } catch (err) {
      setError(err?.message || "Couldn't add this network.");
    }
    setBusy(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center gap-2 mb-3">
          <button onClick={onBack} style={{ color: P.textMuted }}><ArrowLeft size={15} /></button>
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Add network</span>
        </div>
        <div className="text-[11.5px] mb-3" style={{ color: P.textMuted }}>
          Add any EVM-compatible chain by its RPC URL. Mango hasn't verified this endpoint — only add one you trust.
        </div>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Network name" className="w-full px-3.5 py-3 rounded-xl text-[13px] mb-2.5" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }} />
        <input
          value={rpcUrl} onChange={(e) => setRpcUrl(e.target.value)} placeholder="RPC URL (https://…)" {...NO_CAPTURE_ATTRS}
          className="w-full px-3.5 py-3 rounded-xl text-[13px] font-mono mb-2.5" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
        />
        <div className="flex gap-2.5 mb-2.5">
          <input value={chainId} onChange={(e) => setChainId(e.target.value)} placeholder="Chain ID" inputMode="numeric" className="w-full px-3.5 py-3 rounded-xl text-[13px] font-mono" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }} />
          <input value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="Symbol, e.g. ETH" className="w-full px-3.5 py-3 rounded-xl text-[13px]" style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }} />
        </div>
        {error && <div className="text-[11.5px] mb-2.5" style={{ color: "#D92D20" }}>{error}</div>}
        <PrimaryButton onClick={handleSubmit} disabled={!name.trim() || !rpcUrl.trim() || !chainId.trim() || !symbol.trim() || busy} P={P}>
          {busy ? "Adding…" : "Add network"}
        </PrimaryButton>
      </div>
    </div>
  );
}

// OKX-style "Manage" entry point: add a custom token or a custom network,
// and see/remove what's already been added. Reachable from the Balances
// panel header.
function ManageAssetsModal({ onClose, onChanged, P }) {
  const [screen, setScreen] = useState("menu"); // menu | addToken | addNetwork
  const [customNetworks, setCustomNetworks] = useState(() => loadCustomNetworks());

  function refresh() {
    setCustomNetworks(loadCustomNetworks());
    onChanged();
  }

  function handleRemoveNetwork(chainKey) {
    removeCustomNetwork(chainKey);
    refresh();
  }

  if (screen === "addToken") {
    return <AddCustomTokenScreen chains={getWalletChainOrder()} onBack={() => setScreen("menu")} onAdded={refresh} onClose={onClose} P={P} />;
  }
  if (screen === "addNetwork") {
    return <AddCustomNetworkScreen onBack={() => setScreen("menu")} onAdded={refresh} onClose={onClose} P={P} />;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}`, maxHeight: "80vh", overflowY: "auto" }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Manage assets</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <button onClick={() => setScreen("addToken")} className="w-full flex items-center gap-2.5 px-3.5 py-3 rounded-xl text-[13px] font-medium mb-1.5" style={{ background: P.input, color: P.textPrimary }}>
          <Plus size={15} color={P.textMuted} /> Add custom token
        </button>
        <button onClick={() => setScreen("addNetwork")} className="w-full flex items-center gap-2.5 px-3.5 py-3 rounded-xl text-[13px] font-medium mb-3" style={{ background: P.input, color: P.textPrimary }}>
          <Plus size={15} color={P.textMuted} /> Add network
        </button>
        {customNetworks.length > 0 && (
          <>
            <div className="text-[11px] font-medium mb-1.5" style={{ color: P.textMuted }}>Your networks</div>
            <div className="flex flex-col gap-1">
              {customNetworks.map((net) => (
                <div key={net.chainKey} className="flex items-center justify-between px-3 py-2 rounded-lg" style={{ background: P.input }}>
                  <span className="flex items-center gap-2 text-[12.5px]" style={{ color: P.textPrimary }}>
                    <WalletChainBadge id={net.chainKey} size={16} /> {net.name}
                  </span>
                  <button onClick={() => handleRemoveNetwork(net.chainKey)} style={{ color: "#D92D20" }} title="Remove network">
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// One quick-action circle — same visual language OKX/MetaMask/Trust all
// use for Send/Receive/History. Receive and Send are wired to something
// real; a disabled one stays honestly disabled rather than faked, never
// clickable-but-does-nothing.
function QuickAction({ icon: Icon, label, onClick, disabled, P }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex flex-col items-center gap-1.5"
      style={{ opacity: disabled ? 0.4 : 1, cursor: disabled ? "default" : "pointer" }}
    >
      <span className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: P.pillBg }}>
        <Icon size={17} color={P.textPrimary} />
      </span>
      <span className="text-[11px] font-medium" style={{ color: P.textSecondary }}>{label}</span>
    </button>
  );
}

function SendChainPicker({ value, onChange, chains, P }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    function onDoc(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center justify-between px-3.5 py-3 rounded-xl" style={{ background: P.input, border: `1px solid ${P.panelBorder}` }}>
        <span className="flex items-center gap-2">
          <WalletChainBadge id={value} size={20} />
          <span className="text-[13.5px] font-medium" style={{ color: P.textPrimary }}>{CHAIN_LABEL[value]}</span>
        </span>
        <ChevronDown size={14} color={P.textMuted} />
      </button>
      {open && (
        <div className="absolute left-0 right-0 z-30 mt-2 rounded-xl overflow-hidden shadow-2xl" style={{ background: P.panel, border: `1px solid ${P.panelBorder}`, maxHeight: "min(50vh, 320px)", overflowY: "auto" }}>
          {chains.map((key) => (
            <button key={key} onClick={() => { onChange(key); setOpen(false); }} className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-left">
              <WalletChainBadge id={key} size={18} />
              <span className="text-[13px]" style={{ color: P.textPrimary }}>{CHAIN_LABEL[key]}</span>
              {key === value && <Check size={13} color={P.ctaBg} className="ml-auto" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function SendAssetPicker({ chainKey, value, onChange, P }) {
  const tokens = allTokensForChain(chainKey);
  if (tokens.length === 0) return null; // nothing to pick between — this chain has no token added, native is the only option
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <button
        onClick={() => onChange("native")}
        className="px-2.5 py-1 rounded-full text-[11.5px] font-medium"
        style={{ background: value === "native" ? P.ctaBg : P.pillBg, color: value === "native" ? P.ctaText : P.textSecondary }}
      >
        {NATIVE_SYMBOL_BY_CHAIN[chainKey]}
      </button>
      {tokens.map((t) => (
        <button
          key={t.symbol}
          onClick={() => onChange(t.symbol)}
          className="px-2.5 py-1 rounded-full text-[11.5px] font-medium"
          style={{ background: value === t.symbol ? P.ctaBg : P.pillBg, color: value === t.symbol ? P.ctaText : P.textSecondary }}
        >
          {t.symbol}
        </button>
      ))}
    </div>
  );
}

// Real camera-based QR scanning via getUserMedia + jsQR (a pure-JS
// decoder, no native/wasm dependency — every browser this needs to run in
// doesn't ship the native BarcodeDetector API). Decodes frames drawn to
// an offscreen canvas at animation-frame rate until one comes back with
// data, then hands the raw decoded text to the caller to parse.
//
// This can only ever be reached from inside the extension's own popup —
// see this file's module doc: Send only renders there, never on the
// site. That's a real, documented rough edge worth being honest about:
// Chrome's camera permission prompt inside an extension action popup has
// historically been less reliable than in a normal tab (some versions
// close the popup before the user can grant it). This fails with a clear
// message rather than pretending the camera always works — the existing
// manual-paste address field is still right there as a fallback.
function QrScanModal({ onDetected, onClose, P }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const canvas = document.createElement("canvas");
    // willReadFrequently: true — this scan loop calls getImageData on
    // every animation frame while the camera is open, exactly the
    // repeated-readback pattern that flag exists for; without it Chrome
    // logs a performance warning and keeps the canvas on the slower,
    // GPU-backed default path.
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    function scanLoop() {
      const video = videoRef.current;
      if (!video || video.readyState !== video.HAVE_ENOUGH_DATA) {
        rafRef.current = requestAnimationFrame(scanLoop);
        return;
      }
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const result = jsQR(imageData.data, imageData.width, imageData.height);
      if (result?.data) {
        onDetected(result.data);
        return;
      }
      rafRef.current = requestAnimationFrame(scanLoop);
    }

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        const video = videoRef.current;
        video.srcObject = stream;
        await video.play();
        scanLoop();
      } catch (err) {
        if (cancelled) return;
        setError(
          err?.name === "NotAllowedError"
            ? "Camera access was denied — allow it for this extension in your browser settings, or paste the address instead."
            : "Couldn't access the camera on this device — paste the address instead."
        );
      }
    })();

    return () => {
      cancelled = true;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.85)" }}>
      <div className="w-full max-w-sm rounded-2xl overflow-hidden" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between px-4 py-3" style={{ borderBottom: `1px solid ${P.panelBorder}` }}>
          <span className="font-display text-[14px] font-semibold" style={{ color: P.textPrimary }}>Scan wallet address</span>
          <button onClick={onClose} style={{ color: P.textMuted }}><XIcon size={16} /></button>
        </div>
        {error ? (
          <div className="p-6 flex flex-col items-center text-center gap-2">
            <AlertTriangle size={20} color="#D92D20" />
            <div className="text-[12.5px]" style={{ color: P.textMuted }}>{error}</div>
          </div>
        ) : (
          <div className="relative" style={{ aspectRatio: "1 / 1", background: "#000" }}>
            <video ref={videoRef} muted playsInline className="w-full h-full object-cover" />
            <div className="absolute inset-6 rounded-xl pointer-events-none" style={{ border: "2px solid rgba(255,255,255,0.6)" }} />
          </div>
        )}
        <div className="p-3">
          <button
            onClick={onClose}
            className="w-full py-2.5 rounded-xl text-[12.5px] font-medium"
            style={{ background: P.input, color: P.textSecondary }}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function SendScreen({ session, onBack, P, initialChainKey, initialAssetSymbol }) {
  // An imported single-chain account only offers that one chain — an HD
  // account (both evm + solana) offers everything, same as before.
  const availableChains = getWalletChainOrder().filter((key) => (key === "solana" ? !!session.solana : !!session.evm));
  // A tap-in from a specific asset's detail screen (AssetDetailScreen)
  // preloads that exact chain/asset instead of always defaulting to the
  // first chain — the user already told us which asset they meant by
  // tapping it, so don't make them re-pick it here. Still just the
  // starting point: the pickers below stay fully interactive either way.
  const [chainKey, setChainKey] = useState(
    initialChainKey && availableChains.includes(initialChainKey) ? initialChainKey : availableChains[0]
  );
  const [assetSymbol, setAssetSymbol] = useState(initialAssetSymbol || "native");
  const [toAddress, setToAddress] = useState("");
  const [amount, setAmount] = useState("");
  const [phase, setPhase] = useState("form"); // form | confirm | sending | done | error
  const [feeEstimate, setFeeEstimate] = useState(null);
  const [feeError, setFeeError] = useState("");
  const [result, setResult] = useState(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [showScanner, setShowScanner] = useState(false);

  const isSolana = chainKey === "solana";
  const selectedToken = assetSymbol === "native"
    ? null
    : allTokensForChain(chainKey).find((t) => t.symbol === assetSymbol);
  const assetLabel = selectedToken ? selectedToken.symbol : NATIVE_SYMBOL_BY_CHAIN[chainKey];
  const addressValid = isValidChainAddress(chainKey, toAddress);
  const amountValid = Number(amount) > 0;

  function handleChainChange(nextChainKey) {
    setChainKey(nextChainKey);
    setAssetSymbol("native"); // a token picked for the previous chain almost certainly doesn't exist on the new one
  }

  // A scanned code's own scheme (ethereum:/solana:) is a stronger signal
  // than whatever chain happens to be selected right now — if it disagrees
  // with the current EVM-vs-Solana family, switch to match it rather than
  // filling in an address the picker will just flag as invalid.
  function handleScanned(rawText) {
    const { address, isEvmScheme, isSolanaScheme } = parseScannedAddress(rawText);
    setShowScanner(false);
    if (isSolanaScheme && chainKey !== "solana" && availableChains.includes("solana")) {
      handleChainChange("solana");
    } else if (isEvmScheme && chainKey === "solana") {
      const firstEvmChain = availableChains.find((k) => k !== "solana");
      if (firstEvmChain) handleChainChange(firstEvmChain);
    }
    setToAddress(address);
  }

  async function handleContinue() {
    setFeeError("");
    setFeeEstimate(null);
    setPhase("confirm");
    try {
      const fee = isSolana
        ? (selectedToken ? await estimateSplSendFee({ mintAddress: selectedToken.mint, toAddress: toAddress.trim() }) : estimateSolanaSendFee())
        : selectedToken
          ? await estimateEvmTokenSendFee({
              chainKey, tokenAddress: selectedToken.address, fromAddress: session.evm.address,
              toAddress: toAddress.trim(), amountRaw: parseUnits(String(amount), selectedToken.decimals),
            })
          : await estimateEvmSendFee(chainKey);
      setFeeEstimate(fee);
    } catch (err) {
      setFeeError(err?.message || "Couldn't estimate the network fee — check your connection and try again.");
    }
  }

  async function handleConfirmSend() {
    setPhase("sending");
    setErrorMessage("");
    try {
      const sendResult = isSolana
        ? (selectedToken
            ? await sendSplToken({
                secretKeyBase58: session.solana.privateKey, mintAddress: selectedToken.mint,
                mintDecimals: selectedToken.decimals, toAddress: toAddress.trim(), amountToken: Number(amount),
              })
            : await sendSolanaNative({ secretKeyBase58: session.solana.privateKey, toAddress: toAddress.trim(), amountSol: Number(amount) }))
        : selectedToken
          ? await sendEvmToken({
              chainKey, privateKeyHex: session.evm.privateKey, tokenAddress: selectedToken.address,
              tokenDecimals: selectedToken.decimals, toAddress: toAddress.trim(), amountToken: amount,
            })
          : await sendEvmNative({ chainKey, privateKeyHex: session.evm.privateKey, toAddress: toAddress.trim(), amountEth: amount });
      setResult(sendResult);
      setPhase("done");
    } catch (err) {
      setErrorMessage(err?.message || "The transaction failed to send.");
      setPhase("error");
    }
  }

  const explorerUrl = (() => {
    if (!result) return null;
    if (isSolana) return `${SOLANA_EXPLORER_TX_URL}${result.signature}`;
    try {
      const chain = getWalletChain(chainKey);
      const base = chain.blockExplorers?.default?.url;
      return base ? `${base}/tx/${result.hash}` : null;
    } catch {
      return null;
    }
  })();

  if (phase === "done") {
    return (
      <ScreenShell title="Sent" onBack={onBack} P={P}>
        <div className="flex flex-col items-center text-center gap-2 py-4">
          <span className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: `${P.ctaBg}1A` }}>
            <Check size={19} color={P.ctaBg} />
          </span>
          <div className="text-[13.5px]" style={{ color: P.textPrimary }}>{amount} {assetLabel} sent</div>
          {explorerUrl && (
            <a href={explorerUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-[12px] mt-1" style={{ color: P.textSecondary }}>
              View on explorer <ExternalLink size={12} />
            </a>
          )}
        </div>
        <PrimaryButton onClick={onBack} P={P}>Done</PrimaryButton>
      </ScreenShell>
    );
  }

  if (phase === "error") {
    return (
      <ScreenShell title="Send failed" onBack={onBack} P={P}>
        <div className="text-[12.5px] mb-4" style={{ color: "#D92D20" }}>{errorMessage}</div>
        <PrimaryButton onClick={() => setPhase("confirm")} P={P}>Try again</PrimaryButton>
      </ScreenShell>
    );
  }

  if (phase === "confirm" || phase === "sending") {
    return (
      <ScreenShell title="Review send" onBack={() => setPhase("form")} P={P}>
        <div className="flex flex-col gap-2.5 mb-4">
          <div className="flex items-center justify-between px-3 py-2.5 rounded-lg" style={{ background: P.input }}>
            <span className="text-[11.5px]" style={{ color: P.textMuted }}>Amount</span>
            <span className="text-[13px] font-mono" style={{ color: P.textPrimary }}>{amount} {assetLabel}</span>
          </div>
          <div className="flex items-center justify-between px-3 py-2.5 rounded-lg" style={{ background: P.input }}>
            <span className="text-[11.5px]" style={{ color: P.textMuted }}>To</span>
            <span className="text-[12px] font-mono" style={{ color: P.textPrimary }}>{toAddress.slice(0, 8)}…{toAddress.slice(-6)}</span>
          </div>
          <div className="flex items-center justify-between px-3 py-2.5 rounded-lg" style={{ background: P.input }}>
            <span className="text-[11.5px]" style={{ color: P.textMuted }}>Network fee</span>
            <span className="text-[12px] font-mono" style={{ color: P.textPrimary }}>
              {feeError ? "—" : feeEstimate ? `${fmt(isSolana ? feeEstimate.feeSol : feeEstimate.feeNative, 6)} ${NATIVE_SYMBOL_BY_CHAIN[chainKey]}` : "Estimating…"}
            </span>
          </div>
        </div>
        {feeError && <div className="text-[11.5px] mb-3" style={{ color: "#D92D20" }}>{feeError}</div>}
        <PrimaryButton onClick={handleConfirmSend} disabled={!feeEstimate || phase === "sending"} P={P}>
          {phase === "sending" ? "Sending…" : "Confirm and send"}
        </PrimaryButton>
      </ScreenShell>
    );
  }

  return (
    <ScreenShell title="Send" onBack={onBack} P={P}>
      <div className="flex flex-col gap-3 mb-4">
        <SendChainPicker value={chainKey} onChange={handleChainChange} chains={availableChains} P={P} />
        <SendAssetPicker chainKey={chainKey} value={assetSymbol} onChange={setAssetSymbol} P={P} />
        <div className="flex items-center gap-2 w-full px-3.5 py-1 rounded-xl" style={{ background: P.input, border: `1px solid ${toAddress && !addressValid ? "#D92D20" : P.panelBorder}` }}>
          <input
            value={toAddress}
            onChange={(e) => setToAddress(e.target.value)}
            placeholder={`Recipient's ${CHAIN_LABEL[chainKey]} address`}
            className="flex-1 min-w-0 py-2 bg-transparent text-[13px] font-mono"
            style={{ color: P.textPrimary }}
          />
          <button
            type="button"
            onClick={() => setShowScanner(true)}
            aria-label="Scan a QR code"
            className="shrink-0 flex items-center justify-center w-7 h-7 rounded-lg"
            style={{ background: P.pillBg, color: P.textSecondary }}
          >
            <QrCode size={15} />
          </button>
        </div>
        {toAddress && !addressValid && <div className="text-[11px]" style={{ color: "#D92D20" }}>Invalid {CHAIN_LABEL[chainKey]} address</div>}
        {showScanner && <QrScanModal onDetected={handleScanned} onClose={() => setShowScanner(false)} P={P} />}
        <div className="flex items-center justify-between rounded-xl px-3.5 py-3" style={{ background: P.input, border: `1px solid ${P.panelBorder}` }}>
          <input
            type="number" min="0" step="any"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0"
            className="font-display bg-transparent text-[20px] font-semibold w-full"
            style={{ color: P.textPrimary }}
          />
          <span className="text-[12.5px] font-medium shrink-0" style={{ color: P.textMuted }}>{assetLabel}</span>
        </div>
      </div>
      <PrimaryButton onClick={handleContinue} disabled={!addressValid || !amountValid} P={P}>Continue</PrimaryButton>
    </ScreenShell>
  );
}

// "{Wallet} / Account N ▾" — matches the real OKX Wallet pattern this
// was built against: tapping it lists every wallet (each its own seed
// phrase), every HD-derived account nested under its wallet (checkmark on
// the active one), an "Add account" row per wallet, and — at the bottom —
// "New wallet" / "Import wallet" for adding a whole separate seed-phrase
// identity, distinct from "Add account" under an existing one.
function keysEqual(a, b) {
  return a.type === b.type && (a.type === "hd" ? a.walletId === b.walletId && a.index === b.index : a.id === b.id);
}

function hdAccountLabel(accountLabels, index) {
  return accountLabels[index] || `Account ${index + 1}`;
}

function RenameModal({ initialLabel, onSave, onClose, P }) {
  const [label, setLabel] = useState(initialLabel);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Rename</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          maxLength={40}
          autoFocus
          className="w-full px-3.5 py-3 rounded-xl text-[13px] mb-3"
          style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
        />
        <PrimaryButton onClick={() => { if (label.trim()) { onSave(label.trim()); onClose(); } }} disabled={!label.trim()} P={P}>Save</PrimaryButton>
      </div>
    </div>
  );
}

function AccountSwitcher({
  wallets, importedKeys, activeKey, onSwitch, onAddAccountFor, onAddWalletNew, onAddWalletImport, onImportKey, onRenameAccount, onRenameWallet, P,
}) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(null); // { currentLabel, onSave } | null
  const ref = useRef(null);
  useEffect(() => {
    function onDoc(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const activeWallet = activeKey.type === "hd" ? wallets.find((w) => w.id === activeKey.walletId) : null;
  const activeImported = activeKey.type === "imported" ? importedKeys.find((k) => k.id === activeKey.id) : null;
  const activeLabel = activeWallet
    ? (wallets.length > 1 ? `${activeWallet.label} / ${hdAccountLabel(activeWallet.accountLabels, activeKey.index)}` : hdAccountLabel(activeWallet.accountLabels, activeKey.index))
    : (activeImported?.label ?? "Imported");

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: P.textPrimary }}>
        {activeLabel}
        <ChevronDown size={13} color={P.textMuted} />
      </button>
      {open && (
        <div className="absolute left-0 z-30 mt-2 w-72 rounded-xl overflow-hidden shadow-2xl py-1" style={{ background: P.panel, border: `1px solid ${P.panelBorder}`, maxHeight: "min(70vh, 420px)", overflowY: "auto" }}>
          {wallets.map((wallet) => (
            <div key={wallet.id}>
              <div className="flex items-center gap-2 px-3.5 pt-2.5 pb-1" style={{ borderTop: `1px solid ${P.divider}` }}>
                <span className="text-[10px] font-semibold uppercase tracking-wide flex-1 truncate" style={{ color: P.textMuted }}>{wallet.label}</span>
                <button
                  onClick={() => setRenaming({ currentLabel: wallet.label, onSave: (newLabel) => onRenameWallet(wallet.id, newLabel) })}
                  className="shrink-0" style={{ color: P.textMuted }}
                >
                  <Pencil size={11} />
                </button>
              </div>
              {wallet.accounts.map((acc, i) => {
                const key = { type: "hd", walletId: wallet.id, index: i };
                const label = hdAccountLabel(wallet.accountLabels, i);
                return (
                  <div key={`${wallet.id}-${i}`} className="w-full flex items-center gap-2 px-3.5 py-2.5">
                    <button onClick={() => { onSwitch(key); setOpen(false); }} className="flex-1 flex items-center justify-between gap-2 text-left">
                      <div className="flex flex-col">
                        <span className="text-[13px] font-medium" style={{ color: P.textPrimary }}>{label}</span>
                        <span className="text-[10.5px] font-mono" style={{ color: P.textMuted }}>{acc.evm.address.slice(0, 6)}…{acc.evm.address.slice(-4)}</span>
                      </div>
                      {keysEqual(key, activeKey) && <Check size={14} color={P.ctaBg} />}
                    </button>
                    <button onClick={() => setRenaming({ currentLabel: label, onSave: (newLabel) => onRenameAccount(key, newLabel) })} className="shrink-0" style={{ color: P.textMuted }}>
                      <Pencil size={13} />
                    </button>
                  </div>
                );
              })}
              <button
                onClick={() => { onAddAccountFor(wallet.id); setOpen(false); }}
                className="w-full flex items-center gap-2 pl-5 pr-3.5 py-2 text-left"
                style={{ color: P.textSecondary }}
              >
                <Plus size={13} color={P.textMuted} /> <span className="text-[12.5px]">Add account</span>
              </button>
            </div>
          ))}
          {importedKeys.length > 0 && (
            <div className="text-[10px] font-semibold uppercase tracking-wide px-3.5 pt-2.5 pb-1" style={{ color: P.textMuted, borderTop: `1px solid ${P.divider}` }}>Imported</div>
          )}
          {importedKeys.map((k) => {
            const key = { type: "imported", id: k.id };
            return (
              <div key={k.id} className="w-full flex items-center gap-2 px-3.5 py-2.5">
                <button onClick={() => { onSwitch(key); setOpen(false); }} className="flex-1 flex items-center justify-between gap-2 text-left">
                  <div className="flex flex-col">
                    <span className="text-[13px] font-medium" style={{ color: P.textPrimary }}>{k.label}</span>
                    <span className="text-[10.5px] font-mono" style={{ color: P.textMuted }}>{k.address.slice(0, 6)}…{k.address.slice(-4)}</span>
                  </div>
                  {keysEqual(key, activeKey) && <Check size={14} color={P.ctaBg} />}
                </button>
                <button onClick={() => setRenaming({ currentLabel: k.label, onSave: (newLabel) => onRenameAccount(key, newLabel) })} className="shrink-0" style={{ color: P.textMuted }}>
                  <Pencil size={13} />
                </button>
              </div>
            );
          })}
          <div style={{ borderTop: `1px solid ${P.divider}` }}>
            <button onClick={() => { onAddWalletNew(); setOpen(false); }} className="w-full flex items-center gap-2 px-3.5 py-2.5 text-left" style={{ color: P.textPrimary }}>
              <Plus size={14} color={P.textMuted} /> New wallet
            </button>
            <button onClick={() => { onAddWalletImport(); setOpen(false); }} className="w-full flex items-center gap-2 px-3.5 py-2.5 text-left" style={{ color: P.textPrimary }}>
              <Download size={14} color={P.textMuted} /> Import wallet
            </button>
            <button onClick={() => { onImportKey(); setOpen(false); }} className="w-full flex items-center gap-2 px-3.5 py-2.5 text-left" style={{ color: P.textPrimary }}>
              <Download size={14} color={P.textMuted} /> Import private key
            </button>
          </div>
        </div>
      )}
      {renaming && (
        <RenameModal
          initialLabel={renaming.currentLabel}
          onSave={renaming.onSave}
          onClose={() => setRenaming(null)}
          P={P}
        />
      )}
    </div>
  );
}

function AddAccountModal({ onClose, onAdd, P }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function handleSubmit() {
    setBusy(true);
    setError("");
    try {
      await onAdd(password);
      onClose();
    } catch {
      setError("Incorrect password.");
    }
    setBusy(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Add account</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>
          Derives the next account from your existing recovery phrase — the same phrase, a new account. Re-enter your password to confirm.
        </div>
        <PasswordField value={password} onChange={setPassword} placeholder="Password" P={P} autoFocus />
        {error && <div className="text-[11.5px] mt-2" style={{ color: "#D92D20" }}>{error}</div>}
        <div className="mt-3">
          <PrimaryButton onClick={handleSubmit} disabled={!password || busy} P={P}>{busy ? "Adding…" : "Add account"}</PrimaryButton>
        </div>
      </div>
    </div>
  );
}

// Tapping any Balances row opens this instead of the old always-visible
// "EVM (all chains)" / "Solana" address card — an address only matters in
// the context of one specific asset (which chain it's actually on), so
// it lives here now, next to that exact asset's own Send/Receive, the
// same pattern OKX Wallet uses. The two addresses on an HD account are
// otherwise identical everywhere (session.evm.address is the same value
// regardless of which EVM chain is showing), so nothing here is a new
// lookup — just where it's shown.
function AssetDetailScreen({ session, chainKey, assetSymbol, onBack, onSendAsset, P }) {
  const isSolana = chainKey === "solana";
  const address = isSolana ? session.solana?.address : session.evm?.address;
  const selectedToken = assetSymbol !== "native" ? allTokensForChain(chainKey).find((t) => t.symbol === assetSymbol) : null;
  const assetLabel = selectedToken ? selectedToken.symbol : NATIVE_SYMBOL_BY_CHAIN[chainKey];
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    navigator.clipboard.writeText(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <ScreenShell title={assetLabel} onBack={onBack} P={P}>
      <div className="flex flex-col items-center text-center gap-2 py-3 mb-4">
        {isSolana ? <ChainBadge id="solana" size={40} /> : <WalletChainBadge id={chainKey} size={40} />}
        <div className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>
          {assetLabel} <span style={{ color: P.textMuted, fontWeight: 400 }}>· {CHAIN_LABEL[chainKey]}</span>
        </div>
      </div>

      <div className="flex items-center justify-around mb-5">
        <QuickAction icon={SendIcon} label="Send" onClick={() => onSendAsset(chainKey, assetSymbol)} P={P} />
        <QuickAction icon={copied ? Check : Download} label={copied ? "Copied" : "Receive"} onClick={handleCopy} P={P} />
      </div>

      <div className="text-[11.5px] mb-1.5" style={{ color: P.textMuted }}>
        Your {isSolana ? "Solana" : CHAIN_LABEL[chainKey]} address
      </div>
      <div className="rounded-xl px-3.5 py-3 flex items-center justify-between gap-2" style={{ background: P.input, border: `1px solid ${P.panelBorder}` }}>
        <span className="text-[12px] font-mono truncate" style={{ color: P.textSecondary }}>{address}</span>
        <button onClick={handleCopy} className="shrink-0" style={{ color: P.textMuted }}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      {!isSolana && (
        <div className="text-[11px] mt-2" style={{ color: P.textMuted }}>
          This address is the same across every EVM chain in this wallet — only the network you're sending on changes.
        </div>
      )}
    </ScreenShell>
  );
}

// Reached via the "Settings" link in the dashboard's top row (see
// WalletDashboard below) — same idea as mango-mobile's own SettingsScreen:
// Security (recovery phrase/export key/change password/lock/remove
// wallet), Appearance (light/dark), About. theme/onToggleTheme are only
// passed when this is genuinely running in the extension popup (see
// MangoWalletTab's own comment) — the Appearance section simply doesn't
// render without them, rather than guessing a value.
// Auto-lock: a real, working idle-timeout that re-locks the wallet after
// N minutes of no interaction — genuinely buildable for a browser
// extension (unlike a phone's AppState-backgrounding signal, which has no
// direct equivalent for a browser tab/popup) since MangoWalletInner keeps
// running and can watch for activity the whole time it's mounted. Stored
// under its own extension-only localStorage key, same pattern as
// popup.js's theme preference — not part of the encrypted vault, since
// it's a local UI preference, not wallet data.
// Exported so popup.js can read the same setting when deciding whether a
// cached, previously-unlocked session (see MangoWalletInner's
// initialSession/onSessionChange props below) is still fresh enough to
// skip asking for the password again.
const AUTO_LOCK_STORAGE_KEY = "mango_wallet_autolock_minutes";
// Just the quick-pick chips AutoLockModal offers — the actual stored value
// isn't restricted to this list. A custom typed value (see AutoLockModal)
// is a real, independent number, not one of these presets in disguise.
export const AUTO_LOCK_PRESETS = [1, 5, 15, 20, 30, 60];
const AUTO_LOCK_MAX_MINUTES = 999; // a sanity ceiling, not a meaningful security boundary — just guards against a fat-fingered typo like "9999999"
export function loadAutoLockMinutes() {
  try {
    const raw = window.localStorage.getItem(AUTO_LOCK_STORAGE_KEY);
    if (raw == null) return 20;
    const n = Math.floor(Number(raw));
    return Number.isFinite(n) && n >= 0 && n <= AUTO_LOCK_MAX_MINUTES ? n : 20;
  } catch {
    return 20;
  }
}
export function saveAutoLockMinutes(minutes) {
  try {
    window.localStorage.setItem(AUTO_LOCK_STORAGE_KEY, String(minutes));
  } catch {
    // storage unavailable — the timeout just won't persist across popup opens, nothing else breaks
  }
}
function formatAutoLockLabel(minutes) {
  if (minutes === 0) return "Never";
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

// One icon-in-a-tinted-circle action, stacked with its label underneath —
// the real mango-mobile Settings pattern (see UI.md) for its top-row
// Security actions, ported here using this file's own P tokens rather
// than mobile's separate RN palette file.
function SettingsIconAction({ icon: Icon, label, onClick, P }) {
  return (
    <button onClick={onClick} className="flex-1 flex flex-col items-center gap-2 py-1">
      <div className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: P.pillBg ?? P.input }}>
        <Icon size={17} color={P.textPrimary} />
      </div>
      <span className="text-[12px] font-medium text-center" style={{ color: P.textPrimary }}>{label}</span>
    </button>
  );
}

function SettingsRow({ icon: Icon, label, value, onClick, color, P, last }) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center justify-between px-3.5 py-3"
      style={{ color: color ?? P.textPrimary, borderBottom: last ? "none" : `1px solid ${P.divider}` }}
    >
      <span className="flex items-center gap-2.5 text-[13px] font-medium">
        {Icon && <Icon size={15} color={color ?? P.textMuted} />}
        {label}
      </span>
      {value != null && <span className="text-[12.5px]" style={{ color: P.textMuted }}>{value}</span>}
    </button>
  );
}

/** A genuinely custom auto-lock timeout — any whole number of minutes the user actually types, not just a fixed cycle of presets. The preset chips are a convenience shortcut into the same input, not a separate mechanism. */
function AutoLockModal({ currentMinutes, onSave, onClose, P }) {
  const [never, setNever] = useState(currentMinutes === 0);
  const [value, setValue] = useState(currentMinutes === 0 ? "" : String(currentMinutes));
  const parsed = Math.floor(Number(value));
  const isValid = never || (value !== "" && Number.isFinite(parsed) && parsed >= 1 && parsed <= AUTO_LOCK_MAX_MINUTES);

  function handleSave() {
    if (!isValid) return;
    onSave(never ? 0 : parsed);
    onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(4,5,7,0.6)", backdropFilter: "blur(4px)" }}>
      <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: P.bg, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-3">
          <span className="font-display text-[15px] font-semibold" style={{ color: P.textPrimary }}>Auto-lock</span>
          <button onClick={onClose} style={{ color: P.textMuted }}>✕</button>
        </div>
        <div className="text-[12px] mb-3" style={{ color: P.textMuted }}>
          Lock the wallet automatically after this many minutes of inactivity.
        </div>
        <div className="flex flex-wrap gap-1.5 mb-3">
          {AUTO_LOCK_PRESETS.map((p) => (
            <button
              key={p}
              onClick={() => { setNever(false); setValue(String(p)); }}
              className="px-3 py-1.5 rounded-full text-[12px] font-medium"
              style={{
                background: !never && parsed === p ? P.ctaBg : (P.pillBg ?? P.input),
                color: !never && parsed === p ? P.ctaText : P.textSecondary,
              }}
            >
              {p}m
            </button>
          ))}
          <button
            onClick={() => setNever(true)}
            className="px-3 py-1.5 rounded-full text-[12px] font-medium"
            style={{ background: never ? P.ctaBg : (P.pillBg ?? P.input), color: never ? P.ctaText : P.textSecondary }}
          >
            Never
          </button>
        </div>
        {!never && (
          <div className="flex items-center gap-2 mb-1">
            <input
              type="number"
              min="1"
              max={AUTO_LOCK_MAX_MINUTES}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="Minutes"
              autoFocus
              className="flex-1 px-3 py-2.5 rounded-xl text-[13px]"
              style={{ background: P.input, border: `1px solid ${P.panelBorder}`, color: P.textPrimary }}
            />
            <span className="text-[12px] shrink-0" style={{ color: P.textMuted }}>minutes</span>
          </div>
        )}
        {!never && value !== "" && !isValid && (
          <div className="text-[11.5px] mb-1" style={{ color: "#D92D20" }}>Enter a whole number from 1 to {AUTO_LOCK_MAX_MINUTES}.</div>
        )}
        <div className="mt-3">
          <PrimaryButton onClick={handleSave} disabled={!isValid} P={P}>Save</PrimaryButton>
        </div>
      </div>
    </div>
  );
}

function SettingsScreen({ session, activeKey, onBack, onLock, onReset, theme, onToggleTheme, autoLockMinutes, onChangeAutoLock, P }) {
  const [showReveal, setShowReveal] = useState(false);
  const [showRevealKey, setShowRevealKey] = useState(false);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [showAutoLock, setShowAutoLock] = useState(false);
  const isImportedAccount = activeKey.type === "imported";
  // chrome.runtime.getManifest() only resolves inside a real extension
  // context — exactly where this screen is reached from in practice (see
  // this function's own header comment), but guarded anyway since
  // MangoWalletTab technically stays a shared component.
  const version = typeof chrome !== "undefined" && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : null;

  const sectionLabelStyle = { color: P.textMuted };

  return (
    <ScreenShell title="Settings" onBack={onBack} P={P}>
      <div className="text-[11px] font-semibold uppercase tracking-wide mb-2" style={sectionLabelStyle}>Security</div>
      <div className="rounded-2xl overflow-hidden mb-5" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-stretch px-2 pt-3 pb-2.5" style={{ borderBottom: `1px solid ${P.divider}` }}>
          {!isImportedAccount && <SettingsIconAction icon={FileText} label="Recovery phrase" onClick={() => setShowReveal(true)} P={P} />}
          <SettingsIconAction icon={KeyIcon} label="Export key" onClick={() => setShowRevealKey(true)} P={P} />
          {!isImportedAccount && <SettingsIconAction icon={Lock} label="Password" onClick={() => setShowChangePassword(true)} P={P} />}
        </div>
        <SettingsRow icon={Clock} label="Auto-lock" value={formatAutoLockLabel(autoLockMinutes)} onClick={() => setShowAutoLock(true)} P={P} />
        <SettingsRow label="Lock wallet" onClick={onLock} color={P.ctaBg} P={P} last />
      </div>
      <div className="rounded-2xl overflow-hidden mb-5" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
        <SettingsRow icon={Trash2} label="Remove wallet from this browser" onClick={() => setShowReset(true)} color="#D92D20" P={P} last />
      </div>

      {onToggleTheme && (
        <>
          <div className="text-[11px] font-semibold uppercase tracking-wide mb-2" style={sectionLabelStyle}>Appearance</div>
          <div className="rounded-2xl p-1.5 flex gap-1.5 mb-5" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
            <button
              onClick={() => theme !== "light" && onToggleTheme()}
              className="flex-1 flex flex-col items-center gap-1.5 py-2.5 rounded-xl"
              style={{ background: theme === "light" ? P.ctaBg : "transparent" }}
            >
              <Sun size={16} color={theme === "light" ? P.ctaText : P.textMuted} />
              <span className="text-[12px] font-medium" style={{ color: theme === "light" ? P.ctaText : P.textMuted }}>Light</span>
            </button>
            <button
              onClick={() => theme !== "dark" && onToggleTheme()}
              className="flex-1 flex flex-col items-center gap-1.5 py-2.5 rounded-xl"
              style={{ background: theme === "dark" ? P.ctaBg : "transparent" }}
            >
              <Moon size={16} color={theme === "dark" ? P.ctaText : P.textMuted} />
              <span className="text-[12px] font-medium" style={{ color: theme === "dark" ? P.ctaText : P.textMuted }}>Dark</span>
            </button>
          </div>
        </>
      )}

      <div className="text-[11px] font-semibold uppercase tracking-wide mb-2" style={sectionLabelStyle}>About</div>
      <div className="rounded-2xl px-3.5 py-3 flex items-center justify-between" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
        <span className="flex items-center gap-2.5">
          <span className="w-7 h-7 rounded-full flex items-center justify-center shrink-0" style={{ background: P.pillBg ?? P.input }}>
            <Info size={14} color={P.textMuted} />
          </span>
          <span className="text-[13px] font-medium" style={{ color: P.textPrimary }}>Mango Wallet</span>
        </span>
        {version && <span className="text-[12px] font-mono" style={{ color: P.textMuted }}>v{version}</span>}
      </div>

      {showReveal && <RevealPhraseModal walletId={activeKey.walletId} onClose={() => setShowReveal(false)} P={P} />}
      {showRevealKey && <RevealPrivateKeyModal session={session} activeKey={activeKey} onClose={() => setShowRevealKey(false)} P={P} />}
      {showChangePassword && <ChangePasswordModal onClose={() => setShowChangePassword(false)} P={P} />}
      {showReset && (
        <ResetWalletModal onClose={() => setShowReset(false)} onConfirmReset={() => { clearVault(); onReset(); }} P={P} />
      )}
      {showAutoLock && (
        <AutoLockModal currentMinutes={autoLockMinutes} onSave={onChangeAutoLock} onClose={() => setShowAutoLock(false)} P={P} />
      )}
    </ScreenShell>
  );
}

function WalletDashboard({
  session, wallets, importedKeys, activeKey, onSwitchAccount, onAddAccount, onAddWalletNew, onAddWalletImport,
  onImportKey, onRenameAccount, onRenameWallet, onLock, onOpenSettings, onSend, onOpenAsset, P,
}) {
  const [addAccountFor, setAddAccountFor] = useState(null); // walletId | null
  const [showImportKey, setShowImportKey] = useState(false);
  const [showExtension, setShowExtension] = useState(false);
  const [showManage, setShowManage] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [justCopied, setJustCopied] = useState(false);
  const extensionInstalled = useExtensionInstalled();

  // Surfaces chains you actually hold funds on above ones you don't,
  // instead of a fixed list you have to scroll through to find where your
  // money actually is. `${chainKey}::${assetKey}` -> USD value (null while
  // that one row's balance/price hasn't resolved yet). Chain totals sum
  // every asset reported under that chain (native + tokens); a chain with
  // no entries yet at all keeps its default position (see the -1 fallback
  // below) rather than jumping around before real data arrives.
  const [assetUsdValues, setAssetUsdValues] = useState({});
  const handleAssetValue = useCallback((chainKey, assetKey, value) => {
    setAssetUsdValues((prev) => {
      const mapKey = `${chainKey}::${assetKey}`;
      if (prev[mapKey] === value) return prev; // avoid a re-render when nothing actually changed
      return { ...prev, [mapKey]: value };
    });
  }, []);
  // The aggregate portfolio USD total. This file's own header listed it
  // as "Not yet built: an aggregate portfolio USD total (needs balance
  // state lifted out of each independent row)" — but that lifting had
  // already happened for the chain sort below (assetUsdValues, fed by
  // every row's onValue), so the total was one reduce away. Ported to
  // match mango-mobile's PortfolioBar, which shows the same number in
  // the same place.
  //
  // Deliberately sums only what has actually reported: a row still
  // fetching contributes nothing rather than a zero, so the figure
  // climbs to the real total as rows land instead of starting at $0.00
  // and looking like an empty wallet. hasAnyValue distinguishes "still
  // loading everything" from "genuinely holds nothing".
  const portfolioUsd = useMemo(() => {
    let sum = 0;
    for (const value of Object.values(assetUsdValues)) {
      if (typeof value === "number" && Number.isFinite(value)) sum += value;
    }
    return sum;
  }, [assetUsdValues]);
  const hasAnyValue = useMemo(
    () => Object.values(assetUsdValues).some((v) => typeof v === "number" && Number.isFinite(v)),
    [assetUsdValues],
  );
  const chainUsdTotals = useMemo(() => {
    const totals = {};
    for (const [mapKey, value] of Object.entries(assetUsdValues)) {
      if (value == null) continue;
      const chainKey = mapKey.slice(0, mapKey.indexOf("::"));
      totals[chainKey] = (totals[chainKey] ?? 0) + value;
    }
    return totals;
  }, [assetUsdValues]);
  const sortedChainOrder = useMemo(() => {
    const order = getWalletChainOrder().filter((key) => (key === "solana" ? !!session.solana : !!session.evm));
    // A stable sort: chains tied at the "-1, nothing reported yet" fallback
    // keep their original relative order, so the list only actually moves
    // once real balances come in, not before.
    return [...order].sort((a, b) => (chainUsdTotals[b] ?? -1) - (chainUsdTotals[a] ?? -1));
  }, [session.evm, session.solana, chainUsdTotals]);

  // Same-symbol chains folded into one row each — see
  // buildAggregatedRows. Recomputed only when the chain order actually
  // changes, so typing or a re-render does not rebuild the list.
  const displayRows = useMemo(
    () => buildAggregatedRows(sortedChainOrder, {
      nativeSymbolFor: (k) => NATIVE_SYMBOL_BY_CHAIN[k],
      tokensFor: allTokensForChain,
    }),
    [sortedChainOrder],
  );

  function handleReceive() {
    navigator.clipboard.writeText(session.evm ? session.evm.address : session.solana.address);
    setJustCopied(true);
    setTimeout(() => setJustCopied(false), 1500);
  }

  return (
    <div className="flex flex-col gap-3 flex-1 min-h-0">
      <div className="rounded-2xl p-4" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between mb-4">
          <AccountSwitcher
            wallets={wallets} importedKeys={importedKeys} activeKey={activeKey}
            onSwitch={onSwitchAccount} onAddAccountFor={(walletId) => setAddAccountFor(walletId)}
            onAddWalletNew={onAddWalletNew} onAddWalletImport={onAddWalletImport}
            onImportKey={() => setShowImportKey(true)}
            onRenameAccount={onRenameAccount} onRenameWallet={onRenameWallet}
            P={P}
          />
          <div className="flex items-center gap-3">
            <button onClick={onOpenSettings} className="flex items-center gap-1 text-[11.5px] font-medium" style={{ color: P.textMuted }}>
              <SettingsIcon size={11} /> Settings
            </button>
            <button onClick={onLock} className="flex items-center gap-1 text-[11.5px] font-medium" style={{ color: P.textMuted }}>
              <Lock size={11} /> Lock
            </button>
          </div>
        </div>
        <div className="flex items-center justify-around">
          <QuickAction icon={SendIcon} label="Send" onClick={onSend} P={P} />
          <QuickAction icon={justCopied ? Check : Download} label={justCopied ? "Copied" : "Receive"} onClick={handleReceive} P={P} />
          <QuickAction icon={RefreshCw} label="Refresh" onClick={() => setRefreshKey((k) => k + 1)} P={P} />
        </div>
      </div>

      <div className="rounded-2xl overflow-hidden flex flex-col flex-1 min-h-0" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
        <div className="flex items-center justify-between px-4 py-3 shrink-0" style={{ borderBottom: `1px solid ${P.divider}` }}>
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-[12.5px] font-medium" style={{ color: P.textSecondary }}>Balances</span>
            {/* Portfolio total. "…" while nothing has reported yet rather
                than $0.00, which on a funded wallet would be wrong for
                the first second and is the exact thing that makes a
                wallet look broken on open. */}
            <span className="font-display text-[14px] font-semibold truncate" style={{ color: P.textPrimary }}>
              {hasAnyValue ? `$${fmt(portfolioUsd, 2)}` : "…"}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <button onClick={() => setShowManage(true)} style={{ color: P.textMuted }} title="Add token or network">
              <Plus size={14} />
            </button>
            <button onClick={() => setRefreshKey((k) => k + 1)} style={{ color: P.textMuted }} title="Refresh balances">
              <RefreshCw size={13} />
            </button>
          </div>
        </div>
        {/* Grows to fill whatever real space is available (see popup.html's
            #root flex column) instead of a fixed pixel cap — a short list
            no longer leaves a dead gap below the panel, and a long one
            still scrolls internally. This panel's own outer wrapper above
            carries min-h-0 — without it, a flex child's intrinsic content
            size wins over flex:1 and overflow:auto never actually
            engages. The 200px floor here is just a UX safeguard against
            collapsing to near-nothing if this ever renders somewhere
            very short. */}
        <div style={{ flex: 1, minHeight: "200px", overflowY: "auto" }}>
          {displayRows.map((row, i) =>
            row.kind === "aggregate" ? (
              <AggregatedBalanceRow
                key={`agg-${row.symbol}-${refreshKey}`}
                symbol={row.symbol}
                sources={row.sources}
                evmAddress={session.evm.address}
                P={P}
                isFirst={i === 0}
                forceFresh={refreshKey > 0}
                onOpen={() => onOpenAsset(row.sources[0].chainKey, row.symbol)}
                onValue={(v) => handleAssetValue("aggregate", row.symbol, v)}
              />
            ) : row.kind === "solana-native" ? (
              <React.Fragment key={`sol-native-${refreshKey}`}>
                <SolanaBalanceRow
                  solanaAddress={session.solana.address} P={P} forceFresh={refreshKey > 0} onOpen={() => onOpenAsset("solana", "native")}
                  onValue={(v) => handleAssetValue("solana", "native", v)}
                />
              </React.Fragment>
            ) : row.kind === "spl-token" ? (
              <SplTokenBalanceRow
                key={`spl-${row.token.mint}-${refreshKey}`} token={row.token} solanaAddress={session.solana.address} P={P} forceFresh={refreshKey > 0}
                onRemove={row.token.isCustom ? () => { removeCustomToken("solana", row.token.mint); setRefreshKey((k) => k + 1); } : undefined}
                onOpen={() => onOpenAsset("solana", row.token.symbol)}
                onValue={(v) => handleAssetValue("solana", row.token.mint, v)}
              />
            ) : row.kind === "evm-native" ? (
              <EvmBalanceRow
                key={`${row.chainKey}-native-${refreshKey}`}
                chainKey={row.chainKey} evmAddress={session.evm.address} P={P} isFirst={i === 0} forceFresh={refreshKey > 0}
                onOpen={() => onOpenAsset(row.chainKey, "native")}
                onValue={(v) => handleAssetValue(row.chainKey, "native", v)}
              />
            ) : (
              <TokenBalanceRow
                key={`${row.chainKey}-${row.token.address}-${refreshKey}`} chainKey={row.chainKey} token={row.token} evmAddress={session.evm.address} P={P} forceFresh={refreshKey > 0}
                onRemove={row.token.isCustom ? () => { removeCustomToken(row.chainKey, row.token.address); setRefreshKey((k) => k + 1); } : undefined}
                onOpen={() => onOpenAsset(row.chainKey, row.token.symbol)}
                onValue={(v) => handleAssetValue(row.chainKey, row.token.address, v)}
              />
            )
          )}
        </div>
      </div>

      {!extensionInstalled && (
        <div className="rounded-2xl p-1 overflow-hidden" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
          <button onClick={() => setShowExtension(true)} className="w-full flex items-center gap-2.5 px-3.5 py-3 rounded-xl text-[13px] font-medium" style={{ color: P.textPrimary }}>
            <Puzzle size={15} color={P.textMuted} /> Get the browser extension
          </button>
        </div>
      )}

      {showExtension && <ExtensionModal onClose={() => setShowExtension(false)} P={P} />}
      {addAccountFor && (
        <AddAccountModal onClose={() => setAddAccountFor(null)} onAdd={(password) => onAddAccount(addAccountFor, password)} P={P} />
      )}
      {showImportKey && <ImportKeyModal onClose={() => setShowImportKey(false)} onImport={onImportKey} P={P} />}
      {showManage && (
        <ManageAssetsModal onClose={() => setShowManage(false)} onChanged={() => setRefreshKey((k) => k + 1)} P={P} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Top-level state machine
// ---------------------------------------------------------------------------

function genId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// initialSession/onSessionChange/onSessionCleared/onActivity together
// implement real session persistence across popup close/reopen AND across
// a separate dApp-approval popup window (see popup.js's own
// loadSessionCache/saveSessionCache/touchSessionActivity/clearSessionCache) —
// without this, MangoWalletInner's wallets/importedKeys state (this
// component's only source of truth for decrypted keys) starts empty on
// EVERY fresh mount, meaning literally every popup open, and every single
// dApp connect/sign request, asked for the password again. That's not a
// deliberate security posture — the vault's own PBKDF2/AES-GCM password
// gate plus this file's idle-timeout auto-lock (below) already provide
// the real protection; re-deriving keys from scratch on every mount added
// friction without adding safety. initialSession seeds wallets/
// importedKeys/activeKey directly from a still-fresh cached session (chrome.
// storage.session — cleared on browser close/extension disable, never
// written to disk) so a merely-reopened popup or a second dApp request
// doesn't re-prompt; onSessionChange/onSessionCleared/onActivity keep
// that cache in sync with this component's own state and idle-timer.
function MangoWalletInner({ P, theme, onToggleTheme, initialSession, onSessionChange, onSessionCleared, onActivity }) {
  const [screen, setScreen] = useState(() => (initialSession ? "dashboard" : loadVault() ? "locked" : "welcome"));
  const [autoLockMinutes, setAutoLockMinutes] = useState(loadAutoLockMinutes);
  const [pendingMnemonic, setPendingMnemonic] = useState(null); // in-memory only, during onboarding
  const [pendingImportPhrase, setPendingImportPhrase] = useState(null);
  const [pendingNewWalletMnemonic, setPendingNewWalletMnemonic] = useState(null); // in-memory only, during "add wallet"
  // Which asset a Balances row was tapped for ({chainKey, assetSymbol}) —
  // drives AssetDetailScreen. assetDetailTarget also doubles as where a
  // "send" navigated FROM asset detail should preload its chain/asset
  // (see the "send" screen case below); the quick-action Send button in
  // WalletDashboard clears it first so it still opens on the default chain.
  const [assetDetailTarget, setAssetDetailTarget] = useState(null);
  // Array of { id, label, accounts: [{ evm, solana }], accountLabels }
  // — one entry per independent seed-phrase WALLET (OKX's "Add wallet"),
  // each with its own unlimited HD-derived accounts (OKX's "Add
  // account", nested one level down). In-memory only while unlocked.
  // Deliberately does NOT include any mnemonic itself: each is only
  // needed transiently, to derive an account — at unlock, or when adding
  // a new account/wallet — rather than kept sitting in long-lived React
  // state (inspectable via React DevTools) for the entire session.
  const [wallets, setWallets] = useState(() => initialSession?.wallets ?? []);
  // Standalone imported keys — NOT derived from any mnemonic, each tied
  // to exactly one chain (see walletKeyImport.js's module doc for why),
  // and — matching OKX's own flat treatment — not nested under any
  // wallet. { id, chain, address, label, privateKey } — privateKey
  // in-memory only while unlocked, same as every other private key here.
  const [importedKeys, setImportedKeys] = useState(() => initialSession?.importedKeys ?? []);
  // Which account is active — an HD {walletId, index} pair, or a
  // specific imported key's id.
  const [activeKey, setActiveKey] = useState(() => initialSession?.activeKey ?? { type: "hd", walletId: null, index: 0 });

  async function finalizeWallet(mnemonic, password) {
    const account0 = deriveAccountAtIndex(mnemonic, 0);
    const mnemonicRecord = await encryptSecret(mnemonic, password);
    const id = genId("wallet");
    saveVault({
      wallets: [{ id, label: "Wallet 1", mnemonicRecord, accountCount: 1, accountLabels: {} }],
      importedKeys: [],
    });
    setWallets([{ id, label: "Wallet 1", accounts: [account0], accountLabels: {} }]);
    setImportedKeys([]);
    setActiveKey({ type: "hd", walletId: id, index: 0 });
    setPendingMnemonic(null);
    setPendingImportPhrase(null);
    setScreen("dashboard");
  }

  async function handleUnlock(password) {
    const vault = loadVault();
    try {
      const { wallets: decryptedWallets, importedKeys: decryptedImports, activeKey: firstActiveKey } =
        await deriveFullVaultSession(vault, password, deriveAccountAtIndex);
      setWallets(decryptedWallets);
      setImportedKeys(decryptedImports);
      setActiveKey(firstActiveKey);
      setScreen("dashboard");
      return true;
    } catch {
      return false;
    }
  }

  /** Derives the next HD account under one specific wallet. Needs the password again since no mnemonic is kept in memory between unlock and this — see the wallets state comment above. */
  async function handleAddAccount(walletId, password) {
    const vault = loadVault();
    const walletEntry = vault.wallets.find((w) => w.id === walletId);
    const mnemonic = await decryptSecret(walletEntry.mnemonicRecord, password); // throws on wrong password — caller (AddAccountModal) handles that
    const wallet = wallets.find((w) => w.id === walletId);
    const nextIndex = wallet.accounts.length;
    const newAccount = deriveAccountAtIndex(mnemonic, nextIndex);
    const nextVaultWallets = vault.wallets.map((w) => (w.id === walletId ? { ...w, accountCount: nextIndex + 1 } : w));
    saveVault({ wallets: nextVaultWallets, importedKeys: vault.importedKeys ?? [] });
    setWallets((prev) => prev.map((w) => (w.id === walletId ? { ...w, accounts: [...w.accounts, newAccount] } : w)));
    setActiveKey({ type: "hd", walletId, index: nextIndex });
  }

  /** Adds a whole new seed-phrase wallet — a different seed entirely, new or imported (caller decides which), encrypted under the vault's EXISTING password. Returns false on a wrong password rather than throwing, so VerifyPasswordStep can show an inline error the same way LockedScreen's onUnlock does. */
  async function handleAddWallet(mnemonic, password) {
    const vault = loadVault();
    try {
      await decryptSecret(vault.wallets[0].mnemonicRecord, password); // proves this is really the vault's password before anything gets encrypted with it
    } catch {
      return false;
    }
    const mnemonicRecord = await encryptSecret(mnemonic, password);
    const id = genId("wallet");
    const label = `Wallet ${vault.wallets.length + 1}`;
    const nextVaultWallets = [...vault.wallets, { id, label, mnemonicRecord, accountCount: 1, accountLabels: {} }];
    saveVault({ wallets: nextVaultWallets, importedKeys: vault.importedKeys ?? [] });
    const account0 = deriveAccountAtIndex(mnemonic, 0);
    setWallets((prev) => [...prev, { id, label, accounts: [account0], accountLabels: {} }]);
    setActiveKey({ type: "hd", walletId: id, index: 0 });
    setPendingNewWalletMnemonic(null);
    setScreen("dashboard");
    return true;
  }

  /** Renames an HD account or an imported key. Purely cosmetic — no password needed, unlike anything that touches key material. */
  function handleRenameAccount(key, newLabel) {
    const vault = loadVault();
    if (key.type === "hd") {
      const nextVaultWallets = vault.wallets.map((w) =>
        w.id === key.walletId ? { ...w, accountLabels: { ...(w.accountLabels ?? {}), [key.index]: newLabel } } : w
      );
      saveVault({ ...vault, wallets: nextVaultWallets });
      setWallets((prev) => prev.map((w) => (w.id === key.walletId ? { ...w, accountLabels: { ...w.accountLabels, [key.index]: newLabel } } : w)));
    } else {
      const nextImportedKeys = (vault.importedKeys ?? []).map((entry) => (entry.id === key.id ? { ...entry, label: newLabel } : entry));
      saveVault({ ...vault, importedKeys: nextImportedKeys });
      setImportedKeys((prev) => prev.map((k) => (k.id === key.id ? { ...k, label: newLabel } : k)));
    }
  }

  /** Renames a whole wallet (the seed-phrase group itself, not one account under it). */
  function handleRenameWallet(walletId, newLabel) {
    const vault = loadVault();
    const nextVaultWallets = vault.wallets.map((w) => (w.id === walletId ? { ...w, label: newLabel } : w));
    saveVault({ ...vault, wallets: nextVaultWallets });
    setWallets((prev) => prev.map((w) => (w.id === walletId ? { ...w, label: newLabel } : w)));
  }

  /** Imports a standalone private key. Requires the vault's existing password (not a new one) — throws on a wrong password or an unparseable key; caller (ImportKeyModal) handles both. */
  async function handleImportPrivateKey(rawInput, password) {
    const vault = loadVault();
    await decryptSecret(vault.wallets[0].mnemonicRecord, password); // confirms this is really the wallet's password before we encrypt anything with it
    const parsed = parseImportedPrivateKey(rawInput);
    const record = await encryptSecret(parsed.privateKey, password);
    const id = genId("imported");
    const label = `Imported ${parsed.chain === "evm" ? "EVM" : "Solana"}`;
    const nextImportedKeys = [...(vault.importedKeys ?? []), { id, chain: parsed.chain, address: parsed.address, label, record }];
    saveVault({ ...vault, importedKeys: nextImportedKeys });
    setImportedKeys((prev) => [...prev, { id, chain: parsed.chain, address: parsed.address, label, privateKey: parsed.privateKey }]);
    setActiveKey({ type: "imported", id });
  }

  function handleLock() {
    setWallets([]); // discard in-memory keys — nothing else to "lock", they're gone
    setImportedKeys([]);
    setActiveKey({ type: "hd", walletId: null, index: 0 });
    setScreen("locked");
    onSessionCleared?.();
  }

  function handleChangeAutoLock(minutes) {
    setAutoLockMinutes(minutes);
    saveAutoLockMinutes(minutes);
  }

  // Real idle-timeout auto-lock — gated on whether a key is actually
  // sitting decrypted in memory (wallets/importedKeys non-empty), not on
  // which screen is showing. That's the real invariant that matters, and
  // it stays correct automatically as screens are added/renamed later —
  // an allowlist of screen name strings here would silently stop
  // protecting a new screen someone adds in the unlocked flow (e.g. the
  // add-wallet-* steps, which run with the existing wallet already
  // decrypted). Deliberately omits handleLock from the dependency array:
  // it's a plain function declaration recreated every render, and
  // including it would reset the idle timer on every unrelated re-render
  // (a balance refresh, a typed character) rather than only on real user
  // activity.
  useEffect(() => {
    if (wallets.length === 0 && importedKeys.length === 0) return; // nothing decrypted in memory to protect
    if (autoLockMinutes === 0) return; // "Never"
    let timer = setTimeout(handleLock, autoLockMinutes * 60 * 1000);
    function resetTimer() {
      clearTimeout(timer);
      timer = setTimeout(handleLock, autoLockMinutes * 60 * 1000);
      // Keeps the SHARED session cache's own activity timestamp fresh
      // too — without this, someone actively using the dashboard for
      // longer than autoLockMinutes (never idle, so this local timer
      // never fires) would still get logged out if they closed the
      // popup and reopened it, because the cache's last-known activity
      // time would be stale from whenever the session was first cached.
      // popup.js throttles the actual chrome.storage.session write
      // internally, so this is safe to call on every reset.
      onActivity?.();
    }
    const events = ["mousemove", "keydown", "mousedown", "touchstart", "scroll"];
    events.forEach((evt) => window.addEventListener(evt, resetTimer));
    return () => {
      clearTimeout(timer);
      events.forEach((evt) => window.removeEventListener(evt, resetTimer));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallets.length, importedKeys.length, autoLockMinutes]);

  // Keeps popup.js's shared session cache in sync with every real change
  // to the decrypted session (unlock, add account, add wallet, import
  // key, rename, ...) without needing to sprinkle a save call into each
  // of those handlers individually.
  useEffect(() => {
    if (wallets.length === 0 && importedKeys.length === 0) return;
    onSessionChange?.({ wallets, importedKeys, activeKey });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallets, importedKeys, activeKey]);

  function handleReset() {
    setWallets([]);
    setImportedKeys([]);
    setActiveKey({ type: "hd", walletId: null, index: 0 });
    setPendingMnemonic(null);
    setPendingImportPhrase(null);
    setPendingNewWalletMnemonic(null);
    setScreen("welcome");
    onSessionCleared?.();
  }

  // The active account's { evm, solana } — an HD account always has both;
  // an imported key has exactly one and the other is null. Every consumer
  // of `session` below must treat a null evm/solana as "this chain isn't
  // available for the current account," not crash on it.
  const activeWallet = activeKey.type === "hd" ? (wallets.find((w) => w.id === activeKey.walletId) ?? null) : null;
  const activeHdAccount = activeWallet ? (activeWallet.accounts[activeKey.index] ?? null) : null;
  const activeImportedKey = activeKey.type === "imported" ? (importedKeys.find((k) => k.id === activeKey.id) ?? null) : null;
  const session = activeHdAccount
    ? { evm: activeHdAccount.evm, solana: activeHdAccount.solana }
    : activeImportedKey
      ? {
          evm: activeImportedKey.chain === "evm" ? { address: activeImportedKey.address, privateKey: activeImportedKey.privateKey } : null,
          solana: activeImportedKey.chain === "solana" ? { address: activeImportedKey.address, privateKey: activeImportedKey.privateKey } : null,
        }
      : null;

  if (screen === "welcome") {
    return (
      <WelcomeScreen
        P={P}
        onCreate={() => { setPendingMnemonic(generateMnemonic()); setScreen("create-reveal"); }}
        onImport={() => setScreen("import-phrase")}
      />
    );
  }
  if (screen === "create-reveal") {
    return <CreateRevealStep mnemonic={pendingMnemonic} onBack={() => setScreen("welcome")} onNext={() => setScreen("create-confirm")} P={P} />;
  }
  if (screen === "create-confirm") {
    return <CreateConfirmStep mnemonic={pendingMnemonic} onBack={() => setScreen("create-reveal")} onConfirmed={() => setScreen("create-password")} P={P} />;
  }
  if (screen === "create-password") {
    return (
      <SetPasswordStep
        title="Set a password"
        helpText="This password only encrypts your wallet on this device — it does not replace your recovery phrase, and Mango never sees it."
        onBack={() => setScreen("create-confirm")}
        onSet={(password) => finalizeWallet(pendingMnemonic, password)}
        P={P}
      />
    );
  }
  if (screen === "import-phrase") {
    return (
      <ImportPhraseStep
        onBack={() => setScreen("welcome")}
        onImported={(phrase) => { setPendingImportPhrase(phrase); setScreen("import-password"); }}
        P={P}
      />
    );
  }
  if (screen === "import-password") {
    return (
      <SetPasswordStep
        title="Set a password"
        helpText="This password only encrypts your wallet on this device — it does not replace your recovery phrase, and Mango never sees it."
        onBack={() => setScreen("import-phrase")}
        onSet={(password) => finalizeWallet(pendingImportPhrase, password)}
        P={P}
      />
    );
  }
  if (screen === "locked") {
    return <LockedScreen onUnlock={handleUnlock} P={P} />;
  }
  if (screen === "settings") {
    return (
      <SettingsScreen
        session={session}
        activeKey={activeKey}
        onBack={() => setScreen("dashboard")}
        onLock={handleLock}
        onReset={handleReset}
        theme={theme}
        onToggleTheme={onToggleTheme}
        autoLockMinutes={autoLockMinutes}
        onChangeAutoLock={handleChangeAutoLock}
        P={P}
      />
    );
  }
  if (screen === "asset-detail") {
    return (
      <AssetDetailScreen
        session={session}
        chainKey={assetDetailTarget.chainKey}
        assetSymbol={assetDetailTarget.assetSymbol}
        onBack={() => setScreen("dashboard")}
        onSendAsset={() => setScreen("send")}
        P={P}
      />
    );
  }
  if (screen === "send") {
    return (
      <SendScreen
        session={session}
        onBack={() => setScreen(assetDetailTarget ? "asset-detail" : "dashboard")}
        initialChainKey={assetDetailTarget?.chainKey}
        initialAssetSymbol={assetDetailTarget?.assetSymbol}
        P={P}
      />
    );
  }
  // "Add wallet" — a whole separate seed phrase, new or imported, distinct
  // from "Add account" (which just derives another account under an
  // existing wallet's seed). Reuses the same reveal/confirm onboarding
  // steps as the very first wallet; only the final step differs — instead
  // of setting a brand-new password, it verifies the vault's existing one.
  if (screen === "add-wallet-reveal") {
    return (
      <CreateRevealStep
        mnemonic={pendingNewWalletMnemonic}
        onBack={() => setScreen("dashboard")}
        onNext={() => setScreen("add-wallet-confirm")}
        P={P}
      />
    );
  }
  if (screen === "add-wallet-confirm") {
    return (
      <CreateConfirmStep
        mnemonic={pendingNewWalletMnemonic}
        onBack={() => setScreen("add-wallet-reveal")}
        onConfirmed={() => setScreen("add-wallet-verify-password")}
        P={P}
      />
    );
  }
  if (screen === "add-wallet-import-phrase") {
    return (
      <ImportPhraseStep
        onBack={() => setScreen("dashboard")}
        onImported={(phrase) => { setPendingNewWalletMnemonic(phrase); setScreen("add-wallet-verify-password"); }}
        P={P}
      />
    );
  }
  if (screen === "add-wallet-verify-password") {
    return (
      <VerifyPasswordStep
        title="Add wallet"
        helpText="One password unlocks every wallet in this browser — enter it to finish adding this one."
        buttonLabel="Add wallet"
        onBack={() => setScreen("dashboard")}
        onVerify={(password) => handleAddWallet(pendingNewWalletMnemonic, password)}
        P={P}
      />
    );
  }
  return (
    <WalletDashboard
      session={session}
      wallets={wallets}
      importedKeys={importedKeys}
      activeKey={activeKey}
      onSwitchAccount={setActiveKey}
      onAddAccount={handleAddAccount}
      onAddWalletNew={() => { setPendingNewWalletMnemonic(generateMnemonic()); setScreen("add-wallet-reveal"); }}
      onAddWalletImport={() => setScreen("add-wallet-import-phrase")}
      onImportKey={handleImportPrivateKey}
      onRenameAccount={handleRenameAccount}
      onRenameWallet={handleRenameWallet}
      onLock={handleLock}
      onOpenSettings={() => setScreen("settings")}
      onSend={() => { setAssetDetailTarget(null); setScreen("send"); }}
      onOpenAsset={(chainKey, assetSymbol) => { setAssetDetailTarget({ chainKey, assetSymbol }); setScreen("asset-detail"); }}
      P={P}
    />
  );
}

// ---------------------------------------------------------------------------
// Public gate
// ---------------------------------------------------------------------------

// Same pattern Launchpad.jsx uses for its Solana tab: the real, working
// implementation above stays fully built and testable, but the public site
// shows "Coming soon" until this flips to true — a deliberate choice while
// this hadn't gone through a security review yet. Flipped to true for
// live testing; nothing else about the implementation needs to change.
export const WALLET_LIVE = true;

// Internal-only bypass for testing the real flow before launch — mirrors
// main.jsx's existing `?test=solana` convention. Not documented anywhere
// public; anyone who doesn't already know this exists sees "Coming soon",
// same as every other visitor.
function hasPreviewOverride() {
  try {
    return new URLSearchParams(window.location.search).get("wallet") === "preview";
  } catch {
    return false;
  }
}

function WalletComingSoon({ P }) {
  return (
    <div className="rounded-2xl p-8 flex flex-col items-center text-center gap-2" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <Wallet size={22} color={P.textMuted} />
      <div className="text-[16px] font-semibold" style={{ color: P.textPrimary }}>Coming soon</div>
      <div className="text-[12px]" style={{ color: P.textMuted }}>
        A self-custodial wallet, built directly into Mango — your keys never leave your browser.
      </div>
    </div>
  );
}

// True only inside the extension's own popup (a chrome-extension:// page)
// — never true for the site, no matter what protocol/origin trickery a
// page might attempt, since only an actual installed extension's own
// pages ever run at that protocol. This is what decides whether
// MangoWalletTab renders the real wallet (extension) or a pointer to it
// (site) — see the module doc below on why the site no longer runs its
// own separate onboarding/dashboard.
function isExtensionPage() {
  try {
    return window.location.protocol === "chrome-extension:";
  } catch {
    return false;
  }
}

// Real dApp connectivity (window.ethereum/window.solana injection) only
// exists in the browser extension — a plain site tab has no way to
// inject a provider into other pages. Since the extension now has full
// feature parity with what this file used to render directly on the
// site (same MangoWalletInner component, same multi-wallet/account UI,
// balances, send — see extension/src/popup.js and extension/build.mjs's
// walletRpc.js redirect), a separate, disconnected in-site wallet with
// no dApp connectivity has no real advantage over the extension's own —
// it would just be a second wallet a visitor might mistake for the same
// one. The site's Wallet tab is a pointer to the extension now, not a
// second implementation of it.
function OpenExtensionPrompt({ P }) {
  return (
    <div className="rounded-2xl p-6 flex flex-col items-center text-center gap-3" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: `${P.ctaBg}1A` }}>
        <Check size={19} color={P.ctaBg} />
      </div>
      <div>
        <div className="font-display text-[16px] font-semibold mb-1" style={{ color: P.textPrimary }}>Extension detected</div>
        <div className="text-[12.5px] leading-relaxed" style={{ color: P.textMuted }}>
          Mango Wallet lives in the browser extension — click the Mango icon in your browser's toolbar to create or open your wallet.
        </div>
      </div>
    </div>
  );
}

function InstallExtensionGate({ P }) {
  const [showExtension, setShowExtension] = useState(false);
  return (
    <div className="rounded-2xl p-6 flex flex-col items-center text-center gap-3" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="w-11 h-11 rounded-full flex items-center justify-center" style={{ background: `${P.ctaBg}1A` }}>
        <MangoLogo size={20} color={P.textPrimary} />
      </div>
      <div>
        <div className="font-display text-[16px] font-semibold mb-1" style={{ color: P.textPrimary }}>Mango Wallet</div>
        <div className="text-[12.5px] leading-relaxed" style={{ color: P.textMuted }}>
          Mango Wallet lives entirely in the browser extension now — the only way it can connect to other dApps, the same way MetaMask or Phantom do. Install it to create or import your wallet.
        </div>
      </div>
      <div className="w-full mt-2">
        <PrimaryButton onClick={() => setShowExtension(true)} P={P}>
          <span className="flex items-center justify-center gap-1.5"><Puzzle size={14} /> Get the browser extension</span>
        </PrimaryButton>
      </div>
      {showExtension && <ExtensionModal onClose={() => setShowExtension(false)} P={P} />}
    </div>
  );
}

function SiteWalletGate({ P }) {
  const extensionInstalled = useExtensionInstalled();
  return extensionInstalled ? <OpenExtensionPrompt P={P} /> : <InstallExtensionGate P={P} />;
}

// theme/onToggleTheme/initialSession/onSessionChange/onSessionCleared/
// onActivity are all optional and extension-only — only popup.js's
// ExtensionApp actually owns a theme preference and a chrome.storage.
// session-backed unlocked-session cache to thread through (see
// MangoWalletInner's own comment on why this exists). The site never
// reaches MangoWalletInner (isExtensionPage() is only ever true on the
// extension's own pages), so it never needs to pass any of these.
export function MangoWalletTab({ P, theme, onToggleTheme, initialSession, onSessionChange, onSessionCleared, onActivity }) {
  if (!WALLET_LIVE && !hasPreviewOverride()) {
    return <WalletComingSoon P={P} />;
  }
  if (isExtensionPage()) {
    return (
      <MangoWalletInner
        P={P} theme={theme} onToggleTheme={onToggleTheme}
        initialSession={initialSession} onSessionChange={onSessionChange} onSessionCleared={onSessionCleared} onActivity={onActivity}
      />
    );
  }
  return <SiteWalletGate P={P} />;
}
