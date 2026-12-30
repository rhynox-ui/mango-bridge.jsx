// src/chainBadges.jsx
//
// Chain icon rendering — ChainBadge (icon + optional tinted-circle
// background) and its ChainIcon helper — extracted from App.jsx so it
// can be imported by anything that can't pull in the rest of that file
// (wagmi, Reown AppKit, Relay SDK, and their real runtime side effects).
// The extension's popup is the reason this exists: it needs the exact
// same chain badges the main site renders, without any of that.
//
// Deliberately self-contained: just @web3icons/react's real, verified
// icon exports (see App.jsx's own import comment for how those were
// confirmed) plus a per-chain accent color for the tinted-circle
// background — not the full CHAINS_MAINNET/CHAINS_TESTNET data App.jsx
// still owns for its own Bridge-specific UI (fee estimates, explorer
// URLs, etc.), which this file has no need for and doesn't touch.

import {
  NetworkEthereum, NetworkBase, NetworkBinanceSmartChain,
  NetworkArbitrumOne, NetworkAvalanche, NetworkAbstract, NetworkHyperEvm, NetworkInk, NetworkPlasma, NetworkUnichain, NetworkXLayer, NetworkArc,
  NetworkStable, NetworkRobinhood, NetworkNearProtocol,
  // Wallet-only chains (walletChains.js's own 25-chain list, now also
  // offered as Bridge routes — see App.jsx) — the exact same icon exports
  // already verified working in MangoWallet.jsx's own WALLET_ONLY_ICON map
  // (that file's own comment documents the live server-render check these
  // names were confirmed against, including the non-obvious ones: zkSync
  // Era is NetworkZksync, World Chain is NetworkWorld, Sei is
  // NetworkSeiNetwork). opBNB has no matching icon anywhere in
  // @web3icons/react (checked directly, same as that file found) — handled
  // as its own tinted-circle special case below, not listed here.
  NetworkPolygon, NetworkOptimism, NetworkZksync, NetworkLinea, NetworkScroll, NetworkGnosis,
  NetworkMonad, NetworkSonic, NetworkMantle, NetworkBlast, NetworkBerachain, NetworkWorld, NetworkSeiNetwork,
  NetworkCelo, NetworkFantom, NetworkMoonbeam, NetworkCronos, NetworkMetisAndromeda, NetworkMode,
  NetworkZora, NetworkMantaPacific, NetworkTaiko, NetworkPolygonZkevm, NetworkFraxtal,
  // Real-usage EVM expansion batch — same verified-export-name standard
  // as the block above, cross-checked directly against this installed
  // package (Object.keys(...)), not guessed.
  NetworkArbitrumNova, NetworkAurora, NetworkBeam, NetworkBitkubChain, NetworkBob, NetworkBoba,
  NetworkBotanix, NetworkBouncebit, NetworkChiliz, NetworkCitrea, NetworkConflux, NetworkCronosZkevm,
  NetworkEtherlink, NetworkFlare, NetworkFuse, NetworkGravity, NetworkGunz, NetworkHarmony,
  NetworkHashkey, NetworkHemi, NetworkImmutable, NetworkIotex, NetworkKaia, NetworkKatana,
  NetworkKava, NetworkKroma, NetworkLens, NetworkLightlink, NetworkLisk, NetworkLukso,
  NetworkMint, NetworkRonin, NetworkRootstock, NetworkSoneium, NetworkSuperSeed, NetworkSwell,
  NetworkTelos, NetworkTreasure, NetworkVana, NetworkWemix, NetworkXdcNetwork, NetworkZetaChain,
  NetworkZilliqa, NetworkZircuit,
} from "@web3icons/react";
import { useState } from "react";

// Same accent colors CHAINS_MAINNET in App.jsx defines per chain — kept
// as a separate, minimal copy here rather than importing that object,
// since pulling in App.jsx at all is exactly what this file exists to
// avoid (see module doc above). Wallet-only chain colors are each
// chain's own real, public brand color (same standard as every color
// above) — cosmetic only, this file's colors aren't fund-critical data.
const CHAIN_COLOR = {
  core: "#FF9211",
  ethereum: "#8C9BAE", base: "#3D6BFF", bnb: "#F0B90B", robinhood: "#00C805", stable: "#26A17B", solana: "#9945FF",
  arbitrum: "#28A0F0", avalanche: "#E84142", abstract: "#00E599", hyperevm: "#97FCE4",
  ink: "#7132F5", plasma: "#0FDD8D", unichain: "#FF007A", xlayer: "#00D2B5",
  // Arc's own icon blue (@web3icons NetworkArc, metadata: Circle's Arc,
  // native USDC) — not the Arc browser.
  arc: "#182680",
  // NEAR is a Bridge destination only (NearIntentsSection.jsx), not a
  // CHAINS entry; its badge still needs a color here.
  near: "#00EC97",
  polygon: "#8247E5", optimism: "#FF0420", zksync: "#8C8DFC", linea: "#61DFFF", scroll: "#FFEEDA",
  gnosis: "#04795B", monad: "#836EF9", sonic: "#FE9A4D", mantle: "#000000", blast: "#FCFC03",
  berachain: "#814625", worldchain: "#191919", sei: "#9E1F19", celo: "#FCFF52", fantom: "#1969FF",
  moonbeam: "#53CBC9", cronos: "#002D74", metis: "#00DACC", mode: "#DFFE00", zora: "#000000",
  manta: "#8358FF", opbnb: "#F0B90B", taiko: "#E81899", polygonzkevm: "#8247E5", fraxtal: "#000000",
  arbitrumNova: "#EF8220", aurora: "#95E141", beam: "#8054EE", bitkub: "#02D767", bob: "#F25D00",
  boba: "#AEDB01", botanix: "#FCCD0C", bounceBit: "#F4BB44", chiliz: "#F60250", citrea: "#FF7F0E",
  confluxESpace: "#00D2B4", cronoszkEVM: "#051221", etherlink: "#38FF9C", flare: "#E62058", fuse: "#B4F9B9",
  gravity: "#FFAC43", gunz: "#C2FCCD", harmonyOne: "#00AEE9", hashkey: "#1B2126", hemi: "#FF6C15",
  immutableZkEvm: "#17B5CB", iotex: "#00D4D5", kaia: "#BFF009", katana: "#F6FF0D", kava: "#FF564F",
  kroma: "#7AE03A", lens: "#ABFE2C", lightlinkPhoenix: "#6978FF", lisk: "#0025FF", lukso: "#FE005B",
  mint: "#30BF54", ronin: "#1273EA", rootstock: "#FF9103", soneium: "#000000",
  superseed: "#B0FF3B", swellchain: "#3068EF", telos: "#42A0B9", treasure: "#DC2626", vana: "#00A2FF",
  wemix: "#27EA84", xdc: "#B8B5B1", zetachain: "#005741", zilliqa: "#60AAAC", zircuit: "#169E00",
};

const SELF_CONTAINED_BADGE_CHAINS = [
  "core",
  "ethereum", "base", "bnb", "solana", "stable", "robinhood",
  "arbitrum", "avalanche", "abstract", "hyperevm", "ink", "plasma", "unichain", "xlayer", "arc", "near",
  "polygon", "optimism", "zksync", "linea", "scroll", "gnosis",
  "monad", "sonic", "mantle", "blast", "berachain", "worldchain", "sei",
  "celo", "fantom", "moonbeam", "cronos", "metis", "mode", "zora", "manta", "taiko", "polygonzkevm", "fraxtal",
  "arbitrumNova", "aurora", "beam", "bitkub", "bob", "boba", "botanix", "bounceBit", "chiliz", "citrea",
  "confluxESpace", "cronoszkEVM", "etherlink", "flare", "fuse", "gravity", "gunz", "harmonyOne", "hashkey", "hemi",
  "immutableZkEvm", "iotex", "kaia", "katana", "kava", "kroma", "lens", "lightlinkPhoenix", "lisk", "lukso",
  "mint", "ronin", "rootstock", "soneium", "superseed", "swellchain", "telos", "treasure", "vana",
  "wemix", "xdc", "zetachain", "zilliqa", "zircuit",
];

// opBNB icon gap — see the import comment above. A plain tinted circle in
// BNB's real brand yellow, same fix MangoWallet.jsx's own WalletChainBadge
// already applies for the wallet dashboard, rather than a generic "?"
// fallback that would incorrectly imply an unrecognized chain.
const WALLET_ONLY_ICON = {
  polygon: NetworkPolygon, optimism: NetworkOptimism, zksync: NetworkZksync,
  linea: NetworkLinea, scroll: NetworkScroll, gnosis: NetworkGnosis,
  monad: NetworkMonad, sonic: NetworkSonic, mantle: NetworkMantle,
  blast: NetworkBlast, berachain: NetworkBerachain, worldchain: NetworkWorld, sei: NetworkSeiNetwork,
  celo: NetworkCelo, fantom: NetworkFantom, moonbeam: NetworkMoonbeam, cronos: NetworkCronos,
  metis: NetworkMetisAndromeda, mode: NetworkMode, zora: NetworkZora, manta: NetworkMantaPacific,
  taiko: NetworkTaiko, polygonzkevm: NetworkPolygonZkevm, fraxtal: NetworkFraxtal,
  arbitrumNova: NetworkArbitrumNova, aurora: NetworkAurora, beam: NetworkBeam, bitkub: NetworkBitkubChain,
  bob: NetworkBob, boba: NetworkBoba, botanix: NetworkBotanix, bounceBit: NetworkBouncebit,
  chiliz: NetworkChiliz, citrea: NetworkCitrea, confluxESpace: NetworkConflux, cronoszkEVM: NetworkCronosZkevm,
  etherlink: NetworkEtherlink, flare: NetworkFlare, fuse: NetworkFuse, gravity: NetworkGravity,
  gunz: NetworkGunz, harmonyOne: NetworkHarmony, hashkey: NetworkHashkey, hemi: NetworkHemi,
  immutableZkEvm: NetworkImmutable, iotex: NetworkIotex, kaia: NetworkKaia, katana: NetworkKatana,
  kava: NetworkKava, kroma: NetworkKroma, lens: NetworkLens, lightlinkPhoenix: NetworkLightlink,
  lisk: NetworkLisk, lukso: NetworkLukso, mint: NetworkMint, ronin: NetworkRonin,
  rootstock: NetworkRootstock, soneium: NetworkSoneium, superseed: NetworkSuperSeed, swellchain: NetworkSwell,
  telos: NetworkTelos, treasure: NetworkTreasure, vana: NetworkVana, wemix: NetworkWemix,
  xdc: NetworkXdcNetwork, zetachain: NetworkZetaChain, zilliqa: NetworkZilliqa, zircuit: NetworkZircuit,
};

function SolanaLogoIcon({ size, fallback }) {
  const [failed, setFailed] = useState(false);
  if (failed) return fallback;
  return (
    // icons.sol.new — an open-source (MIT licensed) icon library built
    // specifically for the Solana ecosystem, explicitly designed for
    // third-party embedding like this (see App.jsx's own longer comment
    // on why this was chosen over hotlinking solana.com's own assets).
    <img
      src="https://icons.sol.new/svg/platforms/solana.svg"
      alt="Solana"
      width={size}
      height={size}
      style={{ width: size, height: size, objectFit: "contain" }}
      onError={() => setFailed(true)}
    />
  );
}

function ChainIcon({ id, size }) {
  const s = size * 0.8;
  // Not in @web3icons; Core's own logo, already round enough to fill the badge.
  if (id === "core") return <img src="/core.png" alt="" width={size} height={size} style={{ width: size, height: size }} />;
  if (id === "ethereum") return <NetworkEthereum variant="branded" size={s} />;
  if (id === "base") return <NetworkBase variant="branded" size={s} />;
  if (id === "bnb") return <NetworkBinanceSmartChain variant="branded" size={s} />;
  if (id === "stable") return <NetworkStable variant="branded" size={s} />;
  if (id === "robinhood") return <NetworkRobinhood variant="branded" size={s} />;
  if (id === "arbitrum") return <NetworkArbitrumOne variant="branded" size={s} />;
  if (id === "avalanche") return <NetworkAvalanche variant="branded" size={s} />;
  if (id === "abstract") return <NetworkAbstract variant="branded" size={s} />;
  if (id === "hyperevm") return <NetworkHyperEvm variant="branded" size={s} />;
  if (id === "ink") return <NetworkInk variant="branded" size={s} />;
  if (id === "plasma") return <NetworkPlasma variant="branded" size={s} />;
  if (id === "unichain") return <NetworkUnichain variant="branded" size={s} />;
  if (id === "xlayer") return <NetworkXLayer variant="branded" size={s} />;
  if (id === "arc") return <NetworkArc variant="branded" size={s} />;
  if (id === "near") return <NetworkNearProtocol variant="branded" size={s} />;
  const WalletOnlyIcon = WALLET_ONLY_ICON[id];
  if (WalletOnlyIcon) return <WalletOnlyIcon variant="branded" size={s} />;
  const sHand = size * 0.56;
  if (id === "solana") {
    const solanaFallback = (
      <svg width={sHand} height={sHand} viewBox="0 0 24 24" fill="none">
        <path d="M4 6.5L7 4h13l-3 2.5H4z" fill="currentColor" opacity="0.9" />
        <path d="M4 17.5L7 20h13l-3-2.5H4z" fill="currentColor" opacity="0.9" />
        <path d="M4 12L7 9.5h13L17 12H4z" fill="currentColor" />
      </svg>
    );
    return <SolanaLogoIcon size={s} fallback={solanaFallback} />;
  }
  return (
    <svg width={sHand} height={sHand} viewBox="0 0 24 24" fill="none">
      <path d="M12 3l7 6-7 12-7-12 7-6z" fill="currentColor" opacity="0.85" />
      <path d="M12 3l7 6h-14l7-6z" fill="currentColor" />
    </svg>
  );
}

export function ChainBadge({ id, size = 18 }) {
  if (id === "opbnb") {
    return (
      <span className="flex items-center justify-center rounded-full shrink-0" style={{ width: size, height: size, background: "#F0B90B22", border: "1px solid #F0B90B55" }}>
        <span style={{ fontSize: size * 0.42, fontWeight: 700, color: "#F0B90B" }}>BNB</span>
      </span>
    );
  }
  const color = CHAIN_COLOR[id];
  if (!color) {
    // Defensive fallback: id could be a chain neither the site nor the
    // extension knows about (e.g. a stale persisted reference). Never
    // crash rendering over this.
    return (
      <span className="flex items-center justify-center rounded-full shrink-0" style={{ width: size, height: size, background: "#8C9BAE22", color: "#8C9BAE", border: "1px solid #8C9BAE55" }}>
        <span style={{ fontSize: size * 0.5, fontWeight: 700 }}>?</span>
      </span>
    );
  }
  // Every chain below renders via @web3icons/react's "branded" variant
  // (or, for Solana, its own official logomark) — all complete, self-
  // contained badge icons with their own color/shape already baked in.
  // Wrapping any of them in another background circle creates a visible
  // double-circle effect (see App.jsx's own longer comment on this).
  if (SELF_CONTAINED_BADGE_CHAINS.includes(id)) {
    return (
      <span className="flex items-center justify-center rounded-full shrink-0 overflow-hidden" style={{ width: size, height: size }}>
        <ChainIcon id={id} size={size} />
      </span>
    );
  }
  return (
    <span className="flex items-center justify-center rounded-full shrink-0" style={{ width: size, height: size, background: `${color}22`, color, border: `1px solid ${color}55` }}>
      <ChainIcon id={id} size={size} />
    </span>
  );
}
