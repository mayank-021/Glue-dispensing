import { fw } from '../firmware/grblCommands.js';

export const defaultAxisMap = {
  X: "X",
  Y: "Y",
  Z: "Z",
  R: "A", // map rotation to "A" by default; change to "E" or custom if your firmware needs it
};

/**
 * Feeds matched to FluidNC config.yaml axis max rates:
 *   X 6000 mm/min (accel 500), Y 3000 mm/min (accel 200), Z 1000 mm/min (accel 25)
 * XY travel/clamp uses Y max so diagonals stay within the slower axis.
 */
export const SAFE_FEEDS = {
  travelXY: 2500,  // mm/min — rapid XY travel (≤ Y max 3000)
  dispenseXY: 2000, // mm/min — outline / bead tracing (controlled glue bead)
  z: 900,          // mm/min — Z plunge / retract (≤ Z max 1000)
  jog: 4000,       // mm/min — manual / vision jogs
  maxXY: 3000,     // hard clamp = FluidNC Y max_rate_mm_per_min
  maxZ: 1000,      // hard clamp = FluidNC Z max_rate_mm_per_min
  maxX: 6000,      // FluidNC X max_rate_mm_per_min (reference)
};

export const defaultFeeds = {
  travel: { X: SAFE_FEEDS.travelXY, Y: SAFE_FEEDS.travelXY, Z: SAFE_FEEDS.z, R: SAFE_FEEDS.jog },
  work: { X: SAFE_FEEDS.dispenseXY, Y: SAFE_FEEDS.dispenseXY, Z: SAFE_FEEDS.z, R: SAFE_FEEDS.jog },
};

/** Clamp a feedrate (mm/min) to the safe XY envelope. */
export function clampFeedXY(feed, fallback = SAFE_FEEDS.travelXY) {
  const v = Number(feed);
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.max(1, Math.min(SAFE_FEEDS.maxXY, Math.round(v)));
}

/** Clamp a Z feedrate (mm/min). */
export function clampFeedZ(feed, fallback = SAFE_FEEDS.z) {
  const v = Number(feed);
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.max(1, Math.min(SAFE_FEEDS.maxZ, Math.round(v)));
}

export function header({ units = "mm", absolute = true } = {}) {
  const lines = [];
  lines.push(units === "in" ? "G20" : "G21");
  lines.push(absolute ? "G90" : "G91");
  // Note: M82 (absolute extrusion) is Marlin-specific — removed for GRBL
  return lines;
}

export function setAbsolute(on = true) {
  return [on ? "G90" : "G91"];
}

export function setWorkZero({ x, y, z, r }, axisMap = defaultAxisMap) {
  const parts = [];
  if (x !== undefined) parts.push(`${axisMap.X}0`);
  if (y !== undefined) parts.push(`${axisMap.Y}0`);
  if (z !== undefined) parts.push(`${axisMap.Z}0`);
  if (r !== undefined) parts.push(`${axisMap.R}0`);
  return parts.length ? [`G92 ${parts.join(" ")}`] : [];
}

export function home({ x = true, y = true, z = true, r = false } = {}) {
  // GRBL: $H homes all configured axes. Individual axis homing uses $HX, $HY, $HZ.
  // If only specific axes are requested, use individual commands; otherwise $H for all.
  const allAxes = x && y && z && !r;
  if (allAxes) return ['$H'];
  const cmds = [];
  if (x) cmds.push('$HX');
  if (y) cmds.push('$HY');
  if (z) cmds.push('$HZ');
  return cmds.length ? cmds : ['$H'];
}

export function moveAbs({ x, y, z, r, feed }, axisMap = defaultAxisMap) {
  const parts = [];
  if (x !== undefined) parts.push(`${axisMap.X}${fmt(x)}`);
  if (y !== undefined) parts.push(`${axisMap.Y}${fmt(y)}`);
  if (z !== undefined) parts.push(`${axisMap.Z}${fmt(z)}`);
  if (r !== undefined) parts.push(`${axisMap.R}${fmt(r)}`);
  if (!parts.length) return [];
  const hasXY = x !== undefined || y !== undefined;
  const f = feed != null
    ? ` F${hasXY ? clampFeedXY(feed) : clampFeedZ(feed)}`
    : "";
  return [`G1 ${parts.join(" ")}${f}`];
}

export function jogRel({ dx, dy, dz, dr, feed }, axisMap = defaultAxisMap) {
  const parts = [];
  if (dx != null && Math.abs(dx) >= 0.001) parts.push(`${axisMap.X}${Number(dx).toFixed(3)}`);
  if (dy != null && Math.abs(dy) >= 0.001) parts.push(`${axisMap.Y}${Number(dy).toFixed(3)}`);
  if (dz != null && Math.abs(dz) >= 0.001) parts.push(`${axisMap.Z}${Number(dz).toFixed(3)}`);
  if (dr != null && Math.abs(dr) >= 0.001) parts.push(`${axisMap.R}${Number(dr).toFixed(3)}`);
  if (!parts.length) return [];
  const hasXY = (dx != null && Math.abs(dx) >= 0.001) || (dy != null && Math.abs(dy) >= 0.001);
  const f = feed != null
    ? ` F${hasXY ? clampFeedXY(feed) : clampFeedZ(feed)}`
    : "";
  // GRBL v1.1+ native real-time jog: $J=G91 G21 X... Y... F...
  // Atomic, strictly relative, leaves G90 modal parser state untouched, and
  // completely prevents GRBL from misinterpreting small relative jog values
  // (e.g. 0.059, 0.005) as absolute coordinates of the home position!
  return [`$J=G91 G21 ${parts.join(" ")}${f}`];
}

export function dwell(ms = 50) {
  // In GRBL, G4 P is in seconds
  const sec = Math.max(0, ms) / 1000;
  console.log("dwell sec: ", sec);
  return [`G4 P${sec.toFixed(3)}`];
}

function fmt(n) {
  // Keep 3 decimals max to avoid long floats
  return Number(n).toFixed(3).replace(/\.?0+$/, "");
}

export function dispensePoint({
  x, y,
  zWork = 0.5,
  zSafe = 5,
  feedXY = SAFE_FEEDS.travelXY,
  feedZ = SAFE_FEEDS.z,
  pressure = 0,
  dwellMs = 0,
  pwmDuty = 255,
  axisMap = defaultAxisMap
}) {
  const cmds = [];
  // Move to location at safe height
  cmds.push(...moveAbs({ x, y, z: zSafe, feed: feedXY }, axisMap));

  // Move down to work height
  cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));

  // Trigger ON — using fw.dispenserOn
  if (pressure > 0) cmds.push(fw.dispenserOn(pwmDuty));

  // Dwell
  if (dwellMs > 0) cmds.push(...dwell(dwellMs));

  // Trigger OFF — using fw.dispenserOff
  if (pressure > 0) cmds.push(fw.dispenserOff);

  // Retract to safe height
  cmds.push(...moveAbs({ z: zSafe, feed: feedZ }, axisMap));

  return cmds;
} 

/**
 * Dispense a continuous glue bead along the pad's longer axis.
 * Valve opens at the start position, machine moves to the end while dispensing, then valve closes.
 *
 * @param {string} beadAxis - 'X' or 'Y' — the axis to travel along
 * @param {number} beadLength - full length of the bead in mm (use pad.height or pad.width)
 * @param {number} feedBead - feed rate while dispensing (mm/min) — slower = more glue
 */
export function dispenseBead({
  x, y,
  beadLength,
  beadAxis = 'Y',
  zWork = 0.5,
  zSafe = 5,
  feedXY = SAFE_FEEDS.travelXY,
  feedZ = SAFE_FEEDS.z,
  feedBead = SAFE_FEEDS.dispenseXY,
  pressure = 0,
  pwmDuty = 255,
  axisMap = defaultAxisMap
}) {
  const cmds = [];
  const half = beadLength / 2;

  const startX = beadAxis === 'X' ? x - half : x;
  const startY = beadAxis === 'Y' ? y - half : y;
  const endX   = beadAxis === 'X' ? x + half : x;
  const endY   = beadAxis === 'Y' ? y + half : y;

  // Travel to bead start at safe height
  cmds.push(...moveAbs({ x: startX, y: startY, z: zSafe, feed: feedXY }, axisMap));
  // Lower to work height
  cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));
  // Trigger ON — using fw.dispenserOn
  if (pressure > 0) cmds.push(fw.dispenserOn(pwmDuty));
  // Sweep to bead end with valve open
  cmds.push(...moveAbs({ x: endX, y: endY, feed: feedBead }, axisMap));
  // Trigger OFF — using fw.dispenserOff
  if (pressure > 0) cmds.push(fw.dispenserOff);
  // Retract to safe height
  cmds.push(...moveAbs({ z: zSafe, feed: feedZ }, axisMap));

  return cmds;
}

/**
 * Dispense a continuous glue bead along the outer boundary/outline of a component.
 *
 * @param {Array<{x: number, y: number}>} boundaryPoints - Ordered perimeter vertices in machine coordinates
 * @param {number} zWork - Dispensing height
 * @param {number} zSafe - Safe clearance travel height
 * @param {number} feedXY - Rapid travel feedrate (mm/min)
 * @param {number} feedZ - Z plunge/retract feedrate (mm/min)
 * @param {number} feedDispense - Perimeter tracing speed (mm/min)
 * @param {number} pressure - Pressure setting / flag
 * @param {number} pwmDuty - Valve PWM duty (default 255)
 * @param {Object} axisMap - Machine axis mapping
 * @returns {Array<string>} G-code command lines
 */
export function dispenseOutline({
  boundaryPoints = [],
  zWork = 0.5,
  zSafe = 5,
  feedXY = SAFE_FEEDS.travelXY,
  feedZ = SAFE_FEEDS.z,
  feedDispense = SAFE_FEEDS.dispenseXY,
  pressure = 1,
  pwmDuty = 255,
  valveOn = null,
  valveOff = null,
  axisMap = defaultAxisMap
}) {
  if (!boundaryPoints || boundaryPoints.length < 2) return [];

  const cmds = [];
  const startPt = boundaryPoints[0];
  const onCmd = valveOn || fw.dispenserOn(pwmDuty);
  const offCmd = valveOff || fw.dispenserOff;

  // 1. Travel to first boundary vertex at safe height (Signal: LOW/OFF)
  cmds.push(...moveAbs({ x: startPt.x, y: startPt.y, z: zSafe, feed: feedXY }, axisMap));

  // 2. Lower to dispensing work height (Signal: LOW/OFF)
  cmds.push(...moveAbs({ z: zWork, feed: feedZ }, axisMap));

  // 3. Trigger valve/dispenser ON (Signal: HIGH/ON — glue flows!)
  cmds.push(onCmd);

  // 4. Trace the outer boundary edges at dispensing feedrate (Signal: HIGH/ON)
  for (let i = 1; i < boundaryPoints.length; i++) {
    const pt = boundaryPoints[i];
    cmds.push(...moveAbs({ x: pt.x, y: pt.y, feed: feedDispense }, axisMap));
  }

  // 5. Ensure closed perimeter back to start point (Signal: HIGH/ON)
  const lastPt = boundaryPoints[boundaryPoints.length - 1];
  const isClosed = Math.hypot(lastPt.x - startPt.x, lastPt.y - startPt.y) < 0.005;
  if (!isClosed) {
    cmds.push(...moveAbs({ x: startPt.x, y: startPt.y, feed: feedDispense }, axisMap));
  }

  // 6. Trigger valve/dispenser OFF (Signal: LOW/OFF — glue stops!)
  cmds.push(offCmd);

  // 7. Retract to safe height (Signal: LOW/OFF)
  cmds.push(...moveAbs({ z: zSafe, feed: feedZ }, axisMap));

  return cmds;
}
