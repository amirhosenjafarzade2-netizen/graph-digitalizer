/* Graph Digitizer Pro — spline curve tracer (pure logic, no DOM).
 *
 * Used by digitizer-curve-detector.js ("Curves - spline trace" mode).
 *
 *  1. Straight-line filter: pixels lying on long, nearly horizontal / vertical runs
 *     (within a tolerance angle, default 5 deg) are treated as grid / axes.
 *     Gray ones are removed, coloured ones are only down-weighted (unless "strict").
 *  2. Pixels are grouped by colour. Each colour is traced separately.
 *  3. Coarse path: dynamic programming over image columns (rows for steep curves).
 *     Candidates are runs of matching pixels, weighted by colour consistency.
 *     Gaps (crossing lines) are bridged.
 *  4. The coarse path becomes a smoothing spline. Then twice: search pixels across the spline
 *     (like Grid Suppress), choose the candidates that are close to the spline AND consistent
 *     with their neighbours AND colour-consistent, drop outliers, bridge gaps, re-smooth.
 *  5. Broken pieces of one colour are re-joined across straight (axis-aligned) stretches that
 *     were removed in step 1 if the original image really has pixels there (plateaus).
 *
 * Exposes: window.CurveTracer = { run, suppressAligned, axisAligned, colorClusters }
 */
(() => {
  'use strict';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const GRAY_SAT = 40;       // below this saturation a pixel counts as "gray"
  const SOFT = 0.35;         // weight of coloured straight-line pixels
  const hexRgb = hex => { const n = parseInt(String(hex).replace('#', ''), 16); return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 }; };
  const rgbHex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  const smoother = () => {
    if (typeof window !== 'undefined' && window.DigitizerSmoother) return window.DigitizerSmoother;
    try { return require('./digitizer-smoother.js'); } catch (e) { return null; }
  };

  /* ---------------- geometry helpers ---------------- */
  function pathLen(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y); return L; }

  function resampleN(pts, n) {
    if (pts.length < 2 || n < 2) return pts.slice();
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
    const total = cum[cum.length - 1];
    if (!(total > 0)) return [pts[0], pts[pts.length - 1]];
    const out = []; let j = 1;
    for (let k = 0; k < n; k++) {
      const t = total * k / (n - 1);
      while (j < pts.length - 1 && cum[j] < t) j++;
      const seg = cum[j] - cum[j - 1] || 1;
      const u = clamp((t - cum[j - 1]) / seg, 0, 1);
      out.push({ x: pts[j - 1].x + u * (pts[j].x - pts[j - 1].x), y: pts[j - 1].y + u * (pts[j].y - pts[j - 1].y) });
    }
    return out;
  }

  function smoothPts(pts, sigma, n) {
    const sm = smoother();
    if (!sm) return pts;
    const r = sm.smoothPath(pts, { method: 'spline', sigma, keepEnds: true, corners: false, cornerAngle: 45, maxDev: 0, despike: false, n });
    return r ? r.points : pts;
  }

  /* ---------------- 1. straight-line (horizontal / vertical +- tol) filter ---------------- */
  /** Flags (1) mask pixels that sit on a long straight run within tolDeg of horizontal or vertical. */
  function axisAligned(mask, w, h, b, tolDeg, minH, minV) {
    const out = new Uint8Array(mask.length);
    const t = Math.tan(Math.max(0, tolDeg) * Math.PI / 180);
    const GAP = 3;
    const pass = (vertical, minLen) => {
      const U = (vertical ? b.maxY - b.minY : b.maxX - b.minX) + 1;
      const V = (vertical ? b.maxX - b.minX : b.maxY - b.minY) + 1;
      const u0 = vertical ? b.minY : b.minX, v0 = vertical ? b.minX : b.minY, vMax = v0 + V - 1;
      if (U < minLen) return;
      const ind = (uu, vv) => vertical ? (u0 + uu) * w + vv : vv * w + (u0 + uu);
      const sides = Math.min(8, Math.ceil(t * minLen / 2));
      for (let k = -sides; k <= sides; k++) {
        const s = sides ? k / sides * t : 0;
        const cLo = Math.floor(v0 - Math.max(0, s) * (U - 1)) - 1;
        const cHi = Math.ceil(vMax - Math.min(0, s) * (U - 1)) + 1;
        for (let c = cLo; c <= cHi; c++) {
          let runStart = -1, lastOn = -1, onCnt = 0;
          const finish = () => {
            const len = lastOn - runStart + 1;
            if (len < minLen || onCnt < 0.8 * len) return;
            for (let uu = runStart; uu <= lastOn; uu++) {
              const vv = Math.floor(c + s * uu + 0.5);
              for (let dv = -1; dv <= 1; dv++) {
                const v = vv + dv;
                if (v < v0 || v > vMax) continue;
                const id = ind(uu, v);
                if (mask[id]) out[id] = 1;
              }
            }
          };
          for (let uu = 0; uu < U; uu++) {
            const vv = Math.floor(c + s * uu + 0.5);
            let on = false;
            if (vv >= v0 && vv <= vMax) {
              on = mask[ind(uu, vv)] > 0 || (vv > v0 && mask[ind(uu, vv - 1)] > 0) || (vv < vMax && mask[ind(uu, vv + 1)] > 0);
            }
            if (on) { if (runStart < 0) { runStart = uu; onCnt = 0; } lastOn = uu; onCnt++; }
            else if (runStart >= 0 && uu - lastOn > GAP) { finish(); runStart = -1; }
          }
          if (runStart >= 0) finish();
        }
      }
    };
    pass(false, minH);
    pass(true, minV);
    return out;
  }

  /** Applies the filter to `mask` in place: gray -> removed, coloured -> value 2 (soft) unless o.strict. */
  function suppressAligned(data, mask, w, h, b, o) {
    const pw = b.maxX - b.minX + 1, ph = b.maxY - b.minY + 1;
    const minH = Math.max(24, Math.floor(pw * o.runFrac)), minV = Math.max(24, Math.floor(ph * o.runFrac));
    const fl = axisAligned(mask, w, h, b, o.tolDeg, minH, minV);
    let removed = 0, soft = 0;
    for (let p = 0; p < mask.length; p++) {
      if (!fl[p] || !mask[p]) continue;
      const i = p * 4;
      const sat = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
      if (o.strict || sat < GRAY_SAT) { mask[p] = 0; removed++; } else { mask[p] = 2; soft++; }
    }
    return { removed, soft };
  }

  /* ---------------- 2. colour clusters (keeps the soft flag) ---------------- */
  function colorClusters(data, mask, sepDist, minSize) {
    const buckets = new Map(); let total = 0;
    for (let p = 0; p < mask.length; p++) {
      if (!mask[p]) continue;
      const i = p * 4, r = data[i], g = data[i + 1], b = data[i + 2], key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let o = buckets.get(key); if (!o) { o = { n: 0, r: 0, g: 0, b: 0 }; buckets.set(key, o); }
      o.n++; o.r += r; o.g += g; o.b += b; total++;
    }
    const list = [...buckets.values()].map(o => ({ n: o.n, r: o.r / o.n, g: o.g / o.n, b: o.b / o.n })).sort((a, b) => b.n - a.n);
    const dist = (a, b) => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
    const minCount = Math.max(minSize, total * 0.003);
    const centers = [];
    for (const b of list) {
      if (b.n < minCount) break;
      if (centers.length < 16 && centers.every(c => dist(c, b) > sepDist)) centers.push({ r: b.r, g: b.g, b: b.b });
    }
    if (!centers.length && list.length) centers.push(list[0]);
    const masks = centers.map(() => new Uint8Array(mask.length));
    for (let p = 0; p < mask.length; p++) {
      if (!mask[p]) continue;
      const i = p * 4, px = { r: data[i], g: data[i + 1], b: data[i + 2] };
      let best = 0, bd = Infinity;
      for (let k = 0; k < centers.length; k++) { const d = dist(centers[k], px); if (d < bd) { bd = d; best = k; } }
      masks[best][p] = mask[p];
    }
    return centers.map((c, k) => ({ color: rgbHex(c.r, c.g, c.b), mask: masks[k] }));
  }

  /** Per-pixel weight: 0 = not part of this colour; 1 = perfect colour match; soft pixels count less. */
  function buildWeights(data, m, center, colorTol) {
    const wm = new Float32Array(m.length);
    const useTol = isFinite(colorTol);
    for (let p = 0; p < m.length; p++) {
      if (!m[p]) continue;
      let wt = m[p] === 2 ? SOFT : 1;
      if (useTol) {
        const i = p * 4;
        const d = Math.hypot(data[i] - center.r, data[i + 1] - center.g, data[i + 2] - center.b);
        wt *= clamp(1.15 - d / colorTol, 0.15, 1);
      }
      wm[p] = wt;
    }
    return wm;
  }

  /* ---------------- 3. coarse path: column DP ---------------- */
  function extractColumns(wm, w, h, b, transpose) {
    const u0 = transpose ? b.minY : b.minX, u1 = transpose ? b.maxY : b.maxX;
    const v0 = transpose ? b.minX : b.minY, v1 = transpose ? b.maxX : b.maxY;
    const nodes = [], colStart = new Int32Array(u1 - u0 + 2), K = 8;
    for (let u = u0; u <= u1; u++) {
      colStart[u - u0] = nodes.length;
      const col = []; let run = null;
      for (let v = v0; v <= v1; v++) {
        const wt = transpose ? wm[u * w + v] : wm[v * w + u];
        if (wt > 0) {
          if (!run) run = { a: v, b: v, sw: 0, swv: 0, gap: 0 };
          run.b = v; run.sw += wt; run.swv += wt * v; run.gap = 0;
        } else if (run && ++run.gap > 1) { col.push(run); run = null; }
      }
      if (run) col.push(run);
      col.sort((p, q) => q.sw - p.sw);
      for (let i = 0; i < col.length && i < K; i++) nodes.push({ u, a: col[i].a, b: col[i].b, sw: col[i].sw, cv: col[i].swv / col[i].sw });
    }
    colStart[u1 - u0 + 1] = nodes.length;
    return { nodes, colStart, u0, u1 };
  }

  function strokeWidth(nodes) {
    const th = nodes.map(n => n.b - n.a + 1).filter(t => t <= 14).sort((a, b) => a - b);
    return th.length ? clamp(th[th.length >> 1], 1.5, 10) : 2;
  }

  function bestChain(ex, strokeW, gapTol) {
    const { nodes, colStart, u0, u1 } = ex, N = nodes.length;
    if (!N) return null;
    const dp = new Float64Array(N), prev = new Int32Array(N).fill(-1);
    let best = -1, bestV = -Infinity;
    for (let u = u0; u <= u1; u++) {
      const cs = colStart[u - u0], ce = colStart[u - u0 + 1];
      for (let q = cs; q < ce; q++) {
        const nq = nodes[q]; let bv = 0, bp = -1;
        for (let g = 0; g <= gapTol; g++) {
          const up = u - 1 - g; if (up < u0) break;
          const ps = colStart[up - u0], pe = colStart[up - u0 + 1];
          const allowed = 4 + 3 * (g + 1);
          for (let p = ps; p < pe; p++) {
            const np = nodes[p];
            const d = Math.max(0, Math.max(np.a, nq.a) - Math.min(np.b, nq.b) - 1);
            if (d > allowed) continue;
            const val = dp[p] - 0.7 * g - 0.35 * (d / 3) * (d / 3);
            if (val > bv) { bv = val; bp = p; }
          }
        }
        dp[q] = bv + Math.min(1, nq.sw / (0.7 * strokeW)); prev[q] = bp;
        if (dp[q] > bestV) { bestV = dp[q]; best = q; }
      }
    }
    if (best < 0) return null;
    const chain = [];
    for (let q = best; q >= 0; q = prev[q]) chain.push(nodes[q]);
    chain.reverse();
    return { chain, score: bestV };
  }

  /* ---------------- 4. spline refinement across the curve ---------------- */
  function refinePass(S, wm, w, h, band, strokeW) {
    const L = pathLen(S);
    const m = Math.max(8, Math.min(4000, Math.round(L / 1.5) + 1));
    const sp = resampleN(S, m);
    const nrm = sp.map((p, i) => {
      const a = sp[Math.max(0, i - 1)], c = sp[Math.min(m - 1, i + 1)];
      const tx = c.x - a.x, ty = c.y - a.y, len = Math.hypot(tx, ty) || 1;
      return { nx: -ty / len, ny: tx / len };
    });
    const STEP = 0.5, FB = 0.8, C = 2.5, need = 0.7 * strokeW;
    const cands = sp.map((p, k) => {
      const list = []; let run = null, gap = 0;
      const close = () => {
        if (run && run.sw > 0) {
          const off = run.swS / run.sw, thick = run.sw * STEP;
          list.push({ off, cost: 0.9 * (off / band) * (off / band) + 0.6 * (1 - Math.min(1, thick / need)), fb: false });
        }
        run = null; gap = 0;
      };
      for (let s = -band; s <= band + 1e-6; s += STEP) {
        const px = Math.floor(p.x + nrm[k].nx * s), py = Math.floor(p.y + nrm[k].ny * s);
        const wt = (px < 0 || py < 0 || px >= w || py >= h) ? 0 : wm[py * w + px];
        if (wt > 0) { if (!run) run = { sw: 0, swS: 0 }; run.sw += wt; run.swS += wt * s; gap = 0; }
        else if (run && ++gap > 2) close();
      }
      close();
      list.sort((a, b) => a.cost - b.cost);
      const top = list.slice(0, 6); top.push({ off: 0, cost: FB, fb: true });
      return top;
    });
    // DP: close to the spline, consistent with neighbours
    const acc = [cands[0].map(c => c.cost)], back = [[]];
    for (let i = 1; i < m; i++) {
      const row = [], bk = [];
      cands[i].forEach(c => {
        let best = Infinity, arg = 0;
        cands[i - 1].forEach((pc, j) => {
          const v = acc[i - 1][j] + C * ((c.off - pc.off) / band) * ((c.off - pc.off) / band);
          if (v < best) { best = v; arg = j; }
        });
        row.push(best + c.cost); bk.push(arg);
      });
      acc.push(row); back.push(bk);
    }
    let idx = 0, bestEnd = Infinity;
    acc[m - 1].forEach((v, j) => { if (v < bestEnd) { bestEnd = v; idx = j; } });
    const pick = new Array(m);
    for (let i = m - 1; i >= 0; i--) { pick[i] = cands[i][idx]; idx = back[i][idx] || 0; }
    const off = pick.map(c => c.off), lock = pick.map(c => !c.fb);
    // outliers: a locked point must agree with the median offset of its locked neighbours
    const stepLen = L / Math.max(1, m - 1) || 1, W = Math.max(5, Math.round(25 / stepLen)), thr = Math.max(2, 0.3 * band);
    for (let it = 0; it < 3; it++) {
      const drop = [];
      for (let i = 0; i < m; i++) {
        if (!lock[i]) continue;
        const vals = [];
        for (let j = Math.max(0, i - W); j <= Math.min(m - 1, i + W); j++) if (lock[j] && j !== i) vals.push(off[j]);
        if (vals.length < 3) continue;
        vals.sort((a, b) => a - b);
        const med = vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;
        if (Math.abs(off[i] - med) > thr) drop.push(i);
      }
      if (!drop.length) break;
      drop.forEach(i => { lock[i] = false; });
    }
    // bridge gaps
    const prv = new Array(m).fill(-1), nxt = new Array(m).fill(-1);
    for (let i = 0, l = -1; i < m; i++) { if (lock[i]) l = i; prv[i] = l; }
    for (let i = m - 1, n = -1; i >= 0; i--) { if (lock[i]) n = i; nxt[i] = n; }
    let locked = 0;
    const points = sp.map((p, i) => {
      if (lock[i]) locked++;
      else {
        const a = prv[i], c = nxt[i];
        if (a >= 0 && c >= 0) off[i] = off[a] + (off[c] - off[a]) * (i - a) / (c - a);
        else if (a >= 0) off[i] = off[a];
        else if (c >= 0) off[i] = off[c];
        else off[i] = 0;
      }
      return { x: clamp(p.x + nrm[i].nx * off[i], 0, w - 0.01), y: clamp(p.y + nrm[i].ny * off[i], 0, h - 0.01) };
    });
    return { points, locked, total: m };
  }

  /** Finds the best curve in the weight map. Returns { S (dense spline), strokeW, locked, total } or null. */
  function traceOne(wm, w, h, b, o) {
    const attempt = tr => {
      const ex = extractColumns(wm, w, h, b, tr);
      if (!ex.nodes.length) return null;
      const sw = strokeWidth(ex.nodes);
      const bc = bestChain(ex, sw, o.gapTol);
      if (!bc || bc.chain.length < 3) return null;
      const pts = bc.chain.map(n => tr ? { x: n.cv + 0.5, y: n.u + 0.5 } : { x: n.u + 0.5, y: n.cv + 0.5 });
      return { pts, chain: bc.chain, strokeW: sw };
    };
    const extent = pts => {
      let a = Infinity, c = -Infinity, d = Infinity, e = -Infinity;
      pts.forEach(p => { if (p.x < a) a = p.x; if (p.x > c) c = p.x; if (p.y < d) d = p.y; if (p.y > e) e = p.y; });
      return { dx: c - a, dy: e - d };
    };
    let r = attempt(false);
    if (!r) return null;
    let ext = extent(r.pts);
    if (ext.dy > 1.5 * ext.dx) { const r2 = attempt(true); if (r2) { r = r2; ext = extent(r.pts); } }
    const span = Math.max(ext.dx, ext.dy);
    if (Math.hypot(ext.dx, ext.dy) < o.minLen || r.chain.length < 0.4 * span) return null;

    const n1 = clamp(Math.round(pathLen(r.pts) / 1.5) + 1, 8, 5000);
    let S = smoothPts(r.pts, Math.max(o.smooth, 4), n1);
    const bands = [clamp(3 * r.strokeW + 3, 6, 24), clamp(1.5 * r.strokeW + 2, 3, 10)];
    let stat = { locked: 0, total: 1 };
    bands.forEach((band, i) => {
      const R = refinePass(S, wm, w, h, band, r.strokeW);
      stat = R;
      S = smoothPts(R.points, i === bands.length - 1 ? o.smooth : Math.max(o.smooth, 3), R.points.length);
    });
    return { S, strokeW: r.strokeW, locked: stat.locked, total: stat.total };
  }

  /** Collect the pixels of the curve (radius r) and wipe a wider halo (r+2) so nothing is traced twice. */
  function stampCurve(S, r, wm, claimed, stamp, serial, w, h) {
    const pts = resampleN(S, Math.max(2, Math.round(pathLen(S)) + 1));
    const pixels = [], rr = r + 2;
    const each = (rad, fn) => pts.forEach(p => {
      const cx = Math.floor(p.x), cy = Math.floor(p.y);
      for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
        if (dx * dx + dy * dy > rad * rad) continue;
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        fn(y * w + x);
      }
    });
    each(r, idx => { if (wm[idx] > 0 && stamp[idx] !== serial) { stamp[idx] = serial; pixels.push(idx); } });
    each(rr, idx => { wm[idx] = 0; claimed[idx] = 1; });
    return pixels;
  }

  /* ---------------- 5. re-join pieces across removed straight stretches ---------------- */
  function tryMerge(curves, raw, w, h, tolDeg, maxBridge) {
    const covered = (a, c) => {
      const d = Math.hypot(c.x - a.x, c.y - a.y), n = Math.max(2, Math.round(d));
      let hit = 0;
      for (let i = 0; i <= n; i++) {
        const x = Math.floor(a.x + (c.x - a.x) * i / n), y = Math.floor(a.y + (c.y - a.y) * i / n);
        let ok = false;
        for (let dy = -1; dy <= 1 && !ok; dy++) for (let dx = -1; dx <= 1 && !ok; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && raw[yy * w + xx]) ok = true;
        }
        if (ok) hit++;
      }
      return hit / (n + 1);
    };
    const outward = (S, atEnd) => {
      const k = Math.min(10, S.length - 1);
      const p = atEnd ? S[S.length - 1] : S[0], q = atEnd ? S[S.length - 1 - k] : S[k];
      return { x: p.x - q.x, y: p.y - q.y };
    };
    const cosBetween = (u, v) => (u.x * v.x + u.y * v.y) / ((Math.hypot(u.x, u.y) * Math.hypot(v.x, v.y)) || 1);
    let again = true;
    while (again) {
      again = false;
      for (let i = 0; i < curves.length && !again; i++) for (let j = i + 1; j < curves.length && !again; j++) {
        for (const ei of [false, true]) for (const ej of [false, true]) {
          if (again) break;
          const A = curves[i].S, B = curves[j].S;
          const pa = ei ? A[A.length - 1] : A[0], pb = ej ? B[B.length - 1] : B[0];
          const dx = pb.x - pa.x, dy = pb.y - pa.y, dist = Math.hypot(dx, dy);
          if (dist < 1 || dist > maxBridge) continue;
          if (cosBetween(outward(A, ei), { x: dx, y: dy }) < 0.8) continue;
          if (cosBetween(outward(B, ej), { x: -dx, y: -dy }) < 0.8) continue;
          if (covered(pa, pb) < 0.85) continue;
          const A2 = ei ? A.slice() : A.slice().reverse();
          const B2 = ej ? B.slice().reverse() : B.slice();
          const seg = [], n = Math.round(dist);
          for (let t = 1; t < n; t++) seg.push({ x: pa.x + dx * t / n, y: pa.y + dy * t / n });
          curves[i] = { S: A2.concat(seg, B2), pixels: curves[i].pixels.concat(curves[j].pixels), locked: curves[i].locked + curves[j].locked, total: curves[i].total + curves[j].total };
          curves.splice(j, 1);
          again = true;
        }
      }
    }
  }

  /** Extend curve ends along near-horizontal / vertical stretches that step 1 removed (plateaus, steps). */
  function extendEnds(curves, raw, data, w, h, b, c, colorTol, tolDeg) {
    const near = (x, y) => {
      if (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY || !raw[y * w + x]) return false;
      const i = (y * w + x) * 4;
      return Math.hypot(data[i] - c.r, data[i + 1] - c.g, data[i + 2] - c.b) <= Math.max(40, colorTol);
    };
    const lim = Math.sin((tolDeg + 30) * Math.PI / 180);
    curves.forEach(cv => {
      [false, true].forEach(atEnd => {
        const S = cv.S, k = Math.min(10, S.length - 1);
        const p = atEnd ? S[S.length - 1] : S[0], q = atEnd ? S[S.length - 1 - k] : S[k];
        let ox = p.x - q.x, oy = p.y - q.y; const len = Math.hypot(ox, oy) || 1; ox /= len; oy /= len;
        const horiz = Math.abs(oy) <= lim && Math.abs(ox) > Math.abs(oy);
        const vert = !horiz && Math.abs(ox) <= lim && Math.abs(oy) > Math.abs(ox);
        if (!horiz && !vert) return;
        const dir = horiz ? Math.sign(ox) : Math.sign(oy);
        let u = Math.round(horiz ? p.x : p.y), v = horiz ? p.y : p.x, miss = 0;
        const ext = [];
        for (let step = 0; step < 4000; step++) {
          u += dir;
          let sum = 0, cnt = 0;
          for (let dv = -2; dv <= 2; dv++) {
            const vv = Math.round(v) + dv, x = horiz ? u : vv, y = horiz ? vv : u;
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            if (near(x, y)) { sum += vv; cnt++; }
          }
          if (!cnt) { if (++miss > 3) break; ext.push(horiz ? { x: u + 0.5, y: v + 0.5 } : { x: v + 0.5, y: u + 0.5 }); continue; }
          miss = 0; v = 0.7 * v + 0.3 * (sum / cnt + 0.5);
          ext.push(horiz ? { x: u + 0.5, y: v } : { x: v, y: u + 0.5 });
        }
        for (let i = 0; i < miss && ext.length; i++) ext.pop();
        if (ext.length < 4) return;
        cv.S = atEnd ? S.concat(ext) : ext.reverse().concat(S);
      });
    });
  }

  /* ---------------- main entry ---------------- */
  /**
   * @param imageData {data,width,height}
   * @param mask Uint8Array foreground mask (modified in place)
   * @param o { bounds, orient:{enabled,tolDeg,runFrac,strict}, split, singleColor, sepDist, minSize, ignoreGray,
   *            minLen, n, gapTol, smooth, colorTol }
   * @returns { curves:[{color, points, pixels, locked, total}], removed, soft }
   */
  function run(imageData, mask, o) {
    const { data, width: w, height: h } = imageData;
    const b = o.bounds || { minX: 0, maxX: w - 1, minY: 0, maxY: h - 1 };
    const raw = Uint8Array.from(mask);
    let rem = { removed: 0, soft: 0 };
    if (o.orient && o.orient.enabled) rem = suppressAligned(data, mask, w, h, b, o.orient);

    const clusters = o.singleColor ? [{ color: o.singleColor, mask }] : colorClusters(data, mask, o.split ? o.sepDist : 1e9, o.minSize);
    const claimed = new Uint8Array(w * h), stamp = new Int32Array(w * h);
    let serial = 0;
    const results = [];
    const to = { gapTol: o.gapTol, minLen: o.minLen, smooth: o.smooth };

    for (const cl of clusters) {
      const c = hexRgb(cl.color);
      if (!o.singleColor && o.ignoreGray && o.split) {
        const sat = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b), lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
        if (sat < 30 && lum > 110) continue;
      }
      const m = cl.mask;
      for (let p = 0; p < m.length; p++) if (claimed[p]) m[p] = 0;
      const wm = buildWeights(data, m, c, (o.split || o.singleColor) ? o.colorTol : Infinity);
      const curves = [];
      for (let it = 0; it < 8; it++) {
        const t = traceOne(wm, w, h, b, to);
        if (!t) break;
        serial++;
        const r = clamp(Math.ceil(t.strokeW / 2) + 1, 1, 8);
        const pixels = stampCurve(t.S, r, wm, claimed, stamp, serial, w, h);
        curves.push({ S: t.S, pixels, locked: t.locked, total: t.total });
      }
      if (o.orient && o.orient.enabled) extendEnds(curves, raw, data, w, h, b, c, o.colorTol, o.orient.tolDeg);
      if (curves.length > 1) tryMerge(curves, raw, w, h, o.orient ? o.orient.tolDeg : 5, 0.6 * (b.maxX - b.minX + 1));
      // drop curves that mostly lie on top of a longer one of the same colour
      curves.sort((a, c2) => pathLen(c2.S) - pathLen(a.S));
      const kept = [];
      curves.forEach(cv => {
        const P = resampleN(cv.S, 40);
        const dup = kept.some(k => {
          const K = resampleN(k.S, Math.max(50, Math.round(pathLen(k.S) / 2)));
          let near = 0;
          P.forEach(p => { for (let i = 0; i < K.length; i++) if (Math.abs(K[i].x - p.x) < 4 && Math.abs(K[i].y - p.y) < 4) { near++; break; } });
          return near > 0.6 * P.length;
        });
        if (!dup) kept.push(cv);
      });
      kept.forEach(cv => results.push({
        color: cl.color,
        points: resampleN(cv.S, clamp(o.n, 2, 5000)).map(p => ({ x: p.x, y: p.y })),
        pixels: cv.pixels, locked: cv.locked, total: cv.total
      }));
      if (results.length >= 40) break;
    }
    results.sort((a, b) => a.points[0].x - b.points[0].x || a.points[0].y - b.points[0].y);
    return { curves: results, removed: rem.removed, soft: rem.soft };
  }

  const api = { run, suppressAligned, axisAligned, colorClusters };
  if (typeof window !== 'undefined') window.CurveTracer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
