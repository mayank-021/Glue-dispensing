import React from 'react';

export const SPC_KEY = 'spcDotQuality';
const SPC_MAX_JOBS = 60;

export function idwCorrect(x, y, vectors, power = 2) {
  if (!vectors || !vectors.length) return { dx: 0, dy: 0 };
  let wdx = 0, wdy = 0, wsum = 0;
  for (const v of vectors) {
    const d2 = (x - v.x) * (x - v.x) + (y - v.y) * (y - v.y);
    if (d2 < 1e-6) return { dx: v.dx, dy: v.dy };
    const w = 1 / Math.pow(d2, power);
    wdx += w * v.dx; wdy += w * v.dy; wsum += w;
  }
  return { dx: wdx / wsum, dy: wdy / wsum };
}

export function spcLoad() {
  try { return JSON.parse(localStorage.getItem(SPC_KEY) || '{"jobs":[]}'); }
  catch { return { jobs: [] }; }
}

export function spcAppend(dotResults, totalPads) {
  if (!dotResults || dotResults.length === 0) return;
  const data = spcLoad();
  const passed = dotResults.filter(r => r.passed).length;
  const diams = dotResults.filter(r => r.diameter_mm > 0).map(r => r.diameter_mm);
  data.jobs = [...data.jobs, {
    jobId: new Date().toISOString(), date: new Date().toLocaleDateString(), totalPads,
    checked: dotResults.length, passed, failed: dotResults.length - passed,
    passRate: passed / dotResults.length,
    avgDiameter: diams.length ? diams.reduce((a, b) => a + b, 0) / diams.length : null,
    minDiameter: diams.length ? Math.min(...diams) : null,
  }].slice(-SPC_MAX_JOBS);
  localStorage.setItem(SPC_KEY, JSON.stringify(data));
}

export function parsePnpCsv(text, filename = '') {
  const lines = text.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#'));
  if (lines.length < 2) return [];
  const delim = lines[0].includes('\t') ? '\t' : ',';
  const headers = lines[0].split(delim).map(h => h.trim().replace(/^"|"$/g, '').toLowerCase());
  const findCol = (...names) => names.reduce((found, name) => found >= 0 ? found : headers.findIndex(h => h.includes(name)), -1);
  const colRef = findCol('ref', 'designator', 'reference');
  const colX = findCol('pos x', 'mid x', 'posx', 'x');
  const colY = findCol('pos y', 'mid y', 'posy', 'y');
  const colPkg = findCol('package', 'footprint', 'pattern', 'pkg', 'value', 'val');
  const colVal = findCol('value', 'val', 'comment');
  const colSide = findCol('side', 'layer');
  const colRot = findCol('rot', 'rotation', 'angle');
  if (colX < 0 || colY < 0) return [];
  const fn = filename.toLowerCase();
  const filenameSide = fn.includes('bot') || fn.includes('back') || fn.includes('-b.') || fn.includes('_b.') ? 'bottom' : 'top';
  const parseNum = s => parseFloat(String(s).replace(/[^\d.\-]/g, '') || '0');
  const resolveSide = raw => {
    if (!raw) return filenameSide;
    const r = raw.toLowerCase().trim();
    if (r === 'f.cu' || r === 'f' || r === 'front' || r === 'top') return 'top';
    if (r === 'b.cu' || r === 'b' || r === 'back' || r.includes('bot')) return 'bottom';
    return filenameSide;
  };
  return lines.slice(1).map((line, i) => {
    const cols = line.split(delim).map(c => c.trim().replace(/^"|"$/g, ''));
    const x = parseNum(cols[colX]), y = parseNum(cols[colY]);
    if (isNaN(x) || isNaN(y)) return null;
    return { id: colRef >= 0 ? cols[colRef] : `C${i + 1}`, x, y,
      pkg: colPkg >= 0 ? cols[colPkg] : '',
      val: colVal >= 0 ? cols[colVal] : '',
      side: resolveSide(colSide >= 0 ? cols[colSide] : null),
      rotation: colRot >= 0 ? parseNum(cols[colRot]) : 0 };
  }).filter(Boolean);
}

/**
 * Parse a Marlin/Printrbot `.ldp` solder-paste dispensing file to extract exact
 * RefDes -> pad coordinates and pad area (ignores machine G-code commands).
 * Returns { components, ldpMap, padCount }.
 */
export function parseLdpFile(text, filename = '') {
  if (!text) return { components: [], ldpMap: new Map(), padCount: 0 };
  const fn = filename.toLowerCase();
  const side = fn.includes('bot') || fn.includes('back') || fn.includes('-b.') || fn.includes('_b.') ? 'bottom' : 'top';
  const lines = text.split(/\r?\n/);

  const ldpMap = new Map();
  let current = null; // { id, padNum, x, y, areaMm2 }
  let padCount = 0;

  const commitCurrent = () => {
    if (!current || !current.id || !Number.isFinite(current.x) || !Number.isFinite(current.y)) return;
    const key = current.id.toUpperCase();
    const estSide = current.areaMm2 > 0 ? Math.max(0.4, Math.sqrt(current.areaMm2)) : 0.7;
    if (!ldpMap.has(key)) ldpMap.set(key, []);
    ldpMap.get(key).push({
      id: current.id,
      padNum: current.padNum,
      x: current.x,
      y: current.y,
      width: estSide,
      height: estSide,
      areaMm2: current.areaMm2 || 0,
      side,
    });
    padCount++;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const compMatch = line.match(/\(\s*--\s*component\s+([^,\s)]+)\s*,\s*pad\s+(\d+)\s*--\s*\)/i);
    if (compMatch) {
      commitCurrent();
      current = { id: compMatch[1].trim(), padNum: parseInt(compMatch[2], 10), x: null, y: null, areaMm2: 0 };
      continue;
    }

    if (!current) continue;

    if (/^G[01]\b/i.test(line) && current.x === null) {
      const xm = line.match(/\bX(-?\d+(?:\.\d+)?)/i);
      const ym = line.match(/\bY(-?\d+(?:\.\d+)?)/i);
      if (xm && ym) {
        current.x = parseFloat(xm[1]);
        current.y = parseFloat(ym[1]);
      }
      continue;
    }

    const areaMatch = line.match(/area\s+(\d+(?:\.\d+)?)\s*mm\^?2/i);
    if (areaMatch) {
      current.areaMm2 = parseFloat(areaMatch[1]) || 0;
    }
  }
  commitCurrent();

  const components = [];
  for (const [key, ldpPads] of ldpMap.entries()) {
    const bbox = computePadsBoundingBox(ldpPads, { purpose: 'outline' });
    if (!bbox) continue;
    let rotation = 0;
    if (ldpPads.length === 2) {
      const dx = Math.abs(ldpPads[0].x - ldpPads[1].x);
      const dy = Math.abs(ldpPads[0].y - ldpPads[1].y);
      if (dy > dx * 1.5) rotation = 90;
    }
    components.push({
      id: ldpPads[0].id || key,
      componentIdentifier: ldpPads[0].id || key,
      x: bbox.x,
      y: bbox.y,
      width: bbox.width,
      height: bbox.height,
      rotation,
      side,
      pkg: '',
      val: 'LDP',
      memberPads: ldpPads,
      padCount: ldpPads.length,
      sizeSource: 'ldp',
      centerMethod: 'ldp',
    });
  }

  return { components, ldpMap, padCount };
}

/**
 * Lock Gerber pads to components using exact `.ldp` pad coordinates so neighbors
 * never steal each other's pads. Falls back to `.ldp` pad if no Gerber pad is within tolerance.
 */
export function matchGerberPadsToLdp(ldpMap, gerberPads, offsetX = 0, offsetY = 0, flipY = false, tolMm = 0.65) {
  const result = new Map();
  if (!ldpMap || ldpMap.size === 0) return result;
  const claimed = new Set();

  for (const [key, ldpPads] of ldpMap.entries()) {
    const matched = [];
    for (const lp of ldpPads) {
      const tx = lp.x + offsetX;
      const ty = (flipY ? -lp.y : lp.y) + offsetY;
      let bestIdx = -1;
      let bestDist = tolMm;
      if (Array.isArray(gerberPads)) {
        for (let i = 0; i < gerberPads.length; i++) {
          if (claimed.has(i)) continue;
          const gp = gerberPads[i];
          if (!gp || typeof gp.x !== 'number' || typeof gp.y !== 'number') continue;
          if (gp.side && lp.side && gp.side !== lp.side && gp.side !== 'all') continue;
          const d = Math.hypot(gp.x - tx, gp.y - ty);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
      }
      if (bestIdx >= 0) {
        claimed.add(bestIdx);
        matched.push(gerberPads[bestIdx]);
      } else {
        matched.push({ ...lp, x: tx, y: ty });
      }
    }
    if (matched.length > 0) {
      result.set(key, matched);
    }
  }
  return result;
}

export function detectDnpComponents(comps) {
  const dnpKeywords = ['dnp', 'do not place', 'no fit', 'not fit', 'nf', 'nc', 'nm', 'x'];
  return new Set(comps.filter(c => {
    if (/^(fid|f\d+|fd\d+)/i.test(c.id || '') || /fiducial/i.test(c.pkg || '') || /fiducial/i.test(c.val || '') || /fid/i.test(c.desc || '')) return true;
    const pkg = (c.pkg || '').toLowerCase().trim();
    const val = (c.val || '').toLowerCase().trim();
    if (pkg === '' && val === '') return true;
    return dnpKeywords.some(kw => pkg === kw || pkg.startsWith(kw + ' ') || val === kw || val.startsWith(kw + ' '));
  }).map(c => c.id));
}

export function autoComputePnpOffset(csvComponents, appFiducials, toleranceMm = 5) {
  const isFid = c => /^(fid|f\d+|fd\d+)/i.test(c.id || '') || /fiducial/i.test(c.pkg || '') || /fiducial/i.test(c.val || '') || /fid/i.test(c.desc || '');
  const csvFids = csvComponents.filter(isFid);
  const appDesign = (appFiducials || [])
    .map(f => f.design ? f.design : (typeof f.x === 'number' && typeof f.y === 'number' ? { x: f.x, y: f.y } : null))
    .filter(Boolean);
  if (!csvFids.length || !appDesign.length) return null;

  let bestScore = 0, bestOffset = null;

  for (const flipY of [false, true]) {
    for (const cf of csvFids) {
      const cfY = flipY ? -cf.y : cf.y;
      for (const af of appDesign) {
        const candDx = af.x - cf.x;
        const candDy = af.y - cfY;
        let sumDx = 0, sumDy = 0, matches = 0;
        for (const cf2 of csvFids) {
          const cf2Y = flipY ? -cf2.y : cf2.y;
          const sx = cf2.x + candDx;
          const sy = cf2Y + candDy;
          let minDist = Infinity, bestAf = null;
          for (const af2 of appDesign) {
            const d = Math.hypot(af2.x - sx, af2.y - sy);
            if (d < minDist) { minDist = d; bestAf = af2; }
          }
          if (minDist < toleranceMm) {
            sumDx += bestAf.x - cf2.x;
            sumDy += bestAf.y - cf2Y;
            matches++;
          }
        }
        if (matches > bestScore) {
          bestScore = matches;
          bestOffset = { x: sumDx / matches, y: sumDy / matches, flipY, matches };
        }
      }
    }
  }
  return bestOffset;
}

export function classifyDotPattern(pkg) {
  if (!pkg) return 'outline';
  return 'outline';
}

export const PACKAGE_DIMENSIONS = {
  // Standard chip passives (mm)
  '0201': { width: 0.6, height: 0.3 },
  '0402': { width: 1.0, height: 0.5 },
  '0603': { width: 1.6, height: 0.8 },
  '0805': { width: 2.0, height: 1.25 },
  '1206': { width: 3.2, height: 1.6 },
  '1210': { width: 3.2, height: 2.5 },
  '1812': { width: 4.5, height: 3.2 },
  '2010': { width: 5.0, height: 2.5 },
  '2512': { width: 6.3, height: 3.2 },
  // Transistors & Diodes
  'sot23': { width: 2.9, height: 1.6 },
  'sot-23': { width: 2.9, height: 1.6 },
  'sot89': { width: 4.5, height: 2.5 },
  'sot-89': { width: 4.5, height: 2.5 },
  'sot223': { width: 6.5, height: 3.5 },
  'sot-223': { width: 6.5, height: 3.5 },
  'sod123': { width: 2.7, height: 1.6 },
  'sod-123': { width: 2.7, height: 1.6 },
  'sod323': { width: 1.7, height: 1.25 },
  'sod-323': { width: 1.7, height: 1.25 },
  'sma': { width: 4.5, height: 2.6 },
  'smb': { width: 5.4, height: 3.6 },
  'smc': { width: 7.9, height: 5.9 },
  // Optocouplers / SOP-4 style (VO1 footprints)
  'sop-4': { width: 4.6, height: 6.5 },
  'sop4': { width: 4.6, height: 6.5 },
  'so-4': { width: 4.6, height: 6.5 },
  'so4': { width: 4.6, height: 6.5 },
  // IC packages
  'soic-8': { width: 4.9, height: 3.9 },
  'soic8': { width: 4.9, height: 3.9 },
  'so-8': { width: 4.9, height: 3.9 },
  'soic-14': { width: 8.65, height: 3.9 },
  'soic-16': { width: 9.9, height: 3.9 },
  'tssop-8': { width: 3.0, height: 4.4 },
  'tssop-14': { width: 5.0, height: 4.4 },
  'tssop-16': { width: 5.0, height: 4.4 },
  'qfn-16': { width: 4.0, height: 4.0 },
  'qfn-20': { width: 4.0, height: 4.0 },
  'qfn-28': { width: 5.0, height: 5.0 },
  'qfn-32': { width: 5.0, height: 5.0 },
  'lqfp-32': { width: 7.0, height: 7.0 },
  'lqfp-48': { width: 7.0, height: 7.0 },
  'lqfp-64': { width: 10.0, height: 10.0 },
};

function _median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Bounding box of copper pads for ONE component body.
 * Uses pad centres for span, then adds pad half-size.
 * options.purpose === 'outline' → keep real file/Gerber extent (no shrink) for glue perimeter.
 */
export function computePadsBoundingBox(pads, options = {}) {
  const purpose = options.purpose || 'default';
  const forOutline = purpose === 'outline';
  if (!pads || pads.length === 0) return null;
  const pts = pads.filter(p => typeof p.x === 'number' && typeof p.y === 'number');
  if (!pts.length) return null;

  const maxAperture = forOutline ? 40 : 6;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    const w = Number(p.width);
    const h = Number(p.height);
    const hw = (Number.isFinite(w) && w > 0 && w < maxAperture) ? w / 2 : 0.35;
    const hh = (Number.isFinite(h) && h > 0 && h < maxAperture) ? h / 2 : 0.35;
    minX = Math.min(minX, p.x - hw);
    maxX = Math.max(maxX, p.x + hw);
    minY = Math.min(minY, p.y - hh);
    maxY = Math.max(maxY, p.y + hh);
  }

  let width = maxX - minX;
  let height = maxY - minY;

  // Default mode: soft safety cap. Outline mode: keep true copper span for big parts.
  if (!forOutline) {
    const maxLong = pts.length <= 2 ? 5.5 : pts.length <= 4 ? 8.0 : pts.length <= 8 ? 11.0 : 14.0;
    const long = Math.max(width, height);
    if (long > maxLong) {
      const scale = maxLong / long;
      width *= scale;
      height *= scale;
    }
  }

  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    width: Math.max(0.4, width),
    height: Math.max(0.4, height),
  };
}

/**
 * Split a pad list into proximity clusters so a shared/wrong refdes cannot
 * pull neighboring components into one giant outline.
 */
function splitPadsByProximity(pads) {
  if (!pads || pads.length <= 1) return [pads || []];

  const nnds = pads.map((p, i) => {
    let best = Infinity;
    for (let j = 0; j < pads.length; j++) {
      if (i === j) continue;
      const d = Math.hypot(p.x - pads[j].x, p.y - pads[j].y);
      if (d < best) best = d;
    }
    return best;
  }).filter(d => Number.isFinite(d));
  const medNN = _median(nnds) || 1.2;
  // Bridge opposite sides of ICs (large QFP/QFN need longer links) but not nearby discretes
  const maxLink = pads.length >= 8 ? 20 : pads.length >= 4 ? 12 : 6.5;
  const linkDist = Math.min(maxLink, Math.max(2.8, medNN * 3.2));

  const parent = pads.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const unite = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };

  for (let i = 0; i < pads.length; i++) {
    for (let j = i + 1; j < pads.length; j++) {
      if (Math.hypot(pads[i].x - pads[j].x, pads[i].y - pads[j].y) <= linkDist) {
        unite(i, j);
      }
    }
  }

  const buckets = new Map();
  pads.forEach((p, i) => {
    const r = find(i);
    if (!buckets.has(r)) buckets.set(r, []);
    buckets.get(r).push(p);
  });
  return [...buckets.values()];
}

/**
 * Cluster unlabeled Gerber pads into logical components:
 *  1) Collinear uniform-pitch pin rows & opposing IC rows (SOIC/SOP/QFP/QFN)
 *  2) Symmetric 2-pad passive pairs (0402..2512, diodes, inductors)
 *  3) Remaining isolated pads stay single-pad components
 */
export function clusterUnlabeledGerberPads(singles) {
  if (!singles || singles.length === 0) return [];
  if (singles.length === 1) return [singles];

  const used = new Set();
  const clusters = [];

  const padSize = (p) => ({
    w: (typeof p.width === 'number' && p.width > 0) ? p.width : (typeof p.radius === 'number' ? p.radius * 2 : 0.6),
    h: (typeof p.height === 'number' && p.height > 0) ? p.height : (typeof p.radius === 'number' ? p.radius * 2 : 0.6),
  });
  const similarPad = (a, b) => {
    if (a.side && b.side && a.side !== b.side && a.side !== 'all' && b.side !== 'all') return false;
    const sa = padSize(a), sb = padSize(b);
    const areaA = sa.w * sa.h, areaB = sb.w * sb.h;
    return Math.max(areaA, areaB) / Math.max(0.01, Math.min(areaA, areaB)) <= 1.65;
  };

  // Step 1: Group collinear multi-pin IC rows (3+ pads with uniform pitch <= 2.6mm)
  const rowGroups = [];
  for (let i = 0; i < singles.length; i++) {
    if (used.has(i)) continue;
    const seed = singles[i];
    const rowX = [i];
    const rowY = [i];
    for (let j = 0; j < singles.length; j++) {
      if (i === j || used.has(j) || !similarPad(seed, singles[j])) continue;
      if (Math.abs(singles[j].y - seed.y) <= 0.18 && Math.abs(singles[j].x - seed.x) <= 22) rowX.push(j);
      if (Math.abs(singles[j].x - seed.x) <= 0.18 && Math.abs(singles[j].y - seed.y) <= 22) rowY.push(j);
    }
    const extractDenseRun = (indices, axis) => {
      if (indices.length < 3) return [];
      const sorted = [...indices].sort((a, b) => singles[a][axis] - singles[b][axis]);
      const run = [sorted[0]];
      for (let k = 1; k < sorted.length; k++) {
        const gap = singles[sorted[k]][axis] - singles[sorted[k - 1]][axis];
        if (gap <= 2.65 && gap >= 0.25) {
          run.push(sorted[k]);
        } else if (run.length >= 3) {
          break;
        } else {
          run.length = 0;
          run.push(sorted[k]);
        }
      }
      return run.length >= 3 ? run : [];
    };
    const runX = extractDenseRun(rowX, 'x');
    const runY = extractDenseRun(rowY, 'y');
    const bestRun = runX.length >= runY.length ? runX : runY;
    if (bestRun.length >= 3) {
      const axis = runX.length >= runY.length ? 'x' : 'y';
      bestRun.forEach(idx => used.add(idx));
      const pts = bestRun.map(idx => singles[idx]);
      const bbox = computePadsBoundingBox(pts, { purpose: 'outline' });
      rowGroups.push({ indices: bestRun, axis, bbox, side: seed.side || 'top' });
    }
  }

  // Merge opposing parallel IC pin rows (e.g. SOIC-8 / SOP-16 / QFP) into one IC body
  const mergedRow = new Set();
  for (let r1 = 0; r1 < rowGroups.length; r1++) {
    if (mergedRow.has(r1)) continue;
    const g1 = rowGroups[r1];
    const combined = [...g1.indices];
    for (let r2 = r1 + 1; r2 < rowGroups.length; r2++) {
      if (mergedRow.has(r2)) continue;
      const g2 = rowGroups[r2];
      if (g1.axis !== g2.axis || g1.side !== g2.side) continue;
      const span = g1.axis === 'x' ? Math.abs(g1.bbox.y - g2.bbox.y) : Math.abs(g1.bbox.x - g2.bbox.x);
      const align = g1.axis === 'x' ? Math.abs(g1.bbox.x - g2.bbox.x) : Math.abs(g1.bbox.y - g2.bbox.y);
      if (span >= 1.5 && span <= 18.0 && align <= 3.0 && Math.abs(g1.indices.length - g2.indices.length) <= 2) {
        combined.push(...g2.indices);
        mergedRow.add(r2);
      }
    }
    mergedRow.add(r1);
    clusters.push(combined.map(idx => singles[idx]));
  }

  // Step 2: Match symmetric 2-pad passive pairs (0402..2512) using mutual nearest neighbor
  const avail = [];
  for (let i = 0; i < singles.length; i++) {
    if (!used.has(i)) avail.push(i);
  }
  const bestPartner = new Map();
  for (const i of avail) {
    let bestJ = -1;
    let bestDist = Infinity;
    for (const j of avail) {
      if (i === j || !similarPad(singles[i], singles[j])) continue;
      const dx = Math.abs(singles[i].x - singles[j].x);
      const dy = Math.abs(singles[i].y - singles[j].y);
      const aligned = dx <= 0.25 || dy <= 0.25;
      if (!aligned) continue;
      const d = Math.hypot(dx, dy);
      if (d >= 0.55 && d <= 6.8 && d < bestDist) {
        bestDist = d;
        bestJ = j;
      }
    }
    if (bestJ >= 0) bestPartner.set(i, bestJ);
  }
  for (const i of avail) {
    if (used.has(i)) continue;
    const j = bestPartner.get(i);
    if (j != null && !used.has(j) && bestPartner.get(j) === i) {
      used.add(i);
      used.add(j);
      clusters.push([singles[i], singles[j]]);
    }
  }

  // Step 3: Remaining isolated pads
  for (const i of avail) {
    if (!used.has(i)) clusters.push([singles[i]]);
  }
  return clusters;
}

/**
 * Voronoi / nearest-owner assignment of Gerber pads to PnP CSV components.
 * Uses each component's rotated local bounding envelope so dense neighbors and
 * unrelated through-hole pads are never stolen.
 */
export function matchGerberPadsToPnpComponents(pnpComponents, gerberPads) {
  if (!Array.isArray(pnpComponents) || pnpComponents.length === 0) return new Map();
  if (!Array.isArray(gerberPads) || gerberPads.length === 0) return new Map();

  const owned = new Map();
  pnpComponents.forEach(c => owned.set(c.id, []));

  // Precompute expected envelope for each component using package/designator dimensions
  const meta = pnpComponents.map(comp => {
    const dims = getComponentDimensions(comp);
    const w = Number.isFinite(dims.width) ? dims.width : 2.0;
    const h = Number.isFinite(dims.height) ? dims.height : 1.25;
    const src = String(dims.sizeSource || comp.sizeSource || '').toLowerCase();
    const hasTrusted = ['csv', 'package', 'footprint', 'library', 'manual', 'silkscreen'].includes(src);
    const parsedRot = Number(comp.rotation);
    const rad = ((Number.isFinite(parsedRot) ? parsedRot : 0) * Math.PI) / 180;
    const id = String(comp.id || comp.componentIdentifier || '').toUpperCase();
    const isTwoPinPassive = /^(R|C|L|D|FB)\d+/i.test(id);
    const isLargeICOrSwitch = /^(U|VO|SW|J|CN|K|T)\d+/i.test(id);
    return {
      comp,
      w,
      h,
      hasTrusted,
      cos: Math.cos(-rad),
      sin: Math.sin(-rad),
      isTwoPinPassive,
      isLargeICOrSwitch,
    };
  });

  for (const gp of gerberPads) {
    if (typeof gp.x !== 'number' || typeof gp.y !== 'number') continue;
    let bestComp = null;
    let bestScore = Infinity;
    for (const m of meta) {
      const { comp, w, h, hasTrusted, cos, sin, isLargeICOrSwitch } = m;
      if (gp.side && comp.side && gp.side !== comp.side && gp.side !== 'all') continue;
      const dx = gp.x - comp.x;
      const dy = gp.y - comp.y;
      const d = Math.hypot(dx, dy);
      const lx = Math.abs(dx * cos - dy * sin);
      const ly = Math.abs(dx * sin + dy * cos);

      // Large switches/ICs (SW1, VO1, U2) need a wider radius than small 2-pin passives (R1, R6).
      // For 2-pin passives, use max(w, h) symmetrically so a 90° CSV rotation mismatch never drops its own pads.
      const passiveHalf = Math.max(w, h) / 2 + 0.65;
      const gateX = m.isTwoPinPassive
        ? Math.min(3.2, Math.max(passiveHalf, 1.6))
        : (hasTrusted ? (w / 2 + 0.45) : (isLargeICOrSwitch ? Math.max(w / 2 + 0.8, 3.8) : Math.max(w / 2 + 0.55, 2.2)));
      const gateY = m.isTwoPinPassive
        ? Math.min(3.2, Math.max(passiveHalf, 1.6))
        : (hasTrusted ? (h / 2 + 0.45) : (isLargeICOrSwitch ? Math.max(h / 2 + 0.8, 3.8) : Math.max(h / 2 + 0.55, 2.2)));
      const radialLimit = isLargeICOrSwitch ? 4.4 : (m.isTwoPinPassive ? Math.min(3.4, Math.max(passiveHalf, 2.2)) : 2.6);

      if (lx <= gateX && ly <= gateY && d <= radialLimit) {
        // Normalized envelope score prevents a nearby small resistor (R1/R6) from stealing corner pads of SW1/VO1
        const norm = Math.max(lx / Math.max(0.5, gateX), ly / Math.max(0.5, gateY));
        const score = norm + d * 0.05;
        if (score < bestScore) {
          bestScore = score;
          bestComp = comp;
        }
      }
    }
    if (bestComp) {
      owned.get(bestComp.id).push(gp);
    }
  }

  // Post-filter 2-pin passives (R, C, L, D): keep only the best symmetric pair centered near (comp.x, comp.y)
  // so an adjacent component's pad is never absorbed into a passive.
  for (const m of meta) {
    if (!m.isTwoPinPassive) continue;
    const padsList = owned.get(m.comp.id);
    if (!padsList || padsList.length === 0) continue;
    if (padsList.length === 2) {
      const midX = (padsList[0].x + padsList[1].x) / 2;
      const midY = (padsList[0].y + padsList[1].y) / 2;
      if (Math.hypot(midX - m.comp.x, midY - m.comp.y) > 0.75) {
        owned.set(m.comp.id, []);
      }
      continue;
    }
    if (padsList.length < 2) continue;
    let bestPair = null;
    let bestErr = Infinity;
    for (let i = 0; i < padsList.length; i++) {
      for (let j = i + 1; j < padsList.length; j++) {
        const p1 = padsList[i], p2 = padsList[j];
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const centerErr = Math.hypot(midX - m.comp.x, midY - m.comp.y);
        const span = Math.hypot(p1.x - p2.x, p1.y - p2.y);
        if (span < 0.35 || span > 6.5 || centerErr > 0.75) continue;
        const err = centerErr * 4 + span * 0.25;
        if (err < bestErr) {
          bestErr = err;
          bestPair = [p1, p2];
        }
      }
    }
    if (bestPair) {
      owned.set(m.comp.id, bestPair);
    } else {
      owned.set(m.comp.id, []);
    }
  }
  return owned;
}

export const PACKAGE_LIB_KEY = 'glue_package_library_v1';

export function loadPackageLibrary() {
  try {
    const raw = localStorage.getItem(PACKAGE_LIB_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function savePackageToLibrary(pkgName, width, height) {
  const key = String(pkgName || '').toLowerCase().trim();
  if (!key || !(width > 0.1) || !(height > 0.1)) return loadPackageLibrary();
  const lib = loadPackageLibrary();
  lib[key] = { width: parseFloat(Number(width).toFixed(3)), height: parseFloat(Number(height).toFixed(3)), updatedAt: Date.now() };
  try { localStorage.setItem(PACKAGE_LIB_KEY, JSON.stringify(lib)); } catch {}
  return lib;
}

/**
 * Detect neighbor collisions between each component's glue perimeter path and nearby component bodies/pads.
 * Returns Map<compId, { collidesWith: string[], minClearanceMm: number }>.
 */
export function detectBoundaryCollisions(components, { margin = 0.25, patternOverrides = {}, defaultPattern = 'perimeter', keepOutMm = 0.02 } = {}) {
  const collisions = new Map();
  if (!Array.isArray(components) || components.length < 2) return collisions;

  const rects = components.map(c => {
    const pat = patternOverrides[c.id] || defaultPattern || 'perimeter';
    const bodyPts = getComponentBoundaryOffsets(c, { margin: 0, pattern: 'perimeter' });
    const gluePts = getComponentBoundaryOffsets(c, { margin, pattern: pat });
    const rad = ((c.rotation || 0) * Math.PI) / 180;
    const cos = Math.cos(-rad), sin = Math.sin(-rad);
    let minLX = Infinity, maxLX = -Infinity, minLY = Infinity, maxLY = -Infinity;
    for (const pt of bodyPts) {
      const lx = pt.dx * cos - pt.dy * sin;
      const ly = pt.dx * sin + pt.dy * cos;
      if (lx < minLX) minLX = lx;
      if (lx > maxLX) maxLX = lx;
      if (ly < minLY) minLY = ly;
      if (ly > maxLY) maxLY = ly;
    }
    const hw = Number.isFinite(minLX) ? (maxLX - minLX) / 2 : 0.5;
    const hh = Number.isFinite(minLY) ? (maxLY - minLY) / 2 : 0.5;
    const lcx = Number.isFinite(minLX) ? (minLX + maxLX) / 2 : 0;
    const lcy = Number.isFinite(minLY) ? (minLY + maxLY) / 2 : 0;
    return {
      comp: c,
      hw,
      hh,
      lcx,
      lcy,
      rad,
      gluePts: gluePts.map(pt => ({ x: c.x + pt.dx, y: c.y + pt.dy })),
    };
  });

  for (let i = 0; i < rects.length; i++) {
    const a = rects[i];
    const hitIds = [];
    let minClr = Infinity;
    for (let j = 0; j < rects.length; j++) {
      if (i === j) continue;
      const b = rects[j];
      if (a.comp.id === b.comp.id && Math.hypot(a.comp.x - b.comp.x, a.comp.y - b.comp.y) < 0.5) continue;
      if (a.comp.side && b.comp.side && a.comp.side !== b.comp.side && a.comp.side !== 'all' && b.comp.side !== 'all') continue;
      if (Math.hypot(a.comp.x - b.comp.x, a.comp.y - b.comp.y) > (a.hw + a.hh + b.hw + b.hh + Math.abs(margin) + 2.0)) continue;

      const cosB = Math.cos(-b.rad), sinB = Math.sin(-b.rad);
      let collided = false;
      for (const pt of a.gluePts) {
        const dx = pt.x - b.comp.x;
        const dy = pt.y - b.comp.y;
        const lx = Math.abs((dx * cosB - dy * sinB) - b.lcx);
        const ly = Math.abs((dx * sinB + dy * cosB) - b.lcy);
        const gapX = lx - b.hw;
        const gapY = ly - b.hh;
        const clr = Math.max(gapX, gapY);
        if (clr < minClr) minClr = clr;
        if (lx < b.hw + keepOutMm && ly < b.hh + keepOutMm) {
          collided = true;
          break;
        }
      }
      if (collided) hitIds.push(b.comp.id);
    }
    if (hitIds.length > 0) {
      collisions.set(a.comp.id, { collidesWith: hitIds, minClearanceMm: parseFloat(minClr.toFixed(3)) });
    }
  }
  return collisions;
}

/**
 * Collapse Gerber copper flashes into ONE component per refdes (TO.C,xxx).
 * Unlabeled pads are automatically clustered into IC pin-rows & 2-pad passives.
 * Outline size = tight bounding box of that component's pads only.
 */
export function groupPadsIntoComponents(pads) {
  if (!pads || pads.length === 0) return [];

  const groups = new Map();
  const singles = [];

  for (const p of pads) {
    const rawKey = (p.componentIdentifier || p.id || '').toString().trim();
    // Synthetic ids like P12 are not real refdes — treat as unlabeled pads for geometric clustering
    const isSynthetic = !rawKey || /^P\d+$/i.test(rawKey) || /_SR\d+_\d+$/i.test(rawKey);
    if (isSynthetic) {
      singles.push(p);
      continue;
    }
    const key = rawKey;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  const components = [];

  const pushCluster = (id, memberPads, idSuffix = '', clusterSource = 'gerber') => {
    // Use unclamped outline bbox so large packages keep true Gerber size
    const bbox = computePadsBoundingBox(memberPads, { purpose: 'outline' });
    if (!bbox) return;
    const seed = memberPads[0];
    const cid = idSuffix ? `${id}${idSuffix}` : id;
    const rotation = (memberPads.length === 2 && Math.abs(memberPads[0].x - memberPads[1].x) < Math.abs(memberPads[0].y - memberPads[1].y)) ? 90 : (seed.rotation || 0);
    components.push({
      ...seed,
      id: cid,
      componentIdentifier: id,
      x: bbox.x,
      y: bbox.y,
      width: bbox.width,
      height: bbox.height,
      rotation,
      sizeSource: clusterSource,
      memberPads,
      padCount: memberPads.length,
      shape: 'rect',
      centerValid: true,
      centerMethod: memberPads.length > 1 ? 'pad_group_bbox' : (seed.centerMethod || 'gerber_flash_center'),
      originalPad: seed.originalPad || seed,
    });
  };

  for (const [id, memberPads] of groups) {
    const clusters = splitPadsByProximity(memberPads);
    if (clusters.length === 1) {
      pushCluster(id, clusters[0]);
    } else {
      // Same refdes but spatially separate → keep as separate outlines (avoid 2–3 part mega-box)
      clusters
        .sort((a, b) => b.length - a.length)
        .forEach((cl, idx) => pushCluster(id, cl, clusters.length > 1 ? `#${idx + 1}` : ''));
    }
  }

  const autoClusters = clusterUnlabeledGerberPads(singles);
  let autoCompIdx = 1;
  let autoIcIdx = 1;
  for (const cl of autoClusters) {
    if (cl.length >= 3) {
      pushCluster(`IC${autoIcIdx++}`, cl, '', 'gerber_cluster');
    } else if (cl.length === 2) {
      pushCluster(`C${autoCompIdx++}`, cl, '', 'gerber_pair');
    } else {
      const p = cl[0];
      const bbox = computePadsBoundingBox([p], { purpose: 'outline' });
      let w = bbox ? bbox.width : (p.width || 1);
      let h = bbox ? bbox.height : (p.height || 1);
      if (!(Number(p.width) > 0.5 || Number(p.height) > 0.5)) {
        w = Math.min(w, 3.2);
        h = Math.min(h, 3.2);
      }
      components.push({
        ...p,
        id: p.id || p.componentIdentifier || `P${components.length + 1}`,
        width: w,
        height: h,
        sizeSource: 'gerber',
        x: bbox ? bbox.x : p.x,
        y: bbox ? bbox.y : p.y,
        memberPads: [p],
        padCount: 1,
        shape: p.shape || 'rect',
      });
    }
  }

  return components;
}

/**
 * Resolve component body size for glue outline.
 * Prefer sizes from CSV / footprint / Gerber file — do not shrink trusted file sizes.
 */
export function getComponentDimensions(comp) {
  if (!comp) return { width: 2.0, height: 1.25, sizeSource: 'estimate' };

  const trusted = ['csv', 'footprint', 'package', 'gerber', 'file'];
  const src = String(comp.sizeSource || '').toLowerCase();

  // 0. Explicit file/CSV/Gerber body size — never clamp
  if (
    trusted.includes(src) &&
    typeof comp.width === 'number' && comp.width > 0.05 &&
    typeof comp.height === 'number' && comp.height > 0.05
  ) {
    return { width: comp.width, height: comp.height, sizeSource: src };
  }

  // 1. Unclamped Gerber pad-cluster bbox (true copper extent of this component)
  const members = comp.memberPads || comp.pads;
  let gerberBox = null;
  if (Array.isArray(members) && members.length >= 1) {
    gerberBox = computePadsBoundingBox(members, { purpose: 'outline' });
  }

  const pkg = (comp.pkg || comp.package || comp.footprint || '').toLowerCase().trim();
  let packageSize = null;

  // 2a. User-saved custom package library takes highest package priority
  const customLib = loadPackageLibrary();
  if (pkg && customLib[pkg]) {
    packageSize = { width: customLib[pkg].width, height: customLib[pkg].height, sizeSource: 'library' };
  }

  // 2b. Direct built-in package lookup / footprint name
  if (!packageSize && pkg && PACKAGE_DIMENSIONS[pkg]) {
    packageSize = { ...PACKAGE_DIMENSIONS[pkg], sizeSource: 'package' };
  } else if (pkg) {
    const chipMatch = pkg.match(/(?:^|[_\-\s])(0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[_\-\s]|$)/);
    if (chipMatch && PACKAGE_DIMENSIONS[chipMatch[1]]) {
      packageSize = { ...PACKAGE_DIMENSIONS[chipMatch[1]], sizeSource: 'package' };
    } else {
      const dimMatch = pkg.match(/(\d+(?:\.\d+)?)\s*[xX*×]\s*(\d+(?:\.\d+)?)/);
      if (dimMatch) {
        const w = parseFloat(dimMatch[1]);
        const h = parseFloat(dimMatch[2]);
        if (w > 0.2 && h > 0.2 && w <= 60 && h <= 60) packageSize = { width: w, height: h, sizeSource: 'footprint' };
      }
      if (!packageSize) {
        if (/sot-?23(?!0)/i.test(pkg)) packageSize = { width: 2.9, height: 1.6, sizeSource: 'package' };
        else if (/sot-?89/i.test(pkg)) packageSize = { width: 4.5, height: 2.5, sizeSource: 'package' };
        else if (/sot-?223|sot230/i.test(pkg)) packageSize = { width: 6.5, height: 3.5, sizeSource: 'package' };
        else if (/soic-?8|so-?8/i.test(pkg)) packageSize = { width: 4.9, height: 3.9, sizeSource: 'package' };
        else if (/soic-?14/i.test(pkg)) packageSize = { width: 8.65, height: 3.9, sizeSource: 'package' };
        else if (/soic-?16/i.test(pkg)) packageSize = { width: 9.9, height: 3.9, sizeSource: 'package' };
        else if (/sop-?4|so-?4|optocoupler|pc8|ltv|vishay/i.test(pkg)) packageSize = { width: 4.6, height: 6.5, sizeSource: 'package' };
        else if (/qfn|qfp/i.test(pkg)) packageSize = { width: 5.0, height: 5.0, sizeSource: 'package' };
        else if (/sma|do-?214ac/i.test(pkg)) packageSize = { width: 4.5, height: 2.6, sizeSource: 'package' };
        else if (/smb|do-?214aa/i.test(pkg)) packageSize = { width: 5.4, height: 3.6, sizeSource: 'package' };
      }
    }
  }

  // 3. Take the largest trusted extent so outline is never inside a big body
  let width = 0;
  let height = 0;
  let sizeSource = 'estimate';

  const consider = (w, h, source) => {
    if (!(w > 0.05 && h > 0.05)) return;
    if (w * h >= width * height) {
      width = w;
      height = h;
      sizeSource = source;
    }
  };

  if (packageSize) consider(packageSize.width, packageSize.height, packageSize.sizeSource);
  if (gerberBox) consider(gerberBox.width, gerberBox.height, 'gerber');
  if (typeof comp.width === 'number' && typeof comp.height === 'number') {
    consider(comp.width, comp.height, src || 'file');
  }

  if (width > 0.05 && height > 0.05) {
    return { width, height, sizeSource };
  }

  // 4. Mild designator fallback only when size is completely unknown
  const id = String(comp.id || comp.componentIdentifier || '').toUpperCase();
  if (/^SW\d+/i.test(id)) return { width: 6.2, height: 4.8, sizeSource: 'estimate' };
  if (/^VO?\d+/i.test(id)) return { width: 4.6, height: 6.5, sizeSource: 'estimate' };
  if (/^U\d+/i.test(id)) return { width: 5.0, height: 5.0, sizeSource: 'estimate' };
  if (/^Q\d+/i.test(id)) return { width: 2.9, height: 1.6, sizeSource: 'estimate' };

  return { width: 2.0, height: 1.25, sizeSource: 'estimate' };
}

/**
 * Outer boundary offsets [{dx, dy}, ...] relative to component center.
 * Uses file/Gerber/CSV body size so large components get a matching perimeter.
 */
export function getComponentBoundaryOffsets(comp, options = {}) {
  const { margin = 0, pattern = 'perimeter' } = options;
  const safeMargin = Number.isFinite(Number(margin)) ? Number(margin) : 0;

  const dims = getComponentDimensions(comp);
  const rawW = Number.isFinite(dims.width) ? dims.width : 2.0;
  const rawH = Number.isFinite(dims.height) ? dims.height : 1.25;
  let w = Math.max(0.4, rawW + safeMargin * 2);
  let h = Math.max(0.4, rawH + safeMargin * 2);
  let ox = 0;
  let oy = 0;

  const parsedRot = Number(comp.rotation);
  const angleRad = ((Number.isFinite(parsedRot) ? parsedRot : 0) * Math.PI) / 180;
  const cos = Math.cos(angleRad), sin = Math.sin(angleRad);

  // Only expand by Gerber pads when the component does NOT already have a trusted CSV/package/library/manual size
  const hasTrustedBodySize = ['csv', 'package', 'footprint', 'library', 'manual', 'silkscreen'].includes(String(dims.sizeSource || '').toLowerCase());
  const members = comp.memberPads || comp.pads;
  if (!hasTrustedBodySize && Array.isArray(members) && members.length >= 1 && Number.isFinite(comp.x) && Number.isFinite(comp.y)) {
    let lMinX = Infinity, lMinY = Infinity, lMaxX = -Infinity, lMaxY = -Infinity;
    for (const m of members) {
      if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) continue;
      const dx = m.x - comp.x;
      const dy = m.y - comp.y;
      const pw = (Number.isFinite(m.width) && m.width > 0) ? m.width : (Number.isFinite(m.radius) && m.radius > 0 ? m.radius * 2 : 0.4);
      const ph = (Number.isFinite(m.height) && m.height > 0) ? m.height : (Number.isFinite(m.radius) && m.radius > 0 ? m.radius * 2 : 0.4);
      const corners = [
        [dx - pw / 2, dy - ph / 2],
        [dx + pw / 2, dy - ph / 2],
        [dx + pw / 2, dy + ph / 2],
        [dx - pw / 2, dy + ph / 2],
      ];
      for (const [cx, cy] of corners) {
        // Rotate by -angleRad into component-local frame
        const lx = cx * cos + cy * sin;
        const ly = -cx * sin + cy * cos;
        if (lx < lMinX) lMinX = lx;
        if (lx > lMaxX) lMaxX = lx;
        if (ly < lMinY) lMinY = ly;
        if (ly > lMaxY) lMaxY = ly;
      }
    }
    if (Number.isFinite(lMinX) && Number.isFinite(lMaxX) && Number.isFinite(lMinY) && Number.isFinite(lMaxY)) {
      const lcx = (lMinX + lMaxX) / 2;
      const lcy = (lMinY + lMaxY) / 2;
      if (Math.hypot(lcx, lcy) <= 2.5) {
        const localW = lMaxX - lMinX + safeMargin * 2;
        const localH = lMaxY - lMinY + safeMargin * 2;
        // Use the component-local pad bbox directly so world-axis gerberBox doesn't swap W/H into a square
        w = Math.max(0.4, localW);
        h = Math.max(0.4, localH);
        // Rotate local center shift back to design frame
        ox = lcx * cos - lcy * sin;
        oy = lcx * sin + lcy * cos;
      }
    }
  }

  const rot = (dx, dy, extra = {}) => {
    const rdx = ox + (dx * cos - dy * sin);
    const rdy = oy + (dx * sin + dy * cos);
    return {
      dx: Number.isFinite(rdx) ? rdx : 0,
      dy: Number.isFinite(rdy) ? rdy : 0,
      ...extra,
    };
  };

  const shape = (comp.shape || '').toLowerCase();
  if (shape === 'circle' || shape === 'c') {
    const radius = Math.max(w, h) / 2;
    const numSteps = 16;
    const pts = [];
    for (let i = 0; i <= numSteps; i++) {
      const theta = (2 * Math.PI * i) / numSteps;
      pts.push(rot(radius * Math.cos(theta), radius * Math.sin(theta)));
    }
    return pts;
  }

  const hw = w / 2;
  const hh = h / 2;
  if (pattern === 'two-sides') {
    // Dispense along the 2 parallel long sides (avoids dense neighbors on the ends)
    if (w >= h) {
      return [
        rot(-hw, -hh),
        rot(+hw, -hh),
        rot(+hw, +hh, { penUp: true }),
        rot(-hw, +hh),
      ];
    }
    return [
      rot(-hw, -hh),
      rot(-hw, +hh),
      rot(+hw, +hh, { penUp: true }),
      rot(+hw, -hh),
    ];
  }
  if (pattern === 'l-shape') {
    return [
      rot(-hw, -hh),
      rot(+hw, -hh),
      rot(+hw, +hh),
    ];
  }
  return [
    rot(-hw, -hh),
    rot(+hw, -hh),
    rot(+hw, +hh),
    rot(-hw, +hh),
    rot(-hw, -hh),
  ];
}

export function calculatePerimeterLength(boundaryOffsets) {
  if (!boundaryOffsets || boundaryOffsets.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < boundaryOffsets.length - 1; i++) {
    const p1 = boundaryOffsets[i];
    const p2 = boundaryOffsets[i + 1];
    total += Math.hypot(p2.dx - p1.dx, p2.dy - p1.dy);
  }
  return total;
}

export function getComponentDotOffsets(comp, spacingMm, customPatterns = {}) {
  // Backward compatibility: delegates to outer boundary
  return getComponentBoundaryOffsets(comp);
}

export function detectPanelFromFiducials(fiducials) {
  if (!fiducials || !Array.isArray(fiducials)) return null;

  const getPos = f => {
    if (f.design && typeof f.design.x === 'number' && typeof f.design.y === 'number') {
      return { x: f.design.x, y: f.design.y };
    }
    if (typeof f.x === 'number' && typeof f.y === 'number') {
      return { x: f.x, y: f.y };
    }
    return null;
  };

  // Exclude rail fiducials (which sit on external waste strips)
  const valid = fiducials
    .map(f => ({ ...f, pos: getPos(f) }))
    .filter(f => f.pos && !f.isRail && !/^R\d+/i.test(f.id || '') && !/rail/i.test(f.id || ''));

  if (valid.length < 4) return null;

  // 1. Column step detection (fiducials with similar Y, distinct X)
  const colDxs = [];
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const dy = Math.abs(valid[j].pos.y - valid[i].pos.y);
      const dx = Math.abs(valid[j].pos.x - valid[i].pos.x);
      if (dy < 2.5 && dx > 8) {
        colDxs.push(dx);
      }
    }
  }

  // 2. Row step detection (fiducials with similar X, distinct Y)
  const rowDys = [];
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const dx = Math.abs(valid[j].pos.x - valid[i].pos.x);
      const dy = Math.abs(valid[j].pos.y - valid[i].pos.y);
      if (dx < 2.5 && dy > 8) {
        rowDys.push(dy);
      }
    }
  }

  const getFundStep = (steps) => {
    if (!steps.length) return 0;
    const clusters = [];
    for (const s of steps) {
      let cl = clusters.find(c => Math.abs(c.mean - s) < 2.5);
      if (cl) {
        cl.items.push(s);
        cl.mean = cl.items.reduce((a, b) => a + b, 0) / cl.items.length;
      } else {
        clusters.push({ mean: s, items: [s] });
      }
    }
    clusters.sort((a, b) => a.mean - b.mean);
    const validCluster = clusters.find(c => c.items.length >= 2) || clusters[0];
    return validCluster ? parseFloat(validCluster.mean.toFixed(3)) : 0;
  };

  const stepX = getFundStep(colDxs);
  const stepY = getFundStep(rowDys);

  // Group fiducials by modulo phase to determine exact grid rows and columns
  const minX = Math.min(...valid.map(f => f.pos.x));
  const minY = Math.min(...valid.map(f => f.pos.y));

  let cols = 1;
  let rows = 1;

  if (stepX > 5 && stepY > 5) {
    const phases = [];
    for (const f of valid) {
      const px = ((f.pos.x - minX) % stepX + stepX) % stepX;
      const py = ((f.pos.y - minY) % stepY + stepY) % stepY;
      let p = phases.find(ph => Math.hypot(ph.px - px, ph.py - py) < 3.0);
      if (!p) {
        p = { px, py, fids: [] };
        phases.push(p);
      }
      p.fids.push(f.pos);
    }

    if (phases.length > 0) {
      // Find phase with the most fiducials for robust row/col counting
      phases.sort((a, b) => b.fids.length - a.fids.length);
      const bestPhase = phases[0];
      const xs = bestPhase.fids.map(f => f.x);
      const ys = bestPhase.fids.map(f => f.y);
      cols = Math.max(1, Math.round((Math.max(...xs) - Math.min(...xs)) / stepX) + 1);
      rows = Math.max(1, Math.round((Math.max(...ys) - Math.min(...ys)) / stepY) + 1);
    }
  } else if (stepX > 5) {
    cols = Math.max(1, Math.round((Math.max(...valid.map(f => f.pos.x)) - minX) / stepX) + 1);
  } else if (stepY > 5) {
    rows = Math.max(1, Math.round((Math.max(...valid.map(f => f.pos.y)) - minY) / stepY) + 1);
  }

  if (rows <= 1 && cols <= 1) return null;
  return { rows, cols, stepX, stepY };
}

export function nearestNeighborSort(components, startX = 0, startY = 0) {
  if (components.length <= 1) return [...components];
  const remaining = [...components], sorted = [];
  let cx = startX, cy = startY;
  while (remaining.length) {
    let bestIdx = 0, bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const dist = Math.hypot(remaining[i].x - cx, remaining[i].y - cy);
      if (dist < bestDist) { bestDist = dist; bestIdx = i; }
    }
    const comp = remaining.splice(bestIdx, 1)[0];
    sorted.push(comp); cx = comp.x; cy = comp.y;
  }
  return sorted;
}

export function totalTravelMm(components, startX = 0, startY = 0) {
  if (!components.length) return 0;
  let dist = Math.hypot(components[0].x - startX, components[0].y - startY);
  for (let i = 1; i < components.length; i++) dist += Math.hypot(components[i].x - components[i - 1].x, components[i].y - components[i - 1].y);
  return dist;
}

export function Sparkline({ values, color = '#58a6ff', height = 36, width = '100%' }) {
  if (!values || values.length < 2) return null;
  const min = Math.min(...values), max = Math.max(...values), range = max - min || 1;
  const W = 260, H = height;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * W).toFixed(1)},${(H - ((v - min) / range) * (H - 4) - 2).toFixed(1)}`).join(' ');
  const last = values[values.length - 1], lx = W, ly = H - ((last - min) / range) * (H - 4) - 2;
  return <svg viewBox={`0 0 ${W} ${H}`} style={{ width, height, display: 'block', overflow: 'visible' }}><polyline points={pts} fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" /><circle cx={lx} cy={ly} r="3" fill={color} /></svg>;
}
