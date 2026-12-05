/**********************
 * DIGITIZER TOOLS
 * Handles: mouse interactions, snap (dark OR chosen colour), auto-trace,
 *          point actions, line management, import/export
 *
 * Depends on: digitizer-core.js (must be loaded first)
 *
 * CHANGES IN THIS VERSION
 *  - Everything works in image-pixel space (no window-size dependency).
 *  - Snap can target dark pixels (default) or a user-chosen colour,
 *    with tolerance and an on-image eyedropper (see core: snap-* controls).
 *  - Snap / auto-trace search radius is defined in SCREEN pixels, so it stays
 *    sensible at any zoom level.
 *  - Grid filter + snap-to-pixel only act in Highlight mode (controls live in the Highlight panel).
 *  - GRID SUPPRESS (new): the old picture-blurring Grid Filter is replaced by a
 *    spline-guided snap. Needs Snap to Pixel; see "GRID SUPPRESS" section below.
 *  - DASHED / DOTTED LINE (new): tickable option in the Highlight panel that traces
 *    broken lines through their gaps (same section).
 *  - Mode buttons are real toggles: click an active mode again to switch it off.
 *  - Pan also works with the middle mouse button at any time.
 *  - Mouse-up is tracked on the window, so releasing outside the canvas
 *    can no longer leave a drag or a highlight "stuck".
 **********************/

/**********************
 * SNAP (MAGNET)
 **********************/
const SNAP_RADIUS_SCREEN = 18;   // px on screen
const BAND_SCREEN        = 18;   // auto-trace perpendicular search band, px on screen

/** Convert a screen-pixel distance into image pixels at the current zoom. */
function screenToImgPx(px, min = 3, max = 40) {
  return Math.min(max, Math.max(min, Math.round(px / zoom)));
}

/**
 * Main entry point used by add / adjust / highlight / auto-trace.
 * Respects the magnet toggle unless forceSnap is true.
 * Target = darkest pixels, or pixels close to the chosen colour.
 */
function snapToDark(cx, cy, forceSnap = false) {
  // The magnet is a Highlight-mode feature: add / adjust / delete never snap.
  if (!rawImageData || (!forceSnap && !(snapToLine && mode === 'highlight'))) return { x: cx, y: cy };
  return snapColorMode === 'custom'
    ? snapToColor(cx, cy, hexToRgb(snapColor), snapTolerance)
    : snapToDarkest(cx, cy);
}

function snapToDarkest(cx, cy) {
  const pixData = getPixelData();
  const iw = pixData.width, ih = pixData.height, d = pixData.data;
  const ix = Math.floor(cx), iy = Math.floor(cy);
  const r  = screenToImgPx(SNAP_RADIUS_SCREEN);

  let minLuma = 255;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const px = ix + dx, py = iy + dy;
      if (px < 0 || py < 0 || px >= iw || py >= ih) continue;
      const i = (py * iw + px) * 4;
      const luma = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (luma < minLuma) minLuma = luma;
    }
  }
  if (minLuma > 230) return { x: cx, y: cy };

  let sx = 0, sy = 0, n = 0;
  const threshold = minLuma + 30;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const px = ix + dx, py = iy + dy;
      if (px < 0 || py < 0 || px >= iw || py >= ih) continue;
      const i = (py * iw + px) * 4;
      const luma = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      if (luma <= threshold) { sx += px; sy += py; n++; }
    }
  }
  if (n === 0) return { x: cx, y: cy };
  return { x: sx / n + 0.5, y: sy / n + 0.5 };
}

/**
 * Snap to the centroid of pixels whose colour is close to `target`.
 * If nothing within `tol` (RGB distance) exists in the radius, the point stays put.
 */
function snapToColor(cx, cy, target, tol) {
  const pixData = getPixelData();
  const iw = pixData.width, ih = pixData.height, d = pixData.data;
  const ix = Math.floor(cx), iy = Math.floor(cy);
  const r  = screenToImgPx(SNAP_RADIUS_SCREEN);

  const dist2 = i => {
    const dr = d[i] - target.r, dg = d[i + 1] - target.g, db = d[i + 2] - target.b;
    return dr * dr + dg * dg + db * db;
  };

  let best = Infinity;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const px = ix + dx, py = iy + dy;
      if (px < 0 || py < 0 || px >= iw || py >= ih) continue;
      const i = (py * iw + px) * 4;
      if (d[i + 3] < 10) continue;
      const v = dist2(i);
      if (v < best) best = v;
    }
  }
  if (!isFinite(best) || Math.sqrt(best) > tol) return { x: cx, y: cy };

  // Average everything that is about as good as the best match (and within tol)
  const limit = Math.min(tol, Math.sqrt(best) + 25);
  const limit2 = limit * limit;
  let sx = 0, sy = 0, n = 0;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const px = ix + dx, py = iy + dy;
      if (px < 0 || py < 0 || px >= iw || py >= ih) continue;
      const i = (py * iw + px) * 4;
      if (d[i + 3] < 10) continue;
      if (dist2(i) <= limit2) { sx += px; sy += py; n++; }
    }
  }
  if (n === 0) return { x: cx, y: cy };
  return { x: sx / n + 0.5, y: sy / n + 0.5 };
}

/**********************
 * AUTO-TRACE ENGINE
 **********************/
function detectLineColor(pathPoints) {
  if (!rawImageData || pathPoints.length < 2) return null;
  const pixData = getPixelData();
  const iw = pixData.width, ih = pixData.height;
  const step = Math.max(1, Math.floor(pathPoints.length / 300));
  const buckets = {};

  for (let i = 0; i < pathPoints.length; i += step) {
    const px = Math.floor(Math.max(0, Math.min(pathPoints[i].x, iw - 1)));
    const py = Math.floor(Math.max(0, Math.min(pathPoints[i].y, ih - 1)));
    const idx = (py * iw + px) * 4;
    const r = pixData.data[idx], g = pixData.data[idx + 1], b = pixData.data[idx + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if (luma > 220) continue;
    const key = `${r >> 5},${g >> 5},${b >> 5}`;
    if (!buckets[key]) buckets[key] = { rSum: 0, gSum: 0, bSum: 0, count: 0, lumaSum: 0 };
    buckets[key].rSum += r; buckets[key].gSum += g; buckets[key].bSum += b;
    buckets[key].lumaSum += luma; buckets[key].count++;
  }

  const candidates = Object.values(buckets).sort((a, b) => b.count - a.count);
  if (!candidates.length) return null;
  const best = candidates[0];
  return {
    r: Math.round(best.rSum / best.count),
    g: Math.round(best.gSum / best.count),
    b: Math.round(best.bSum / best.count),
    luma: best.lumaSum / best.count
  };
}

function refinePerp(cx, cy, tx, ty, targetColor, band) {
  if (!rawImageData || !targetColor) return { x: cx, y: cy };
  const pixData = getPixelData();
  const iw = pixData.width, ih = pixData.height;

  const len = Math.hypot(tx, ty) || 1;
  const pxDir = -ty / len, pyDir = tx / len;
  const tol = 55;
  let sumX = 0, sumY = 0, count = 0;

  for (let s = -band; s <= band; s++) {
    const sx = Math.floor(cx + pxDir * s);
    const sy = Math.floor(cy + pyDir * s);
    if (sx < 0 || sy < 0 || sx >= iw || sy >= ih) continue;
    const idx = (sy * iw + sx) * 4;
    const dr = pixData.data[idx]     - targetColor.r;
    const dg = pixData.data[idx + 1] - targetColor.g;
    const db = pixData.data[idx + 2] - targetColor.b;
    if (Math.sqrt(dr * dr + dg * dg + db * db) < tol) { sumX += sx; sumY += sy; count++; }
  }
  if (count === 0) return { x: cx, y: cy };
  return { x: sumX / count + 0.5, y: sumY / count + 0.5 };
}

/**
 * Single refinement pass: colour-detect along the path, refine perpendicular,
 * then one snap pass using the current snap target (only if the magnet is on).
 */
function autoTrace(pathPoints, n) {
  showSpinner(true);
  const lineColor = detectLineColor(pathPoints);
  const spaced    = interpolatePoints(pathPoints, n);
  const band      = screenToImgPx(BAND_SCREEN);

  const refined = spaced.map((p, i) => {
    const prev = spaced[Math.max(0, i - 1)];
    const next = spaced[Math.min(spaced.length - 1, i + 1)];
    let pt = lineColor
      ? refinePerp(p.x, p.y, next.x - prev.x, next.y - prev.y, lineColor, band)
      : { x: p.x, y: p.y };
    return snapToDark(pt.x, pt.y, false);   // magnet toggle decides (Highlight mode only)
  });

  showSpinner(false);
  return { refined, lineColor };
}

/**********************
 * POINT INTERPOLATION
 **********************/
function interpolatePoints(points, n) {
  if (n < 2) n = 2;
  if (points.length < 2) return points.slice(0, n);
  const result = [];
  const totalLength = points.reduce((sum, p, i) => {
    if (i === 0) return 0;
    return sum + Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y);
  }, 0);
  if (totalLength === 0) return [points[0]];

  const segLen = totalLength / (n - 1);
  let accLen = 0;
  result.push(points[0]);

  for (let i = 1; i < points.length && result.length < n; i++) {
    const dx  = points[i].x - points[i - 1].x;
    const dy  = points[i].y - points[i - 1].y;
    const seg = Math.hypot(dx, dy);
    if (seg === 0) continue;
    accLen += seg;
    while (result.length < n && accLen >= segLen * result.length) {
      const t = (segLen * result.length - (accLen - seg)) / seg;
      result.push({ x: points[i - 1].x + t * dx, y: points[i - 1].y + t * dy });
    }
  }
  return result.slice(0, n);
}

/**********************
 * GRID SUPPRESS  (spline-guided snap)
 *
 * Replaces the old "Grid Filter" (which blurred / lightened the picture).
 * The picture is no longer touched. Instead, when Snap to Pixel is ON and
 * Grid Suppress is ticked, finishing a highlight does this:
 *   1. The hand-drawn path is turned into a smoothed Catmull-Rom spline.
 *   2. The spline is sampled into n points.
 *   3. At every point, pixels matching the snap target (dark pixels or the
 *      chosen colour) are searched across the curve (perpendicular band).
 *      Each cluster of matching pixels is a candidate.
 *   4. A small dynamic-programming pass picks one candidate per point,
 *      preferring candidates CLOSE TO THE SPLINE and CONSISTENT with their
 *      neighbours. A grid line that merely crosses the curve is further
 *      from the spline / breaks continuity, so it loses. Points with no
 *      acceptable candidate stay on the smoothed spline.
 *
 * DASHED / DOTTED option (separate checkbox, also uses this engine):
 *   - the path is traced at high internal density so short dashes and dots
 *     are not skipped between the n output points;
 *   - gaps between dashes are allowed (no continuity penalty through a gap);
 *   - short isolated matches that disagree with the neighbouring dashes
 *     (e.g. a grid line crossing a gap) are discarded;
 *   - gaps are bridged by interpolating the line's offset from the spline
 *     between the neighbouring dashes, and the result is resampled to n points.
 **********************/
let gridSuppressOn = false;
try { gridSuppressOn = localStorage.getItem('gdGridSuppress') === '1'; } catch (_) {}
// Dashed / dotted line option (highlight panel): bridges the gaps of broken lines.
let dashedLineOn = false;
try { dashedLineOn = localStorage.getItem('gdDashedLine') === '1'; } catch (_) {}

function _pathLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return L;
}

/** Evenly resample a polyline by arc length into exactly `n` points (both ends kept). */
function _resampleByArc(pts, n) {
  if (pts.length < 2 || n < 2) return pts.slice();
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const total = cum[cum.length - 1];
  if (total === 0) return [pts[0], pts[pts.length - 1]];
  const out = [];
  let j = 1;
  for (let k = 0; k < n; k++) {
    const target = total * k / (n - 1);
    while (j < pts.length - 1 && cum[j] < target) j++;
    const seg = cum[j] - cum[j - 1] || 1;
    const t = Math.min(1, Math.max(0, (target - cum[j - 1]) / seg));
    out.push({ x: pts[j - 1].x + t * (pts[j].x - pts[j - 1].x), y: pts[j - 1].y + t * (pts[j].y - pts[j - 1].y) });
  }
  return out;
}

/** Hand-drawn path -> smoothed dense spline polyline. */
function buildSmoothedSpline(path) {
  const pts = [path[0]];
  for (let i = 1; i < path.length; i++) {
    const q = pts[pts.length - 1];
    if (Math.hypot(path[i].x - q.x, path[i].y - q.y) > 0.25) pts.push(path[i]);
  }
  if (pts.length < 3) return pts;

  // Knot spacing ~14 screen px: removes hand jitter but keeps real curvature.
  const spacing = screenToImgPx(14, 4, 80);
  const K = Math.max(4, Math.min(300, Math.round(_pathLength(pts) / spacing) + 1));
  let k = _resampleByArc(pts, K);

  // Light smoothing of the knots (ends stay fixed)
  for (let pass = 0; pass < 3; pass++) {
    const nk = k.map(p => ({ x: p.x, y: p.y }));
    for (let i = 1; i < k.length - 1; i++) {
      nk[i].x = (k[i - 1].x + 2 * k[i].x + k[i + 1].x) / 4;
      nk[i].y = (k[i - 1].y + 2 * k[i].y + k[i + 1].y) / 4;
    }
    k = nk;
  }

  // Catmull-Rom through the knots
  const dense = [], STEPS = 8;
  for (let i = 0; i < k.length - 1; i++) {
    const p0 = k[Math.max(0, i - 1)], p1 = k[i], p2 = k[i + 1], p3 = k[Math.min(k.length - 1, i + 2)];
    for (let s = 0; s < STEPS; s++) {
      const t = s / STEPS, t2 = t * t, t3 = t2 * t;
      dense.push({
        x: 0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
        y: 0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3)
      });
    }
  }
  dense.push(k[k.length - 1]);
  return dense;
}

/**
 * Run the full spline + grid-suppress trace.
 * Returns { points, locked, total } (locked = points that found a real pixel match).
 */
function splineGridSuppressTrace(path, n, dashed = false) {
  showSpinner(true);
  try {
    const pd = getPixelData();
    const iw = pd.width, ih = pd.height, d = pd.data;
    const band = screenToImgPx(BAND_SCREEN, 4, 60);
    const spline = buildSmoothedSpline(path);
    // Dashed mode traces densely (~2 px) so no dash / dot falls between sample points.
    const nWork  = dashed ? Math.min(1500, Math.max(n, Math.round(_pathLength(spline) / 2))) : n;
    const spaced = _resampleByArc(spline, nWork);

    // Normals from neighbouring points
    const nrm = spaced.map((p, i) => {
      const a = spaced[Math.max(0, i - 1)], b = spaced[Math.min(spaced.length - 1, i + 1)];
      const tx = b.x - a.x, ty = b.y - a.y, len = Math.hypot(tx, ty) || 1;
      return { nx: -ty / len, ny: tx / len };
    });

    const pixelAt = (x, y) => {
      const px = Math.floor(x), py = Math.floor(y);
      if (px < 0 || py < 0 || px >= iw || py >= ih) return -1;
      return (py * iw + px) * 4;
    };

    // ---- match function: returns weight 0..1 (0 = not the target) ----
    let weightAt;
    if (snapColorMode === 'custom') {
      const t = hexToRgb(snapColor), tol = Math.max(1, snapTolerance);
      weightAt = i => {
        if (i < 0 || d[i + 3] < 10) return 0;
        const dr = d[i] - t.r, dg = d[i + 1] - t.g, db = d[i + 2] - t.b;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        return dist > tol ? 0 : 0.4 + 0.6 * (1 - dist / tol);
      };
    } else {
      // Dark target: reference = darkest 3 % of the pixels seen around the spline
      const lumas = [];
      spaced.forEach((p, k) => {
        for (let s = -band; s <= band; s += 1) {
          const i = pixelAt(p.x + nrm[k].nx * s, p.y + nrm[k].ny * s);
          if (i >= 0 && d[i + 3] >= 10) lumas.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        }
      });
      lumas.sort((a, b) => a - b);
      const base = lumas.length ? lumas[Math.floor(lumas.length * 0.03)] : 255;
      const thr  = Math.min(base + 35, 235);
      weightAt = i => {
        if (i < 0 || d[i + 3] < 10 || base >= 230) return 0;
        const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        return l > thr ? 0 : 0.4 + 0.6 * (1 - (l - base) / (thr - base + 1e-6));
      };
    }

    // ---- candidates per point ----
    const STEP = 0.5, FALLBACK_COST = dashed ? 0.45 : 0.9, MAX_CAND = 6;
    const cands = spaced.map((p, k) => {
      const list = [];
      let run = null;
      const close = () => {
        if (run && run.sw > 0) {
          const off = run.swS / run.sw;
          list.push({ off, cost: Math.pow(off / band, 2) + 0.35 * (1 - run.sw / run.cnt), fb: false, s0: run.s0, s1: run.s1 });
        }
        run = null;
      };
      let gap = 0;
      for (let s = -band; s <= band + 1e-6; s += STEP) {
        const w = weightAt(pixelAt(p.x + nrm[k].nx * s, p.y + nrm[k].ny * s));
        if (w > 0) {
          if (!run) run = { sw: 0, swS: 0, cnt: 0, s0: s, s1: s };
          run.sw += w; run.swS += w * s; run.cnt++; run.s1 = s; gap = 0;
        } else if (run && ++gap > 1) { close(); gap = 0; }
      }
      close();
      list.sort((a, b) => a.cost - b.cost);
      const top = list.slice(0, MAX_CAND);
      top.push({ off: 0, cost: FALLBACK_COST, fb: true });
      return top;
    });

    // ---- dynamic programming: close to spline + continuous ----
    const C = 2.5;
    const acc = [cands[0].map(c => c.cost)], back = [[]];
    for (let i = 1; i < cands.length; i++) {
      const row = [], bk = [];
      cands[i].forEach(c => {
        let best = Infinity, arg = 0;
        cands[i - 1].forEach((pc, j) => {
          // Dashed mode: a gap (fallback) is free to start / end anywhere.
          const jump = (dashed && (c.fb || pc.fb))
            ? ((c.fb && pc.fb) ? 0 : 0.1)
            : C * Math.pow((c.off - pc.off) / band, 2);
          const v = acc[i - 1][j] + jump;
          if (v < best) { best = v; arg = j; }
        });
        row.push(best + c.cost); bk.push(arg);
      });
      acc.push(row); back.push(bk);
    }
    let idx = 0, bestEnd = Infinity;
    acc[acc.length - 1].forEach((v, j) => { if (v < bestEnd) { bestEnd = v; idx = j; } });
    const pick = new Array(cands.length);
    for (let i = cands.length - 1; i >= 0; i--) { pick[i] = cands[i][idx]; idx = back[i][idx] ?? 0; }

    const m = spaced.length;
    const off  = pick.map(c => c.off);
    const lock = pick.map(c => !c.fb);

    if (dashed) {
      // 0) a run much wider than the line itself = the line merged with a crossing / parallel grid
      //    line. Re-centre such a point on a line-wide slice of the run, as close as possible to
      //    the offset of the normal-width points around it.
      {
        const widths = pick.filter(c => !c.fb).map(c => c.s1 - c.s0 + STEP).sort((a, b) => a - b);
        if (widths.length) {
          const tW = widths[Math.floor(widths.length / 2)];
          const wide = i => !pick[i].fb && (pick[i].s1 - pick[i].s0 + STEP) > 1.35 * tW;
          const Wp = Math.max(5, Math.round(screenToImgPx(30, 10, 200) / (_pathLength(spaced) / Math.max(1, m - 1) || 1)));
          const fixed = off.slice();
          for (let i = 0; i < m; i++) {
            if (!lock[i] || !wide(i)) continue;
            const vals = [];
            for (let j = Math.max(0, i - Wp); j <= Math.min(m - 1, i + Wp); j++) if (lock[j] && !wide(j)) vals.push(off[j]);
            if (!vals.length) continue;
            vals.sort((x, y) => x - y);
            const ref = vals[Math.floor(vals.length / 2)];
            const lo = pick[i].s0 + tW / 2, hi = pick[i].s1 - tW / 2;
            fixed[i] = hi >= lo ? Math.min(hi, Math.max(lo, ref)) : off[i];
          }
          for (let i = 0; i < m; i++) off[i] = fixed[i];
        }
      }
      // 1) robust consistency check: a locked point must agree with the MEDIAN offset of the
      //    locked points around it (several dashes). Crossing / parallel grid lines are a
      //    minority in that window, so they are dropped and later bridged.
      const thr     = Math.max(2.5, 0.2 * band);
      const stepLen = _pathLength(spaced) / Math.max(1, m - 1) || 1;
      const W       = Math.max(5, Math.round(screenToImgPx(40, 15, 300) / stepLen));
      for (let it = 0; it < 4; it++) {
        const drop = [];
        for (let i = 0; i < m; i++) {
          if (!lock[i]) continue;
          const vals = [];
          for (let j = Math.max(0, i - W); j <= Math.min(m - 1, i + W); j++) if (lock[j] && j !== i) vals.push(off[j]);
          if (vals.length < 3) continue;
          vals.sort((x, y) => x - y);
          const med = vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;
          if (Math.abs(off[i] - med) > thr) drop.push(i);
        }
        if (!drop.length) break;
        drop.forEach(i => { lock[i] = false; });
      }
      // 2) bridge gaps: interpolate the offset between the neighbouring locked points
      const prev = new Array(m).fill(-1), next = new Array(m).fill(-1);
      for (let i = 0, last = -1; i < m; i++) { if (lock[i]) last = i; prev[i] = last; }
      for (let i = m - 1, nx = -1; i >= 0; i--) { if (lock[i]) nx = i; next[i] = nx; }
      for (let i = 0; i < m; i++) {
        if (lock[i]) continue;
        const a = prev[i], b = next[i];
        if (a >= 0 && b >= 0) off[i] = off[a] + (off[b] - off[a]) * (i - a) / (b - a);
        else if (a >= 0)      off[i] = off[a];
        else if (b >= 0)      off[i] = off[b];
        else                  off[i] = 0;
      }
    }

    let locked = 0;
    let points = spaced.map((p, i) => {
      if (lock[i]) locked++;
      return {
        x: Math.min(iw - 0.01, Math.max(0, p.x + nrm[i].nx * off[i])),
        y: Math.min(ih - 0.01, Math.max(0, p.y + nrm[i].ny * off[i]))
      };
    });
    if (dashed) points = _resampleByArc(points, n);      // back to the n points the user asked for
    return { points, locked, total: m, dashed };
  } finally {
    showSpinner(false);
  }
}

/** UI: a "Grid Suppress" checkbox that appears under Snap to Pixel once the magnet is on. */
function syncGridSuppressUI() {
  const row = document.getElementById('grid-suppress-row');
  const box = document.getElementById('grid-suppress-toggle');
  if (!row || !box) return;
  box.checked = gridSuppressOn;
  const dbox = document.getElementById('dashed-line-toggle');
  if (dbox) dbox.checked = dashedLineOn;
  row.style.setProperty('display', snapToLine ? 'flex' : 'none', 'important');
}

(function initGridSuppressUI() {
  // The old picture-filtering Grid Filter is retired: hide its row and keep it off.
  const oldRow = gridFilterToggle && gridFilterToggle.closest('p');
  if (oldRow) oldRow.style.setProperty('display', 'none', 'important');
  const killOldFilter = () => {
    if (gridFilterOn) { gridFilterOn = false; gridFilterToggle.checked = false; }
  };
  killOldFilter();

  const host = document.getElementById('snap-options');
  if (host && !document.getElementById('grid-suppress-row')) {
    const row = document.createElement('p');
    row.id = 'grid-suppress-row';
    row.className = 'checkbox-container';
    row.innerHTML =
      '<input type="checkbox" id="grid-suppress-toggle" title="Needs Snap to Pixel. After you finish a highlight, the path becomes a smoothed spline and the points lock onto the matching pixels closest to that spline, so crossing grid lines are ignored (the picture is not altered).">' +
      '<label for="grid-suppress-toggle">🧹 Grid Suppress (spline-guided)</label>';
    host.insertBefore(row, host.firstChild);
    document.getElementById('grid-suppress-toggle').addEventListener('change', e => {
      gridSuppressOn = e.target.checked;
      try { localStorage.setItem('gdGridSuppress', gridSuppressOn ? '1' : '0'); } catch (_) {}
    });
  }

  // Dashed / dotted line option: its own checkbox in the Highlight panel (always visible).
  const snapRow = snapToggle.closest('p');
  if (snapRow && !document.getElementById('dashed-line-row')) {
    const drow = document.createElement('p');
    drow.id = 'dashed-line-row';
    drow.className = 'checkbox-container';
    drow.innerHTML =
      '<input type="checkbox" id="dashed-line-toggle" title="For dashed / dotted curves: traces the line through its gaps. The path is smoothed into a spline, matching pixels (see Snap to: dark or chosen colour) are locked on, stray matches such as crossing grid lines are ignored, and gaps are bridged between neighbouring dashes.">' +
      '<label for="dashed-line-toggle">➖ Dashed / dotted line (bridge gaps)</label>';
    snapRow.parentNode.insertBefore(drow, snapRow);
    document.getElementById('dashed-line-toggle').addEventListener('change', e => {
      dashedLineOn = e.target.checked;
      try { localStorage.setItem('gdDashedLine', dashedLineOn ? '1' : '0'); } catch (_) {}
    });
  }

  // Keep the checkbox in step with the magnet (several core paths flip snapToLine).
  snapToggle.addEventListener('change', syncGridSuppressUI);
  if (typeof syncSnapUI === 'function') {
    const _sync = syncSnapUI;
    syncSnapUI = function () { _sync.apply(this, arguments); syncGridSuppressUI(); };
  }
  if (typeof enableSnap === 'function') {
    const _en = enableSnap;
    enableSnap = function () { _en.apply(this, arguments); syncGridSuppressUI(); };
  }
  if (typeof updateButtonStates === 'function') {
    const _ub = updateButtonStates;
    updateButtonStates = function () { killOldFilter(); _ub.apply(this, arguments); };
  }
  // loadSession() (core) may restore an old gridFilterOn=true; switch it off again afterwards.
  document.addEventListener('DOMContentLoaded', () => {
    killOldFilter();
    if (rawImageData && _gridActiveApplied) scheduleEnhance();
    syncGridSuppressUI();
  });
  syncGridSuppressUI();
})();

/**********************
 * CANVAS MOUSE EVENTS
 **********************/
function applyOrthogonal(x, y) {
  if (mode === 'axes' && orthogonalAxes.checked && axisPoints.length > 0) {
    if (sharedOrigin.checked) {
      if (axisPoints.length === 1) y = axisPoints[0].y;
      else if (axisPoints.length === 2) x = axisPoints[0].x;
    } else {
      if (axisPoints.length === 1) y = axisPoints[0].y;
      else if (axisPoints.length === 3) x = axisPoints[2].x;
    }
  }
  return { x, y };
}

canvas.addEventListener('mousedown', e => {
  // Pan: pan-mode + left button, or middle button any time
  if ((isPanning && e.button === 0) || e.button === 1) {
    e.preventDefault();
    isPanDragging = true;
    startPan.x = e.clientX - panX;
    startPan.y = e.clientY - panY;
    magnifier.style.display = 'none';
    updateButtonStates();
    return;
  }

  let { x, y } = imageToCanvasCoords(e.clientX, e.clientY);

  // Eyedropper for the curve/scatter detector target color.
  if (pickingDetectorColor && e.button === 0 && rawImageData) {
    const pd = getPixelData();
    const px = Math.floor(Math.max(0, Math.min(x, pd.width - 1)));
    const py = Math.floor(Math.max(0, Math.min(y, pd.height - 1)));
    const i = (py * pd.width + px) * 4;
    const hex = rgbToHex(pd.data[i], pd.data[i + 1], pd.data[i + 2]);
    const input = document.getElementById('cd-color');
    const chip = document.getElementById('cd-color-chip');
    const filter = document.getElementById('cd-filter-color');
    if (input) input.value = hex;
    if (chip) chip.style.background = hex;
    if (filter) filter.checked = true;
    if (typeof window.refreshCurveDetectorColorState === 'function') window.refreshCurveDetectorColorState();
    setPickingDetectorColor(false);
    statusBar.textContent = `Detector target color set to ${hex.toUpperCase()}`;
    saveSession();
    return;
  }

  // Eyedropper for the snap colour
  if (pickingSnapColor && e.button === 0 && rawImageData) {
    const pd = getPixelData();
    const px = Math.floor(Math.max(0, Math.min(x, pd.width  - 1)));
    const py = Math.floor(Math.max(0, Math.min(y, pd.height - 1)));
    const i  = (py * pd.width + px) * 4;
    snapColor     = rgbToHex(pd.data[i], pd.data[i + 1], pd.data[i + 2]);
    snapColorMode = 'custom';
    snapToLine    = true;
    setPickingSnapColor(false);
    statusBar.textContent = `Snap colour set to ${snapColor.toUpperCase()}`;
    saveSession();
    return;
  }

  ({ x, y } = applyOrthogonal(x, y));

  if (e.button === 0 && mode === 'axes') {
    if (sharedOrigin.checked && axisPoints.length === 0) {
      axisPoints.push({ x, y, label: 'Origin (X1/Y1)' });
      axisInstruction.textContent = 'Click point for X2 on the chart.';
    } else if (sharedOrigin.checked && axisPoints.length === 1) {
      axisPoints.push({ x, y, label: 'X2' });
      axisInstruction.textContent = 'Click point for Y2 on the chart.';
    } else if (sharedOrigin.checked && axisPoints.length === 2) {
      axisPoints.push({ x, y, label: 'Y2' });
      axisInstruction.textContent = 'Enter axis values and click Calibrate.';
    } else if (!sharedOrigin.checked && axisPoints.length < 4) {
      axisPoints.push({ x, y, label: axisLabels[axisPoints.length] });
      axisInstruction.textContent = axisPoints.length < 4
        ? `Click point for ${axisLabels[axisPoints.length]} on the chart.`
        : 'Enter axis values and click Calibrate.';
    }
    axisInputs.style.display = 'block';
    updateAxisLabels();
    calibrateBtn.disabled = axisPoints.length !== (sharedOrigin.checked ? 3 : 4);
    draw(); saveState();

  } else if (e.button === 0 && mode === 'add' && isCalibrated) {
    const snapped    = snapToDark(x, y, false);
    const dataCoords = canvasToDataCoords(snapped.x, snapped.y);
    if (!dataCoords) return;
    const line = lines[currentLineIndex];
    line.points.push({ x: snapped.x, y: snapped.y, dataX: dataCoords.dataX, dataY: dataCoords.dataY, order: ++line.orderCounter });
    updatePreview(); draw(); saveState();

  } else if (e.button === 0 && mode === 'delete' && isCalibrated) {
    const index = findNearestPointIndex(x, y);
    if (index !== -1) {
      lines[currentLineIndex].points.splice(index, 1);
      updatePreview(); draw(); saveState();
    }

  } else if (e.button === 0 && mode === 'adjust' && isCalibrated) {
    selectedPointIndex = findNearestPointIndex(x, y);
    if (selectedPointIndex !== -1) isDraggingPoint = true;
    draw();

  } else if (e.button === 0 && mode === 'highlight' && isCalibrated && !isHighlighting) {
    isHighlighting = true;
    highlightPath  = [{ x, y }];
    draw();
  }
});

canvas.addEventListener('mousemove', e => {
  if (isPanDragging) return;   // core handles panning

  let { x, y } = imageToCanvasCoords(e.clientX, e.clientY);
  ({ x, y } = applyOrthogonal(x, y));

  const dataCoords = isCalibrated ? canvasToDataCoords(x, y) : null;
  const modeLabel  = isPanning ? 'pan' : mode;
  statusBar.textContent = dataCoords
    ? `Mode: ${modeLabel} | Image px: (${x.toFixed(1)}, ${y.toFixed(1)}) | Data: (${formatAxisValue('x', dataCoords.dataX, 4)}, ${formatAxisValue('y', dataCoords.dataY, 4)})`
    : `Mode: ${modeLabel} | Image px: (${x.toFixed(1)}, ${y.toFixed(1)})`;

  if (pickingSnapColor || pickingDetectorColor) updateColorPreview(e.clientX, e.clientY, x, y);

  if (pickingSnapColor || pickingDetectorColor || ['axes', 'add', 'adjust', 'delete', 'highlight'].includes(mode)) {
    drawMagnifier(e.clientX, e.clientY);
  }

  if (isDraggingPoint && mode === 'adjust' && selectedPointIndex !== -1) {
    const snapped = snapToDark(x, y, false);
    const dc      = canvasToDataCoords(snapped.x, snapped.y);
    if (!dc) return;
    const old = lines[currentLineIndex].points[selectedPointIndex];
    lines[currentLineIndex].points[selectedPointIndex] = {
      x: snapped.x, y: snapped.y, dataX: dc.dataX, dataY: dc.dataY, order: old.order
    };
    updatePreview(); draw();
  }

  if (isHighlighting && mode === 'highlight') {
    const last = highlightPath[highlightPath.length - 1];
    if (!last || Math.hypot(x - last.x, y - last.y) > 3 / zoom) {
      highlightPath.push({ x, y });
      draw();
    }
  }
});

// Window-level mouseup: releasing outside the canvas can't leave things stuck.
window.addEventListener('mouseup', e => {
  if (e.button !== 0) return;

  if (mode === 'adjust' && isDraggingPoint) {
    isDraggingPoint    = false;
    selectedPointIndex = -1;
    draw(); saveState();

  } else if (mode === 'highlight' && isHighlighting) {
    isHighlighting = false;
    if (highlightPath.length < 2) {
      showModal('Highlight path is too short.');
      highlightPath = []; draw(); return;
    }

    const n = parseInt(nPointsInput.value);
    if (isNaN(n) || n < 2) {
      showModal('Number of points (n) must be at least 2.');
      highlightPath = []; draw(); return;
    }

    const useAutoTrace = autoTraceCheckbox && autoTraceCheckbox.checked;

    let lineName = highlightLineName.value.trim() || `Highlighted Line ${lines.length + 1}`;
    let suffix = 1;
    const baseName = lineName;
    while (lines.some(l => l.name === lineName)) { lineName = `${baseName} (${suffix++})`; }

    const newLine = { name: lineName, points: [], sorted: false, orderCounter: 0 };
    lines.push(newLine);
    currentLineIndex = lines.length - 1;

    const useSuppress = rawImageData && (dashedLineOn || (snapToLine && gridSuppressOn));

    if (useSuppress) {
      const res = splineGridSuppressTrace(highlightPath, n, dashedLineOn);
      statusBar.textContent = res.dashed
        ? `Dashed trace: ${Math.round(100 * res.locked / res.total)}% of the path matched line pixels, gaps bridged along the curve`
        : `Grid suppress: ${res.locked}/${res.total} points locked to the line, ${res.total - res.locked} left on the smoothed spline`;
      res.points.forEach(p => {
        const dc = canvasToDataCoords(p.x, p.y);
        if (dc) newLine.points.push({ x: p.x, y: p.y, dataX: dc.dataX, dataY: dc.dataY, order: ++newLine.orderCounter });
      });
    } else if (useAutoTrace && rawImageData) {
      const { refined, lineColor } = autoTrace(highlightPath, n);
      const colorDesc = lineColor ? `RGB(${lineColor.r},${lineColor.g},${lineColor.b})` : 'unknown';
      statusBar.textContent = `Auto-trace: ${refined.length} pts — detected line color ${colorDesc}`;
      refined.forEach(p => {
        const dc = canvasToDataCoords(p.x, p.y);
        if (dc) newLine.points.push({ x: p.x, y: p.y, dataX: dc.dataX, dataY: dc.dataY, order: ++newLine.orderCounter });
      });
    } else {
      interpolatePoints(highlightPath, n).forEach(p => {
        const snapped = snapToDark(p.x, p.y, false); // respects magnet toggle
        const dc = canvasToDataCoords(snapped.x, snapped.y);
        if (dc) newLine.points.push({ x: snapped.x, y: snapped.y, dataX: dc.dataX, dataY: dc.dataY, order: ++newLine.orderCounter });
      });
    }

    highlightPath = [];
    highlightLineName.value = '';
    updateLineSelect(); updatePreview(); updateButtonStates(); draw(); saveState();
  }
});

/**********************
 * IMAGE UPLOAD
 **********************/
imageUpload.addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) { showModal('No file selected.'); return; }
  const validTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/bmp', 'image/webp'];
  if (!validTypes.includes(file.type)) {
    showModal('Invalid file type. Please upload PNG, JPEG, GIF, BMP or WebP.');
    return;
  }
  const reader = new FileReader();
  reader.onload  = ev => loadImage(ev.target.result);
  reader.onerror = ()  => showModal('Error reading file.');
  reader.readAsDataURL(file);
});

/**********************
 * POINT ACTIONS  (mode buttons are toggles)
 **********************/
function toggleMode(m) {
  mode = (mode === m) ? 'none' : m;       // click again = switch off
  setPickingSnapColor(false);
  if (mode !== 'highlight') { isHighlighting = false; }
  syncModePanels();
  if (mode === 'highlight') axisInputs.style.display = 'none';
  if (mode === 'none') magnifier.style.display = 'none';
  updateButtonStates();
  if (typeof refreshToolPreview === 'function') refreshToolPreview();
  saveSession();
}

addPointBtn.addEventListener('click',      () => toggleMode('add'));
adjustPointBtn.addEventListener('click',   () => toggleMode('adjust'));
deletePointBtn.addEventListener('click',   () => toggleMode('delete'));
highlightLineBtn.addEventListener('click', () => toggleMode('highlight'));

deleteHighlightBtn.addEventListener('click', () => {
  highlightPath = [];
  isHighlighting = false;
  draw();
});

clearPointsBtn.addEventListener('click', () => {
  lines[currentLineIndex].points       = [];
  lines[currentLineIndex].orderCounter = 0;
  lines[currentLineIndex].sorted       = false;
  updatePreview(); updateButtonStates(); draw(); saveState();
});

sortPointsBtn.addEventListener('click', () => {
  const line = lines[currentLineIndex];
  line.sorted = !line.sorted;
  updatePreview(); updateButtonStates(); draw(); saveState();
});

/**********************
 * LINE MANAGEMENT
 **********************/
newLineBtn.addEventListener('click', () => {
  showModal('Enter new line name:', true, name => {
    if (!name) { showModal('Line name cannot be empty'); return; }
    if (lines.some(l => l.name === name)) { showModal('Line name must be unique'); return; }
    lines.push({ name, points: [], sorted: false, orderCounter: 0 });
    currentLineIndex = lines.length - 1;
    updateLineSelect(); updatePreview(); updateButtonStates(); draw(); saveState();
  });
});

renameLineBtn.addEventListener('click', () => {
  showModal('Enter new name:', true, name => {
    if (!name) { showModal('Line name cannot be empty'); return; }
    if (lines.some((l, i) => i !== currentLineIndex && l.name === name)) {
      showModal('Line name must be unique'); return;
    }
    lines[currentLineIndex].name = name;
    updateLineSelect(); updatePreview(); saveState();
  });
});

lineSelect.addEventListener('change', () => {
  currentLineIndex = parseInt(lineSelect.value);
  updatePreview(); updateButtonStates(); draw(); saveSession();
});

/**********************
 * CLEAR / TOTAL RESET
 **********************/
function performFullReset() {
  img = new Image();
  rawImageData = null;
  processedImageData = null;
  enhancedCanvas.width = enhancedCanvas.height = 1;
  axisPoints   = [];
  isCalibrated = false;
  scaleX = scaleY = offsetX = offsetY = undefined;
  affine = null; skewAxes = false;
  if (skewAxesChk) { skewAxesChk.checked = false; }
  if (orthogonalAxes) orthogonalAxes.disabled = false;
  logX = logY = false;
  dateX = dateY = false; dateUnitX = dateUnitY = 'day';
  lines         = [{ name: 'Line 1', points: [], sorted: false, orderCounter: 0 }];
  currentLineIndex = 0;
  highlightPath    = [];
  isHighlighting   = false;
  selectedPointIndex = -1;
  mode             = 'none';
  history          = []; historyIndex = -1;
  showGrid         = false;
  magnifierZoom    = 2;
  brightnessVal    = 100; contrastVal = 100;
  snapToLine       = false; gridFilterOn = false;
  gridSuppressOn   = false; try { localStorage.removeItem('gdGridSuppress'); } catch (_) {}
  dashedLineOn     = false; try { localStorage.removeItem('gdDashedLine'); } catch (_) {}
  snapColorMode    = 'dark'; snapColor = '#ff0000'; snapTolerance = 60; pickingSnapColor = false; pickingDetectorColor = false; hideColorTip();
  isPanning        = false; isPanDragging = false;
  zoom = 1; panX = 0; panY = 0;
  axisInputs.style.display        = 'none';
  setAxesBtn.disabled = true;
  resetAxisPointsBtn.disabled = true;
  document.getElementById('x1-value').value = '';
  document.getElementById('x2-value').value = '';
  document.getElementById('y1-value').value = '';
  document.getElementById('y2-value').value = '';
  syncDateUI();
  syncModePanels();
  magnifier.style.display         = 'none';
  axisInstruction.textContent     = 'Click "Set Axis Points" then enter values.';
  brightnessSlider.value = 100; contrastSlider.value = 100;
  document.getElementById('brightness-val').textContent = '100%';
  document.getElementById('contrast-val').textContent   = '100%';
  document.getElementById('magnifier-zoom').value = 2;
  gridFilterToggle.checked = false;
  snapToggle.checked = false;
  snapModeSelect.value = 'dark';
  snapColorInput.value = '#ff0000';
  snapTolSlider.value = '60';
  document.getElementById('snap-tol-val').textContent = '60';
  document.getElementById('shared-origin').checked = false;
  document.getElementById('orthogonal-axes').checked = false;
  highlightLineName.value = '';
  syncSnapUI();
  _applyCalibrationButtonState();
  undoBtn.disabled = redoBtn.disabled = true;
  if (pointList) pointList.innerHTML = '';   // explicit: sidebar list must be empty
  updateLineSelect(); updatePreview(); updatePointList(); updateButtonStates();
  if (typeof saveSession.cancel === 'function') saveSession.cancel();
  localStorage.removeItem('digitizerState');
  const upload = document.getElementById('image-upload');
  if (upload) upload.value = '';
  if (typeof window.resetCurveDetector === 'function') window.resetCurveDetector();
  if (typeof window.resetTableOcr === 'function') window.resetTableOcr();
  if (typeof window.resetSmoother === 'function') window.resetSmoother();
  setPickingDetectorColor(false);
  render();
  if (typeof window.refreshCurveDetectorState === 'function') window.refreshCurveDetectorState();
}

clearSessionBtn.addEventListener('click', () => {
  showModal('Clear all calibration and data? This cannot be undone.', false, () => {
    performFullReset();
    statusBar.textContent = 'Session cleared.';
  });
});

/**********************
 * EXPORT IMAGE  (full-resolution image + points, independent of the view)
 **********************/
if (exportImageBtn) {
  exportImageBtn.addEventListener('click', () => {
    if (!hasImage()) { showModal('No image loaded.'); return; }
    const out = document.createElement('canvas');
    out.width = imgW(); out.height = imgH();
    const c = out.getContext('2d');
    c.drawImage(enhancedCanvas, 0, 0);
    const z = Math.min(1, 1200 / Math.max(out.width, out.height)); // marker size scales with image size
    drawOverlays(c, z, out.width, out.height);
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = 'digitized_graph.png';
    a.click();
  });
}

/**********************
 * DATA IMPORT / EXPORT
 **********************/
importJsonBtn.addEventListener('click', () => importJsonInput.click());

importJsonInput.addEventListener('change', e => {
  showSpinner(true);
  const file = e.target.files[0];
  e.target.value = '';   // allow re-importing the same file
  if (!file) { showModal('No file selected.'); showSpinner(false); return; }
  const reader = new FileReader();
  reader.onload = ev => {
    try {
      const state = JSON.parse(ev.target.result);
      lines = state.lines || [{ name: 'Line 1', points: [], sorted: false, orderCounter: 0 }];
      normalizeLines();
      axisPoints       = state.axisPoints   || [];
      scaleX           = state.scaleX;
      scaleY           = state.scaleY;
      offsetX          = state.offsetX;
      offsetY          = state.offsetY;
      affine           = state.affine || null;
      skewAxes         = !!state.skewAxes;
      if (skewAxesChk) { skewAxesChk.checked = skewAxes; if (orthogonalAxes) orthogonalAxes.disabled = skewAxes; }
      logX             = state.logX         || false;
      logY             = state.logY         || false;
      dateX            = !!state.dateX;
      dateY            = !!state.dateY;
      dateUnitX        = state.dateUnitX || 'day';
      dateUnitY        = state.dateUnitY || 'day';
      isCalibrated     = state.isCalibrated || false;
      showGrid         = state.showGrid     || false;
      mode             = state.mode         || 'none';
      currentLineIndex = Math.min(state.currentLineIndex || 0, lines.length - 1);
      magnifierZoom    = state.magnifierZoom || 2;
      syncDateUI();
      setAxisValues(state.axisValues);
      selectedPointIndex = -1;
      if (!isCalibrated && ['add', 'adjust', 'delete', 'highlight'].includes(mode)) mode = 'none';
      // View (zoom/pan) is intentionally NOT imported – keep the current fitted view.
      history = []; historyIndex = -1;
      updateLineSelect(); updatePreview();
      document.getElementById('magnifier-zoom').value = magnifierZoom;
      syncModePanels();
      axisInputs.style.display = isCalibrated ? 'none' : (mode === 'axes' && axisPoints.length > 0) ? 'block' : 'none';
      axisInstruction.textContent = isCalibrated
        ? 'Calibration complete. Select a mode to digitize.'
        : 'Click "Set Axis Points" then enter values.';
      _applyCalibrationButtonState();
      updateButtonStates();
      draw(); saveState();
      showSpinner(false);
      showModal('JSON imported successfully.');
      warnIfLegacy(state);
    } catch (err) {
      showModal('Invalid JSON file.'); console.error(err); showSpinner(false);
    }
  };
  reader.readAsText(file);
});

exportJsonBtn.addEventListener('click', () => {
  download('graph.json', JSON.stringify({
    coordSpace: COORD_SPACE,
    lines, axisPoints, scaleX, scaleY, offsetX, offsetY, affine, skewAxes,
    logX, logY, dateX, dateY, dateUnitX, dateUnitY, isCalibrated,
    showGrid, mode, currentLineIndex, magnifierZoom,
    axisValues: getAxisValues()
  }), 'application/json');
});

exportCsvBtn.addEventListener('click', () => {
  let csv = '';
  lines.forEach(line => {
    csv += `"${String(line.name).replace(/"/g, '""')}"\nX,Y\n`;
    const pts = line.sorted
      ? [...line.points].sort((a, b) => a.dataX - b.dataX)
      : [...line.points].sort((a, b) => a.order - b.order);
    pts.forEach(p => {
      csv += `${formatAxisValue('x', p.dataX, 15)},${formatAxisValue('y', p.dataY, 15)}\n`;
    });
    csv += '\n';
  });
  download('graph.csv', csv, 'text/csv');
});

/** XLSX cell: real Excel date (serial + format) on date axes, number otherwise. */
function xlsxCell(axis, v) {
  if (v === undefined || v === null || !isFinite(v)) return 'NaN';
  if (isDateAxis(axis)) return { t: 'n', v: v + 25569, z: dateNumFmt(dateUnitOf(axis)) };   // 25569 = 1970-01-01 in Excel
  return Number(v.toFixed(15));
}

exportXlsxBtn.addEventListener('click', () => {
  try {
    const wb  = XLSX.utils.book_new();
    const all = [];
    lines.forEach(line => {
      if (!line.points.length) return;
      if (all.length) all.push([]);          // blank row only BETWEEN datasets
      all.push([line.name]);
      all.push(['X', 'Y']);
      const pts = line.sorted
        ? [...line.points].sort((a, b) => a.dataX - b.dataX)
        : [...line.points].sort((a, b) => a.order - b.order);
      pts.forEach(p => {
        all.push([xlsxCell('x', p.dataX), xlsxCell('y', p.dataY)]);
      });
    });
    if (!all.length) { showModal('No data to export.'); return; }
    const ws = XLSX.utils.aoa_to_sheet(all);
    XLSX.utils.book_append_sheet(wb, ws, 'All_Lines');
    XLSX.writeFile(wb, 'graph.xlsx');
  } catch (e) {
    showModal('Failed to export XLSX.'); console.error(e);
  }
});
