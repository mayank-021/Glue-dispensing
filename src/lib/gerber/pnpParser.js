export function parsePnpCsv(csvText) {
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 2) return [];

  // Parse header
  let delimiter = ',';
  let headerLine = lines[0];

  // Try to detect semicolon delimiter if no commas found
  if (!headerLine.includes(',') && headerLine.includes(';')) {
    delimiter = ';';
  }

  const headers = headerLine.split(delimiter).map(h => h.trim().toLowerCase().replace(/["']/g, ''));

  const findCol = (...names) => headers.findIndex(h => names.includes(h));

  // Common column name mappings (incl. body size from PnP / BOM exports)
  const colMap = {
    designator: findCol('designator', 'refdes', 'reference', 'ref', 'part'),
    x: findCol('mid x', 'midx', 'x (mm)', 'center-x(mm)', 'center x', 'posx', 'x'),
    y: findCol('mid y', 'midy', 'y (mm)', 'center-y(mm)', 'center y', 'posy', 'y'),
    layer: findCol('layer', 'side', 'tb'),
    footprint: findCol('footprint', 'package', 'pkg', 'pattern'),
    val: findCol('comment', 'value', 'val'),
    width: findCol(
      'width', 'width (mm)', 'width(mm)', 'body width', 'bodywidth',
      'size x', 'sizex', 'size-x', 'x size', 'length', 'length (mm)'
    ),
    height: findCol(
      'height', 'height (mm)', 'height(mm)', 'body height', 'bodyheight',
      'size y', 'sizey', 'size-y', 'y size', 'breadth', 'depth'
    ),
    size: findCol('size', 'body size', 'bodysize', 'package size'),
    rotation: findCol('rotation', 'rotation(deg)', 'rotation (deg)', 'rot', 'angle', 'angle(deg)', 'angle (deg)', 'orient', 'orientation', 'theta', 'r'),
  };

  if (colMap.x === -1 || colMap.y === -1) {
    console.warn("PnP Parser: Could not find X or Y columns in CSV.", headers);
    return [];
  }

  const components = [];
  let sizedFromFile = 0;

  for (let i = 1; i < lines.length; i++) {
    // Basic CSV splitting (does not fully handle commas inside quotes, but fine for most PnP)
    const cols = lines[i].split(delimiter).map(c => c.trim().replace(/["']/g, ''));
    if (cols.length < Math.max(colMap.x, colMap.y) + 1) continue;

    const xStr = cols[colMap.x].replace(/[^\d.-]/g, '');
    const yStr = cols[colMap.y].replace(/[^\d.-]/g, '');
    const x = parseFloat(xStr);
    const y = parseFloat(yStr);

    if (isNaN(x) || isNaN(y)) continue;

    const designator = colMap.designator !== -1 ? cols[colMap.designator] : `C${i}`;
    let layer = colMap.layer !== -1 ? cols[colMap.layer].toLowerCase() : 'top';
    const footprint = colMap.footprint !== -1 ? cols[colMap.footprint] : '';

    if (layer.includes('bot')) layer = 'bottom';
    else if (layer.includes('top')) layer = 'top';
    else layer = 'top';

    let rotation = 0;
    if (colMap.rotation !== -1 && cols[colMap.rotation] != null) {
      const r = parseFloat(String(cols[colMap.rotation]).replace(/[^\d.-]/g, ''));
      if (Number.isFinite(r)) rotation = r;
    }

    // Prefer explicit body size from the file; fall back to footprint estimate
    const fileSize = readSizeFromColumns(cols, colMap);
    const estimated = estimateFootprintSize(footprint);
    let width;
    let height;
    let sizeSource;

    if (fileSize) {
      width = fileSize.width;
      height = fileSize.height;
      sizeSource = 'csv';
      sizedFromFile += 1;
    } else {
      width = estimated.width;
      height = estimated.height;
      sizeSource = estimated.sizeSource || 'estimate';
    }

    components.push({
      id: designator,
      componentIdentifier: designator,
      x,
      y,
      width,
      height,
      rotation,
      side: layer,
      footprint,
      pkg: footprint,
      sizeSource,
      centerValid: true,
      centerMethod: 'pnp_csv',
      originalPad: { x, y, width, height, id: designator },
    });
  }

  console.log(
    `[PnP Parser] ${components.length} components` +
    (sizedFromFile ? `, ${sizedFromFile} with Width/Height from CSV` : ', sizes from footprint estimate')
  );

  return components;
}

/** Parse Width/Height or "5x5" style Size column from CSV row. */
function readSizeFromColumns(cols, colMap) {
  const parseNum = (idx) => {
    if (idx < 0 || cols[idx] == null || cols[idx] === '') return NaN;
    return parseFloat(String(cols[idx]).replace(/[^\d.-]/g, ''));
  };

  let w = parseNum(colMap.width);
  let h = parseNum(colMap.height);

  // Combined size column: "5x5", "10 x 7 mm", etc.
  if ((!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) && colMap.size >= 0) {
    const raw = String(cols[colMap.size] || '');
    const m = raw.match(/(\d+(?:\.\d+)?)\s*[xX×*]\s*(\d+(?:\.\d+)?)/);
    if (m) {
      w = parseFloat(m[1]);
      h = parseFloat(m[2]);
    } else {
      const one = parseFloat(raw.replace(/[^\d.-]/g, ''));
      if (Number.isFinite(one) && one > 0) {
        w = one;
        h = one;
      }
    }
  }

  if (Number.isFinite(w) && Number.isFinite(h) && w > 0.05 && h > 0.05) {
    return { width: w, height: h };
  }
  return null;
}

function estimateFootprintSize(footprint) {
  const fp = (footprint || '').toUpperCase();

  // Explicit WxH in footprint name (e.g. QFN-48-7x7, LED_5x5)
  const dimMatch = fp.match(/(\d+(?:\.\d+)?)\s*[X×*]\s*(\d+(?:\.\d+)?)/);
  if (dimMatch) {
    const w = parseFloat(dimMatch[1]);
    const h = parseFloat(dimMatch[2]);
    if (w > 0.2 && h > 0.2 && w < 80 && h < 80) {
      return { width: w, height: h, sizeSource: 'footprint' };
    }
  }

  // Standard passives (EIA/Metric)
  if (fp.includes('0201')) return { width: 0.6, height: 0.3, sizeSource: 'footprint' };
  if (fp.includes('0402')) return { width: 1.0, height: 0.5, sizeSource: 'footprint' };
  if (fp.includes('0603')) return { width: 1.6, height: 0.8, sizeSource: 'footprint' };
  if (fp.includes('0805')) return { width: 2.0, height: 1.25, sizeSource: 'footprint' };
  if (fp.includes('1206')) return { width: 3.2, height: 1.6, sizeSource: 'footprint' };
  if (fp.includes('1210')) return { width: 3.2, height: 2.5, sizeSource: 'footprint' };
  if (fp.includes('1812')) return { width: 4.5, height: 3.2, sizeSource: 'footprint' };
  if (fp.includes('2010')) return { width: 5.0, height: 2.5, sizeSource: 'footprint' };
  if (fp.includes('2512')) return { width: 6.3, height: 3.2, sizeSource: 'footprint' };

  // SOIC / SOP
  if (fp.includes('SOIC-8') || fp.includes('SOP-8') || fp.includes('SO-8')) return { width: 5.0, height: 6.0, sizeSource: 'footprint' };
  if (fp.includes('SOIC-14') || fp.includes('SOP-14')) return { width: 8.6, height: 6.0, sizeSource: 'footprint' };
  if (fp.includes('SOIC-16') || fp.includes('SOP-16')) return { width: 10.0, height: 6.0, sizeSource: 'footprint' };

  // QFP / QFN / BGA
  if (fp.includes('QFP') || fp.includes('QFN') || fp.includes('BGA')) {
    const match = fp.match(/\d+/);
    if (match) {
      const pins = parseInt(match[0], 10);
      if (pins <= 32) return { width: 7.0, height: 7.0, sizeSource: 'footprint' };
      if (pins <= 64) return { width: 10.0, height: 10.0, sizeSource: 'footprint' };
      return { width: 14.0, height: 14.0, sizeSource: 'footprint' };
    }
    return { width: 10.0, height: 10.0, sizeSource: 'footprint' };
  }

  // SOT
  if (fp.includes('SOT23') || fp.includes('SOT-23')) return { width: 2.9, height: 1.3, sizeSource: 'footprint' };
  if (fp.includes('SOT89') || fp.includes('SOT-89')) return { width: 4.5, height: 2.5, sizeSource: 'footprint' };
  if (fp.includes('SOT223') || fp.includes('SOT-223')) return { width: 6.5, height: 3.5, sizeSource: 'footprint' };

  // Optocoupler / SOP-4
  if (fp.includes('SOP-4') || fp.includes('SOP4') || fp.includes('SO-4') || fp.includes('SO4')) {
    return { width: 4.6, height: 6.5, sizeSource: 'footprint' };
  }
  if (fp.includes('OPTO') || fp.includes('PC81') || fp.includes('PC817') || fp.includes('LTV')) {
    return { width: 4.6, height: 6.5, sizeSource: 'footprint' };
  }

  // DPAK / TO-252
  if (fp.includes('DPAK') || fp.includes('TO-252') || fp.includes('TO252')) {
    return { width: 6.5, height: 6.0, sizeSource: 'footprint' };
  }

  // Generic fallback: small standard component (approx 0805)
  return { width: 2.0, height: 1.25, sizeSource: 'estimate' };
}
