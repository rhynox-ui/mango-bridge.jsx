// src/CoreChart.jsx
//
// Price chart for Core tokens. DexScreener (every other chain's chart) does
// not list Core at all, so this draws the candles itself.

import React, { useEffect, useRef, useState } from "react";
import { fetchCoreCandles } from "./coreData.js";
import { GAIN } from "./theme.js";

const INTERVALS = ["5m", "15m", "1h", "4h"];
const LOSS = "#D92D20";
const REFRESH_MS = 30_000;
const priceText = (p) => (p >= 1 ? p.toFixed(4) : p > 0 ? p.toPrecision(4).replace(/e-(\d+)$/, (_, n) => `e-${n}`) : "0");
function plainPrice(p) {
  if (!(p > 0) || p >= 0.001) return priceText(p);
  return p.toFixed(Math.min(18, 3 - Math.floor(Math.log10(p))));
}

export default function CoreChart({ P, address, bonding }) {
  const host = useRef(null);
  const api = useRef(null);
  const [interval, setIntervalKey] = useState("15m");
  const [note, setNote] = useState("Loading chart…");

  useEffect(() => {
    let gone = false;
    let timer = null;
    let first = true;
    setNote("Loading chart…");
    async function draw() {
      try {
        const [lib, rows] = await Promise.all([import("lightweight-charts"), fetchCoreCandles(address, interval, bonding)]);
        if (gone) return;
        if (!rows.length) {
          api.current?.candles.setData([]);
          api.current?.volume.setData([]);
          setNote("No trades to chart yet.");
          return;
        }
        if (!api.current) {
          const chart = lib.createChart(host.current, {
            autoSize: true,
            grid: { vertLines: { visible: false } },
            rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.22 } },
            timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 3 },
            localization: { priceFormatter: plainPrice },
          });
          const candles = chart.addSeries(lib.CandlestickSeries, { upColor: GAIN, downColor: LOSS, borderVisible: false, wickUpColor: GAIN, wickDownColor: LOSS });
          const volume = chart.addSeries(lib.HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
          chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
          api.current = { chart, candles, volume, lib };
        }
        const { chart, candles, volume, lib: l } = api.current;
        chart.applyOptions({
          layout: { background: { type: l.ColorType.Solid, color: "transparent" }, textColor: P.textSecondary, fontFamily: "Inter, sans-serif", fontSize: 11 },
          grid: { horzLines: { color: P.divider } },
        });
        candles.setData(rows.map((c) => ({ time: c.t, open: c.o, high: c.h, low: c.l, close: c.c })));
        volume.setData(rows.map((c) => ({ time: c.t, value: c.v, color: c.c >= c.o ? `${GAIN}55` : `${LOSS}55` })));
        if (first) {
          // A new token has few candles: keep them a normal width, at the right.
          if (rows.length < 60) chart.timeScale().setVisibleLogicalRange({ from: rows.length - 60, to: rows.length + 3 });
          else chart.timeScale().setVisibleLogicalRange({ from: rows.length - 90, to: rows.length + 3 });
          first = false;
        }
        setNote(null);
      } catch {
        if (!gone && first) setNote("The chart did not load. It tries again every 30 seconds.");
      }
    }
    draw();
    timer = setInterval(() => document.visibilityState === "visible" && draw(), REFRESH_MS);
    return () => { gone = true; clearInterval(timer); };
  }, [address, interval, bonding, P]);
  useEffect(() => () => { api.current?.chart.remove(); api.current = null; }, []);

  return (
    <div className="rounded-2xl overflow-hidden" style={{ background: P.panel, border: `1px solid ${P.panelBorder}` }}>
      <div className="flex gap-1 px-2.5 pt-2.5">
        {INTERVALS.map((i) => (
          <button key={i} onClick={() => setIntervalKey(i)} className="px-2.5 py-1 rounded-full text-[11px] font-semibold" style={{ background: i === interval ? P.ctaBg : "transparent", color: i === interval ? P.ctaText : P.textSecondary }}>{i}</button>
        ))}
      </div>
      <div className="relative h-[210px] lg:h-[380px]">
        <div ref={host} className="absolute inset-0" />
        {note && <div className="absolute inset-0 flex items-center justify-center text-[12px] text-center px-6" style={{ color: P.textMuted }}>{note}</div>}
      </div>
    </div>
  );
}
