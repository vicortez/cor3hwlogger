import { useEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import type { ConfigChangeEvent, SensorSeries, TimeTag } from "../types";
import {
  DEFAULT_TAG_COLOR,
  formatLocalDateTime,
  formatSensorValue,
  formatTagBadgeTime,
  hexToRgba,
} from "../utils/format";

const CURSOR_SYNC = uPlot.sync("cor3hwlogger-shared-time");

export interface PaneSeriesItem {
  series: SensorSeries;
  color: string;
}

interface UPlotPaneProps {
  title: string;
  unit: string;
  kind: string;
  items: PaneSeriesItem[];
  fromMs: number;
  toMs: number;
  bucketMs: number;
  height?: number;
  configChanges: ConfigChangeEvent[];
  showConfigMarkers: boolean;
  tags: TimeTag[];
  showTags: boolean;
  onSelectRange: (fromMs: number, toMs: number) => void;
  onRequestAddTag?: (tsMs: number) => void;
  onRequestEditTag?: (tag: TimeTag) => void;
}

interface AlignedPaneData {
  xSec: number[];
  avgArrays: (number | null)[][];
  minArrays: (number | null)[][];
  maxArrays: (number | null)[][];
  globalMin: number | null;
  globalMax: number | null;
}

interface PlotOverlayBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function buildAlignedData(items: PaneSeriesItem[], bucketMs: number): AlignedPaneData {
  if (items.length === 0) {
    return {
      xSec: [],
      avgArrays: [],
      minArrays: [],
      maxArrays: [],
      globalMin: null,
      globalMax: null,
    };
  }

  const tsSet = new Set<number>();
  for (const { series } of items) {
    for (const pt of series.points) {
      tsSet.add(pt.ts);
    }
  }

  const sortedTs = Array.from(tsSet).sort((a, b) => a - b);
  if (sortedTs.length === 0) {
    return {
      xSec: [],
      avgArrays: items.map(() => []),
      minArrays: items.map(() => []),
      maxArrays: items.map(() => []),
      globalMin: null,
      globalMax: null,
    };
  }

  // Insert null gap breaks when PC was off or asleep
  const gapThresholdMs = Math.max(bucketMs * 3.5, 45_000);
  const timelineMs: number[] = [];
  const isGapSlot: boolean[] = [];

  for (let i = 0; i < sortedTs.length; i++) {
    const t = sortedTs[i];
    if (i > 0 && t - sortedTs[i - 1] > gapThresholdMs) {
      timelineMs.push(sortedTs[i - 1] + Math.min(bucketMs, Math.floor((t - sortedTs[i - 1]) / 2)));
      isGapSlot.push(true);
    }
    timelineMs.push(t);
    isGapSlot.push(false);
  }

  const maps = items.map(({ series }) => {
    const m = new Map<number, { min: number; avg: number; max: number }>();
    for (const p of series.points) {
      m.set(p.ts, p);
    }
    return m;
  });

  const xSec = timelineMs.map((ms) => ms / 1000);
  const avgArrays: (number | null)[][] = items.map(() => new Array(timelineMs.length).fill(null));
  const minArrays: (number | null)[][] = items.map(() => new Array(timelineMs.length).fill(null));
  const maxArrays: (number | null)[][] = items.map(() => new Array(timelineMs.length).fill(null));

  let globalMin = Number.POSITIVE_INFINITY;
  let globalMax = Number.NEGATIVE_INFINITY;

  for (let col = 0; col < timelineMs.length; col++) {
    if (isGapSlot[col]) continue;
    const ts = timelineMs[col];
    for (let sIdx = 0; sIdx < items.length; sIdx++) {
      const pt = maps[sIdx].get(ts);
      if (pt) {
        avgArrays[sIdx][col] = pt.avg;
        minArrays[sIdx][col] = pt.min;
        maxArrays[sIdx][col] = pt.max;
        if (pt.min < globalMin) globalMin = pt.min;
        if (pt.max > globalMax) globalMax = pt.max;
      }
    }
  }

  return {
    xSec,
    avgArrays,
    minArrays,
    maxArrays,
    globalMin: Number.isFinite(globalMin) ? globalMin : null,
    globalMax: Number.isFinite(globalMax) ? globalMax : null,
  };
}

function computeYScaleBounds(
  dataMin: number | null | undefined,
  dataMax: number | null | undefined,
  aligned: AlignedPaneData
): [number, number] {
  const lo =
    aligned.globalMin !== null
      ? Math.min(dataMin ?? aligned.globalMin, aligned.globalMin)
      : (dataMin ?? 0);
  const hi =
    aligned.globalMax !== null
      ? Math.max(dataMax ?? aligned.globalMax, aligned.globalMax)
      : (dataMax ?? 100);

  if (lo === hi) {
    const pad = Math.max(1, Math.abs(lo) * 0.1);
    return [lo >= 0 ? Math.max(0, lo - pad) : lo - pad, hi + pad];
  }
  const span = hi - lo;
  const bottom = lo >= 0 && lo - span * 0.08 < 0 ? 0 : lo - span * 0.08;
  return [bottom, hi + span * 0.08];
}

export function UPlotPane({
  title,
  unit,
  kind,
  items,
  fromMs,
  toMs,
  bucketMs,
  height = 240,
  configChanges,
  showConfigMarkers,
  tags,
  showTags,
  onSelectRange,
  onRequestAddTag,
  onRequestEditTag,
}: UPlotPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const justCreatedRef = useRef(false);

  const aligned = useMemo(() => buildAlignedData(items, bucketMs), [items, bucketMs]);

  const visibleTags = useMemo(
    () => (showTags ? tags.filter((t) => t.ts >= fromMs && t.ts <= toMs) : []),
    [tags, showTags, fromMs, toMs]
  );

  // Mutable refs read inside uPlot callbacks so data/time/tag updates never destroy/recreate the canvas DOM
  const onSelectRangeRef = useRef(onSelectRange);
  onSelectRangeRef.current = onSelectRange;

  const onRequestAddTagRef = useRef(onRequestAddTag);
  onRequestAddTagRef.current = onRequestAddTag;

  const alignedRef = useRef(aligned);
  alignedRef.current = aligned;

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const rangeRef = useRef({ fromMs, toMs });
  rangeRef.current = { fromMs, toMs };

  const heightRef = useRef(height);
  heightRef.current = height;

  const configChangesRef = useRef(configChanges);
  configChangesRef.current = configChanges;

  const showConfigMarkersRef = useRef(showConfigMarkers);
  showConfigMarkersRef.current = showConfigMarkers;

  const visibleTagsRef = useRef(visibleTags);
  visibleTagsRef.current = visibleTags;

  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [cursorProximityTagId, setCursorProximityTagId] = useState<string | null>(null);
  const [badgeHoverTagId, setBadgeHoverTagId] = useState<string | null>(null);
  const [overlayBox, setOverlayBox] = useState<PlotOverlayBox>({
    left: 68,
    top: 10,
    width: 600,
    height: height - 36,
  });

  // Structural key: only recreate the uPlot instance when the series list/colors in this pane change
  const seriesStructureKey = useMemo(
    () => items.map(({ series, color }) => `${series.identifier}:${color}`).join("|"),
    [items]
  );

  // Effect 1: Create / destroy uPlot instance ONLY when series structure, unit, or kind changes
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const curAligned = alignedRef.current;
    const curItems = itemsRef.current;
    const curHeight = heightRef.current;
    const width = Math.max(320, el.clientWidth);

    const data: uPlot.AlignedData = [curAligned.xSec, ...curAligned.avgArrays];

    const seriesConfig: uPlot.Series[] = [
      { label: "Time" },
      ...curItems.map(({ series, color }) => ({
        label: `${series.name} (${series.hardware})`,
        stroke: color,
        width: 1.75,
        spanGaps: false,
        points: { show: false },
      })),
    ];

    const syncOverlayMetrics = (u: uPlot) => {
      const dpr = window.devicePixelRatio || 1;
      const nextBox: PlotOverlayBox = {
        left: u.bbox.left / dpr,
        top: u.bbox.top / dpr,
        width: u.bbox.width / dpr,
        height: u.bbox.height / dpr,
      };
      setOverlayBox((prev) =>
        Math.abs(prev.left - nextBox.left) < 0.5 &&
        Math.abs(prev.top - nextBox.top) < 0.5 &&
        Math.abs(prev.width - nextBox.width) < 0.5 &&
        Math.abs(prev.height - nextBox.height) < 0.5
          ? prev
          : nextBox
      );
    };

    const opts: uPlot.Options = {
      width,
      height: curHeight,
      padding: [18, 14, 4, 4],
      legend: { show: false },
      scales: {
        x: {
          time: true,
          auto: false,
          range: () => [rangeRef.current.fromMs / 1000, rangeRef.current.toMs / 1000],
        },
        y: {
          auto: true,
          range: (_u, dataMin, dataMax) =>
            computeYScaleBounds(dataMin, dataMax, alignedRef.current),
        },
      },
      cursor: {
        sync: {
          key: CURSOR_SYNC.key,
          setSeries: false,
        },
        drag: {
          x: true,
          y: false,
          setScale: false,
          dist: 12,
        },
      },
      axes: [
        {
          stroke: "#8b9bb4",
          grid: { stroke: "rgba(148, 163, 184, 0.09)", width: 1 },
          ticks: { stroke: "rgba(148, 163, 184, 0.16)", width: 1 },
          font: "11px ui-monospace, SFMono-Regular, Consolas, monospace",
        },
        {
          stroke: "#8b9bb4",
          size: 64,
          grid: { stroke: "rgba(148, 163, 184, 0.09)", width: 1 },
          ticks: { stroke: "rgba(148, 163, 184, 0.16)", width: 1 },
          font: "11px ui-monospace, SFMono-Regular, Consolas, monospace",
          values: (_u, vals) =>
            vals.map((v) => {
              if (v === null || v === undefined) return "";
              if (unit === "B/s" || kind === "Throughput") {
                if (Math.abs(v) >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)}M`;
                if (Math.abs(v) >= 1024) return `${(v / 1024).toFixed(0)}K`;
                return `${Math.round(v)}`;
              }
              return Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "");
            }),
        },
      ],
      series: seriesConfig,
      hooks: {
        ready: [
          (u) => {
            syncOverlayMetrics(u);
          },
        ],
        setSize: [
          (u) => {
            syncOverlayMetrics(u);
          },
        ],
        drawSeries: [
          // Draw min..max translucent spike band behind the first series pass
          (u, sIdx) => {
            if (sIdx !== 1) return;
            const liveAligned = alignedRef.current;
            const liveItems = itemsRef.current;
            const liveConfigChanges = configChangesRef.current;
            const liveShowMarkers = showConfigMarkersRef.current;

            const ctx = u.ctx;
            ctx.save();
            ctx.beginPath();
            ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
            ctx.clip();

            for (let i = 0; i < liveItems.length; i++) {
              const mins = liveAligned.minArrays[i];
              const maxs = liveAligned.maxArrays[i];
              if (!mins || !maxs) continue;

              ctx.fillStyle = hexToRgba(liveItems[i].color, 0.18);

              let segStart = -1;
              const flushSegment = (start: number, end: number) => {
                if (end < start) return;
                ctx.beginPath();
                for (let k = start; k <= end; k++) {
                  const x = u.valToPos(liveAligned.xSec[k], "x", true);
                  const yTop = u.valToPos(maxs[k]!, "y", true);
                  if (k === start) {
                    ctx.moveTo(x, yTop);
                  } else {
                    ctx.lineTo(x, yTop);
                  }
                }
                for (let k = end; k >= start; k--) {
                  const x = u.valToPos(liveAligned.xSec[k], "x", true);
                  const yBot = u.valToPos(mins[k]!, "y", true);
                  ctx.lineTo(x, yBot);
                }
                ctx.closePath();
                ctx.fill();
              };

              for (let k = 0; k < liveAligned.xSec.length; k++) {
                const hasBand = mins[k] !== null && maxs[k] !== null;
                if (hasBand && segStart === -1) {
                  segStart = k;
                } else if (!hasBand && segStart !== -1) {
                  flushSegment(segStart, k - 1);
                  segStart = -1;
                }
              }
              if (segStart !== -1) {
                flushSegment(segStart, liveAligned.xSec.length - 1);
              }
            }

            // Draw config_change vertical markers if enabled
            if (liveShowMarkers && liveConfigChanges.length > 0) {
              ctx.strokeStyle = "rgba(250, 204, 21, 0.4)";
              ctx.lineWidth = 1;
              ctx.setLineDash([4, 4]);
              for (const cc of liveConfigChanges) {
                const x = u.valToPos(cc.ts / 1000, "x", true);
                if (x >= u.bbox.left && x <= u.bbox.left + u.bbox.width) {
                  ctx.beginPath();
                  ctx.moveTo(x, u.bbox.top);
                  ctx.lineTo(x, u.bbox.top + u.bbox.height);
                  ctx.stroke();
                }
              }
              ctx.setLineDash([]);
            }

            ctx.restore();
          },
        ],
        draw: [
          // Draw crisp user time-tag vertical lines over series
          (u) => {
            const liveTags = visibleTagsRef.current;
            if (liveTags.length === 0) return;

            const dpr = window.devicePixelRatio || 1;
            const ctx = u.ctx;
            ctx.save();
            ctx.beginPath();
            ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
            ctx.clip();

            for (const tag of liveTags) {
              const x = u.valToPos(tag.ts / 1000, "x", true);
              if (x < u.bbox.left || x > u.bbox.left + u.bbox.width) continue;

              const color = tag.color || DEFAULT_TAG_COLOR;
              ctx.strokeStyle = hexToRgba(color, 0.82);
              ctx.lineWidth = Math.max(1.25, 1.5 * dpr);
              ctx.setLineDash([5 * dpr, 3 * dpr]);
              ctx.beginPath();
              ctx.moveTo(x, u.bbox.top);
              ctx.lineTo(x, u.bbox.top + u.bbox.height);
              ctx.stroke();

              // Small top anchor diamond
              ctx.setLineDash([]);
              ctx.fillStyle = color;
              const r = 3.5 * dpr;
              ctx.beginPath();
              ctx.moveTo(x, u.bbox.top);
              ctx.lineTo(x + r, u.bbox.top + r);
              ctx.lineTo(x, u.bbox.top + r * 2);
              ctx.lineTo(x - r, u.bbox.top + r);
              ctx.closePath();
              ctx.fill();
            }

            ctx.restore();
          },
        ],
        setCursor: [
          (u) => {
            setHoverIdx(u.cursor.idx ?? null);

            const curLeft = u.cursor.left;
            const liveTags = visibleTagsRef.current;
            if (
              curLeft === undefined ||
              curLeft < 0 ||
              liveTags.length === 0 ||
              u.over.clientWidth <= 0
            ) {
              setCursorProximityTagId((prev) => (prev === null ? prev : null));
              return;
            }

            const { fromMs: fMs, toMs: tMs } = rangeRef.current;
            const span = Math.max(1, tMs - fMs);
            const plotW = u.over.clientWidth;

            let closestId: string | null = null;
            let closestDist = 11; // 11px hover snap threshold around vertical tag line
            for (const tag of liveTags) {
              const tagX = ((tag.ts - fMs) / span) * plotW;
              const dist = Math.abs(curLeft - tagX);
              if (dist <= closestDist) {
                closestDist = dist;
                closestId = tag.id;
              }
            }
            setCursorProximityTagId((prev) => (prev === closestId ? prev : closestId));
          },
        ],
        setSelect: [
          (u) => {
            if (u.select.width > 10) {
              const leftSec = u.posToVal(u.select.left, "x");
              const rightSec = u.posToVal(u.select.left + u.select.width, "x");
              u.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
              const newFrom = Math.round(Math.min(leftSec, rightSec) * 1000);
              const newTo = Math.round(Math.max(leftSec, rightSec) * 1000);
              if (newTo - newFrom >= 5_000) {
                onSelectRangeRef.current(newFrom, newTo);
              }
            }
          },
        ],
      },
    };

    el.innerHTML = "";
    const plot = new uPlot(opts, data, el);
    plotRef.current = plot;
    justCreatedRef.current = true;
    syncOverlayMetrics(plot);

    // Double-click or right-click on the chart area opens Add Tag pre-filled at that exact timestamp
    const handleCreateTagAtMouse = (ev: MouseEvent) => {
      if (!onRequestAddTagRef.current) return;
      ev.preventDefault();
      const rect = plot.over.getBoundingClientRect();
      const offsetX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const tsSec = plot.posToVal(offsetX, "x");
      if (Number.isFinite(tsSec)) {
        onRequestAddTagRef.current(Math.round(tsSec * 1000));
      }
    };

    plot.over.addEventListener("dblclick", handleCreateTagAtMouse);
    plot.over.addEventListener("contextmenu", handleCreateTagAtMouse);

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const nextW = Math.floor(entry.contentRect.width);
        if (nextW > 120 && plotRef.current) {
          const curPlot = plotRef.current;
          if (curPlot.width !== nextW || curPlot.height !== heightRef.current) {
            curPlot.setSize({ width: nextW, height: heightRef.current });
          }
        }
      }
    });
    ro.observe(el);

    return () => {
      plot.over.removeEventListener("dblclick", handleCreateTagAtMouse);
      plot.over.removeEventListener("contextmenu", handleCreateTagAtMouse);
      ro.disconnect();
      plot.destroy();
      plotRef.current = null;
    };
  }, [seriesStructureKey, unit, kind]);

  // Effect 2: Elegantly update data, time window, y-scale, markers, tags, and height IN-PLACE
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    if (justCreatedRef.current) {
      justCreatedRef.current = false;
      return;
    }

    if (plot.height !== height) {
      plot.setSize({ width: plot.width, height });
    }

    const prevLeft = plot.cursor.left;
    const prevTop = plot.cursor.top;
    const hasActiveHover =
      prevLeft !== undefined &&
      prevLeft >= 0 &&
      prevTop !== undefined &&
      prevTop >= 0;

    const [yMin, yMax] = computeYScaleBounds(
      aligned.globalMin,
      aligned.globalMax,
      aligned
    );

    plot.batch(() => {
      plot.setData([aligned.xSec, ...aligned.avgArrays], false);
      plot.setScale("x", { min: fromMs / 1000, max: toMs / 1000 });
      plot.setScale("y", { min: yMin, max: yMax });
      if (hasActiveHover) {
        plot.setCursor({ left: prevLeft!, top: prevTop! }, false);
        const nextIdx = plot.posToIdx(prevLeft!);
        setHoverIdx(aligned.xSec.length > 0 ? nextIdx : null);
      }
    });
  }, [aligned, fromMs, toMs, height, configChanges, showConfigMarkers, visibleTags]);

  // Wheel zoom (Ctrl/Meta) & Shift+wheel horizontal pan
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (!plot) return;
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) return;

    e.preventDefault();
    const span = Math.max(10_000, toMs - fromMs);
    if (e.shiftKey) {
      const shift = Math.round(span * 0.25 * (e.deltaY > 0 ? 1 : -1));
      onSelectRange(fromMs + shift, toMs + shift);
      return;
    }

    const rect = plot.over.getBoundingClientRect();
    const rel = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const factor = e.deltaY > 0 ? 1.35 : 0.72;
    const nextSpan = Math.max(15_000, Math.round(span * factor));
    const anchor = fromMs + span * rel;
    const nextFrom = Math.round(anchor - nextSpan * rel);
    const nextTo = nextFrom + nextSpan;
    onSelectRange(nextFrom, nextTo);
  };

  const hoveredTsMs =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < aligned.xSec.length
      ? Math.round(aligned.xSec[hoverIdx] * 1000)
      : null;

  const spanMs = Math.max(1, toMs - fromMs);
  const activeTagId = badgeHoverTagId ?? cursorProximityTagId;
  const activeTag = useMemo(
    () => (activeTagId ? visibleTags.find((t) => t.id === activeTagId) ?? null : null),
    [activeTagId, visibleTags]
  );

  const computeTagLeftPx = (tagTs: number) => {
    const ratio = (tagTs - fromMs) / spanMs;
    return overlayBox.left + ratio * overlayBox.width;
  };

  return (
    <div className="chart-pane-card" onWheel={handleWheel}>
      <div className="chart-pane-header">
        <div className="chart-pane-title">
          <span className="pane-title-text">{title}</span>
          {unit && <span className="pane-unit-badge">{unit}</span>}
        </div>
        <div className="chart-pane-legend">
          {hoveredTsMs !== null && (
            <span className="hover-timestamp">{formatLocalDateTime(hoveredTsMs)}</span>
          )}
          {items.map(({ series, color }, idx) => {
            const avg =
              hoverIdx !== null && hoverIdx >= 0 ? aligned.avgArrays[idx]?.[hoverIdx] ?? null : null;
            const min =
              hoverIdx !== null && hoverIdx >= 0 ? aligned.minArrays[idx]?.[hoverIdx] ?? null : null;
            const max =
              hoverIdx !== null && hoverIdx >= 0 ? aligned.maxArrays[idx]?.[hoverIdx] ?? null : null;
            const showBand =
              min !== null && max !== null && Math.abs(max - min) > 0.05;

            return (
              <div key={series.identifier} className="legend-chip" title={series.identifier}>
                <span className="legend-dot" style={{ backgroundColor: color }} />
                <span className="legend-name">{series.name}</span>
                {hoverIdx !== null && (
                  <span className="legend-val">
                    {formatSensorValue(avg, series.unit, series.kind)}
                    {showBand && (
                      <span className="legend-minmax">
                        [{formatSensorValue(min, "", series.kind)}–{formatSensorValue(max, series.unit, series.kind)}]
                      </span>
                    )}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="uplot-stage">
        <div
          ref={containerRef}
          className="uplot-host"
          style={{ height: `${height}px`, minHeight: `${height}px` }}
        />

        {/* Top Tag Pin Pills along the time axis */}
        {visibleTags.length > 0 && overlayBox.width > 40 && (
          <div className="tag-pins-layer">
            {visibleTags.map((tag) => {
              const xPx = computeTagLeftPx(tag.ts);
              const color = tag.color || DEFAULT_TAG_COLOR;
              const isHighlighted = activeTag?.id === tag.id;
              return (
                <button
                  key={tag.id}
                  type="button"
                  className={`tag-pin-badge ${isHighlighted ? "is-highlighted" : ""}`}
                  style={{
                    left: `${xPx}px`,
                    top: "1px",
                    borderColor: hexToRgba(color, isHighlighted ? 0.9 : 0.5),
                    backgroundColor: isHighlighted
                      ? hexToRgba(color, 0.24)
                      : "rgba(15, 22, 34, 0.92)",
                  }}
                  onMouseEnter={() => setBadgeHoverTagId(tag.id)}
                  onMouseLeave={() =>
                    setBadgeHoverTagId((cur) => (cur === tag.id ? null : cur))
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onRequestEditTag?.(tag);
                  }}
                >
                  <span className="tag-pin-dot" style={{ backgroundColor: color }} />
                  <span className="tag-pin-label">{tag.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Floating Tag Hover Tooltip (triggered on mousing over either the tag line or top pill) */}
        {activeTag && overlayBox.width > 40 && (() => {
          const xPx = computeTagLeftPx(activeTag.ts);
          const placeLeft = xPx > overlayBox.left + overlayBox.width * 0.65;
          const color = activeTag.color || DEFAULT_TAG_COLOR;
          return (
            <div
              className={`tag-hover-tooltip ${placeLeft ? "align-left" : "align-right"}`}
              style={{
                left: `${xPx}px`,
                top: `${Math.max(24, overlayBox.top + 8)}px`,
                borderColor: hexToRgba(color, 0.55),
              }}
            >
              <div className="tag-tooltip-header">
                <span className="tag-pin-dot" style={{ backgroundColor: color }} />
                <span className="tag-tooltip-title">{activeTag.label}</span>
                <span className="tag-tooltip-time mono">
                  {formatTagBadgeTime(activeTag.ts, spanMs)}
                </span>
              </div>
              <div className="tag-tooltip-fulltime mono">
                {formatLocalDateTime(activeTag.ts)}
              </div>
              {activeTag.note ? (
                <div className="tag-tooltip-note">{activeTag.note}</div>
              ) : (
                <div className="tag-tooltip-empty">No additional note • Click tag badge to edit</div>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
}
