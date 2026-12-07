/* Graph Digitizer Pro — unified curve / scatter detector.
 * Uses pixel segmentation and connected components. It is intentionally review-first:
 * detected datasets can be named and assigned colors before being added to the project.
 *
 * COLOR CONSISTENCY: the on-graph preview is rendered FROM the result rows
 * (name bar + color swatch), at full opacity. Changing a swatch repaints the
 * preview instantly, and the colour you see is the colour the dataset will have
 * after "Add Named Datasets".
 */
/* ===================================================================================
 * Graph Digitizer Pro — curve / scatter detector
 *
 * v2 pipeline (pixel-magnet style):
 *   1. Foreground mask (dark or saturated pixels).
 *   2. GRID SUPPRESSION BY GEOMETRY (not by gray level): straight, near-horizontal /
 *      near-vertical chains of pixels (within +-N degrees, default 5) are tracked and
 *      their pixels removed. Only pixels whose colour is consistent with the line colour
 *      (or a tint of it toward the background) are removed, so a curve crossing a grid
 *      line survives. Gray curves are NOT dropped just for being gray.
 *   3. COLOUR CONSISTENCY: pixels are grouped by colour; a pixel joins a group only if it
 *      is within tolerance of that colour or of a blend of it with the background
 *      (anti-aliasing), exactly like the magnet's colour tolerance.
 *   4. SPLINE FITTING: each piece's centre-line is fitted with a ROBUST smoothing spline
 *      (iteratively re-weighted: samples that fit the spline poorly are down-weighted;
 *      where several candidate runs exist in a column the one nearest the spline wins).
 *      Gaps left by grid removal / crossings are bridged by the spline, and fragments of
 *      the same colour are joined when their spline extrapolations meet.
 *   5. Scatter: same mask + grid suppression, then marker-size consistency filtering and
 *      splitting of merged blobs (k-means).
 * Pure functions live in `Algo` (no DOM) so they can be tested headless.
 * =================================================================================== */
const DetectorAlgo = (() => {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const hexRgb = hex => { const n = parseInt(String(hex).replace('#', ''), 16); return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }; };
  const toHex = (r, g, b) => '#' + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
  const median = arr => { if (!arr.length) return 0; const a = Float64Array.from(arr).sort(); return a[a.length >> 1]; };

  function oppositeColor(hex) {
    const { r, g, b } = hexRgb(hex);
    const ir = 255 - r, ig = 255 - g, ib = 255 - b;
    if (Math.hypot(ir - r, ig - g, ib - b) < 110) return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 127 ? '#000000' : '#ffffff';
    return toHex(ir, ig, ib);
  }

  /* ---------- colour helpers ---------- */
  function estimateBg(data, mask, n) {
    let r = 0, g = 0, b = 0, c = 0; const step = Math.max(1, Math.floor(n / 60000));
    for (let p = 0; p < n; p += step) {
      if (mask[p]) continue; const i = p * 4; if (data[i + 3] < 40) continue;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; c++;
    }
    return c ? { r: r / c, g: g / c, b: b / c } : { r: 255, g: 255, b: 255 };
  }
  /** Distance from colour (r,g,b) to the segment A(line colour) -> B(background): a pixel that is a blend of the two is "close". */
  function segDist(r, g, b, A, B) {
    const dx = B.r - A.r, dy = B.g - A.g, dz = B.b - A.b, L = dx * dx + dy * dy + dz * dz;
    let t = L > 1e-6 ? ((r - A.r) * dx + (g - A.g) * dy + (b - A.b) * dz) / L : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(A.r + t * dx - r, A.g + t * dy - g, A.b + t * dz - b);
  }

  /* ---------- foreground mask ---------- */
  function buildMask(imageData, o) {
    const { data, width: w, height: h } = imageData;
    const mask = new Uint8Array(w * h);
    const lumLimit = o.sensitivity === 1 ? 190 : o.sensitivity === 2 ? 155 : 120;
    const satLimit = o.sensitivity === 1 ? 22 : o.sensitivity === 2 ? 34 : 48;
    const target = o.useColor ? hexRgb(o.targetColor) : null;
    for (let p = 0, i = 0; p < w * h; p++, i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (data[i + 3] < 40) continue;
      if (target) { if (Math.hypot(r - target.r, g - target.g, b - target.b) <= o.tolerance) mask[p] = 1; }
      else {
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b, sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (sat >= satLimit || lum <= lumLimit) mask[p] = 1;
      }
    }
    const bd = o.bounds;
    if (bd) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
      if (x < bd.minX || x > bd.maxX || y < bd.minY || y > bd.maxY) mask[y * w + x] = 0;
    return mask;
  }

  /* ---------- straight-line (grid) tracking ---------- */
  /** Tracks chains of thin vertical runs (one per column) that stay on a straight line whose slope is within tanTol. */
  function findStraightChains(mask, w, h, o) {
    const out = [], K = 40, slopeCap = o.tanTol * 1.25;
    let active = [];
    const fitTail = ch => {
      const n = ch.xs.length, from = Math.max(0, n - K);
      let sx = 0, sy = 0; for (let i = from; i < n; i++) { sx += ch.xs[i]; sy += ch.ys[i]; }
      const m = n - from; ch.mx = sx / m; ch.my = sy / m;
      if (m < 6) { ch.sl = 0; return; }
      let sxx = 0, sxy = 0; for (let i = from; i < n; i++) { const dx = ch.xs[i] - ch.mx; sxx += dx * dx; sxy += dx * (ch.ys[i] - ch.my); }
      ch.sl = sxx > 0 ? clamp(sxy / sxx, -slopeCap, slopeCap) : 0;
    };
    const finalize = ch => {
      const n = ch.xs.length; if (n < 4) return;
      const span = ch.xs[n - 1] - ch.xs[0] + 1;
      if (span < o.minSpan || n / span < o.minDensity) return;
      let sx = 0, sy = 0; for (let i = 0; i < n; i++) { sx += ch.xs[i]; sy += ch.ys[i]; }
      const mx = sx / n, my = sy / n; let sxx = 0, sxy = 0;
      for (let i = 0; i < n; i++) { const dx = ch.xs[i] - mx; sxx += dx * dx; sxy += dx * (ch.ys[i] - my); }
      const slope = sxx > 0 ? sxy / sxx : 0, icpt = my - slope * mx;
      if (Math.abs(slope) > o.tanTol * 1.1 + 0.004) return;
      let se = 0; for (let i = 0; i < n; i++) { const e = ch.ys[i] - (icpt + slope * ch.xs[i]); se += e * e; }
      if (Math.sqrt(se / n) > 1.3) return;
      out.push({ xs: ch.xs, ys: ch.ys, x0: ch.xs[0], x1: ch.xs[n - 1], slope, icpt, medT: median(ch.ts) });
    };
    for (let x = 0; x < w; x++) {
      const runs = [];
      for (let y = 0; y < h;) {
        if (!mask[y * w + x]) { y++; continue; }
        const s = y; while (y < h && mask[y * w + x]) y++;
        const t = y - s; if (t <= o.maxThick) runs.push({ c: (s + y - 1) / 2, t, used: false });
      }
      for (const ch of active) {
        const pred = ch.my + ch.sl * (x - ch.mx), tol = 1.0 + 0.02 * (x - ch.lastX - 1);
        let best = null, bd = 1e9;
        for (const r of runs) { if (r.used) continue; const d = Math.abs(r.c - pred); if (d < bd) { bd = d; best = r; } }
        if (best && bd <= tol + 0.3 * best.t) {
          best.used = true; ch.xs.push(x); ch.ys.push(best.c); ch.ts.push(best.t); ch.lastX = x; fitTail(ch);
        }
      }
      active = active.filter(ch => { if (x - ch.lastX > o.gap) { finalize(ch); return false; } return true; });
      for (const r of runs) if (!r.used) active.push({ xs: [x], ys: [r.c], ts: [r.t], lastX: x, mx: x, my: r.c, sl: 0 });
      if (active.length > 600) { active.sort((a, b) => b.xs.length - a.xs.length); active.length = 600; }
    }
    active.forEach(finalize);
    return out;
  }

  /** Removes grid-line pixels from `mask` (in place). Returns {h,v,removed}. */
  function removeGridLines(imageData, mask, o) {
    const { data, width: w, height: h } = imageData;
    const bd = o.bounds || { minX: 0, maxX: w - 1, minY: 0, maxY: h - 1 };
    const plotW = bd.maxX - bd.minX + 1, plotH = bd.maxY - bd.minY + 1;
    const tanTol = Math.tan((o.angleDeg || 0) * Math.PI / 180);
    const bg = estimateBg(data, mask, w * h);
    const baseThick = Math.max(4, Math.round(Math.min(plotW, plotH) / 200));
    const common = { tanTol, gap: 10, maxThick: o.scatter ? baseThick : Math.round(baseThick * 1.5), minDensity: o.scatter ? 0.55 : 0.25 };
    const T = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) T[x * h + y] = mask[y * w + x];
    const chH = findStraightChains(mask, w, h, { ...common, minSpan: Math.max(24, Math.floor(plotW * o.fraction)) });
    const chV = findStraightChains(T, h, w, { ...common, minSpan: Math.max(24, Math.floor(plotH * o.fraction)) });
    let removed = 0, nLines = 0;
    const apply = (chains, transposed) => {
      for (const ch of chains) {
        // line colour = median colour of the pixels the chain walked over
        const rs = [], gs = [], bs = [], step = Math.max(1, Math.floor(ch.xs.length / 200));
        for (let k = 0; k < ch.xs.length; k += step) {
          const u = ch.xs[k], v = Math.round(ch.ys[k]), px = transposed ? v : u, py = transposed ? u : v, i = (py * w + px) * 4;
          rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
        }
        const lc = { r: median(rs), g: median(gs), b: median(bs) };
        const sat = Math.max(lc.r, lc.g, lc.b) - Math.min(lc.r, lc.g, lc.b);
        if (o.keepColored && sat >= 50) continue;               // coloured straight line = probably a real curve
        nLines++;
        const half = Math.ceil(ch.medT / 2) + 1;
        for (let u = ch.x0; u <= ch.x1; u++) {
          const yc = Math.round(ch.icpt + ch.slope * u);
          for (let v = yc - half; v <= yc + half; v++) {
            const px = transposed ? v : u, py = transposed ? u : v;
            if (px < 0 || py < 0 || px >= w || py >= h) continue;
            const p = py * w + px; if (!mask[p]) continue;
            const i = p * 4;
            if (segDist(data[i], data[i + 1], data[i + 2], lc, bg) <= 55) { mask[p] = 0; removed++; }   // colour-consistent with the line
          }
        }
      }
    };
    apply(chH, false); apply(chV, true);
    return { lines: nLines, removed };
  }

  /* ---------- dilation / components ---------- */
  function dilate(mask, w, h, r) {
    const tmp = new Uint8Array(mask.length), out = new Uint8Array(mask.length);
    for (let y = 0; y < h; y++) { const row = y * w; for (let x = 0; x < w; x++) { if (!mask[row + x]) continue; const a = Math.max(0, x - r), b = Math.min(w - 1, x + r); for (let xx = a; xx <= b; xx++) tmp[row + xx] = 1; } }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (!tmp[y * w + x]) continue; const a = Math.max(0, y - r), b = Math.min(h - 1, y + r); for (let yy = a; yy <= b; yy++) out[yy * w + x] = 1; }
    return out;
  }

  function components(mask, w, h, minSize, connect, opt) {
    connect = connect || mask; opt = opt || {};
    const seen = new Uint8Array(mask.length), found = [], queue = new Int32Array(mask.length);
    const nb = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
    for (let seed = 0; seed < mask.length; seed++) {
      if (!mask[seed] || seen[seed]) continue;
      let head = 0, tail = 0; queue[tail++] = seed; seen[seed] = 1;
      let minX = w, minY = h, maxX = 0, maxY = 0, sumX = 0, sumY = 0; const pixels = [];
      while (head < tail) {
        const idx = queue[head++], x = idx % w, y = (idx / w) | 0;
        if (mask[idx]) { pixels.push(idx); sumX += x; sumY += y; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
        for (const d of nb) { const ni = idx + d; if (ni < 0 || ni >= mask.length || seen[ni] || !connect[ni]) continue; if (Math.abs((ni % w) - x) > 1) continue; seen[ni] = 1; queue[tail++] = ni; }
      }
      if (pixels.length < minSize) continue;
      const bw = maxX - minX + 1, bh = maxY - minY + 1;
      if (opt.dropAxisLike && ((bw > 0.72 * w && bh < Math.max(5, h * 0.025)) || (bh > 0.72 * h && bw < Math.max(5, w * 0.025)))) continue;
      found.push({ pixels, minX, minY, maxX, maxY, width: bw, height: bh, cx: sumX / pixels.length, cy: sumY / pixels.length, size: pixels.length });
    }
    return found.sort((a, b) => a.minX - b.minX || a.minY - b.minY);
  }

  /* ---------- colour clustering with tolerance (tint-aware) ---------- */
  function colorClusters(imageData, mask, sepDist, minSize, bg) {
    const { data } = imageData, buckets = new Map(); let total = 0;
    for (let p = 0; p < mask.length; p++) {
      if (!mask[p]) continue; const i = p * 4, r = data[i], g = data[i + 1], b = data[i + 2], key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let o = buckets.get(key); if (!o) { o = { n: 0, r: 0, g: 0, b: 0 }; buckets.set(key, o); }
      o.n++; o.r += r; o.g += g; o.b += b; total++;
    }
    const list = [...buckets.values()].map(o => ({ n: o.n, r: o.r / o.n, g: o.g / o.n, b: o.b / o.n })).sort((a, b) => b.n - a.n);
    const minCount = Math.max(minSize, total * 0.003), centers = [];
    for (const b of list) {
      if (b.n < minCount) break; if (centers.length >= 16) break;
      const dup = centers.some(c => Math.hypot(c.r - b.r, c.g - b.g, c.b - b.b) <= sepDist || segDist(b.r, b.g, b.b, c, bg) <= sepDist * 0.5);
      if (!dup) centers.push({ r: b.r, g: b.g, b: b.b });
    }
    if (!centers.length && list.length) centers.push(list[0]);
    const masks = centers.map(() => new Uint8Array(mask.length)), tol = Math.max(25, sepDist * 0.75);
    for (let p = 0; p < mask.length; p++) {
      if (!mask[p]) continue; const i = p * 4; let best = -1, bd = Infinity;
      for (let k = 0; k < centers.length; k++) { const d = segDist(data[i], data[i + 1], data[i + 2], centers[k], bg); if (d < bd) { bd = d; best = k; } }
      if (best >= 0 && bd <= tol) masks[best][p] = 1;          // colour-consistency tolerance
    }
    return centers.map((c, k) => ({ color: toHex(c.r, c.g, c.b), mask: masks[k] }));
  }

  /* ---------- smoothing spline (Reinsch / Green-Silverman, banded LDL^T) ---------- */
  function smoothingSpline(xs, ys, ws, lambda) {
    const n = xs.length;
    if (n < 4) return { xs, f: Float64Array.from(ys), M: new Float64Array(n) };
    const h = new Float64Array(n - 1); for (let i = 0; i < n - 1; i++) h[i] = xs[i + 1] - xs[i];
    const m = n - 2, a = new Float64Array(m), b = new Float64Array(m), c = new Float64Array(m);
    for (let k = 0; k < m; k++) { a[k] = 1 / h[k]; c[k] = 1 / h[k + 1]; b[k] = -(a[k] + c[k]); }
    const d0 = new Float64Array(m), d1 = new Float64Array(m), d2 = new Float64Array(m), rhs = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const i0 = 1 / ws[k], i1 = 1 / ws[k + 1], i2 = 1 / ws[k + 2];
      d0[k] = (h[k] + h[k + 1]) / 3 + lambda * (a[k] * a[k] * i0 + b[k] * b[k] * i1 + c[k] * c[k] * i2);
      if (k + 1 < m) d1[k] = h[k + 1] / 6 + lambda * (b[k] * a[k + 1] * i1 + c[k] * b[k + 1] * i2);
      if (k + 2 < m) d2[k] = lambda * (c[k] * a[k + 2] * i2);
      rhs[k] = a[k] * ys[k] + b[k] * ys[k + 1] + c[k] * ys[k + 2];
    }
    const D = new Float64Array(m), L1 = new Float64Array(m), L2 = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      let l2 = 0, l1 = 0;
      if (k >= 2) l2 = d2[k - 2] / D[k - 2];
      if (k >= 1) l1 = (d1[k - 1] - (k >= 2 ? l2 * D[k - 2] * L1[k - 1] : 0)) / D[k - 1];
      L1[k] = l1; L2[k] = l2;
      D[k] = d0[k] - (k >= 1 ? l1 * l1 * D[k - 1] : 0) - (k >= 2 ? l2 * l2 * D[k - 2] : 0);
    }
    const z = new Float64Array(m), g = new Float64Array(m);
    for (let k = 0; k < m; k++) z[k] = rhs[k] - (k >= 1 ? L1[k] * z[k - 1] : 0) - (k >= 2 ? L2[k] * z[k - 2] : 0);
    for (let k = m - 1; k >= 0; k--) g[k] = z[k] / D[k] - (k + 1 < m ? L1[k + 1] * g[k + 1] : 0) - (k + 2 < m ? L2[k + 2] * g[k + 2] : 0);
    const f = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let q = 0;
      if (i < m) q += a[i] * g[i];
      if (i >= 1 && i - 1 < m) q += b[i - 1] * g[i - 1];
      if (i >= 2 && i - 2 < m) q += c[i - 2] * g[i - 2];
      f[i] = ys[i] - lambda * q / ws[i];
    }
    const M = new Float64Array(n); for (let j = 1; j <= n - 2; j++) M[j] = g[j - 1];
    return { xs, f, M };
  }
  function evalSpline(sp, x) {
    const xs = sp.xs, n = xs.length;
    if (n === 0) return NaN; if (n === 1) return sp.f[0];
    if (x <= xs[0]) x = xs[0]; if (x >= xs[n - 1]) x = xs[n - 1];
    let lo = 0, hi = n - 1; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (xs[mid] <= x) lo = mid; else hi = mid; }
    const h = xs[hi] - xs[lo], A = xs[hi] - x, B = x - xs[lo];
    return sp.M[lo] * A * A * A / (6 * h) + sp.M[hi] * B * B * B / (6 * h) + (sp.f[lo] / h - sp.M[lo] * h / 6) * A + (sp.f[hi] / h - sp.M[hi] * h / 6) * B;
  }
  /** Spline fit that down-weights samples that sit far from the spline (iteratively re-weighted, bisquare). */
  function robustSpline(xs, ys, w0, s, iters) {
    const lambda = Math.pow(Math.max(0.3, s), 4); let w = Float64Array.from(w0), sp, sigma = 1;
    for (let it = 0; it <= iters; it++) {
      sp = smoothingSpline(xs, ys, w, lambda);
      const res = new Float64Array(xs.length), ab = new Float64Array(xs.length);
      for (let i = 0; i < xs.length; i++) { res[i] = ys[i] - sp.f[i]; ab[i] = Math.abs(res[i]); }
      sigma = Math.max(0.6, 1.4826 * median(ab));
      if (it === iters) {
        let se = 0, cnt = 0; for (let i = 0; i < xs.length; i++) if (ab[i] <= 3.5 * sigma) { se += res[i] * res[i]; cnt++; }
        sp.rms = cnt ? Math.sqrt(se / cnt) : 0; break;
      }
      for (let i = 0; i < xs.length; i++) { const u = res[i] / (3.5 * sigma); w[i] = w0[i] * (Math.abs(u) < 1 ? (1 - u * u) * (1 - u * u) : 1e-3) + 1e-6; }
    }
    sp.sigma = sigma; return sp;
  }

  /** Centre-line of one colour-consistent piece: per-column runs -> robust spline. */
  function analyseComponent(comp, w, s) {
    const cols = new Map();
    for (const idx of comp.pixels) { const x = idx % w, y = (idx / w) | 0; let a = cols.get(x); if (!a) cols.set(x, a = []); a.push(y); }
    const xsAll = [...cols.keys()].sort((p, q) => p - q), colRuns = [];
    for (const x of xsAll) {
      const ys = cols.get(x).sort((p, q) => p - q), runs = []; let st = ys[0], pv = ys[0];
      for (let i = 1; i < ys.length; i++) { if (ys[i] === pv + 1) { pv = ys[i]; continue; } runs.push({ c: (st + pv) / 2, t: pv - st + 1 }); st = pv = ys[i]; }
      runs.push({ c: (st + pv) / 2, t: pv - st + 1 }); colRuns.push(runs);
    }
    if (xsAll.length < 3) return null;
    const wOf = t => 1 / Math.max(1, t / 3);
    let sx = [], sy = [], sw = [];
    colRuns.forEach((runs, i) => { if (runs.length === 1) { sx.push(xsAll[i]); sy.push(runs[0].c); sw.push(wOf(runs[0].t)); } });
    if (sx.length < 4) { sx = []; sy = []; sw = []; colRuns.forEach((runs, i) => { const r = runs.reduce((p, q) => (q.t > p.t ? q : p)); sx.push(xsAll[i]); sy.push(r.c); sw.push(wOf(r.t)); }); }
    let sp = robustSpline(sx, sy, sw, s, 3);
    // columns with several candidate runs: take the run that fits the spline best
    if (sx.length < xsAll.length) {
      sx = []; sy = []; sw = [];
      colRuns.forEach((runs, i) => {
        const x = xsAll[i], f = evalSpline(sp, x); let best = null, bd = Infinity;
        for (const r of runs) { const d = Math.abs(r.c - f); if (d < bd) { bd = d; best = r; } }
        if (runs.length === 1 || bd <= Math.max(2.5, 3 * sp.sigma) + best.t / 2) { sx.push(x); sy.push(best.c); sw.push(wOf(best.t)); }
      });
      if (sx.length >= 4) sp = robustSpline(sx, sy, sw, s, 3);
    }
    const minX = xsAll[0], maxX = xsAll[xsAll.length - 1];
    return { sp, minX, maxX, coverage: sx.length / (maxX - minX + 1), rms: sp.rms || 0 };
  }

  /** Joins same-colour fragments whose spline extrapolations meet (bridges grid-line gaps and crossings). */
  function joinFragments(comps, w, s, gapMax) {
    if (comps.length < 2 || comps.length > 400) return comps;
    const info = comps.map(c => ({ c, a: analyseComponent(c, w, s) })).filter(i => i.a).sort((p, q) => p.c.minX - q.c.minX);
    const n = info.length, next = new Array(n).fill(-1), hasPrev = new Array(n).fill(false), edges = [];
    const slopeAt = (a, x, dir) => { const x2 = clamp(x + dir * 6, a.minX, a.maxX); return x2 === x ? 0 : clamp((evalSpline(a.sp, x2) - evalSpline(a.sp, x)) / (x2 - x), -3, 3); };
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      if (i === j) continue; const A = info[i], B = info[j], gap = B.c.minX - A.c.maxX;
      if (gap < -2 || gap > gapMax) continue;
      const yAe = evalSpline(A.a.sp, A.c.maxX), yBs = evalSpline(B.a.sp, B.c.minX), g = Math.max(0, gap);
      const predA = yAe + slopeAt(A.a, A.c.maxX, -1) * g, predB = yBs - slopeAt(B.a, B.c.minX, +1) * g;
      const err = Math.max(Math.abs(predA - yBs), Math.abs(predB - yAe));
      if (err <= 2.5 + 0.15 * g) edges.push({ i, j, err });
    }
    edges.sort((p, q) => p.err - q.err);
    for (const e of edges) { if (next[e.i] === -1 && !hasPrev[e.j]) { let k = e.j, loop = false; while (k !== -1) { if (k === e.i) { loop = true; break; } k = next[k]; } if (!loop) { next[e.i] = e.j; hasPrev[e.j] = true; } } }
    const out = [];
    for (let i = 0; i < n; i++) {
      if (hasPrev[i]) continue;
      const parts = []; for (let k = i; k !== -1; k = next[k]) parts.push(info[k].c);
      if (parts.length === 1) { out.push(parts[0]); continue; }
      const pixels = parts.flatMap(p => p.pixels); let minX = Infinity, maxX = -1, minY = Infinity, maxY = -1;
      parts.forEach(p => { minX = Math.min(minX, p.minX); maxX = Math.max(maxX, p.maxX); minY = Math.min(minY, p.minY); maxY = Math.max(maxY, p.maxY); });
      out.push({ pixels, minX, maxX, minY, maxY, width: maxX - minX + 1, height: maxY - minY + 1, size: pixels.length, cx: 0, cy: 0, joined: parts.length });
    }
    return out;
  }

  /* ---------- output points ---------- */
  function curveCoordsSpline(comp, fit, n) {
    const x0 = comp.minX, x1 = comp.maxX, cnt = Math.max(2, Math.min(n, x1 - x0 + 1)), out = [];
    for (let i = 0; i < cnt; i++) { const x = x0 + (x1 - x0) * i / (cnt - 1); out.push({ x: x + 0.5, y: evalSpline(fit.sp, x) + 0.5 }); }
    return out;
  }
  function curveCoordsLegacy(comp, w, n) {
    const bins = new Map(), span = Math.max(1, comp.maxX - comp.minX + 1), binCount = Math.min(Math.max(2, n), span);
    for (const idx of comp.pixels) { const x = idx % w, y = (idx / w) | 0, bin = Math.min(binCount - 1, Math.floor((x - comp.minX) / span * binCount)); if (!bins.has(bin)) bins.set(bin, []); bins.get(bin).push({ x, y }); }
    const raw = [];
    for (const arr of bins.values()) { arr.sort((a, b) => a.y - b.y); raw.push({ x: arr.reduce((s, p) => s + p.x, 0) / arr.length + 0.5, y: arr[Math.floor(arr.length / 2)].y + 0.5 }); }
    raw.sort((a, b) => a.x - b.x);
    return raw.length <= n ? raw : Array.from({ length: n }, (_, i) => raw[Math.round(i * (raw.length - 1) / (n - 1))]);
  }

  /* ---------- scatter helpers ---------- */
  function kmeans(pixels, w, k) {
    const pts = pixels.map(i => [i % w, (i / w) | 0]); let cen = [];
    let mx = 0, my = 0; pts.forEach(p => { mx += p[0]; my += p[1]; }); mx /= pts.length; my /= pts.length;
    let far = pts[0], fd = -1; pts.forEach(p => { const d = (p[0] - mx) ** 2 + (p[1] - my) ** 2; if (d > fd) { fd = d; far = p; } });
    cen.push([far[0], far[1]]);
    while (cen.length < k) { let bp = pts[0], bd = -1; pts.forEach(p => { const d = Math.min(...cen.map(c => (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2)); if (d > bd) { bd = d; bp = p; } }); cen.push([bp[0], bp[1]]); }
    for (let it = 0; it < 12; it++) {
      const sum = cen.map(() => [0, 0, 0]);
      pts.forEach(p => { let b = 0, bd = Infinity; cen.forEach((c, i) => { const d = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2; if (d < bd) { bd = d; b = i; } }); sum[b][0] += p[0]; sum[b][1] += p[1]; sum[b][2]++; });
      cen = cen.map((c, i) => sum[i][2] ? [sum[i][0] / sum[i][2], sum[i][1] / sum[i][2]] : c);
    }
    return cen.map(c => ({ x: c[0], y: c[1] }));
  }
  function refineMarkers(comps, w) {
    const plain = c => ({ x: c.cx, y: c.cy });
    if (comps.length < 5) return comps.map(plain);
    const med = median(comps.map(c => c.size)), out = [];
    for (const c of comps) {
      const ar = Math.max(c.width, c.height) / Math.max(1, Math.min(c.width, c.height)), ratio = c.size / med;
      if (ratio < 0.25 || ratio > 8) continue;                 // specks / big blobs (text, curves)
      if (ar > 3.5 && ratio > 0.8) continue;                   // leftover line fragments
      if (ratio > 1.6) out.push(...kmeans(c.pixels, w, Math.min(8, Math.round(ratio))));   // touching markers
      else out.push(plain(c));
    }
    return out;
  }

  /* ---------- full pipeline ---------- */
  function detect(imageData, o) {
    const { width: w, height: h } = imageData;
    const info = {}; const scatter = o.mode === 'scatter';
    const mask = buildMask(imageData, o);
    if (o.gridOn) Object.assign(info, { grid: removeGridLines(imageData, mask, { bounds: o.bounds, fraction: o.gridFrac, angleDeg: o.angleDeg, keepColored: o.keepColored, scatter }) });
    const bg = estimateBg(imageData.data, mask, w * h);
    const pb = o.bounds, plotW = pb ? pb.maxX - pb.minX + 1 : w;
    const minCurveW = Math.max(8, plotW * o.minCurveW / 100);
    const n = clamp(o.nPoints || 100, 2, 5000);

    if (scatter) {
      const comps = components(mask, w, h, o.minSize, null, { dropAxisLike: !o.gridOn }).filter(c => c.width >= 2 && c.height >= 2);
      if (!comps.length) return { candidates: [], info };
      const markers = refineMarkers(comps, w).sort((a, b) => a.x - b.x || a.y - b.y).map(m => ({ x: m.x + 0.5, y: m.y + 0.5 }));
      const coords = markers.length <= n ? markers : Array.from({ length: n }, (_, i) => markers[Math.round(i * (markers.length - 1) / (n - 1))]);
      return { info, truncated: markers.length > n, total: markers.length, candidates: [{ name: 'Scatter Markers', color: o.palette[0], coords, groups: comps.map(c => c.pixels), meta: `${markers.length} markers (${comps.length} blobs)` }] };
    }

    const split = o.split && !o.useColor, gapMax = Math.max(12, Math.round(plotW * 0.06));
    const clusters = split ? colorClusters(imageData, mask, o.sepDist, o.minSize, bg) : [{ color: null, mask }];
    const kept = [], claimed = new Uint8Array(w * h);
    for (const cl of clusters) {
      if (cl.color) { const { r, g, b } = hexRgb(cl.color), sat = Math.max(r, g, b) - Math.min(r, g, b), lum = 0.2126 * r + 0.7152 * g + 0.0722 * b; if (o.ignoreGray && sat < 30 && lum > 110) continue; }
      const bridge = o.gridOn ? 4 : 3;
      let comps = components(cl.mask, w, h, o.minSize, split ? dilate(cl.mask, w, h, bridge) : null, { dropAxisLike: !o.gridOn }).filter(c => c.width >= Math.min(6, minCurveW) && c.height >= 1);
      if (o.useSpline) comps = joinFragments(comps, w, o.splineS, gapMax);
      comps = comps.filter(c => c.width >= minCurveW).sort((a, b) => b.size - a.size);
      for (const c of comps) {
        let fit = null;
        if (o.useSpline) { fit = analyseComponent(c, w, o.splineS); if (!fit || fit.coverage < 0.4) continue; }   // too many holes = not a clean curve
        let overlap = 0; for (const idx of c.pixels) if (claimed[idx]) overlap++;
        if (overlap > 0.5 * c.pixels.length) continue;           // anti-aliasing fringe of a line we already have
        const halo = new Uint8Array(w * h); for (const idx of c.pixels) halo[idx] = 1;
        const grown = dilate(halo, w, h, 2); for (let i = 0; i < grown.length; i++) if (grown[i]) claimed[i] = 1;
        c.fit = fit; c.color = cl.color ? oppositeColor(cl.color) : null; kept.push(c);
      }
    }
    kept.sort((a, b) => a.minX - b.minX || a.minY - b.minY);
    const candidates = [];
    kept.forEach(c => {
      const coords = c.fit ? curveCoordsSpline(c, c.fit, n) : curveCoordsLegacy(c, w, n);
      if (coords.length < 2) return; const k = candidates.length;
      candidates.push({ name: `Detected Line ${k + 1}`, color: c.color || o.palette[k % o.palette.length], coords, groups: [c.pixels],
        meta: `${c.size} px` + (c.fit ? ` · spline fit RMS ${c.fit.rms.toFixed(2)} px · ${Math.round(c.fit.coverage * 100)}% columns` : '') + (c.joined ? ` · ${c.joined} fragments joined` : '') });
    });
    return { candidates, info };
  }

  return { detect, buildMask, removeGridLines, findStraightChains, smoothingSpline, evalSpline, robustSpline, analyseComponent, oppositeColor, hexRgb, toHex };
})();
if (typeof window !== 'undefined') window.DetectorAlgo = DetectorAlgo;

(() => {
  const $ = id => document.getElementById(id);
  const detectBtn = $('cd-detect');
  if (!detectBtn) return;

  const status = $('cd-status');
  const previewToggle = $('cd-preview');
  const modeSelect = $('cd-mode');
  const colorFilter = $('cd-filter-color');
  const colorInput = $('cd-color');
  const toleranceInput = $('cd-tol');
  const resultsBox = $('cd-results');
  const addBtn = $('cd-add-results');
  const runSlider = $('cd-run');
  const sensSlider = $('cd-sensitivity');

  let previewCanvas = null;
  let previewDims = null;     // {w,h} of the image the current results were detected on
  let detectedResults = [];   // [{name,color,points,meta,groups:[Int array of pixel indices]}]

  const palette = ['#ff2d95','#00a8ff','#a0c900','#ff8c00','#a78bfa','#00a878','#ff4e4e','#8a5a2b','#00b9b0','#d14dff'];
  const setStatus = message => { status.textContent = message; };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const hexRgb = hex => {
    const n = parseInt(String(hex).replace('#',''), 16);
    return {r:(n>>16)&255,g:(n>>8)&255,b:n&255};
  };

  /** Exact opposite (RGB inverse) of a colour, so overlays/dots stand out from the line they mark.
   *  Only for near-gray lines, whose inverse would be almost the same gray, it falls back to black or white. */
  function oppositeColor(hex) {
    const {r,g,b}=hexRgb(hex);
    const ir=255-r,ig=255-g,ib=255-b;
    if(Math.hypot(ir-r,ig-g,ib-b)<110){
      const lum=0.2126*r+0.7152*g+0.0722*b;
      return lum>127?'#000000':'#ffffff';
    }
    return rgbToHex(ir,ig,ib);
  }

  function ready() {
    detectBtn.disabled = !(typeof hasImage === 'function' && hasImage());
  }
  window.refreshCurveDetectorState = ready;

  /* ---------- small UI wiring ---------- */
  const minWSlider = $('cd-minw');
  minWSlider.addEventListener('input', () => $('cd-minw-val').textContent = minWSlider.value);
  const splitDist = $('cd-split-dist');
  splitDist.addEventListener('input', () => $('cd-split-val').textContent = splitDist.value);
  runSlider.addEventListener('input', () => $('cd-run-val').textContent = `${runSlider.value}%`);
  sensSlider.addEventListener('input', () => $('cd-sensitivity-val').textContent = ({1:'High',2:'Medium',3:'Low'})[sensSlider.value]);
  const angleSlider=$('cd-angle'); if(angleSlider) angleSlider.addEventListener('input',()=>$('cd-angle-val').textContent=angleSlider.value);
  const splineSlider=$('cd-spline'); if(splineSlider) splineSlider.addEventListener('input',()=>$('cd-spline-val').textContent=splineSlider.value);
  toleranceInput.addEventListener('input', () => $('cd-tol-val').textContent = toleranceInput.value);
  colorInput.addEventListener('input', () => { $('cd-color-chip').style.background = colorInput.value; });
  function syncColorControls() {
    toleranceInput.disabled = !colorFilter.checked;
    colorInput.disabled = !colorFilter.checked;
  }
  colorFilter.addEventListener('change', syncColorControls);
  window.refreshCurveDetectorColorState = syncColorControls;
  syncColorControls();

  modeSelect.addEventListener('change', () => {
    $('cd-points-label').textContent = modeSelect.value === 'scatter' ? 'Maximum marker points:' : 'Points per curve / dataset:';
    setStatus(modeSelect.value === 'scatter' ? 'Scatter mode: each detected marker becomes a point in one dataset.' : 'Curve mode: connected components are proposed as separate datasets.');
  });

  // The eyedropper button toggles: click again to cancel.
  const pickColorBtn = $('cd-pick-color');
  if (pickColorBtn) pickColorBtn.addEventListener('click', () => {
    if (!hasImage()) { setStatus('Upload a graph image first.'); return; }
    if (typeof window.setPickingDetectorColor !== 'function') return;
    if (pickingDetectorColor) {
      window.setPickingDetectorColor(false);
      setStatus('Color picking cancelled.');
    } else {
      window.setPickingDetectorColor(true);
      setStatus('Color picker active: click the desired color on the graph. Press Esc to cancel.');
    }
  });

  // A new image or a (re)calibration makes old detections meaningless.
  document.addEventListener('imageLoaded', () => { clearDetection(); setStatus('Image loaded. Calibrate the axes, then detect.'); ready(); });
  document.addEventListener('calibrationComplete', ready);

  /* ---------- detection ---------- */
  function plotBounds(w, h) {
    const limit = $('cd-limit-bounds');
    if (limit && !limit.checked) return null;
    const pts = Array.isArray(axisPoints) ? axisPoints : [];
    if (pts.length < 3) return null;            // 3 points when "Shared Origin" is used, otherwise 4
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    return {
      minX: clamp(Math.floor(Math.min(...xs)), 0, w - 1), maxX: clamp(Math.ceil(Math.max(...xs)), 0, w - 1),
      minY: clamp(Math.floor(Math.min(...ys)), 0, h - 1), maxY: clamp(Math.ceil(Math.max(...ys)), 0, h - 1)
    };
  }

  /* ---------- preview (always rendered from detectedResults => colours always match) ---------- */
  function refreshOverlay() {
    let overlay=document.getElementById('cd-overlay');
    if(!previewCanvas){
      if(overlay)overlay.getContext('2d').clearRect(0,0,overlay.width,overlay.height);
      return;
    }
    if(!overlay){
      overlay=document.createElement('canvas');overlay.id='cd-overlay';
      Object.assign(overlay.style,{position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none',zIndex:'3',opacity:'1'});
      canvasContainer.appendChild(overlay);
    }
    if(overlay.width!==canvas.width)overlay.width=canvas.width;
    if(overlay.height!==canvas.height)overlay.height=canvas.height;
    const ctx2=overlay.getContext('2d');
    ctx2.setTransform(1,0,0,1,0,0);ctx2.clearRect(0,0,overlay.width,overlay.height);
    ctx2.imageSmoothingEnabled=false;                       // keep exact colours / crisp pixels
    ctx2.setTransform(dpr*zoom,0,0,dpr*zoom,dpr*panX,dpr*panY);
    ctx2.drawImage(previewCanvas,0,0);
  }
  window.refreshCurveDetectorOverlay=refreshOverlay;

  function dropPreview() { previewCanvas=null; refreshOverlay(); }

  function renderPreview() {
    if(!previewToggle.checked||!detectedResults.length||!previewDims){dropPreview();return;}
    const {w,h}=previewDims;
    previewCanvas=previewCanvas||document.createElement('canvas');
    previewCanvas.width=w;previewCanvas.height=h;
    const c=previewCanvas.getContext('2d');
    const out=c.createImageData(w,h),d=out.data;
    for(const res of detectedResults){
      const {r,g,b}=hexRgb(res.color);
      for(const group of res.groups) for(const idx of group){
        const o=idx*4;d[o]=r;d[o+1]=g;d[o+2]=b;d[o+3]=255;
      }
    }
    c.putImageData(out,0,0);
    refreshOverlay();
  }
  let previewQueued=false;
  function schedulePreview() {                 // coalesce rapid colour-picker 'input' events
    if(previewQueued)return;previewQueued=true;
    requestAnimationFrame(()=>{previewQueued=false;renderPreview();});
  }
  previewToggle.addEventListener('change',renderPreview);

  $('cd-clear-preview').addEventListener('click',()=>{
    previewToggle.checked=false;dropPreview();
    setStatus('Detector preview hidden. Tick “Preview detected components” to show it again.');
  });

  function clearDetection() {
    detectedResults=[];previewDims=null;
    dropPreview();renderResults();
  }

  window.resetCurveDetector = function() {
    clearDetection();
    modeSelect.value = 'curves';
    $('cd-suppress-lines').checked = true;
    if($('cd-limit-bounds'))$('cd-limit-bounds').checked = true;
    $('cd-split-colors').checked = true;
    $('cd-ignore-gray').checked = false;
    if($('cd-keep-colored'))$('cd-keep-colored').checked = true;
    if($('cd-use-spline'))$('cd-use-spline').checked = true;
    if($('cd-angle')){$('cd-angle').value='5';$('cd-angle-val').textContent='5';}
    if($('cd-spline')){$('cd-spline').value='4';$('cd-spline-val').textContent='4';}
    minWSlider.value = '15'; $('cd-minw-val').textContent = '15';
    splitDist.value = '60'; $('cd-split-val').textContent = '60';
    runSlider.value = '18'; $('cd-run-val').textContent = '18%';
    sensSlider.value = '2'; $('cd-sensitivity-val').textContent = 'Medium';
    colorFilter.checked = false;
    colorInput.value = '#ff0000'; $('cd-color-chip').style.background = '#ff0000';
    toleranceInput.value = '55'; $('cd-tol-val').textContent = '55';
    syncColorControls();
    $('cd-min-size').value = '35'; $('cd-points').value = '100';
    previewToggle.checked = true;
    $('cd-points-label').textContent = 'Points per curve / dataset:';
    setStatus('Upload an image and calibrate axes to detect curves.');
    ready();
  };

  /* ---------- result rows ---------- */
  function renderResults() {
    resultsBox.innerHTML='';
    if(!detectedResults.length){addBtn.disabled=true;return;}
    detectedResults.forEach((item,index)=>{
      const row=document.createElement('div');row.className='cd-result-row';
      const swatch=document.createElement('input');swatch.type='color';swatch.className='cd-result-color';swatch.value=item.color;swatch.title='Dataset color (also repaints the preview on the graph)';swatch.setAttribute('aria-label',`Color for ${item.name}`);
      const name=document.createElement('input');name.type='text';name.className='cd-result-name';name.value=item.name;name.placeholder=`Dataset ${index+1}`;name.title=item.meta||'';name.setAttribute('aria-label',`Dataset ${index+1} name`);
      const meta=document.createElement('span');meta.className='cd-result-meta';meta.textContent=`${item.points.length} pts`;meta.title=item.meta||'';
      name.style.borderLeft=`4px solid ${item.color}`;
      swatch.addEventListener('input',()=>{
        item.color=swatch.value;
        name.style.borderLeft=`4px solid ${item.color}`;
        schedulePreview();                                  // <- keeps the graph in sync with the swatch
      });
      name.addEventListener('input',()=>{item.name=name.value;swatch.setAttribute('aria-label',`Color for ${item.name||`Dataset ${index+1}`}`);});
      row.append(swatch,name,meta);resultsBox.appendChild(row);
    });
    addBtn.disabled=false;
  }

  /* ---------- detect ---------- */
  const num = (id, def) => { const el = $(id); const v = el ? Number(el.value) : NaN; return Number.isFinite(v) ? v : def; };
  const chk = (id, def) => { const el = $(id); return el ? el.checked : def; };

  detectBtn.addEventListener('click',()=>{
    if(!hasImage()){setStatus('Upload a graph image first.');return;}
    if(!isCalibrated){setStatus('Calibrate the axes before detecting data.');return;}
    // Use the SAME pixels the user sees and the eyedropper samples (brightness / contrast / grid filter applied).
    const imageData=getPixelData();
    setStatus('Scanning image, removing grid lines, fitting splines…');showSpinner(true);detectBtn.disabled=true;
    setTimeout(()=>{
      try {
        const w=imageData.width,h=imageData.height,mode=modeSelect.value;
        const res=DetectorAlgo.detect(imageData,{
          mode, sensitivity:Number(sensSlider.value),
          useColor:colorFilter.checked, targetColor:colorInput.value, tolerance:Number(toleranceInput.value),
          bounds:plotBounds(w,h),
          gridOn:chk('cd-suppress-lines',true), gridFrac:Number(runSlider.value)/100, angleDeg:num('cd-angle',5), keepColored:chk('cd-keep-colored',true),
          split:chk('cd-split-colors',true), sepDist:Number(splitDist.value), ignoreGray:chk('cd-ignore-gray',false),
          minSize:Math.max(1,num('cd-min-size',35)), minCurveW:Number(minWSlider.value),
          nPoints:num('cd-points',100), useSpline:chk('cd-use-spline',true), splineS:num('cd-spline',4),
          palette
        });
        if(!res.candidates.length){
          clearDetection();
          setStatus('Nothing detected. Try changing sensitivity, color tolerance, minimum size, minimum curve width or the grid-line settings.');
          return;
        }
        detectedResults=res.candidates.map(set=>{
          const pts=[];
          set.coords.forEach(p=>{const dc=canvasToDataCoords(p.x,p.y);if(dc)pts.push({x:p.x,y:p.y,dataX:dc.dataX,dataY:dc.dataY,order:pts.length+1});});
          return {name:set.name,color:set.color,points:pts,meta:set.meta,groups:set.groups};
        }).filter(r=>r.points.length>=(mode==='scatter'?1:2));
        previewDims={w,h};
        renderResults();
        renderPreview();
        if(!detectedResults.length){setStatus('Pixels were found, but no valid calibrated points could be created. Check axis calibration.');return;}
        const g=res.info&&res.info.grid, gridTxt=g?` Grid suppression removed ${g.lines} straight H/V line(s).`:'';
        setStatus(`Found ${detectedResults.length} candidate dataset(s).${gridTxt} Each swatch is the opposite of its line’s own color; rename each dataset and adjust its color if you like, then click “Add Named Datasets”.`+(res.truncated?` Note: ${res.total} markers were found but only ${num('cd-points',100)} are kept; raise “Maximum marker points” to keep all.`:''));
      } catch(err) {
        console.error('Detection failed',err);setStatus(`Detection failed: ${err.message||err}`);
      } finally {showSpinner(false);ready();}
    },30);
  });

  /* ---------- add to project ---------- */
  addBtn.addEventListener('click',()=>{
    if(!detectedResults.length)return;
    if(!isCalibrated){setStatus('Axes are no longer calibrated. Re-calibrate, then add the datasets.');return;}
    const existingNames=new Set(lines.map(l=>l.name));
    const additions=[];
    detectedResults.forEach((r,index)=>{
      // Recompute data values now, so a re-calibration after detection cannot leave stale numbers.
      const pts=[];
      r.points.forEach(p=>{const dc=canvasToDataCoords(p.x,p.y);if(dc)pts.push({x:p.x,y:p.y,dataX:dc.dataX,dataY:dc.dataY,order:pts.length+1});});
      if(!pts.length)return;
      const base=(r.name||'').trim()||`Detected Dataset ${index+1}`;
      let name=base,suffix=2;while(existingNames.has(name))name=`${base} (${suffix++})`;
      existingNames.add(name);
      additions.push({name,color:r.color,points:pts,sorted:false,orderCounter:pts.length});
    });
    if(!additions.length){setStatus('No valid datasets to add.');return;}
    lines.push(...additions);currentLineIndex=lines.length-1;
    saveState();                                           // snapshot AFTER the change so Undo removes the datasets
    updateLineSelect();updatePreview();updateButtonStates();draw();
    const n=additions.length;
    clearDetection();                                      // datasets now draw themselves in their own colors
    setStatus(`Added ${n} dataset(s) with their chosen colors. Change the active dataset from Line Management.`);
  });

  ready();
})();
