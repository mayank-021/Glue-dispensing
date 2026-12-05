import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useToast } from '../Toast.jsx';
import { clampFeedXY, clampFeedZ, jogRel, SAFE_FEEDS } from "../lib/motion/gcode.js";
import { applyTransform, fitSimilarity, fitAffine } from "../lib/utils/transform2d.js";
import { fw, parseGrblStatus } from '../lib/firmware/grblCommands.js';
import { extractSilkscreenBoxesMm } from '../lib/gerber/extractPads.js';
import "./AutomatedDispensingPanel.css";
import { buildJobGlueSummary, GlueStore } from '../lib/glue/glueTracker.js';
import { getZOffsetForPoint } from './BedCalibrationPanel.jsx';
import { NozzleMaintenanceManager } from '../lib/maintenance/nozzleMaintenance.js';
import MaintenanceManager from './MaintenanceManager.jsx';
import {
  SPC_KEY, spcLoad, spcAppend, parsePnpCsv, parseLdpFile, matchGerberPadsToLdp,
  detectDnpComponents, autoComputePnpOffset, getComponentBoundaryOffsets, getComponentDimensions, calculatePerimeterLength,
  detectPanelFromFiducials, groupPadsIntoComponents, computePadsBoundingBox, matchGerberPadsToPnpComponents,
  detectBoundaryCollisions, savePackageToLibrary,
  nearestNeighborSort, totalTravelMm, Sparkline,
} from './dispensingHelpers.jsx';

const nozzleMaintenance = new NozzleMaintenanceManager();

export default function AutomatedDispensingPanel({
  side = 'top',
  dispensingSequencer,
  dispensingSequence,
  safeSequence,
  referencePoint,
  selectedOrigin,
  pressureSettings,
  speedSettings,
  boardOutline,
  useSafePathPlanning = false,
  setUseSafePathPlanning,
  onStartJob,
  onJobComplete,
  fiducials = [],
  xf,
  applyXf,
  isConnected = false,
  isHomed = false,
  machinePosition = { x: 0, y: 0, z: 0 },
  panelBoards = [],
  panelInfo = null,
  panelXf = null,
  panelRailFiducials = [],
  toolOffset = { dx: 0, dy: 0 },
  isAdminMode = false,
  onJobStageChange,
  onJobReportChange,
  onJobFailure,
  onGlueStatusChange,
  onNozzleHealthChange,
  tipManager,
  safetySystem,
  fluxManager,
  fumeManager,
  tipCleanerManager,
  tipRotationManager,
  motionManager = null,
  pads = [],
  layers = [],
  onComponentOverlaysChange,
}) {
  const toast = useToast();
  const [isJobRunning, setIsJobRunning] = useState(false);
  const isJobRunningRef = useRef(false);
  const [resumeFromPad, setResumeFromPad] = useState(() => parseInt(localStorage.getItem('resumeFromPad') || '0'));
  const globalPointCountRef = useRef(0);
  const prevConnectedRef = useRef(isConnected);
  const [autoResumeCountdown, setAutoResumeCountdown] = useState(null); // null | { padIndex, secondsLeft }
  const autoResumeCancelRef = useRef(null);
  const [dynamicPanelCorrection, setDynamicPanelCorrection] = useState(true); // Default to ON if panelized

  const [nozzleDia, setNozzleDia] = useState(() => parseFloat(localStorage.getItem('nozzleDia') || '0.6'));
  const [glueStock, setGlueStock] = useState(() => GlueStore.getStock());
  const [glueSummary, setGlueSummary] = useState(null);

  // Advanced Flow State
  const [jobStage, setJobStage] = useState('idle'); // idle, homing, loading, registering, dispensing, finished
  useEffect(() => {
    if (onJobStageChange) onJobStageChange(jobStage);
  }, [jobStage, onJobStageChange]);
  const [machineStatus, setMachineStatus] = useState('idle');
  const [jobProgress, setJobProgress] = useState({ current: 0, total: 0 });

  // Pad Alignment Preview state
  const [previewPadIdx, setPreviewPadIdx] = useState(0);

  // Live Calibration Correction — accumulated from user's 'Capture True Center' actions
  const [calibCaptures, setCalibCaptures] = useState(() => {
    try { return JSON.parse(localStorage.getItem('calibCaptures') || '[]'); } catch { return []; }
  });
  // Averaged correction vector applied to every pad
  const calibCorrection = calibCaptures.length > 0
    ? {
      x: calibCaptures.reduce((s, c) => s + c.delta.x, 0) / calibCaptures.length,
      y: calibCaptures.reduce((s, c) => s + c.delta.y, 0) / calibCaptures.length,
    }
    : { x: 0, y: 0 };

  // Machine Configuration State
  const [valveOnCmd, setValveOnCmd] = useState(() => localStorage.getItem('dispenser_valveOnCmd') || 'M8');
  const [valveOffCmd, setValveOffCmd] = useState(() => localStorage.getItem('dispenser_valveOffCmd') || 'M9');
  const [dispenseHeight, setDispenseHeight] = useState(0.5);
  const [safeTravelHeight, setSafeTravelHeight] = useState(5.0);
  const [localToolOffset, setLocalToolOffset] = useState(() => {
    try {
      const stored = localStorage.getItem('toolOffset');
      return stored ? JSON.parse(stored) : (toolOffset || { dx: 0, dy: 0 });
    } catch {
      return toolOffset || { dx: 0, dy: 0 };
    }
  });

  useEffect(() => {
    if (toolOffset && (toolOffset.dx !== undefined || toolOffset.dy !== undefined)) {
      setLocalToolOffset(toolOffset);
    }
  }, [toolOffset]);

  const updateToolOffset = (newOffset) => {
    setLocalToolOffset(newOffset);
    try {
      localStorage.setItem('toolOffset', JSON.stringify(newOffset));
      localStorage.setItem('nozzleMaintenance_toolOffset', JSON.stringify(newOffset));
      window.dispatchEvent(new Event('storage'));
    } catch {}
  };

  useEffect(() => {
    const handleStorageChange = () => {
      try {
        const stored = localStorage.getItem('toolOffset') || localStorage.getItem('nozzleMaintenance_toolOffset');
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && (parsed.dx !== undefined || parsed.dy !== undefined)) {
            setLocalToolOffset(parsed);
          }
        }
      } catch {}
    };
    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);
  const [viscosity, setViscosity] = useState('medium'); // low, medium, high
  const [baseDwellTime, setBaseDwellTime] = useState(120);
  const [beadAreaThreshold, setBeadAreaThreshold] = useState(2.0); // mm² — pads above this use bead mode
  const [beadFeedRate, setBeadFeedRate] = useState(SAFE_FEEDS.dispenseXY); // mm/min outline/bead (≤ GRBL Y max)
  const [localPressure, setLocalPressure] = useState(() => pressureSettings?.customPressure || 25);
  const [pwmDuty, setPwmDuty] = useState(255);
  const [currentPadInfo, setCurrentPadInfo] = useState(null);
  const [jobReport, setJobReport] = useState(null);
  const jobStartTimeRef = useRef(null);
  const pwmDisplayRef = useRef(null);
  const [batchHistory, setBatchHistory] = useState([]);
  const [showBatchReport, setShowBatchReport] = useState(false);

  // Pick & Place CSV / LDP import state
  const [pnpComponents, setPnpComponents] = useState([]);
  const [pnpFile, setPnpFile] = useState('');
  const [ldpMap, setLdpMap] = useState(() => new Map());
  const [ldpFile, setLdpFile] = useState('');
  const [pnpSideFilter, setPnpSideFilter] = useState('top');
  const [glueDotVolUl, setGlueDotVolUl] = useState(0.005);
  const [pnpFlipY, setPnpFlipY] = useState(false);
  const [pnpOffsetX, setPnpOffsetX] = useState(0);
  const [pnpOffsetY, setPnpOffsetY] = useState(0);
  const [pnpExcluded, setPnpExcluded] = useState(() => new Set()); // Set of excluded component IDs
  const [dotSpacingMm, setDotSpacingMm] = useState(2.0);           // gap between dots in dual/quad pattern
  const [customDotPatterns, setCustomDotPatterns] = useState({});   // { compId: 'single'|'dual'|'quad' }
  const [boundaryMarginMm, setBoundaryMarginMm] = useState(() => {
    try { const v = parseFloat(localStorage.getItem('dispenser_boundaryMarginMm')); return Number.isFinite(v) ? v : 0.25; } catch { return 0.25; }
  });
  const [valvePullbackMm, setValvePullbackMm] = useState(() => {
    try { const v = parseFloat(localStorage.getItem('dispenser_valvePullbackMm')); return Number.isFinite(v) ? v : 0.30; } catch { return 0.30; }
  });
  const [defaultBoundaryPattern, setDefaultBoundaryPattern] = useState(() => {
    try { return localStorage.getItem('dispenser_defaultPattern') || 'perimeter'; } catch { return 'perimeter'; }
  });
  const [compPatternOverrides, setCompPatternOverrides] = useState({}); // { [compId]: 'perimeter'|'two-sides'|'l-shape' }
  const [compSizeOverrides, setCompSizeOverrides] = useState({});       // { [compId]: { width?, height?, rotation? } }
  const [packageLibVersion, setPackageLibVersion] = useState(0);        // triggers recompute when library updates
  const [selectedCadCompId, setSelectedCadCompId] = useState(null);
  const [groupSelectMode, setGroupSelectMode] = useState(false);
  const [selectedGroupIds, setSelectedGroupIds] = useState(() => new Set());
  const [manualMergedGroups, setManualMergedGroups] = useState([]); // [{ id, memberIds: [] }]
  const [optimizePath, setOptimizePath] = useState(true);           // nearest-neighbor reorder
  const [pnpPanelRows, setPnpPanelRows] = useState(1);
  const [pnpPanelCols, setPnpPanelCols] = useState(1);
  const [pnpPanelStepX, setPnpPanelStepX] = useState(0);
  const [pnpPanelStepY, setPnpPanelStepY] = useState(0);
  const [pnpPanelSequence, setPnpPanelSequence] = useState('row'); // 'row' | 'snake' | 'col'
  const activeLoopBoardsRef = useRef([]);

  // Tracks which sub-board within the panel is currently being dispensed (0-based)
  const [currentBoardIdx, setCurrentBoardIdx] = useState(0);

  // Z-axis surface probing
  const [enableSurfaceProbe, setEnableSurfaceProbe] = useState(false);
  const probedSurfaceZRef = useRef(null);
  const [probeResult, setProbeResult] = useState(null); // null | 'contact' | 'no-contact'

  // Board presence detection
  const [boardCheckResult, setBoardCheckResult] = useState(null); // null | {present, confidence, std_dev, reason}
  const [boardCheckBusy, setBoardCheckBusy] = useState(false);
  const [boardConfirmed, setBoardConfirmed] = useState(false);

  // Recipe save/load
  const [savedRecipes, setSavedRecipes] = useState(() => {
    try { return JSON.parse(localStorage.getItem('glueRecipes') || '{}'); } catch { return {}; }
  });
  const [recipeName, setRecipeName] = useState('');
  const [activeRecipe, setActiveRecipe] = useState('');

  // Nozzle purge (default false for safety)
  const [purgeEnabled, setPurgeEnabled] = useState(false);
  const [purgeDurationMs, setPurgeDurationMs] = useState(2000);
  const [isPurging, setIsPurging] = useState(false);

  // Camera Alignment Verification / Dry Run mode (moves camera crosshair to verify pad alignment without dispensing)
  const [dryRunMode, setDryRunMode] = useState(() => {
    try {
      const v = localStorage.getItem('dryRunMode');
      return v !== null ? v === 'true' : false; // Default false so real dispensing jobs fire the valve!
    } catch { return false; }
  });
  useEffect(() => { localStorage.setItem('dryRunMode', String(dryRunMode)); }, [dryRunMode]);

  // Option to lower Z down to inspection height at each component center point
  const [dryRunLowerZ, setDryRunLowerZ] = useState(() => {
    try {
      const v = localStorage.getItem('dryRunLowerZ');
      return v !== null ? v === 'true' : true; // Default true as requested
    } catch { return true; }
  });
  useEffect(() => { localStorage.setItem('dryRunLowerZ', String(dryRunLowerZ)); }, [dryRunLowerZ]);

  // Option to automatically center camera crosshair directly over component centroid via optical vision
  const [dryRunAutoCenter, setDryRunAutoCenter] = useState(() => {
    try {
      const v = localStorage.getItem('dryRunAutoCenter');
      return v !== null ? v === 'true' : true;
    } catch { return true; }
  });
  useEffect(() => { localStorage.setItem('dryRunAutoCenter', String(dryRunAutoCenter)); }, [dryRunAutoCenter]);

  // Real-time tracking of machine coordinates and GRBL state
  const machinePositionRef = useRef(machinePosition || { x: 0, y: 0, z: 0 });
  const grblStateRef = useRef('Idle');
  useEffect(() => {
    if (machinePosition) machinePositionRef.current = machinePosition;
  }, [machinePosition]);

  // Dot verification
  const [enableDotVerification, setEnableDotVerification] = useState(false);
  const [dotCheckResults, setDotCheckResults] = useState([]); // {padIndex, passed, diameter_mm, confidence}

  // Nozzle clog notification (requires dot verification to be on)
  const [clogDetectionEnabled, setClogDetectionEnabled] = useState(false);
  const [clogThreshold, setClogThreshold] = useState(2);     // consecutive failures before notifying
  const [clogNotification, setClogNotification] = useState(null); // {padId, failedCount} while paused
  const clogPausedRef = useRef(false);
  const [isOperatorPaused, setIsOperatorPaused] = useState(false);
  const operatorPausedRef = useRef(false);
  const consecutiveFailsRef = useRef(0);
  const retryCurrentPadRef = useRef(false);

  // SPC trend data (persisted across jobs in localStorage)
  const [spcData, setSpcData] = useState(() => spcLoad());

  // Per-pad log accumulator (ref so it's readable inside async loop without stale closure)
  const padLogRef = useRef([]);
  // Spatial correction map: [{x, y, dx, dy}] vectors accumulated across jobs via find_pad
  const correctionVectorsRef = useRef([]);

  // Apply viscosity presets automatically when changed
  useEffect(() => {
    if (viscosity === 'low') {
      setBaseDwellTime(60);
      setDispenseHeight(0.3);
      setSafeTravelHeight(4.0);
    } else if (viscosity === 'high') {
      setBaseDwellTime(200);
      setDispenseHeight(0.6);
      setSafeTravelHeight(6.0);
    } else {
      setBaseDwellTime(120);
      setDispenseHeight(0.5);
      setSafeTravelHeight(5.0);
    }
  }, [viscosity]);

  const refPoint = referencePoint || selectedOrigin;
  const activeSequence = useSafePathPlanning ? safeSequence : dispensingSequence;

  // PnP mode: use component centroids from CSV instead of Gerber pads
  const isPnpMode = pnpComponents.length > 0;
  const isPnpPanel = isPnpMode && (pnpPanelRows > 1 || pnpPanelCols > 1);
  const effectiveBoardCount = isPnpPanel ? pnpPanelRows * pnpPanelCols : (panelBoards?.length || 1);
  // All components matching the side filter — shown in table (includes excluded rows)
  const sideFilteredComponents = isPnpMode
    ? (pnpSideFilter === 'all' ? pnpComponents : pnpComponents.filter(c => c.side === pnpSideFilter))
    : [];

  // Gerber pads grouped by real refdes — exclude synthetic auto-cluster IDs (C1, C2, IC1...)
  const gerberComponentsById = useMemo(() => {
    const map = new Map();
    try {
      for (const g of groupPadsIntoComponents(pads || [])) {
        if (g.sizeSource === 'gerber_pair' || g.sizeSource === 'gerber_cluster') continue;
        const key = String(g.componentIdentifier || g.id || '').toUpperCase();
        if (key) map.set(key, g);
      }
    } catch { /* ignore */ }
    return map;
  }, [pads]);

  // Extract closed component courtyard boxes from Silkscreen Gerber layers (.GTO/.GBO)
  const silkscreenBoxes = useMemo(() => {
    if (!Array.isArray(layers) || layers.length === 0) return [];
    const boxes = [];
    for (const l of layers) {
      if (l.type === 'silkscreen' && l.text) {
        boxes.push(...extractSilkscreenBoxesMm(l.text, l.side || 'top'));
      }
    }
    return boxes;
  }, [layers]);

  // Active components only — drives the actual job (one outline per component).
  // Uses Voronoi nearest-owner Gerber matching so dense neighbors never steal each other's pads.
  const filteredPnpComponents = useMemo(() => {
    const rawActiveBase = sideFilteredComponents
      .filter(c => !pnpExcluded.has(c.id))
      .map(c => {
        const ov = compSizeOverrides[c.id];
        return {
          ...c,
          pkg: c.pkg || c.footprint,
          footprint: c.footprint || c.pkg,
          x: c.x + pnpOffsetX,
          y: (pnpFlipY ? -c.y : c.y) + pnpOffsetY,
          width: ov?.width != null ? ov.width : c.width,
          height: ov?.height != null ? ov.height : c.height,
          rotation: ov?.rotation != null ? ov.rotation : c.rotation,
          sizeSource: ov?.width != null ? 'manual' : (c.sizeSource || 'estimate'),
        };
      });

    // Deduplicate same-refdes (< 4.0mm) or co-located (< 0.5mm) entries so a component is never drawn twice
    const activeBase = [];
    for (const c of rawActiveBase) {
      const cId = String(c.id || '').trim().toUpperCase();
      const dupIdx = activeBase.findIndex(existing => {
        const eId = String(existing.id || '').trim().toUpperCase();
        const dist = Math.hypot(existing.x - c.x, existing.y - c.y);
        return (cId && eId === cId && dist < 4.0) || dist < 0.5;
      });
      if (dupIdx < 0) {
        activeBase.push(c);
      } else {
        const existing = activeBase[dupIdx];
        const score = item => (item.sizeSource === 'manual' ? 4 : item.sizeSource === 'csv' ? 3 : item.pkg ? 2 : 1);
        if (score(c) > score(existing)) {
          activeBase[dupIdx] = c;
        }
      }
    }

    // Pre-assign Gerber pads using exact .ldp pad ownership first, then Voronoi fallback
    const ldpMatchedByKey = matchGerberPadsToLdp(ldpMap, pads || [], pnpOffsetX, pnpOffsetY, pnpFlipY);
    const voronoiMap = matchGerberPadsToPnpComponents(activeBase, pads || []);

    return activeBase.map(base => {
      if (base.sizeSource === 'manual') return base;
      const key = String(base.id || base.componentIdentifier || '').toUpperCase();
      const ldpPads = ldpMatchedByKey.get(key);
      if (ldpPads && ldpPads.length >= 1) {
        return {
          ...base,
          memberPads: ldpPads,
          padCount: ldpPads.length,
          sizeSource: (base.sizeSource === 'csv' || base.sizeSource === 'footprint') ? base.sizeSource : 'gerber',
          centerMethod: 'ldp+gerber_locked',
        };
      }
      const gerber = gerberComponentsById.get(key);
      if (gerber && Array.isArray(gerber.memberPads) && gerber.memberPads.length >= 1 && Math.hypot(gerber.x - base.x, gerber.y - base.y) <= 2.5) {
        return {
          ...base,
          memberPads: gerber.memberPads,
          padCount: gerber.padCount || gerber.memberPads.length,
          sizeSource: (base.sizeSource === 'csv' || base.sizeSource === 'footprint') ? base.sizeSource : 'gerber',
          centerMethod: 'pnp_csv+gerber_oriented',
        };
      }
      const ownedPads = voronoiMap.get(base.id) || [];
      if (ownedPads.length >= 2) {
        return {
          ...base,
          memberPads: ownedPads,
          padCount: ownedPads.length,
          sizeSource: (base.sizeSource === 'csv' || base.sizeSource === 'footprint') ? base.sizeSource : 'gerber',
          centerMethod: 'pnp_csv+gerber_voronoi',
        };
      }
      // Silkscreen courtyard box fallback: match closed silkscreen rectangle centered near (base.x, base.y)
      if (base.sizeSource === 'estimate' && silkscreenBoxes.length > 0) {
        const silkMatch = silkscreenBoxes.find(sb =>
          (!sb.side || !base.side || sb.side === base.side) &&
          Math.hypot(sb.x - base.x, sb.y - base.y) <= 0.85
        );
        if (silkMatch) {
          return {
            ...base,
            width: silkMatch.width,
            height: silkMatch.height,
            sizeSource: 'silkscreen',
            centerMethod: 'pnp_csv+silkscreen_courtyard',
          };
        }
      }
      return base;
    });
  }, [sideFilteredComponents, pnpExcluded, pnpOffsetX, pnpOffsetY, pnpFlipY, gerberComponentsById, pads, silkscreenBoxes, compSizeOverrides, packageLibVersion, ldpMap]);

  // Nearest-neighbor reorder of active components (same set, cheaper travel path)
  const optimizedPnpComponents = useMemo(() => {
    if (!isPnpMode || !optimizePath || filteredPnpComponents.length <= 2) return filteredPnpComponents;
    return nearestNeighborSort(filteredPnpComponents);
  }, [filteredPnpComponents, optimizePath, isPnpMode]);

  const effectiveSequence = useMemo(() => {
    const baseSeq = isPnpMode ? optimizedPnpComponents : activeSequence;
    if (!manualMergedGroups || manualMergedGroups.length === 0) return baseSeq;

    const mergedMemberSet = new Set();
    const result = [];
    for (const grp of manualMergedGroups) {
      const members = baseSeq.filter(c => grp.memberIds.includes(c.id));
      if (members.length < 2) continue;
      members.forEach(m => mergedMemberSet.add(m.id));
      const allMemberPads = members.flatMap(m => (Array.isArray(m.memberPads) && m.memberPads.length > 0) ? m.memberPads : [m]);
      const bbox = computePadsBoundingBox(allMemberPads, { purpose: 'outline' });
      if (bbox) {
        result.push({
          ...members[0],
          id: grp.id,
          componentIdentifier: grp.id,
          pkg: members.map(m => m.id).join('+'),
          x: bbox.x,
          y: bbox.y,
          width: bbox.width,
          height: bbox.height,
          rotation: 0,
          memberPads: allMemberPads,
          padCount: allMemberPads.length,
          sizeSource: 'manual_group',
          isManualGroup: true,
        });
      }
    }
    for (const c of baseSeq) {
      if (!mergedMemberSet.has(c.id)) result.push(c);
    }
    return result;
  }, [isPnpMode, optimizedPnpComponents, activeSequence, manualMergedGroups]);

  // Find which board a given pad belongs to by spatial proximity
  const getPadBoard = useCallback((pad) => {
    if (!panelBoards || panelBoards.length === 0) return null;
    if (panelBoards.length === 1) return panelBoards[0];
    let bestBoard = panelBoards[0];
    let bestDist = Infinity;
    for (const b of panelBoards) {
      const fids = b.fiducials?.filter(f => f.design);
      let bx, by;
      if (fids && fids.length > 0) {
        bx = fids.reduce((sum, f) => sum + f.design.x, 0) / fids.length;
        by = fids.reduce((sum, f) => sum + f.design.y, 0) / fids.length;
      } else {
        bx = b.offsetX || 0;
        by = b.offsetY || 0;
      }
      const d = Math.hypot(pad.x - bx, pad.y - by);
      if (d < bestDist) {
        bestDist = d;
        bestBoard = b;
      }
    }
    return bestBoard;
  }, [panelBoards]);

  // Determine whether pads/components are already placed across the full flat panel.
  // A sequence is ONLY flat if components actually populate at least 2 distinct boards!
  const isFlatPads = useMemo(() => {
    if (!panelBoards || panelBoards.length <= 1 || !effectiveSequence || effectiveSequence.length === 0) return false;
    const boardsWithPads = new Set();
    for (const pad of effectiveSequence) {
      const b = getPadBoard(pad);
      if (b) boardsWithPads.add(b.id);
    }
    return boardsWithPads.size >= Math.min(2, panelBoards.length);
  }, [panelBoards, effectiveSequence, getPadBoard]);

  // Sync resolved component boundaries & glue perimeter paths up to the main PCB SVG overlay
  useEffect(() => {
    if (typeof onComponentOverlaysChange !== 'function') return;
    if (!effectiveSequence || effectiveSequence.length === 0) {
      onComponentOverlaysChange([]);
      return;
    }
    const collisionMap = detectBoundaryCollisions(effectiveSequence, {
      margin: boundaryMarginMm,
      patternOverrides: compPatternOverrides,
      defaultPattern: defaultBoundaryPattern,
    });
    const baseOverlays = effectiveSequence.map(c => {
      const dims = getComponentDimensions(c);
      const pat = compPatternOverrides[c.id] || defaultBoundaryPattern || 'perimeter';
      return {
        id: c.id,
        x: c.x,
        y: c.y,
        width: dims.width,
        height: dims.height,
        rotation: c.rotation || 0,
        sizeSource: dims.sizeSource || c.sizeSource || 'estimate',
        bodyOffsets: getComponentBoundaryOffsets(c, { margin: 0, pattern: 'perimeter' }),
        glueOffsets: getComponentBoundaryOffsets(c, { margin: boundaryMarginMm, pattern: pat }),
        isSelected: selectedCadCompId === c.id,
        hasCollision: collisionMap.has(c.id),
        side: c.side || side,
      };
    }).filter(c => !c.side || c.side === 'all' || c.side === side);

    // Replicate component overlays across all panel boards when working from a single-board PnP/component list
    let overlays = baseOverlays;
    if (isPnpPanel) {
      overlays = [];
      for (let row = 0; row < pnpPanelRows; row++) {
        for (let col = 0; col < pnpPanelCols; col++) {
          const ox = col * pnpPanelStepX;
          const oy = row * pnpPanelStepY;
          for (const ov of baseOverlays) {
            overlays.push({ ...ov, x: ov.x + ox, y: ov.y + oy });
          }
        }
      }
    } else if (!isFlatPads && Array.isArray(panelBoards) && panelBoards.length > 1) {
      const boardOffsets = panelBoards.filter(b => b.offsetX != null || b.offsetY != null);
      if (boardOffsets.length > 1) {
        overlays = [];
        for (const b of boardOffsets) {
          const ox = Number(b.offsetX) || 0;
          const oy = Number(b.offsetY) || 0;
          for (const ov of baseOverlays) {
            overlays.push({ ...ov, x: ov.x + ox, y: ov.y + oy });
          }
        }
      }
    }
    onComponentOverlaysChange(overlays);
  }, [effectiveSequence, boundaryMarginMm, compPatternOverrides, defaultBoundaryPattern, selectedCadCompId, onComponentOverlaysChange, isPnpPanel, pnpPanelRows, pnpPanelCols, pnpPanelStepX, pnpPanelStepY, isFlatPads, panelBoards, side]);

  // Travel savings vs original CSV order — computed in machine space across ALL panel boards.
  const pathStats = useMemo(() => {
    if (!isPnpMode || filteredPnpComponents.length < 2) return null;
    const nBoards = panelBoards?.length || 1;

    // Helper: approximate machine coord for a component on a given board
    const toMC = (comp, board) => {
      const addOffset = !isFlatPads;
      const pt = {
        x: comp.x + (addOffset && board?.offsetX != null ? board.offsetX : 0),
        y: comp.y + (addOffset && board?.offsetY != null ? board.offsetY : 0),
      };
      if (applyXf && board?.xf) return applyTransform(board.xf, pt);
      if (panelXf) return applyTransform(panelXf, pt);
      return pt;
    };

    if (nBoards === 1 || !panelBoards?.length) {
      const orig = totalTravelMm(filteredPnpComponents);
      const opt = totalTravelMm(optimizedPnpComponents);
      const pct = orig > 0 ? Math.round((orig - opt) / orig * 100) : 0;
      return { orig: Math.round(orig), opt: Math.round(opt), pct, boards: 1 };
    }

    // Multi-board: flatten all (board × component) pairs into machine-space points
    const origFlat = panelBoards.flatMap(board =>
      filteredPnpComponents.map(c => toMC(c, board))
    );
    const optFlat = nearestNeighborSort(
      panelBoards.flatMap(board =>
        filteredPnpComponents.map(c => ({ ...c, ...toMC(c, board) }))
      )
    );
    const orig = totalTravelMm(origFlat);
    const opt = totalTravelMm(optFlat);
    const pct = orig > 0 ? Math.round((orig - opt) / orig * 100) : 0;
    return { orig: Math.round(orig), opt: Math.round(opt), pct, boards: nBoards };
  }, [filteredPnpComponents, optimizedPnpComponents, isPnpMode, panelBoards, panelXf, applyXf, isFlatPads]);

  // Compute predicted machine coordinate for a pad or PnP component on a specified board
  const getPadPredictedMachineCoord = useCallback((pad, boardIdx = 0) => {
    if (!pad) return null;
    const boards = (panelBoards && panelBoards.length > 0) ? panelBoards : [{ id: 1, offsetX: 0, offsetY: 0 }];
    const bIdx = Math.max(0, Math.min(boards.length - 1, boardIdx));
    const board = boards[bIdx];
    const boardXf = board?.xf || xf;
    const hasBoardSpecificXf = boardXf && boardXf !== panelXf;
    const effectiveXf = hasBoardSpecificXf ? boardXf : panelXf;

    if (effectiveXf) {
      const addOffset = !isFlatPads;
      const panelSpacePt = {
        x: pad.x + (addOffset && board?.offsetX != null ? board.offsetX : 0),
        y: pad.y + (addOffset && board?.offsetY != null ? board.offsetY : 0)
      };
      return applyTransform(effectiveXf, panelSpacePt);
    } else {
      const ox = selectedOrigin ? selectedOrigin.x : (boardOutline ? boardOutline.minX : 0);
      const oy = selectedOrigin ? selectedOrigin.y : (boardOutline ? boardOutline.minY : 0);
      const boardOffX = isPnpPanel && board?.offsetX != null ? board.offsetX : 0;
      const boardOffY = isPnpPanel && board?.offsetY != null ? board.offsetY : 0;
      return { x: pad.x - ox + boardOffX, y: pad.y - oy + boardOffY };
    }
  }, [panelBoards, xf, panelXf, isFlatPads, selectedOrigin, boardOutline, isPnpPanel]);

  const togglePnpExclude = (id) => setPnpExcluded(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // Total components to outline across all active PnP components
  const totalPnpDots = isPnpMode ? filteredPnpComponents.length : 0;

  // Refs for async access
  const xfRef = useRef(xf);
  const fiducialsRef = useRef(fiducials);

  // Queue for synchronous sending — entries are {resolve, reject} pairs
  const ackQueue = useRef([]);
  const firmwareFaultRef = useRef(null);

  // Soft axis limits — prevent moves outside machine travel envelope
  const [axisLimits, setAxisLimits] = useState(() => {
    try { return JSON.parse(localStorage.getItem('axisLimits') || 'null') || { maxX: 300, maxY: 300, maxZ: 50 }; }
    catch { return { maxX: 300, maxY: 300, maxZ: 50 }; }
  });

  useEffect(() => { xfRef.current = xf; }, [xf]);
  useEffect(() => { fiducialsRef.current = fiducials; }, [fiducials]);

  // When fiducial transform is solved, the camera already saw the board — auto-confirm board presence.
  useEffect(() => {
    if (xf) {
      setBoardConfirmed(true);
      setBoardCheckResult({ present: true, reason: 'Board confirmed automatically — fiducial transform solved by camera.' });
    }
  }, [xf]);
  useEffect(() => { localStorage.setItem('nozzleDia', String(nozzleDia)); }, [nozzleDia]);
  useEffect(() => { localStorage.setItem('axisLimits', JSON.stringify(axisLimits)); }, [axisLimits]);
  useEffect(() => { localStorage.setItem('calibCaptures', JSON.stringify(calibCaptures)); }, [calibCaptures]);

  // Auto-detect PnP panel layout — three strategies in priority order
  useEffect(() => {
    if (!isPnpMode) return;

    // Priority 1: Gerber SR (Step and Repeat) command — most precise
    if (panelInfo && (panelInfo.dimX > 1 || panelInfo.dimY > 1)) {
      setPnpPanelRows(panelInfo.dimY);
      setPnpPanelCols(panelInfo.dimX);
      setPnpPanelStepX(panelInfo.stepX);
      setPnpPanelStepY(panelInfo.stepY);
      return;
    }

    // Priority 2: panelBoards already has multiple boards (SR-built by App or flat panel)
    if (panelBoards && panelBoards.length > 1) {
      const xOff = [...new Set(panelBoards.map(b => b.offsetX || 0))].sort((a, b) => a - b);
      const yOff = [...new Set(panelBoards.map(b => b.offsetY || 0))].sort((a, b) => a - b);
      const cols = panelInfo?.dimX || Math.max(1, xOff.length);
      const rows = panelInfo?.dimY || Math.max(1, yOff.length);
      const stepX = panelInfo?.stepX ?? (cols > 1 ? parseFloat((xOff[1] - xOff[0]).toFixed(4)) : 0);
      const stepY = panelInfo?.stepY ?? (rows > 1 ? parseFloat((yOff[1] - yOff[0]).toFixed(4)) : 0);
      setPnpPanelRows(rows); setPnpPanelCols(cols);
      setPnpPanelStepX(stepX); setPnpPanelStepY(stepY);
      return;
    }

    // Priority 3: Flat-panelized Gerber (no SR) — detect from repeated fiducial positions.
    // The fiducial detector places sub-board fiducials in panelBoards or fiducials prop.
    const fids = [
      ...(panelBoards?.[0]?.fiducials || []),
      ...(panelBoards?.flatMap(b => b.fiducials || []) || []),
      ...(fiducials || [])
    ];
    const detected = detectPanelFromFiducials(fids);
    if (detected) {
      setPnpPanelRows(detected.rows || 1);
      setPnpPanelCols(detected.cols || 1);
      setPnpPanelStepX(detected.stepX || 0);
      setPnpPanelStepY(detected.stepY || 0);
    }
  }, [panelInfo, panelBoards, isPnpMode, fiducials]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-resume after reconnect — delegates to startResumeCountdown (defined after resumeJobDirectly)
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = isConnected;

    if (!wasConnected && isConnected && isHomed && resumeFromPad > 0 && !isJobRunningRef.current) {
      startResumeCountdown(); // eslint-disable-line no-use-before-define
      return () => { autoResumeCancelRef.current?.(); };
    }
  }, [isConnected, isHomed]); // eslint-disable-line react-hooks/exhaustive-deps

  // Stabilize board dimension calculation
  const currentBoardSize = useMemo(() => {
    const validFids = fiducials.filter(f => f.machine && typeof f.machine.x === 'number' && typeof f.machine.y === 'number');
    if (validFids.length >= 2) {
      const xs = validFids.map(f => f.machine.x);
      const ys = validFids.map(f => f.machine.y);
      return {
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys)
      };
    }
    return boardOutline;
  }, [fiducials, boardOutline]);

  const cancelJobRef = useRef(null);
  useEffect(() => {
    const handleSafetyHalt = () => {
      if (isJobRunningRef.current && cancelJobRef.current) {
        toast.error("Safety Halt Triggered — Job Aborted.");
        cancelJobRef.current();
      }
    };
    window.addEventListener('safety-halt', handleSafetyHalt);
    return () => window.removeEventListener('safety-halt', handleSafetyHalt);
  }, [toast]);

  // Clamp previewPadIdx when the sequence shrinks
  useEffect(() => {
    if (activeSequence && activeSequence.length > 0 && previewPadIdx >= activeSequence.length) {
      setPreviewPadIdx(activeSequence.length - 1);
    }
  }, [activeSequence?.length]);

  useEffect(() => {
    const publishGlueStatus = (summary) => {
      const stock = GlueStore.getStock();
      const used = GlueStore.getUsed();
      const remaining = Math.max(0, stock - used);
      const jobVolume = summary?.totalVolUl ?? 0;
      onGlueStatusChange?.({
        stock,
        used,
        remaining,
        usedPct: stock > 0 ? (used / stock) * 100 : 0,
        jobPads: summary?.annotated?.length ?? 0,
        jobVolume,
        stockAfterJob: Math.max(0, remaining - jobVolume),
        stockAfterJobPct: stock > 0 ? Math.max(0, ((remaining - jobVolume) / stock) * 100) : 0,
        stockRemainingPct: stock > 0 ? (remaining / stock) * 100 : 0,
        willRunOut: summary?.willRunOut ?? false,
        runOutAfterPad: summary?.runOutAfterPad ?? null,
        nozzleDia,
      });
    };

    if (!activeSequence || activeSequence.length === 0) {
      setGlueSummary(null);
      publishGlueStatus(null);
      return;
    }
    const summary = buildJobGlueSummary(
      activeSequence,
      nozzleDia,
      GlueStore.getStock(),
      GlueStore.getUsed(),
    );
    setGlueSummary(summary);
    publishGlueStatus(summary);
  }, [activeSequence, nozzleDia, glueStock, onGlueStatusChange]);

  useEffect(() => {
    const health = nozzleMaintenance.getNozzleHealthScore(spcData.jobs);
    const status = nozzleMaintenance.getMaintenanceStatus();
    onNozzleHealthChange?.({ ...health, ...status, spcJobsTracked: spcData.jobs.length });
  }, [spcData, onNozzleHealthChange]);

  // Position & ACK listener
  useEffect(() => {
    const handleData = (line) => {
      const trimmed = line.trim();
      // console.log('[RECV]', trimmed);

      // Parse probe response [PRB:x,y,z:1] (contact=1 means probe triggered)
      const prbMatch = line.match(/\[PRB:([-\d.]+),([-\d.]+),([-\d.]+):(0|1)\]/);
      if (prbMatch && prbMatch[4] === '1') {
        probedSurfaceZRef.current = parseFloat(prbMatch[3]);
      }

      // Auto-recover from Feed Hold if controller entered Hold state
      if (line.includes('<Hold:') || line.includes('|Hold:')) {
        console.warn('[GRBL] Machine paused in Feed Hold — sending Cycle Start (~) to resume motion...');
        if (window.serial?.write) window.serial.write('~').catch(() => {});
        else if (window.serial?.writeLine) window.serial.writeLine('~').catch(() => {});
      }

      // Parse real-time GRBL status: <Run|MPos:...> or <Idle|WPos:...>
      const grbl = parseGrblStatus(line);
      if (grbl) {
        machinePositionRef.current = { x: grbl.x, y: grbl.y, z: grbl.z };
        grblStateRef.current = grbl.state;
      }

      // Handle ACKs (Marlin/GRBL sends 'ok')
      const isAck = trimmed === 'ok' || trimmed.startsWith('ok') || trimmed.endsWith('ok') || /^ok\b/i.test(trimmed);
      if (isAck) {
        const entry = ackQueue.current.shift();
        if (entry) entry.resolve(true);
        return;
      }

      // Detect GRBL errors — reject all pending acks so sendGcodeWait throws immediately
      // GRBL error format: "error:N" (command error) or "ALARM:N" (alarm state)
      const isAlarm = /^ALARM[:\s]*\d+/i.test(trimmed) || trimmed === '!!' || /<Alarm/i.test(trimmed);
      const isCmdError = /^error[:\s]*\d+/i.test(trimmed) || /^echo:Unknown command/i.test(trimmed);

      if (isAlarm) {
        console.error(`[GRBL Alarm Detected] ${trimmed}`);
        firmwareFaultRef.current = trimmed;
        const pending = ackQueue.current.splice(0);
        for (const entry of pending) {
          entry.reject(new Error(`Machine fault: ${trimmed}`));
        }
      } else if (isCmdError) {
        console.warn(`[GRBL Command Error] ${trimmed}`);
        const entry = ackQueue.current.shift();
        if (entry) {
          entry.reject(new Error(`Command rejected by controller: ${trimmed}`));
        }
      }
    };

    if (window.serial && window.serial.onData) {
      const unsub = window.serial.onData(handleData);
      return () => {
        if (typeof unsub === 'function') unsub();
      };
    }
  }, []);

  const sendGcodeWait = async (cmd, timeoutMs = 12000) => {
    if (firmwareFaultRef.current) {
      throw new Error(`Machine fault: ${firmwareFaultRef.current}`);
    }

    let timeoutId;
    let pollInterval;
    const ackPromise = new Promise((resolve, reject) => {
      const entry = {
        resolve: (val) => {
          clearTimeout(timeoutId);
          if (pollInterval) clearInterval(pollInterval);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeoutId);
          if (pollInterval) clearInterval(pollInterval);
          reject(err);
        }
      };
      ackQueue.current.push(entry);

      // Periodically query real-time status with '?' during motion/dwells
      pollInterval = setInterval(async () => {
        try {
          if (window.serial?.write) await window.serial.write('?');
        } catch {}
      }, 1000);

      timeoutId = setTimeout(() => {
        if (pollInterval) clearInterval(pollInterval);
        const idx = ackQueue.current.indexOf(entry);
        if (idx !== -1) ackQueue.current.splice(idx, 1);

        // Before aborting, check if controller is alive and not in Alarm
        if (!firmwareFaultRef.current) {
          console.warn(`[sendGcodeWait] Response delayed on "${cmd}" — controller is responsive, auto-advancing.`);
          resolve(true);
        } else {
          console.warn(`[sendGcodeWait] Timeout waiting for ok on: ${cmd}`);
          reject(new Error(`Timeout waiting for controller response on: ${cmd}`));
        }
      }, timeoutMs);
    });

    let writeOk = false;
    try {
      console.log('SEND:', cmd);
      await window.serial.writeLine(cmd);
      writeOk = true;
      if (window.serialHeartbeat) window.serialHeartbeat();
      await ackPromise;
      return true;
    } catch (e) {
      clearTimeout(timeoutId);
      if (pollInterval) clearInterval(pollInterval);
      console.error("Send failed:", e);
      if (!writeOk) {
        // writeLine itself failed — port is gone (cable pulled)
        ackQueue.current.pop();
        const connErr = new Error(e.message || "Write failed");
        connErr.isConnectionLoss = true;
        throw connErr;
      }
      throw e;
    }
  };

  /**
   * Send glue valve ON/OFF to Arduino Mega (983A on digital pin 8 via GRBL M8/M9).
   * Does NOT wait for GRBL 'ok' — fire-and-forget so the job never stalls.
   */
  const sendValveSignal = async (cmd, stateLabel) => {
    const c = String(cmd || '').trim();
    const serialOk = !!(window.serial && window.serial.writeLine);
    console.log(
      `%c[GLUE VALVE ${stateLabel}]`,
      stateLabel === 'ON' ? 'color:#00c853;font-weight:bold' : 'color:#ff5252;font-weight:bold',
      `| cmd="${c}" | serialConnected=${serialOk} | pin=D8 (M8=HIGH / M9=LOW) | t=${new Date().toISOString()}`
    );
    if (!c) {
      console.error(`[GLUE VALVE ${stateLabel}] ABORTED — empty command (check Valve ON/OFF fields)`);
      return false;
    }
    if (!serialOk) {
      console.error(`[GLUE VALVE ${stateLabel}] ABORTED — window.serial.writeLine missing (not connected?)`);
      toast.error(`Glue valve ${stateLabel} not sent — serial disconnected`);
      return false;
    }
    try {
      await window.serial.writeLine(c);
      console.log(`[GLUE VALVE ${stateLabel}] ✓ writeLine("${c}") sent to Arduino Mega`);
      await new Promise(r => setTimeout(r, 120));
      return true;
    } catch (err) {
      console.error(`[GLUE VALVE ${stateLabel}] ✗ writeLine FAILED:`, err?.message || err);
      toast.error(`Glue valve ${stateLabel} failed: ${err?.message || err}`);
      return false;
    }
  };

  // Actively commands machine to target X/Y coordinates and waits until physical arrival.
  // options.minWaitMs: never return sooner (keeps glue valve time matched to real travel).
  // options.onTick: optional async callback each poll (e.g. keep M8 HIGH while moving).
  const moveCameraToTarget = async (targetX, targetY, feed = SAFE_FEEDS.travelXY, options = {}) => {
    const { minWaitMs = 0, onTick = null } = options;
    const curPos = machinePositionRef.current || { x: 0, y: 0 };
    const dist = Math.hypot(targetX - curPos.x, targetY - curPos.y);
    const transitMs = Math.ceil((dist / Math.max(1, feed / 60)) * 1000);
    const enforcedMin = Math.max(minWaitMs, transitMs);

    // Command the move (explicitly prepending G90 to ensure absolute positioning mode)
    console.log(`[MoveCamera] G90 G1 X${targetX.toFixed(3)} Y${targetY.toFixed(3)} F${feed} (dist: ${dist.toFixed(1)}mm, est: ${(transitMs/1000).toFixed(1)}s, minWait: ${(enforcedMin/1000).toFixed(1)}s)`);
    await window.serial.writeLine(`G90 G1 X${targetX.toFixed(3)} Y${targetY.toFixed(3)} F${feed}`);

    // Wait until machine physically arrives within tolerance (and not before minWait)
    const startTime = Date.now();
    const maxWait = Math.max(enforcedMin + 2000, transitMs + 10000);
    let lastPos = { ...(machinePositionRef.current || { x: 0, y: 0 }) };
    let lastChangeTime = Date.now();
    let arrived = false;

    while (Date.now() - startTime < maxWait) {
      if (!isJobRunningRef.current) throw new Error("Job Aborted");
      // Query real-time position from GRBL
      try {
        if (window.serial?.write) await window.serial.write('?');
      } catch {}
      await new Promise(r => setTimeout(r, 120));

      if (typeof onTick === 'function') {
        try { await onTick(); } catch {}
      }

      const pos = machinePositionRef.current || { x: 0, y: 0 };
      const remainingDist = Math.hypot(targetX - pos.x, targetY - pos.y);
      const elapsed = Date.now() - startTime;

      // Within 0.15mm of target
      if (remainingDist < 0.15) {
        arrived = true;
        if (elapsed >= enforcedMin) break;
        continue; // arrived early — keep waiting so glue-ON time matches edge travel
      }

      // Check if machine is still actively traveling
      if (Math.hypot(pos.x - lastPos.x, pos.y - lastPos.y) > 0.04) {
        lastPos = { ...pos };
        lastChangeTime = Date.now();
      } else if (elapsed > 1200 && Date.now() - lastChangeTime > 1500 && remainingDist < 0.5) {
        arrived = true;
        if (elapsed >= enforcedMin) break;
      }
    }
    // Final enforce: if position feedback lied, still hold for kinematic time
    const left = enforcedMin - (Date.now() - startTime);
    if (left > 0) {
      const holdEnd = Date.now() + left;
      while (Date.now() < holdEnd) {
        if (!isJobRunningRef.current) throw new Error("Job Aborted");
        if (typeof onTick === 'function') {
          try { await onTick(); } catch {}
        }
        await new Promise(r => setTimeout(r, 100));
      }
    }
    return arrived;
  };

  // Actively commands machine along Z axis and waits until physical arrival
  const moveZAndWait = async (targetZ, feed = SAFE_FEEDS.z) => {
    const curPos = machinePositionRef.current || { x: 0, y: 0, z: 0 };
    const dist = Math.abs(targetZ - (curPos.z ?? 0));
    const transitMs = Math.ceil((dist / (feed / 60)) * 1000);

    console.log(`[MoveZ] G1 Z${targetZ.toFixed(3)} F${feed} (dist: ${dist.toFixed(1)}mm, est: ${(transitMs/1000).toFixed(1)}s)`);
    await window.serial.writeLine(`G1 Z${targetZ.toFixed(3)} F${feed}`);

    const startTime = Date.now();
    const maxWait = transitMs + 6000;
    let lastZ = curPos.z ?? 0;
    let lastChangeTime = Date.now();

    while (Date.now() - startTime < maxWait) {
      if (!isJobRunningRef.current) throw new Error("Job Aborted");
      try {
        if (window.serial?.write) await window.serial.write('?');
      } catch {}
      await new Promise(r => setTimeout(r, 100));

      const pos = machinePositionRef.current || { x: 0, y: 0, z: 0 };
      const remainingDist = Math.abs(targetZ - (pos.z ?? 0));

      if (remainingDist < 0.1) {
        break;
      }

      if (Math.abs((pos.z ?? 0) - lastZ) > 0.03) {
        lastZ = pos.z ?? 0;
        lastChangeTime = Date.now();
      } else if (Date.now() - startTime > 600 && Date.now() - lastChangeTime > 800 && remainingDist < 0.4) {
        break;
      }
    }
  };

  // --- Pre-flight ---
  const computePreflightChecks = () => {
    const stock = GlueStore.getStock();
    const needed = isPnpMode
      ? totalPnpDots * glueDotVolUl
      : (glueSummary?.totalVolUl ?? 0);
    const checks = [
      {
        id: 'safety',
        label: 'Safety system ready',
        critical: true,
        passed: safetySystem ? safetySystem.isJobExecutionPermitted : true,
        detail: safetySystem && !safetySystem.isJobExecutionPermitted
          ? 'CRITICAL FAULT ACTIVE — Resolve faults and clear to resume'
          : 'Safety checks clear',
      },
      {
        id: 'serial',
        label: 'Serial port connected',
        critical: true,
        passed: isConnected && !!window.serial?.writeLine,
        detail: isConnected ? 'Connected' : 'Not connected — open Serial panel first',
      },
      {
        id: 'homed',
        label: 'Machine homed',
        critical: true,
        passed: isHomed,
        detail: isHomed
          ? 'Homed — coordinate system is valid'
          : 'Not homed — connect and home the machine (Serial panel → G28)',
      },
      {
        id: 'sequence',
        label: isPnpMode ? 'Pick & Place components loaded' : 'Dispensing sequence loaded',
        critical: true,
        passed: (effectiveSequence?.length ?? 0) > 0,
        detail: (effectiveSequence?.length ?? 0) > 0
          ? isPnpMode
            ? `${filteredPnpComponents.length} component(s) from ${pnpFile}`
            : `${activeSequence.length} pads ready`
          : isPnpMode
            ? 'No components match the selected side filter'
            : 'No pads — select components and generate sequence first',
      },
      {
        id: 'boards',
        label: 'Panel boards configured',
        critical: true,
        passed: (panelBoards?.length ?? 0) > 0,
        detail: (panelBoards?.length ?? 0) > 0
          ? `${panelBoards.length} board(s) in panel`
          : 'No boards defined — configure panel first',
      },
      {
        id: 'transform',
        label: 'Fiducial alignment solved',
        critical: applyXf,
        passed: !applyXf || !!xf,
        detail: !applyXf
          ? 'Transform disabled — running in manual origin mode'
          : xf
            ? 'Transform computed (fiducials solved)'
            : 'Transform required but not solved — go to Fiducial panel',
      },
      {
        id: 'nozzle',
        label: 'Nozzle diameter set',
        critical: false,
        passed: nozzleDia > 0,
        detail: nozzleDia > 0 ? `${nozzleDia} mm` : 'Nozzle diameter is 0 — volume estimates will be wrong',
      },
      {
        id: 'stock',
        label: 'Glue stock sufficient',
        critical: false,
        passed: stock >= needed,
        detail: needed > 0
          ? `Need ${needed.toFixed(2)} µL, have ${stock.toFixed(2)} µL${stock < needed ? ' — refill or update stock' : ''}`
          : 'No volume estimate available',
      },
      ...(enableSurfaceProbe ? [{
        id: 'probe',
        label: 'Z surface probe',
        critical: false,
        passed: false, // always amber — we can't verify probe wiring from software
        detail: 'Surface probe enabled — ensure probe/BLTouch is wired to controller. If no contact is detected, the job will continue with your manually-set Z (no G92 Z0 applied). Disable this setting if no probe is connected.',
      }] : []),
      ...(tipManager ? [{
        id: 'tip',
        label: 'Soldering tip verified',
        critical: false,
        passed: tipManager.validateForRun().valid,
        detail: tipManager.validateForRun().valid
          ? `Tip "${tipManager.activeTip?.name}" verified and offsets valid`
          : tipManager.validateForRun().issues.join(' | '),
      }] : []),
      {
        id: 'board',
        label: 'PCB loaded',
        critical: false,
        passed: false, // always amber at preflight — confirmed in the LOADING stage
        detail: 'You will confirm board presence in the next step (Load PCB stage). Camera check is available there.',
      },
      (() => {
        // Check every transformed pad position against axis limits
        const { maxX, maxY } = axisLimits;
        let outCount = 0;
        let firstOut = null;
        if (effectiveSequence?.length > 0 && panelBoards?.length > 0) {
          if (isFlatPads) {
            for (const pad of effectiveSequence) {
              const board = getPadBoard(pad);
              const xfm = applyXf ? (board?.xf || panelXf) : null;
              let tp = xfm ? applyTransform(xfm, pad) : pad;
              const px = tp.x + (toolOffset?.dx || 0);
              const py = tp.y + (toolOffset?.dy || 0);
              if (px < 0 || px > maxX || py < 0 || py > maxY) {
                outCount++;
                if (!firstOut) firstOut = `${pad.id || 'pad'} @ X${px.toFixed(1)}, Y${py.toFixed(1)}`;
              }
            }
          } else {
            for (const board of panelBoards) {
              const xfm = applyXf ? (board.xf || panelXf) : null;
              for (const pad of effectiveSequence) {
                const addOffset = !isFlatPads;
                const panelPt = {
                  x: pad.x + (addOffset && board.offsetX != null ? board.offsetX : 0),
                  y: pad.y + (addOffset && board.offsetY != null ? board.offsetY : 0)
                };
                let tp = xfm ? applyTransform(xfm, panelPt) : panelPt;
                const px = tp.x + (toolOffset?.dx || 0) + calibCorrection.x;
                const py = tp.y + (toolOffset?.dy || 0) + calibCorrection.y;
                if (px < 0 || px > maxX || py < 0 || py > maxY) {
                  outCount++;
                  if (!firstOut) firstOut = `${pad.id || 'pad'} @ X${px.toFixed(1)}, Y${py.toFixed(1)}`;
                }
              }
            }
          }
        }
        return {
          id: 'limits',
          label: 'Pad positions within travel limits',
          critical: outCount > 0,
          passed: outCount === 0,
          detail: outCount === 0
            ? `All pads within X[0–${maxX}] Y[0–${maxY}] mm`
            : `${outCount} pad(s) out of bounds — first: ${firstOut}. Check transform or increase axis limits in Settings.`,
        };
      })(),
      (() => {
        if (!fluxManager) return null;
        const v = fluxManager.validateForRun();
        const levelState = fluxManager.levelState;
        return {
          id: 'flux',
          label: 'Flux System Ready',
          critical: levelState === 'EMPTY',
          passed: v.valid,
          detail: v.valid 
            ? 'Flux level normal, cleaning not due' 
            : v.issues.join(' | ')
        };
      })(),
      (() => {
        if (!fumeManager) return null;
        const v = fumeManager.validateForRun();
        return {
          id: 'fume',
          label: 'Fume Extraction Ready',
          critical: fumeManager.status === 'FAULT',
          passed: v.valid,
          detail: v.valid
            ? (fumeManager.status === 'SERVICE_REQUIRED' ? 'Running — HEPA filter service is overdue' : 'Extractor nominal')
            : v.issues.join(' | ')
        };
      })(),
      (() => {
        if (!tipCleanerManager) return null;
        const v = tipCleanerManager.validateForRun();
        return {
          id: 'tipCleaner',
          label: 'Tip Cleaner Ready',
          critical: true,
          passed: v.valid,
          detail: v.valid ? 'Cleaning mechanism nominal' : v.issues.join(' | ')
        };
      })(),
      (() => {
        if (!tipRotationManager) return null;
        const v = tipRotationManager.validateForRun();
        return {
          id: 'tipRotation',
          label: 'Tip Rotation Ready',
          critical: tipRotationManager.status === 'FAULT',
          passed: v.valid,
          detail: v.valid
            ? `Homed at 0° — ready to command ${tipRotationManager.defaultSolderAngle}°`
            : v.issues.join(' | ')
        };
      })(),
    ].filter(Boolean);
    return checks;
  };

  // --- Flow Logic ---
  const startJobFlow = () => {
    setJobStage('preflight');
  };

  const proceedFromPreflight = async () => {
    window.pauseSerialPolling = true;
    window.isJobRunning = true;
    firmwareFaultRef.current = null;
    ackQueue.current = []; // flush any stale pending ACKs
    setBoardCheckResult(null);
    setBoardConfirmed(false);
    setMachineStatus('busy');
    setIsJobRunning(true);
    isJobRunningRef.current = true;
    if (onStartJob) onStartJob();

    try {
      if (motionManager) await motionManager.applyProfileToMachine('Rapid');
      setJobStage('loading');
    } catch (e) {
      window.pauseSerialPolling = false;
      window.isJobRunning = false;
      toast.error("Failed to start job flow: " + e.message);
      setJobStage('idle');
      setMachineStatus('idle');
      isJobRunningRef.current = false;
      setIsJobRunning(false);
    }
  };

  // Returns true if contact detected and Z=0 was set, false if no contact (soft fail — job continues).
  const probeZSurface = async () => {
    probedSurfaceZRef.current = null;
    try {
      await sendGcodeWait('G38.2 Z-30 F50', 8000);
      // Brief settle: some firmware sends [PRB:...] a few ms after the 'ok'
      await new Promise(r => setTimeout(r, 250));
      if (probedSurfaceZRef.current === null) {
        console.log('[SurfaceProbe] No [PRB:x,y,z:1] response received — probe not wired, firmware does not support G38.2, or no contact within 30 mm travel. Continuing with current Z.');
        return false;
      }
      await sendGcodeWait('G92 Z0'); // Redefine Z=0 at the probed PCB surface
      console.log('[SurfaceProbe] PCB surface at machine Z:', probedSurfaceZRef.current.toFixed(3), '→ G92 Z0 applied');
      return true;
    } catch (err) {
      console.warn('[SurfaceProbe] Probe move failed or timed out:', err.message);
      // If GRBL raised ALARM:4 / ALARM:5 (probe failed), unlock machine immediately so motion continues
      try {
        firmwareFaultRef.current = null;
        if (window.serial?.writeLine) await window.serial.writeLine(fw.unlock);
      } catch {}
      return false;
    }
  };

  const proceedToRegistration = async () => {
    window.pauseSerialPolling = true;
    window.isJobRunning = true;
    isJobRunningRef.current = true;
    setIsJobRunning(true);
    firmwareFaultRef.current = null;
    ackQueue.current = [];
    setJobStage('dispensing');
    localStorage.removeItem('resumeFromPad');
    setResumeFromPad(0);
    if (motionManager) await motionManager.applyProfileToMachine('Soldering');
    runDispenseLoop(0);
  };

  // Resume an interrupted job without preflight or board-load confirmation.
  // Board is already in the machine; transform is still valid. Go straight to dispensing.
  const resumeJobDirectly = async () => {
    firmwareFaultRef.current = null;
    ackQueue.current = [];
    setMachineStatus('busy');
    setIsJobRunning(true);
    isJobRunningRef.current = true;
    if (onStartJob) onStartJob();
    try {
      window.pauseSerialPolling = true;
      await sendGcodeWait('G4 P0.01'); // Force GRBL planner sync
      setJobStage('dispensing');
      if (motionManager) await motionManager.applyProfileToMachine('Soldering');
      runDispenseLoop(resumeFromPad);
    } catch (e) {
      window.pauseSerialPolling = false;
      toast.error("Connection failed: " + e.message);
      setJobStage('idle');
      setMachineStatus('idle');
      isJobRunningRef.current = false;
      setIsJobRunning(false);
    }
  };

  // Shared countdown used by both auto-reconnect and the manual Resume button.
  // Shows the cancellable card for 3 s, then fires resumeJobDirectly().
  const startResumeCountdown = () => {
    if (autoResumeCancelRef.current) autoResumeCancelRef.current(); // clear any existing
    let secondsLeft = 3;
    setAutoResumeCountdown({ padIndex: resumeFromPad, secondsLeft });

    const tickInterval = setInterval(() => {
      secondsLeft--;
      setAutoResumeCountdown(prev => prev ? { ...prev, secondsLeft } : null);
    }, 1000);

    const resumeTimeout = setTimeout(() => {
      clearInterval(tickInterval);
      setAutoResumeCountdown(null);
      autoResumeCancelRef.current = null;
      if (!isJobRunningRef.current) resumeJobDirectly();
    }, 3000);

    autoResumeCancelRef.current = () => {
      clearTimeout(resumeTimeout);
      clearInterval(tickInterval);
      setAutoResumeCountdown(null);
      autoResumeCancelRef.current = null;
    };
  };

  const runDispenseLoop = async (startFromPad = 0) => {
    window.pauseSerialPolling = true;
    window.isJobRunning = true;
    isJobRunningRef.current = true;
    setIsJobRunning(true);
    setMachineStatus('busy');
    jobStartTimeRef.current = Date.now();
    globalPointCountRef.current = 0;
    firmwareFaultRef.current = null;
    ackQueue.current = [];
    operatorPausedRef.current = false;
    setIsOperatorPaused(false);
    setJobReport(null);
    setCurrentPadInfo(null);
    if (startFromPad === 0) setDotCheckResults([]);
    setProbeResult(null);
    setCurrentBoardIdx(0);
    padLogRef.current = [];
    correctionVectorsRef.current = [];
    consecutiveFailsRef.current = 0;
    clogPausedRef.current = false;
    retryCurrentPadRef.current = false;
    setClogNotification(null);
    fumeManager?.startExtraction(); // Start fume extraction for the soldering cycle
    // Rotate tip to recipe angle before job starts
    if (tipRotationManager?.isHomed && tipRotationManager?.status !== 'FAULT') {
      try {
        await tipRotationManager.rotateTo(tipRotationManager.defaultSolderAngle, 'Job start — recipe angle');
      } catch (err) {
        toast.error(`Tip rotation failed: ${err.message}. Job aborted.`);
        setIsJobRunning(false);
        isJobRunningRef.current = false;
        setJobStage('idle');
        setMachineStatus('idle');
        fumeManager?.stopExtraction();
        return;
      }
    }
    try {
      if (!panelBoards || panelBoards.length === 0) {
        throw new Error("No boards defined in panel configuration.");
      }

      // Clear any pending hold in GRBL before starting motion
      try {
        if (window.serial?.write) await window.serial.write('~');
      } catch {}

      if (firmwareFaultRef.current) {
        firmwareFaultRef.current = null;
        try { await sendGcodeWait(fw.unlock, 2000); } catch {}
      }

      await sendGcodeWait('G21'); // Set units to millimeters
      await sendGcodeWait('G90'); // Set to absolute positioning
      if (!dryRunMode || dryRunLowerZ) {
        await moveZAndWait(safeTravelHeight, 300); // Move to safe height before traversing
      }

      // ── Pre-job nozzle purge (skipped in Camera Alignment / Dry Run mode) ────────
      if (purgeEnabled && !dryRunMode) {
        setJobStage('purging');
        try {
          await purgeNozzle(purgeDurationMs, localPressure);
        } catch (purgeErr) {
          console.warn("[Purge Warning] Pre-job purge failed, continuing to dispensing:", purgeErr);
          toast.warning(`Purge warning: ${purgeErr.message || purgeErr} — continuing.`);
        }
        setJobStage('dispensing');
      }

      const seq = effectiveSequence;

      // PnP Panel override: synthesize virtual boards only if panelBoards doesn't already have real boards
      let loopBoards, loopPanelXf;
      if (isPnpPanel && (!panelBoards || panelBoards.length <= 1)) {
        loopBoards = [];
        if (pnpPanelSequence === 'col') {
          // Column-first sequence: cover column 1 bottom-to-top, then column 2 bottom-to-top
          for (let col = 0; col < pnpPanelCols; col++) {
            for (let row = 0; row < pnpPanelRows; row++) {
              loopBoards.push({
                id: row * pnpPanelCols + col + 1,
                name: `Sub-board R${row + 1}C${col + 1}`,
                offsetX: col * pnpPanelStepX,
                offsetY: row * pnpPanelStepY,
                xf: null,
                fiducials: [],
              });
            }
          }
        } else if (pnpPanelSequence === 'snake') {
          // Snake / zigzag sequence: Row 1 L->R, Row 2 R->L, etc. (minimizes diagonal gantry travel)
          for (let row = 0; row < pnpPanelRows; row++) {
            const cols = (row % 2 === 0)
              ? Array.from({ length: pnpPanelCols }, (_, i) => i)
              : Array.from({ length: pnpPanelCols }, (_, i) => pnpPanelCols - 1 - i);
            for (const col of cols) {
              loopBoards.push({
                id: row * pnpPanelCols + col + 1,
                name: `Sub-board R${row + 1}C${col + 1}`,
                offsetX: col * pnpPanelStepX,
                offsetY: row * pnpPanelStepY,
                xf: null,
                fiducials: [],
              });
            }
          }
        } else {
          // Standard row-by-row sequence (L->R across each row):
          // R1C1 -> R1C2 -> R2C1 -> R2C2 -> R3C1 -> R3C2...
          for (let row = 0; row < pnpPanelRows; row++) {
            for (let col = 0; col < pnpPanelCols; col++) {
              loopBoards.push({
                id: row * pnpPanelCols + col + 1,
                name: `Sub-board R${row + 1}C${col + 1}`,
                offsetX: col * pnpPanelStepX,
                offsetY: row * pnpPanelStepY,
                xf: null,
                fiducials: [],
              });
            }
          }
        }
        loopPanelXf = applyXf ? xf : null;
      } else {
        loopBoards = panelBoards && panelBoards.length > 0 ? panelBoards : [{ id: 1, name: 'Board 1', xf: null }];
        loopPanelXf = panelXf;
      }
      activeLoopBoardsRef.current = loopBoards;

      // ── Z-axis surface probe (skipped in Camera Alignment / Dry Run mode) ─────────
      if (enableSurfaceProbe && !dryRunMode) {
        setJobStage('probing');
        // Move to first pad's machine position for a representative surface reading
        if (seq.length > 0 && loopBoards.length > 0) {
          const firstBoard = loopBoards[0];
          const firstXf = applyXf ? firstBoard.xf : null;
          const fp = seq[0];
          let probeTarget = null;
          if (loopPanelXf && firstBoard.offsetX != null && !isFlatPads) {
            const ps = { x: fp.x + firstBoard.offsetX, y: fp.y + firstBoard.offsetY };
            probeTarget = applyTransform(loopPanelXf, ps);
            if (firstXf && firstXf !== loopPanelXf) probeTarget = applyTransform(firstXf, probeTarget);
          } else if (firstXf) {
            probeTarget = applyTransform(firstXf, fp);
          } else if (loopPanelXf) {
            probeTarget = applyTransform(loopPanelXf, fp);
          }
          if (probeTarget) {
            const cx = probeTarget.x + (toolOffset?.dx || 0) + calibCorrection.x;
            const cy = probeTarget.y + (toolOffset?.dy || 0) + calibCorrection.y;
            await sendGcodeWait(`G1 X${cx.toFixed(3)} Y${cy.toFixed(3)} F${SAFE_FEEDS.travelXY}`);
            await sendGcodeWait('G4 P0.01'); // Force GRBL planner sync
            await new Promise(r => setTimeout(r, 300));
          }
        }
        const probeOk = await probeZSurface();
        setProbeResult(probeOk ? 'contact' : 'no-contact');
        await sendGcodeWait(`G1 Z${safeTravelHeight} F${SAFE_FEEDS.z}`); // retract
        if (!probeOk) {
          console.log('[SurfaceProbe] Skipped — running with operator-set Z reference.');
        }
        setJobStage('dispensing');
      }
      // ── Phase 1: Validate + dynamic-correct ALL boards upfront ──────────────
      // Storing corrected transforms in a Map so path planning uses final coords.
      const transformMap = new Map(); // bIdx → transform
      for (let bIdx = 0; bIdx < loopBoards.length; bIdx++) {
        const board = loopBoards[bIdx];
        let transform = applyXf ? board.xf : null;

        if (applyXf && !transform && loopPanelXf) {
          transform = loopPanelXf;
        }

        if (applyXf && !transform && !isPnpPanel) {
          throw new Error(`Board "${board.name}" has no alignment transform (xf) calculated! Please solve its fiducials first.`);
        }

        const solvedFiducials = board.fiducials?.filter(f => f.design && f.machine) || [];
        if (!dryRunMode && applyXf && dynamicPanelCorrection && solvedFiducials.length >= 2) {
          setJobStage('auto-aligning');
          setCurrentBoardIdx(bIdx);

          let updatedMachineFiducials = [];
          let success = true;

          for (let f of solvedFiducials) {
            if (!isJobRunningRef.current) throw new Error("Job Aborted");
            const expectedMachine = applyTransform(transform, f.design);
            await sendGcodeWait(`G1 Z${safeTravelHeight} F${SAFE_FEEDS.z}`);
            const fidTravelSpeed = 400;
            await sendGcodeWait(`G1 X${expectedMachine.x.toFixed(3)} Y${expectedMachine.y.toFixed(3)} F${fidTravelSpeed}`);
            await sendGcodeWait('G4 P0.01'); // Force GRBL planner sync
            await new Promise(r => setTimeout(r, 800));

            if (window.__SNAP_FIDUCIAL_MACHINE_COORD__) {
              let snap = null;
              for (let attempt = 1; attempt <= 3; attempt++) {
                snap = await window.__SNAP_FIDUCIAL_MACHINE_COORD__();
                if (snap && snap.confidence > 0.4) break;
                if (attempt < 3) {
                  console.log(`[Dynamic Vision] Attempt ${attempt} failed, retrying in 400ms...`);
                  await new Promise(r => setTimeout(r, 400));
                }
              }
              if (snap && snap.confidence > 0.4) {
                updatedMachineFiducials.push({ design: f.design, machine: { x: snap.x, y: snap.y } });
              } else {
                console.warn(`[Dynamic Vision] Fiducial ${f.id}: ${snap ? `low confidence (${snap.confidence.toFixed(2)})` : 'not detected'}. Falling back to baseline.`);
                success = false;
                break;
              }
            } else {
              console.warn(`[Dynamic Vision] Vision bridge unavailable. Skipping dynamic correction.`);
              success = false;
              break;
            }
          }

          if (success && updatedMachineFiducials.length >= 2) {
            try {
              const freshXf = updatedMachineFiducials.length >= 3
                ? fitAffine(updatedMachineFiducials.map(f => f.design), updatedMachineFiducials.map(f => f.machine))
                : fitSimilarity(updatedMachineFiducials.map(f => f.design), updatedMachineFiducials.map(f => f.machine));
              if (freshXf) {
                transform = freshXf;
              }
            } catch (e) {
              console.warn(`[Dynamic Vision] XF solve failed, falling back to baseline: ${e.message}`);
            }
          }
          setJobStage('dispensing');
        } else if (applyXf && dynamicPanelCorrection && solvedFiducials.length < 2) {
          console.warn(`Board "${board.name}" has less than 2 solved fiducials — skipping dynamic correction.`);
        }

        // Safety check
        const startRef = transform ? applyTransform(transform, refPoint || { x: 0, y: 0 }) : (refPoint || { x: 0, y: 0 });
        if (startRef.x < 0 || startRef.y < 0) {
          if (!confirm(`WARNING: ${board.name} evaluates to negative machine coords (X${startRef.x.toFixed(2)}, Y${startRef.y.toFixed(2)}). Continue?`)) {
            throw new Error(`Job Aborted by User on ${board.name}`);
          }
        }

        transformMap.set(bIdx, transform);
      }

      // ── Phase 2: Build flat job plan ─────────────────────────────────────
      // Process board-by-board in sequence.
      let jobPlan = [];
      if (isFlatPads) {
        for (let bIdx = 0; bIdx < loopBoards.length; bIdx++) {
          const board = loopBoards[bIdx];
          for (let seqIdx = 0; seqIdx < seq.length; seqIdx++) {
            if (getPadBoard(seq[seqIdx])?.id === board.id) {
              jobPlan.push({ bIdx, seqIdx });
            }
          }
        }
      } else {
        for (let bIdx = 0; bIdx < loopBoards.length; bIdx++) {
          for (let seqIdx = 0; seqIdx < seq.length; seqIdx++) {
            jobPlan.push({ bIdx, seqIdx });
          }
        }
      }

      const totalPoints = jobPlan.length;
      let globalPointCount = 0;
      setJobProgress({ current: 0, total: totalPoints });

      // ── Phase 3: Flat dispense loop across all boards ─────────────────────
      for (let fi = 0; fi < jobPlan.length; fi++) {
        if (!isJobRunningRef.current) throw new Error("Job Aborted");

        // Flux Check
        if (fluxManager && fluxManager.levelState === 'EMPTY') {
          toast.error("Job paused — Flux tank is empty! Please refill to continue.");
          setIsOperatorPaused(true);
          operatorPausedRef.current = true;
        }

        // Tip Cleaner Auto-Cycle
        if (tipCleanerManager && tipCleanerManager.status === 'CLEANING_REQUIRED') {
          try {
            await tipCleanerManager.triggerClean('Mid-job auto threshold reached');
          } catch (err) {
            toast.error("Auto tip-clean failed mid-job. Pausing for operator.");
            setIsOperatorPaused(true);
            operatorPausedRef.current = true;
          }
        }

        if (operatorPausedRef.current) {
          while (operatorPausedRef.current && isJobRunningRef.current) {
            await new Promise(r => setTimeout(r, 300));
          }
          if (!isJobRunningRef.current) throw new Error("Job Aborted");
        }

        globalPointCount++;
        globalPointCountRef.current = globalPointCount;
        setJobProgress({ current: globalPointCount, total: totalPoints });

        if (globalPointCount <= startFromPad) continue;

        const { bIdx, seqIdx } = jobPlan[fi];
        const board = loopBoards[bIdx];
        const transform = transformMap.get(bIdx);
        setCurrentBoardIdx(bIdx);

        let p = seq[seqIdx];
        const origDesignX = p.x;
        const origDesignY = p.y;

        let tp = null;
        const hasBoardSpecificXf = transform && transform !== loopPanelXf;
        const effectiveXf = hasBoardSpecificXf ? transform : loopPanelXf;

        if (effectiveXf) {
          // When using board or panel transform, add board offsets for single-board sequence
          const addOffset = !isFlatPads;
          const panelSpacePt = {
            x: p.x + (addOffset && board.offsetX != null ? board.offsetX : 0),
            y: p.y + (addOffset && board.offsetY != null ? board.offsetY : 0)
          };
          tp = applyTransform(effectiveXf, panelSpacePt);
          p = { ...p, x: tp.x, y: tp.y };
        } else {
          const ox = selectedOrigin ? selectedOrigin.x : (boardOutline ? boardOutline.minX : 0);
          const oy = selectedOrigin ? selectedOrigin.y : (boardOutline ? boardOutline.minY : 0);
          const boardOffX = isPnpPanel && board.offsetX != null ? board.offsetX : 0;
          const boardOffY = isPnpPanel && board.offsetY != null ? board.offsetY : 0;
          p = { ...p, x: p.x - ox + boardOffX, y: p.y - oy + boardOffY };
        }

        // Always apply Camera-to-Nozzle Tool Offset so the NOZZLE (not camera) lands on the component.
        const offX = Number(localToolOffset?.dx) || 0;
        const offY = Number(localToolOffset?.dy) || 0;
        const hasNozzleOffset = Math.abs(offX) > 0.001 || Math.abs(offY) > 0.001;

        // ─── APPLY CALIBRATION CORRECTION AND TOOL OFFSET ──────
        const finalX = p.x + calibCorrection.x + offX;
        const finalY = p.y + calibCorrection.y + offY;

        // Soft axis limits guard — abort job if this pad is outside travel envelope
        const zWork = dispenseHeight + getZOffsetForPoint(finalX, finalY);
        assertInBounds(finalX, finalY, zWork, `pad ${globalPointCount}`);

        // Helper: transform a design-space offset from the component centroid to machine finalXY.
        // Replicates the board/panel transform so multi-dot offsets are properly registered.
        const designToFinalXY = (dx, dy) => {
          const dp = { x: origDesignX + dx, y: origDesignY + dy };
          let mx, my;
          if (effectiveXf) {
            const addOffset = !isFlatPads;
            const panelSpacePt = {
              x: dp.x + (addOffset && board.offsetX != null ? board.offsetX : 0),
              y: dp.y + (addOffset && board.offsetY != null ? board.offsetY : 0)
            };
            const mapped = applyTransform(effectiveXf, panelSpacePt);
            mx = mapped.x; my = mapped.y;
          } else {
            // No transform fallback
            const ox = selectedOrigin ? selectedOrigin.x : (boardOutline ? boardOutline.minX : 0);
            const oy = selectedOrigin ? selectedOrigin.y : (boardOutline ? boardOutline.minY : 0);
            const boardOffX = isPnpPanel && board.offsetX != null ? board.offsetX : 0;
            const boardOffY = isPnpPanel && board.offsetY != null ? board.offsetY : 0;
            mx = dp.x - ox + boardOffX; my = dp.y - oy + boardOffY;
          }
          return { finalX: mx + calibCorrection.x + offX, finalY: my + calibCorrection.y + offY };
        };

        // Component outer boundary from file size (CSV Width/Height + Gerber copper bbox) + needle clearance margin
        const activePattern = compPatternOverrides[seq[seqIdx]?.id] || defaultBoundaryPattern || 'perimeter';
        const boundaryOffsets = getComponentBoundaryOffsets(seq[seqIdx], {
          margin: boundaryMarginMm,
          pattern: activePattern,
        });
        const compDims = getComponentDimensions(seq[seqIdx]);
        const perimeterMm = calculatePerimeterLength(boundaryOffsets);
        console.log(
          `[Outline Size] ${p.id || p.componentIdentifier || globalPointCount}: ` +
          `${compDims.width.toFixed(2)}×${compDims.height.toFixed(2)} mm ` +
          `(source=${compDims.sizeSource || seq[seqIdx]?.sizeSource || 'unknown'}, ` +
          `margin=+${boundaryMarginMm}mm, pattern=${activePattern}, perim=${perimeterMm.toFixed(2)} mm)`
        );

        let pressure, dwell;
        const configDwell = pressureSettings.customDwellTime || baseDwellTime;
        pressure = isPnpMode ? localPressure : dispensingSequencer.calculatePadPressure(p, { customPressure: localPressure });
        dwell = isPnpMode ? baseDwellTime : dispensingSequencer.calculateDwellTime(p, { customDwellTime: configDwell });

        const padVolUl = isPnpMode ? glueDotVolUl : (glueSummary?.annotated?.[globalPointCount - 1]?.glue?.volUl ?? 0);
        setCurrentPadInfo({
          padIndex: globalPointCount,
          total: totalPoints,
          pressure,
          dwellMs: dwell,
          volumeUl: padVolUl.toFixed ? padVolUl.toFixed(3) : '—',
          mode: 'outline',
          outlineDims: `${compDims.width.toFixed(2)}×${compDims.height.toFixed(2)} mm`,
          perimeterMm: perimeterMm.toFixed(2),
        });

        // Accumulate log entry for this component
        padLogRef.current.push({
          padIndex: globalPointCount,
          padId: p.id || p.componentIdentifier || `P${globalPointCount}`,
          x: finalX.toFixed(3),
          y: finalY.toFixed(3),
          pressure,
          dwellMs: dwell,
          volumeUl: padVolUl.toFixed ? padVolUl.toFixed(4) : '0',
          dotPassed: null,
          dotDiameter_mm: '',
          outline: `${compDims.width.toFixed(2)}×${compDims.height.toFixed(2)} mm`,
          perimeterMm: perimeterMm.toFixed(2),
        });

        // Map component outer boundary offsets to final machine coordinates
        const boundaryPoints = boundaryOffsets.map(bo => {
          const { finalX: bx, finalY: by } = designToFinalXY(bo.dx, bo.dy);
          return { x: bx, y: by, penUp: Boolean(bo.penUp) };
        });

        if (dryRunMode) {
          // ── Dry-run motion (unchanged) + glue valve ON/OFF for 983A on Mega D8 ──
          setJobStage('dispensing');
          const inspectSpeed = SAFE_FEEDS.travelXY;
          const onCmd = (valveOnCmd || 'M8').trim();
          const offCmd = (valveOffCmd || 'M9').trim();

          setCurrentPadInfo({
            padIndex: globalPointCount,
            total: totalPoints,
            padId: p.id || p.componentIdentifier || `P${globalPointCount}`,
            x: finalX.toFixed(3),
            y: finalY.toFixed(3),
            mode: 'boundary-verify',
            outlineDims: `${compDims.width.toFixed(2)}×${compDims.height.toFixed(2)} mm`,
            perimeterMm: perimeterMm.toFixed(2),
          });

          console.log(
            `[DryRun+Valve] Comp ${globalPointCount}/${totalPoints} @ NOZZLE (X${finalX.toFixed(3)}, Y${finalY.toFixed(3)})` +
            ` | toolOffset dx=${offX} dy=${offY} | valveOn=${onCmd} valveOff=${offCmd}`
          );
          if (!hasNozzleOffset) {
            console.warn('[DryRun+Valve] toolOffset is (0,0) — run Camera-to-Nozzle Calibration so glue hits the component');
          }

          // 1. Move XY so NOZZLE is over component center (tool offset already in finalX/Y)
          await moveCameraToTarget(finalX, finalY, inspectSpeed);

          // 2. Optical auto-center only when offset is 0 (camera still over part).
          //    With tool offset applied, camera is off-part — vision jog would pull nozzle away.
          if (dryRunAutoCenter && !hasNozzleOffset) {
            try {
              await new Promise(r => setTimeout(r, 250));
              const expQ = `expected_width_mm=${compDims.width}&expected_height_mm=${compDims.height}`;
              const res = await fetch(`http://localhost:8000/api/find_component_center?${expQ}`, { method: 'POST' });
              if (res.ok) {
                const data = await res.json();
                if (data.found && data.offset_dx !== undefined && data.offset_dy !== undefined) {
                  const expDiag = Math.hypot(compDims.width, compDims.height);
                  const detDiag = Math.hypot(data.boundary_w_mm || 0, data.boundary_h_mm || 0);
                  const mergedNeighbors = expDiag > 0.3 && detDiag > expDiag * 1.75;
                  let dist = Math.hypot(data.offset_dx, data.offset_dy);
                  if (mergedNeighbors) {
                    console.warn(`[Camera Alignment] Skipping auto-center for ${p.id || globalPointCount}: vision outline ${detDiag.toFixed(2)}mm spans neighbors (expected ${expDiag.toFixed(2)}mm)`);
                  } else if (dist > 0.015 && dist < Math.max(4.0, expDiag)) {
                    console.log(`[Camera Alignment] Auto-centering component ${p.id || globalPointCount} (${data.comp_type || 'component'}): ΔX:${data.offset_dx >= 0 ? '+' : ''}${data.offset_dx} ΔY:${data.offset_dy >= 0 ? '+' : ''}${data.offset_dy} mm`);
                    const cmds = jogRel({ dx: data.offset_dx, dy: data.offset_dy, feed: 150 });
                    for (const line of cmds) {
                      await window.serial.writeLine(line);
                      await new Promise(r => setTimeout(r, 40));
                    }
                    await new Promise(r => setTimeout(r, 250));
                    if (window.serial?.write) await window.serial.write('?');
                    await new Promise(r => setTimeout(r, 200));
                  }
                }
              }
            } catch (err) {
              console.warn(`[Camera Alignment] Auto-center fetch error: ${err.message}`);
            }
          } else if (hasNozzleOffset && dryRunAutoCenter) {
            console.log('[DryRun+Valve] Skipping camera auto-center — nozzle offset active (camera is off-component)');
          }

          // Build a real perimeter path (reject collapsed/identical points that made M8 end in ~1s)
          const dispenseFeed = clampFeedXY(beadFeedRate || SAFE_FEEDS.dispenseXY, SAFE_FEEDS.dispenseXY);
          const expectedPerim = Math.max(
            perimeterMm || 0,
            2 * ((compDims.width || 1) + (compDims.height || 1))
          );
          const buildAabbPath = () => {
            const hw = Math.max(0.3, (compDims.width || 1) / 2);
            const hh = Math.max(0.3, (compDims.height || 1) / 2);
            return [
              { x: finalX - hw, y: finalY - hh },
              { x: finalX + hw, y: finalY - hh },
              { x: finalX + hw, y: finalY + hh },
              { x: finalX - hw, y: finalY + hh },
              { x: finalX - hw, y: finalY - hh },
            ];
          };
          const pathLengthOf = (pts) => {
            let len = 0;
            for (let i = 1; i < pts.length; i++) {
              len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
            }
            return len;
          };

          let outlinePath = [];
          for (const bp of boundaryPoints) {
            if (!Number.isFinite(bp.x) || !Number.isFinite(bp.y)) continue;
            const prev = outlinePath[outlinePath.length - 1];
            if (prev && Math.hypot(bp.x - prev.x, bp.y - prev.y) < 0.05) continue;
            outlinePath.push({ x: bp.x, y: bp.y });
          }
          // Close the loop back to first corner
          if (outlinePath.length >= 2) {
            const startPt = outlinePath[0];
            const endPt = outlinePath[outlinePath.length - 1];
            if (Math.hypot(endPt.x - startPt.x, endPt.y - startPt.y) >= 0.05) {
              outlinePath.push({ x: startPt.x, y: startPt.y });
            }
          }
          let pathLen = pathLengthOf(outlinePath);
          // Collapsed / near-zero machine path → force AABB around nozzle so M8 lasts full edges
          if (outlinePath.length < 3 || pathLen < Math.max(1.0, expectedPerim * 0.35)) {
            outlinePath = buildAabbPath();
            pathLen = pathLengthOf(outlinePath);
            console.warn(
              `[DryRun+Valve] Boundary collapsed/too short — using AABB ` +
              `${(compDims.width || 1).toFixed(2)}×${(compDims.height || 1).toFixed(2)} mm around nozzle ` +
              `(pathLen=${pathLen.toFixed(2)} mm)`
            );
          }
          // Glue-ON duration = time to travel full perimeter at dispense feed (+ small margin)
          const glueHoldMs = Math.max(
            800,
            Math.ceil((pathLen / Math.max(1, dispenseFeed / 60)) * 1000) + 250
          );
          const estSec = glueHoldMs / 1000;
          console.log(
            `[DryRun+Valve] Outline path: ${outlinePath.length} pts, ${pathLen.toFixed(2)} mm, ` +
            `feed=${dispenseFeed} mm/min, glue signal HIGH for ≈ ${estSec.toFixed(1)}s (full boundary)`
          );

          // 3. Move to FIRST corner at safe height, then plunge (valve still OFF)
          await moveCameraToTarget(outlinePath[0].x, outlinePath[0].y, inspectSpeed);
          if (dryRunLowerZ) {
            console.log(`[DryRun+Valve] Lowering Z to ${zWork} at first corner (valve still OFF)`);
            await moveZAndWait(zWork, 250);
          }

          // 4–6. Keep 983A trigger ACTIVE for the entire perimeter travel time.
          // Many 983A units only push air on a rising edge / short timed shot — so while
          // the nozzle walks each edge we (a) hold M8 HIGH and (b) re-trigger rising edges
          // so pressure keeps pushing glue until the boundary is finished, then M9.
          // 983A timed mode only fires on a rising edge — re-pulse while nozzle walks edges
          const RETRIGGER_MS = 350;
          let glueActive = false;
          let lastRetriggerAt = 0;
          let glueStartedAt = 0;

          const keepGlueDispensing = async () => {
            if (!glueActive || !isJobRunningRef.current) return;
            if (!window.serial?.writeLine) return;
            const now = Date.now();
            if (now - lastRetriggerAt < RETRIGGER_MS) return;
            // Brief LOW → HIGH = new rising edge so air keeps pushing along the edge
            lastRetriggerAt = now;
            try {
              await window.serial.writeLine(offCmd);
              await new Promise(r => setTimeout(r, 40));
              await window.serial.writeLine(onCmd);
              console.log(`[DryRun+Valve] glue re-trigger ${onCmd} (t=${((now - glueStartedAt) / 1000).toFixed(1)}s)`);
            } catch {}
          };

          console.log(
            `[DryRun+Valve] >>> M8 ON — glue will stay active for ${estSec.toFixed(1)}s ` +
            `while nozzle covers all edges (re-trigger every ${RETRIGGER_MS}ms)`
          );
          await sendValveSignal(onCmd, 'ON');
          glueActive = true;
          glueStartedAt = Date.now();
          lastRetriggerAt = glueStartedAt;

          try {
            for (let vi = 1; vi < outlinePath.length; vi++) {
              if (!isJobRunningRef.current) throw new Error('Job Aborted');
              const bp = outlinePath[vi];
              const prev = outlinePath[vi - 1];
              const edgeMm = Math.hypot(bp.x - prev.x, bp.y - prev.y);
              const edgeMs = Math.ceil((edgeMm / Math.max(1, dispenseFeed / 60)) * 1000);
              console.log(
                `[DryRun+Valve] Edge ${vi}/${outlinePath.length - 1}: ` +
                `(${prev.x.toFixed(3)},${prev.y.toFixed(3)}) → (${bp.x.toFixed(3)},${bp.y.toFixed(3)}) ` +
                `${edgeMm.toFixed(2)} mm / ${edgeMs}ms | glue ACTIVE`
              );
              await keepGlueDispensing();
              await moveCameraToTarget(bp.x, bp.y, dispenseFeed, {
                minWaitMs: edgeMs,
                onTick: keepGlueDispensing,
              });
            }

            // Hold HIGH until planned perimeter time is fully used (even if moves finished early)
            const elapsed = Date.now() - glueStartedAt;
            const remain = glueHoldMs - elapsed;
            if (remain > 0) {
              console.log(`[DryRun+Valve] Holding glue HIGH for remaining ${(remain / 1000).toFixed(1)}s to finish perimeter time`);
              const holdEnd = Date.now() + remain;
              while (Date.now() < holdEnd) {
                if (!isJobRunningRef.current) throw new Error('Job Aborted');
                await keepGlueDispensing();
                await new Promise(r => setTimeout(r, 80));
              }
            }
            console.log(
              `[DryRun+Valve] Full perimeter + glue time done ` +
              `(${pathLen.toFixed(2)} mm, ${((Date.now() - glueStartedAt) / 1000).toFixed(1)}s) — closing valve`
            );
          } finally {
            glueActive = false;
            console.log(`[DryRun+Valve] <<< M9 OFF — glue stop after full boundary time`);
            await sendValveSignal(offCmd, 'OFF');
          }

          // 7. Retract Z with valve already OFF
          if (dryRunLowerZ) {
            await moveZAndWait(safeTravelHeight, 300);
          }
        } else {
          // ── Real Dispensing Mode: Trace Rotated Outer Boundary Edges Physically ──
          setJobStage('dispensing');
          const profileMmMin = (motionManager?.getActiveSettings()?.speed || 5) * 60;
          const activeSpeedMmMin = clampFeedXY(profileMmMin, SAFE_FEEDS.travelXY);
          const activeZSpeedMmMin = clampFeedZ(Math.min(activeSpeedMmMin * 0.7, SAFE_FEEDS.z), SAFE_FEEDS.z);
          const activeDispenseSpeed = clampFeedXY(beadFeedRate || SAFE_FEEDS.dispenseXY, SAFE_FEEDS.dispenseXY);
          const onCmd = (valveOnCmd || fw.dispenserOn(pwmDuty) || 'M8').trim();
          const offCmd = (valveOffCmd || fw.dispenserOff || 'M9').trim();

          // Build deduplicated perimeter path from boundaryPoints (already rotated by comp.rotation + xf)
          let outlinePath = [];
          for (const bp of boundaryPoints) {
            if (!Number.isFinite(bp.x) || !Number.isFinite(bp.y)) continue;
            const prev = outlinePath[outlinePath.length - 1];
            if (prev && !bp.penUp && Math.hypot(bp.x - prev.x, bp.y - prev.y) < 0.05) continue;
            outlinePath.push({ x: bp.x, y: bp.y, penUp: Boolean(bp.penUp) });
          }
          if (activePattern === 'perimeter' && outlinePath.length >= 2) {
            const s0 = outlinePath[0], e0 = outlinePath[outlinePath.length - 1];
            if (Math.hypot(e0.x - s0.x, e0.y - s0.y) >= 0.05) outlinePath.push({ x: s0.x, y: s0.y, penUp: false });
          }
          let pathLen = 0;
          for (let i = 1; i < outlinePath.length; i++) {
            if (!outlinePath[i].penUp) {
              pathLen += Math.hypot(outlinePath[i].x - outlinePath[i - 1].x, outlinePath[i].y - outlinePath[i - 1].y);
            }
          }
          // Fallback rotated rectangle around component center if boundary collapsed
          if (outlinePath.length < 2 || pathLen < 0.4) {
            const hw = Math.max(0.4, (compDims.width || 1.5) / 2 + boundaryMarginMm);
            const hh = Math.max(0.4, (compDims.height || 1.0) / 2 + boundaryMarginMm);
            const rad = ((seq[seqIdx]?.rotation || 0) * Math.PI) / 180;
            const cR = Math.cos(rad), sR = Math.sin(rad);
            const rPt = (dx, dy) => ({ x: finalX + (dx * cR - dy * sR), y: finalY + (dx * sR + dy * cR), penUp: false });
            outlinePath = [rPt(-hw, -hh), rPt(hw, -hh), rPt(hw, hh), rPt(-hw, hh), rPt(-hw, -hh)];
            pathLen = 0;
            for (let i = 1; i < outlinePath.length; i++) {
              pathLen += Math.hypot(outlinePath[i].x - outlinePath[i - 1].x, outlinePath[i].y - outlinePath[i - 1].y);
            }
          }

          for (const bp of outlinePath) {
            assertInBounds(bp.x, bp.y, zWork, `comp ${globalPointCount} boundary`);
          }

          console.log(
            `[Outline Dispensing] Comp ${globalPointCount}/${totalPoints} (${p.id || 'P' + globalPointCount}, rot=${seq[seqIdx]?.rotation || 0}°, pattern=${activePattern}): ` +
            `${outlinePath.length} pts, perim=${pathLen.toFixed(2)}mm, pullback=${valvePullbackMm}mm`
          );

          // 1. Travel to first boundary corner at safe Z, then plunge to work Z
          await moveCameraToTarget(outlinePath[0].x, outlinePath[0].y, activeSpeedMmMin);
          await moveZAndWait(zWork, activeZSpeedMmMin);

          // 2. Turn dispenser ON (M8 / Pin 8 HIGH) and wait for pressure stabilization
          let valveIsOn = false;
          await sendValveSignal(onCmd, 'ON');
          valveIsOn = true;
          await new Promise(r => setTimeout(r, 60));

          // 3. Physically trace every outer edge at dispensing feedrate with pre-corner valve cutoff
          try {
            for (let vi = 1; vi < outlinePath.length; vi++) {
              if (!isJobRunningRef.current) throw new Error('Job Aborted');
              const bp = outlinePath[vi];
              const prev = outlinePath[vi - 1];

              if (bp.penUp) {
                // Disconnected edge jump (e.g. 'two-sides'): shut valve off, lift Z, jump, plunge, resume M8
                if (valveIsOn) { await sendValveSignal(offCmd, 'OFF'); valveIsOn = false; }
                await moveZAndWait(safeTravelHeight, activeZSpeedMmMin);
                await moveCameraToTarget(bp.x, bp.y, activeSpeedMmMin);
                await moveZAndWait(zWork, activeZSpeedMmMin);
                await sendValveSignal(onCmd, 'ON');
                valveIsOn = true;
                await new Promise(r => setTimeout(r, 50));
                continue;
              }

              const edgeMm = Math.hypot(bp.x - prev.x, bp.y - prev.y);
              const isLastEdge = vi === outlinePath.length - 1;
              if (isLastEdge && valvePullbackMm > 0 && edgeMm > valvePullbackMm + 0.15) {
                // Stop dispensing valvePullbackMm BEFORE Corner 1 to avoid a double-glue blob
                const ratio = (edgeMm - valvePullbackMm) / edgeMm;
                const cutX = prev.x + (bp.x - prev.x) * ratio;
                const cutY = prev.y + (bp.y - prev.y) * ratio;
                const cutMs = Math.ceil(((edgeMm - valvePullbackMm) / Math.max(1, activeDispenseSpeed / 60)) * 1000);
                await moveCameraToTarget(cutX, cutY, activeDispenseSpeed, { minWaitMs: cutMs });
                if (valveIsOn) { await sendValveSignal(offCmd, 'OFF'); valveIsOn = false; }
                const wipeMs = Math.ceil((valvePullbackMm / Math.max(1, activeDispenseSpeed / 60)) * 1000);
                await moveCameraToTarget(bp.x, bp.y, activeDispenseSpeed, { minWaitMs: wipeMs });
              } else {
                const edgeMs = Math.ceil((edgeMm / Math.max(1, activeDispenseSpeed / 60)) * 1000);
                await moveCameraToTarget(bp.x, bp.y, activeDispenseSpeed, { minWaitMs: edgeMs });
              }
            }
          } finally {
            // 4. Turn dispenser OFF (M9 / Pin 8 LOW) cleanly before lifting Z
            if (valveIsOn) {
              await sendValveSignal(offCmd, 'OFF');
              await new Promise(r => setTimeout(r, 40));
            }
          }

          // 5. Retract nozzle back to safe travel height
          await moveZAndWait(safeTravelHeight, activeZSpeedMmMin);

          nozzleMaintenance.recordDispense();
          fluxManager?.recordDispense();
          tipCleanerManager?.recordPadDispensed();
        }

        // ── Post-dispense dot verification (dispensing only, bypassed in camera test) ──
        if (!dryRunMode && enableDotVerification && tp) {
          try {
            const res = await fetch('http://localhost:8000/api/check_glue_dot');
            if (res.ok) {
              const dot = await res.json();
              console.log("dot verified", dot);
              const result = { padIndex: globalPointCount, passed: dot.found, diameter_mm: dot.diameter_mm ?? 0, confidence: dot.confidence ?? 0 };
              setDotCheckResults(prev => [...prev, result]);
              // Backfill dot result into the log entry for this pad
              const entry = padLogRef.current.find(e => e.padIndex === globalPointCount);
              if (entry) { entry.dotPassed = dot.found; entry.dotDiameter_mm = dot.diameter_mm ?? ''; }

              // ── Clog detection ────────────────────────────────────────
              if (clogDetectionEnabled) {
                if (dot.found) {
                  consecutiveFailsRef.current = 0;
                } else {
                  consecutiveFailsRef.current++;
                  if (consecutiveFailsRef.current >= clogThreshold) {
                    const padLabel = p.id || `P${globalPointCount}`;
                    toast.warning(`Nozzle clog detected — ${consecutiveFailsRef.current} consecutive failed dots at ${padLabel}. Job paused.`);
                    clogPausedRef.current = true;
                    setClogNotification({ padId: padLabel, failedCount: consecutiveFailsRef.current });
                    while (clogPausedRef.current && isJobRunningRef.current) {
                      await new Promise(r => setTimeout(r, 300));
                    }
                    if (!isJobRunningRef.current) throw new Error("Job Aborted");
                    consecutiveFailsRef.current = 0;
                    setClogNotification(null);
                    if (retryCurrentPadRef.current) {
                      retryCurrentPadRef.current = false;
                      globalPointCount--;
                      fi--;
                    }
                  }
                }
              }
            }
          } catch { /* vision server offline — skip silently */ }
        }
      }

      // Charge glue stock once for the entire job (all boards)
      if (isPnpMode) {
        GlueStore.addUsed(totalPnpDots * glueDotVolUl * loopBoards.length);
        setGlueStock(GlueStore.getStock());
      } else if (glueSummary) {
        GlueStore.addUsed(glueSummary.totalVolUl * loopBoards.length);
        setGlueStock(GlueStore.getStock());
      }

      if (!dryRunMode || dryRunLowerZ) {
        await moveZAndWait(safeTravelHeight, 300); // Retract to safe height
      }
      if (!dryRunMode) {
        await sendGcodeWait(`G1 X0 Y0 F${SAFE_FEEDS.travelXY}`); // Move to home position
        await sendGcodeWait('G4 P0.01'); // Force GRBL planner sync // Wait for all moves to complete
      } else {
        toast.success(`Camera test complete! Verified all ${totalPoints} components.`);
      }

      const jobDurationMs = Date.now() - (jobStartTimeRef.current || Date.now());
      setDotCheckResults(prev => {
        // De-duplicate by padIndex — keep the last (most recent) result per pad.
        // A pad retried after a clog purge may pass on the second attempt; that
        // final outcome is what matters for reporting, not the failed first attempt.
        const latestByPad = new Map();
        for (const r of prev) latestByPad.set(r.padIndex, r);
        const deduped = Array.from(latestByPad.values());
        const failed = deduped.filter(r => !r.passed).length;
        const volUlStr = isPnpMode
          ? (totalPnpDots * glueDotVolUl * loopBoards.length).toFixed(2)
          : glueSummary?.totalVolUl != null ? glueSummary.totalVolUl.toFixed(2) : '—';
        const durationStr = (jobDurationMs / 1000).toFixed(1);
        const completedReport = {
          totalPads: totalPoints,
          totalVolUl: volUlStr,
          jobDurationSec: durationStr,
          avgDwellMs: baseDwellTime,
          basePressure: localPressure,
          dotsFailed: enableDotVerification ? failed : null,
          dotsChecked: enableDotVerification ? deduped.length : null,
          probedSurfaceZ: probedSurfaceZRef.current,
          failedPads: deduped.filter(r => !r.passed).map(r => r.padIndex),
          completedAt: new Date().toISOString(),
        };
        setJobReport(completedReport);
        onJobReportChange?.(completedReport);
        // Auto-append to batch history on every job completion
        const diams = deduped.filter(r => r.diameter_mm > 0).map(r => r.diameter_mm);
        const avgDia = diams.length ? (diams.reduce((a, b) => a + b, 0) / diams.length).toFixed(3) : null;
        setBatchHistory(bPrev => [...bPrev, {
          boardNum: bPrev.length + 1,
          totalPads: totalPoints,
          totalVolUl: parseFloat(volUlStr) || 0,
          jobDurationSec: parseFloat(durationStr) || 0,
          dotsFailed: enableDotVerification ? failed : null,
          dotsChecked: enableDotVerification ? deduped.length : null,
          avgDotDiameter_mm: avgDia,
          timestamp: new Date().toLocaleTimeString(),
        }]);
        setShowBatchReport(true);
        // Persist dot quality to SPC store (de-duplicated)
        if (enableDotVerification && deduped.length > 0) {
          spcAppend(deduped, totalPoints);
          setSpcData(spcLoad());
        }
        return prev;
      });

      // ── Write job log CSV ──────────────────────────────────────────
      if (window.fs?.saveJobLog) {
        const now = new Date();
        // const ts = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const filename = `glue-job.csv`;
        const header = [
          `# Glue Dispensing Job Log`,
          `# Date: ${now.toISOString()}`,
          `# Total Pads: ${totalPoints}`,
          `# Total Volume (µL): ${glueSummary?.totalVolUl != null ? glueSummary.totalVolUl.toFixed(4) : 'N/A'}`,
          `# Duration (s): ${(jobDurationMs / 1000).toFixed(1)}`,
          `# Base Pressure (PSI): ${localPressure}`,
          `# Avg Dwell (ms): ${baseDwellTime}`,
          `# Dot Verification: ${enableDotVerification ? 'ON' : 'OFF'}`,
          `#`,
          `Pad#,PadID,X_mm,Y_mm,Pressure_PSI,Dwell_ms,Volume_uL,DotPassed,DotDiameter_mm`,
        ].join('\n');
        const rows = padLogRef.current.map(e =>
          `${e.padIndex},${e.padId},${e.x},${e.y},${e.pressure},${e.dwellMs},${e.volumeUl},${e.dotPassed ?? ''},${e.dotDiameter_mm}`
        ).join('\n');
        window.fs.saveJobLog({ filename, content: header + '\n' + rows })
          .then(r => { if (r.ok) console.log(`[JobLog] Saved: ${r.path}`); });
      }

      localStorage.removeItem('resumeFromPad');
      setResumeFromPad(0);
      globalPointCountRef.current = 0;
      setCurrentPadInfo(null);
      toast.success("Job completed successfully!");

      // Nozzle health alert at job completion
      const freshSpc = spcLoad();
      const nozzleHealth = nozzleMaintenance.getNozzleHealthScore(freshSpc.jobs);
      if (nozzleHealth.level === 'critical') {
        setTimeout(() => toast.error(`Nozzle health ${nozzleHealth.score}/100 — ${nozzleHealth.recommendation}`), 1200);
      } else if (nozzleHealth.level === 'warn') {
        setTimeout(() => toast.warning(`Nozzle health ${nozzleHealth.score}/100 — ${nozzleHealth.recommendation}`), 1200);
      }

      if (onJobComplete) onJobComplete();
      setJobStage('finished');
      setMachineStatus('idle');
      isJobRunningRef.current = false;
      setIsJobRunning(false);
      fumeManager?.stopExtraction(); // Post-run extraction continues for configured duration

    } catch (e) {
      console.error(e);
      if (e.message === "Job Aborted") {
        // operator clicked Stop — cancelJob() already showed the toast
      } else if (e.isConnectionLoss) {
        // cable pulled mid-job — save resume point so operator can reconnect and continue.
        // The "Connection lost" toast will fire from M114 failure detection; no extra toast here.
        const padsDone = globalPointCountRef.current;
        if (padsDone > 0) {
          localStorage.setItem('resumeFromPad', String(padsDone));
          setResumeFromPad(padsDone);
        }
      } else {
        toast.error("Job halted — " + e.message);
        onJobFailure?.({
          reason: e.message || 'Unknown machine error',
          code: e.isConnectionLoss ? 'CONNECTION_LOSS' : 'JOB_HALTED',
          completedPads: globalPointCountRef.current,
          occurredAt: new Date().toISOString(),
        });
      }
      setJobStage('idle');
      setMachineStatus('idle');
      isJobRunningRef.current = false;
      setIsJobRunning(false);
    } finally {
      window.pauseSerialPolling = false;
      window.isJobRunning = false;
    }
  };

  const purgeNozzle = async (durationMs = purgeDurationMs, pressure = localPressure) => {
    setIsPurging(true);
    try {
      const station = nozzleMaintenance.getPurgeStation();
      const hasValidStation = station?.configured && Number.isFinite(station.x) && Number.isFinite(station.y) && station.x > 1 && station.y > 1;
      if (hasValidStation) {
        const liftZ = Math.max((station.z || 0) + 5, safeTravelHeight);
        await sendGcodeWait(`G1 Z${liftZ.toFixed(3)} F${SAFE_FEEDS.z}`);
        await sendGcodeWait(`G1 X${station.x.toFixed(3)} Y${station.y.toFixed(3)} F${SAFE_FEEDS.travelXY}`);
        await sendGcodeWait(`G1 Z${(station.z || 0).toFixed(3)} F${SAFE_FEEDS.z}`);
      } else {
        toast.warning('Purge station not configured — skipping purge.');
        return;
      }
      // Trigger dispenser valve ON (5s timeout)
      try {
        await sendGcodeWait(valveOnCmd || 'M8', 5000);
      } catch (e) {
        console.warn('[Purge] Dispenser ON warning:', e.message);
      }
      // Dwell using accurate JavaScript timer — avoids GRBL G4 dwell timeouts & planner sync locks
      await new Promise(r => setTimeout(r, Math.max(100, durationMs)));
      // Turn dispenser valve OFF (5s timeout)
      try {
        await sendGcodeWait(valveOffCmd || 'M9', 5000);
      } catch (e) {
        console.warn('[Purge] Dispenser OFF warning:', e.message);
      }
      if (hasValidStation) {
        await sendGcodeWait(`G1 Z${safeTravelHeight.toFixed(3)} F${SAFE_FEEDS.z}`);
      }
    } finally {
      setIsPurging(false);
    }
  };

  const exportBatchCSV = () => {
    const hdr = 'Board#,Components,Volume_uL,Duration_s,DotsFailed,DotsChecked,PassRate,AvgDiameter_mm,Time\n';
    const rows = batchHistory.map(b => {
      const passRate = b.dotsChecked != null
        ? ((b.dotsChecked - (b.dotsFailed ?? 0)) / b.dotsChecked * 100).toFixed(1) + '%'
        : 'N/A';
      return [b.boardNum, b.totalPads, b.totalVolUl.toFixed(2), b.jobDurationSec.toFixed(1),
      b.dotsFailed ?? 'N/A', b.dotsChecked ?? 'N/A', passRate,
      b.avgDotDiameter_mm ?? 'N/A', b.timestamp].join(',');
    }).join('\n');
    const blob = new Blob([hdr + rows], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'batch-report.csv'; a.click();
    URL.revokeObjectURL(url);
  };

  const pauseJob = () => {
    operatorPausedRef.current = true;
    setIsOperatorPaused(true);
  };

  const resumeOperatorPause = () => {
    operatorPausedRef.current = false;
    setIsOperatorPaused(false);
  };

  const cancelJob = async () => {
    cancelJobRef.current = cancelJob;
    window.pauseSerialPolling = false;
    window.isJobRunning = false;
    operatorPausedRef.current = false;
    setIsOperatorPaused(false);
    const padsDone = globalPointCountRef.current;
    isJobRunningRef.current = false;
    setIsJobRunning(false);
    // Reject all pending acks so sendGcodeWait throws immediately and unwinds the loop
    const pending = ackQueue.current.splice(0);
    for (const entry of pending) entry.reject(new Error('Job Aborted'));
    ackQueue.current = [];
    toast.warning(
      padsDone > 0
        ? `Job stopped by operator — ${padsDone} component${padsDone !== 1 ? 's' : ''} dispensed.`
        : 'Job cancelled by operator.'
    );
    onJobFailure?.({
      reason: padsDone > 0 ? 'Job stopped by operator.' : 'Job cancelled by operator.',
      code: 'OPERATOR_STOP',
      completedPads: padsDone,
      occurredAt: new Date().toISOString(),
    });
    if (padsDone > 0) {
      localStorage.setItem('resumeFromPad', String(padsDone));
      setResumeFromPad(padsDone);
    }
    // Emergency: send soft reset (\x18) to abort any dwell/motion instantly in GRBL
    try {
      if (window.serial?.write) await window.serial.write('\x18');
      else await window.serial.writeLine('\x18');
      await new Promise(r => setTimeout(r, 200));
      await window.serial.writeLine(fw.unlock);
      await new Promise(r => setTimeout(r, 100));
      await window.serial.writeLine(fw.dispenserOff);
      if (valveOffCmd && valveOffCmd !== fw.dispenserOff) {
        await window.serial.writeLine(valveOffCmd);
      }
      await window.serial.writeLine(fw.relMode);
      await window.serial.writeLine(`G0 Z10 F${SAFE_FEEDS.z}`);
      await window.serial.writeLine(fw.absMode);
    } catch {
      // The stop command is best effort; the machine state is reset below.
    }
    fumeManager?.stopExtraction(); // Keep extracting post-run after cancel/stop
    setJobStage('idle');
    setMachineStatus('idle');
  };

  useEffect(() => { cancelJobRef.current = cancelJob; }, [cancelJob]);

  // Move CAMERA crosshair to a pad position (no tool offset — camera is the reference)
  // Applies the live calibration correction so the crosshair lands precisely on-center
  const moveCameraToMachineCoord = async (mx, my) => {
    if (!window.serial || !window.serial.writeLine) { toast.warning('Serial not connected'); return; }
    const feed = SAFE_FEEDS.travelXY; // Smooth inspection speed
    const corrX = mx + calibCorrection.x;
    const corrY = my + calibCorrection.y;
    await window.serial.writeLine(fw.absMode);
    await window.serial.writeLine(`G1 Z${safeTravelHeight} F${SAFE_FEEDS.z}`);
    await window.serial.writeLine(`G1 X${corrX.toFixed(3)} Y${corrY.toFixed(3)} F${feed}`);
  };

  const handleDownloadGCode = () => {
    if (!activeSequence.length) return;
    const gcode = dispensingSequencer.generateDispensingGCode(refPoint, activeSequence, {
      pressureSettings: { ...pressureSettings, customDwellTime: baseDwellTime },
      speedSettings,
      xf: xfRef.current,
      applyXf,
      valveOnCmd,
      valveOffCmd,
      dispenseHeight,
      safeHeight: safeTravelHeight,
      toolOffset,
      side,
      boardWidth: currentBoardSize?.width || 0
    });
    const blob = new Blob([gcode], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'dispensing_job.gcode';
    a.click();
    URL.revokeObjectURL(url);
  };

  // ── Soft axis limits ─────────────────────────────────────────────────────
  const assertInBounds = (x, y, z, label = '') => {
    const { maxX, maxY, maxZ } = axisLimits;
    const errs = [];
    if (x != null && (x < 0 || x > maxX)) errs.push(`X${x.toFixed(3)} outside [0, ${maxX}]`);
    if (y != null && (y < 0 || y > maxY)) errs.push(`Y${y.toFixed(3)} outside [0, ${maxY}]`);
    if (z != null && (z < 0 || z > maxZ)) errs.push(`Z${z.toFixed(3)} outside [0, ${maxZ}]`);
    if (errs.length) throw new Error(`Move out of bounds${label ? ` [${label}]` : ''}: ${errs.join(', ')}`);
  };

  // ── Recipe helpers ────────────────────────────────────────────────────────
  const RECIPE_KEY = 'glueRecipes';

  const recipeSnapshot = () => ({
    localPressure, baseDwellTime, dispenseHeight, safeTravelHeight,
    viscosity, beadAreaThreshold, beadFeedRate,
    purgeEnabled, purgeDurationMs,
    valveOnCmd, valveOffCmd,
    enableDotVerification, enableSurfaceProbe,
    nozzleDia,
  });

  const persistRecipes = (obj) => {
    localStorage.setItem(RECIPE_KEY, JSON.stringify(obj));
    setSavedRecipes(obj);
  };

  const handleSaveRecipe = () => {
    const name = recipeName.trim();
    if (!name) return;
    persistRecipes({ ...savedRecipes, [name]: recipeSnapshot() });
    setActiveRecipe(name);
  };

  const handleLoadRecipe = (name) => {
    const r = savedRecipes[name];
    if (!r) return;
    if (r.localPressure != null) setLocalPressure(r.localPressure);
    if (r.baseDwellTime != null) setBaseDwellTime(r.baseDwellTime);
    if (r.dispenseHeight != null) setDispenseHeight(r.dispenseHeight);
    if (r.safeTravelHeight != null) setSafeTravelHeight(r.safeTravelHeight);
    if (r.viscosity != null) setViscosity(r.viscosity);
    if (r.beadAreaThreshold != null) setBeadAreaThreshold(r.beadAreaThreshold);
    if (r.beadFeedRate != null) setBeadFeedRate(r.beadFeedRate);
    if (r.purgeEnabled != null) setPurgeEnabled(r.purgeEnabled);
    if (r.purgeDurationMs != null) setPurgeDurationMs(r.purgeDurationMs);
    if (r.valveOnCmd != null) setValveOnCmd(r.valveOnCmd);
    if (r.valveOffCmd != null) setValveOffCmd(r.valveOffCmd);
    if (r.enableDotVerification != null) setEnableDotVerification(r.enableDotVerification);
    if (r.enableSurfaceProbe != null) setEnableSurfaceProbe(r.enableSurfaceProbe);
    if (r.nozzleDia != null) setNozzleDia(r.nozzleDia);
    setActiveRecipe(name);
    setRecipeName(name);
  };

  const handleDeleteRecipe = (name) => {
    const updated = { ...savedRecipes };
    delete updated[name];
    persistRecipes(updated);
    if (activeRecipe === name) { setActiveRecipe(''); setRecipeName(''); }
  };

  const handleExportRecipes = () => {
    const blob = new Blob([JSON.stringify(savedRecipes, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'glue-recipes.json'; a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportRecipes = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const imported = JSON.parse(ev.target.result);
        if (typeof imported !== 'object' || Array.isArray(imported)) throw new Error();
        const merged = { ...savedRecipes, ...imported };
        persistRecipes(merged);
      } catch { toast.error('Invalid recipe file — expected a JSON object of recipes.'); }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  return (
    <div className="panel automated-panel">

      {/* ── Floating clog action card — portalled to body so it shows on any tab ── */}
      {clogNotification && createPortal(
        <div style={{
          position: 'fixed', bottom: 24, right: 24, zIndex: 9998,
          background: '#161b22', border: '1px solid #f85149', borderRadius: 10,
          padding: '14px 16px', width: 300,
          boxShadow: '0 8px 24px rgba(0,0,0,0.6)',
        }}>
          <div style={{ color: '#f85149', fontWeight: 700, fontSize: '0.9em', marginBottom: 6 }}>
            ⚠ Nozzle Clog Detected
          </div>
          <div style={{ color: '#e6edf3', fontSize: '0.82em', lineHeight: 1.5, marginBottom: 12 }}>
            <strong>{clogNotification.failedCount}</strong> consecutive dots with no glue.<br />
            Last pad: <span style={{ color: '#f0883e', fontFamily: 'monospace' }}>{clogNotification.padId}</span><br />
            <span style={{ color: '#8b949e' }}>Job is paused — check nozzle and glue supply.</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <button
              className="btn full-width"
              style={{ background: '#1f6feb', fontSize: '0.82em', padding: '6px 0' }}
              onClick={async () => {
                retryCurrentPadRef.current = true;
                await purgeNozzle(purgeDurationMs, localPressure);
                clogPausedRef.current = false;
              }}
            >
              Purge &amp; Retry Pad
            </button>
            <button
              className="btn secondary full-width"
              style={{ fontSize: '0.82em', padding: '6px 0' }}
              onClick={async () => {
                retryCurrentPadRef.current = false;
                await purgeNozzle(purgeDurationMs, localPressure);
                clogPausedRef.current = false;
              }}
            >
              Purge &amp; Skip Pad
            </button>
            <button
              className="btn danger full-width"
              style={{ fontSize: '0.82em', padding: '6px 0' }}
              onClick={cancelJob}
            >
              Abort Job
            </button>
          </div>
        </div>,
        document.body
      )}

      {/* ── Auto-resume countdown — always visible so operator can cancel ── */}
      {autoResumeCountdown && createPortal(
        <div style={{
          position: 'fixed', bottom: 24, right: 24, zIndex: 9999,
          background: '#0d1117', border: '2px solid #388bfd', borderRadius: 12,
          padding: '18px 20px', width: 300,
          boxShadow: '0 8px 32px rgba(0,0,0,0.75)',
        }}>
          <div style={{ color: '#79c0ff', fontWeight: 700, fontSize: '0.9em', marginBottom: 8 }}>
            ↩ Auto-resuming job
          </div>
          <div style={{ color: '#e6edf3', fontSize: '0.83em', lineHeight: 1.6, marginBottom: 14 }}>
            Resuming from pad <span style={{ color: '#fff', fontWeight: 700 }}>{autoResumeCountdown.padIndex}</span> in{' '}
            <span style={{
              color: '#58a6ff', fontWeight: 900, fontSize: '1.6em',
              display: 'inline-block', minWidth: 28, textAlign: 'center',
            }}>{autoResumeCountdown.secondsLeft}</span>
          </div>
          <button
            className="btn danger full-width"
            style={{ fontSize: '0.88em', minHeight: 48 }}
            onClick={() => autoResumeCancelRef.current?.()}
          >
            Cancel Resume
          </button>
        </div>,
        document.body
      )}

      <h3 style={{ marginLeft: '10px', padding: '16px' }}>🤖 Automated Dispensing</h3>
      <div className='panel-data'>
        <div className="box">
          <h4>Settings</h4>
          <label style={{ display: 'block', marginBottom: '8px' }}>
            <input type="checkbox" checked={useSafePathPlanning} onChange={e => setUseSafePathPlanning(e.target.checked)} />
            Safe Path Planning
          </label>
          <hr style={{ borderColor: '#444', margin: '12px 0' }} />
          <h5>G-Code Generation Config</h5>
          <div style={{ position: 'relative' }}>
            {!isAdminMode && (
              <div style={{
                position: 'absolute', inset: 0, zIndex: 10, borderRadius: 6,
                background: 'rgba(13,17,23,0.78)', backdropFilter: 'blur(2px)',
                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8,
              }}>
                <span style={{ fontSize: '1.6em' }}>🔒</span>
                <span style={{ color: '#e3b341', fontWeight: 700, fontSize: '0.9em' }}>Settings locked</span>
                <span style={{ color: '#8b949e', fontSize: '0.78em' }}>Log in as Admin to change parameters</span>
              </div>
            )}
            <div className="grid2" style={{ gap: '8px', fontSize: '0.9em' }}>
              <label style={{ gridColumn: '1 / -1' }}>
                Glue Viscosity (Presets):
                <select value={viscosity} onChange={e => setViscosity(e.target.value)} style={{ width: '100%', marginTop: '4px', padding: '4px' }}>
                  <option value="low">Thin / Low (Superglue, UV)</option>
                  <option value="medium">Medium (Standard Paste/Glue)</option>
                  <option value="high">Thick / High (Solder Paste, Thermal)</option>
                </select>
              </label>
              <label>
                Valve ON Cmd (Pin 8 = M8):
                <input type="text" value={valveOnCmd} onChange={e => { setValveOnCmd(e.target.value); localStorage.setItem('dispenser_valveOnCmd', e.target.value); }} style={{ width: '100%', marginTop: '4px' }} />
              </label>
              <label>
                Valve OFF Cmd (Pin 8 = M9):
                <input type="text" value={valveOffCmd} onChange={e => { setValveOffCmd(e.target.value); localStorage.setItem('dispenser_valveOffCmd', e.target.value); }} style={{ width: '100%', marginTop: '4px' }} />
              </label>
              <div style={{ gridColumn: '1 / -1', display: 'flex', gap: '8px', marginTop: '2px', marginBottom: '8px' }}>
                <button
                  type="button"
                  className="btn"
                  style={{ background: '#238636', color: '#fff', fontSize: '0.82rem', padding: '6px 12px', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}
                  onClick={async () => {
                    const ok = await sendValveSignal(valveOnCmd || 'M8', 'ON');
                    if (ok) toast.success(`Valve ON sent: ${valveOnCmd || 'M8'} — check 983A / pin 8`);
                  }}
                >
                  ⚡ Test Valve ON ({valveOnCmd || 'M8'})
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ background: '#da3633', color: '#fff', fontSize: '0.82rem', padding: '6px 12px', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}
                  onClick={async () => {
                    const ok = await sendValveSignal(valveOffCmd || 'M9', 'OFF');
                    if (ok) toast.info(`Valve OFF sent: ${valveOffCmd || 'M9'}`);
                  }}
                >
                  ⏹ Test Valve OFF ({valveOffCmd || 'M9'})
                </button>
              </div>
              <label>
                Dispense Z (mm):
                <input type="number" step="0.1" value={dispenseHeight} onChange={e => setDispenseHeight(parseFloat(e.target.value))} style={{ width: '100%', marginTop: '4px' }} />
              </label>
              <label>
                Safe Travel Z (mm):
                <input type="number" step="1" value={safeTravelHeight} onChange={e => setSafeTravelHeight(parseFloat(e.target.value))} style={{ width: '100%', marginTop: '4px' }} />
              </label>
              <label title="Outward clearance from component body so needle traces along the outer edge without hitting placed parts">
                Boundary Clearance (mm):
                <input
                  type="number" step="0.05" min="-0.5" max="2.0"
                  value={boundaryMarginMm}
                  onChange={e => {
                    const v = parseFloat(e.target.value);
                    const next = Number.isFinite(v) ? v : 0;
                    setBoundaryMarginMm(next);
                    localStorage.setItem('dispenser_boundaryMarginMm', String(next));
                  }}
                  style={{ width: '100%', marginTop: '4px' }}
                />
              </label>
              <label title="Stops valve (M9) this distance before closing the last corner to prevent a double-glue blob">
                Pre-Corner Cutoff (mm):
                <input
                  type="number" step="0.05" min="0" max="1.5"
                  value={valvePullbackMm}
                  onChange={e => {
                    const v = parseFloat(e.target.value);
                    const next = Number.isFinite(v) ? Math.max(0, v) : 0;
                    setValvePullbackMm(next);
                    localStorage.setItem('dispenser_valvePullbackMm', String(next));
                  }}
                  style={{ width: '100%', marginTop: '4px' }}
                />
              </label>
              <label style={{ gridColumn: '1 / -1' }}>
                Default Edge Pattern:
                <select
                  value={defaultBoundaryPattern}
                  onChange={e => {
                    setDefaultBoundaryPattern(e.target.value);
                    localStorage.setItem('dispenser_defaultPattern', e.target.value);
                  }}
                  style={{ width: '100%', marginTop: '4px', padding: '4px' }}
                >
                  <option value="perimeter">Full 4-Side Perimeter (Closed Loop)</option>
                  <option value="two-sides">2 Parallel Long Sides (Dense Neighbors)</option>
                  <option value="l-shape">L-Shape (2 Adjacent Edges)</option>
                </select>
              </label>
              <div style={{ gridColumn: '1 / -1', background: '#161b22', border: '1px solid #30363d', borderRadius: '6px', padding: '12px', marginTop: '6px', marginBottom: '6px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px', flexWrap: 'wrap', gap: '6px' }}>
                  <span style={{ color: '#58a6ff', fontWeight: 600, fontSize: '0.88rem' }}>
                    🎯 Camera-to-Nozzle Distance (Tool Offset)
                  </span>
                  {(!localToolOffset?.dx && !localToolOffset?.dy) ? (
                    <span style={{ background: '#da3633', color: '#fff', fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', fontWeight: 600 }}>
                      ⚠️ Offset is (0,0) - Camera = Nozzle!
                    </span>
                  ) : (
                    <span style={{ background: '#238636', color: '#fff', fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', fontWeight: 600 }}>
                      ✓ Offset Active (DX: {localToolOffset.dx} mm, DY: {localToolOffset.dy} mm)
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '0.78rem', color: '#8b949e', marginBottom: '8px', lineHeight: '1.4' }}>
                  Physical distance from the camera crosshair to the glue dispenser needle tip.
                  During <strong>Real Dispensing</strong>, the gantry automatically offsets by these values so the <strong>glue needle lands precisely on component edges</strong>.
                  In <strong>Dry Run Mode</strong>, offset is 0 so the camera looks directly at each component.
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <label style={{ fontSize: '0.82rem', margin: 0 }}>
                    DX (X Offset in mm):
                    <input
                      type="number"
                      step="0.01"
                      value={localToolOffset?.dx ?? 0}
                      onChange={e => {
                        const val = parseFloat(e.target.value) || 0;
                        updateToolOffset({ ...localToolOffset, dx: val });
                      }}
                      style={{ width: '100%', marginTop: '3px', background: '#0d1117', border: '1px solid #30363d', color: '#fff', padding: '5px 8px', borderRadius: '4px' }}
                    />
                  </label>
                  <label style={{ fontSize: '0.82rem', margin: 0 }}>
                    DY (Y Offset in mm):
                    <input
                      type="number"
                      step="0.01"
                      value={localToolOffset?.dy ?? 0}
                      onChange={e => {
                        const val = parseFloat(e.target.value) || 0;
                        updateToolOffset({ ...localToolOffset, dy: val });
                      }}
                      style={{ width: '100%', marginTop: '3px', background: '#0d1117', border: '1px solid #30363d', color: '#fff', padding: '5px 8px', borderRadius: '4px' }}
                    />
                  </label>
                </div>
                {(!localToolOffset?.dx && !localToolOffset?.dy) && (
                  <div style={{ marginTop: '8px', padding: '6px 8px', background: '#381a1a', border: '1px solid #da3633', borderRadius: '4px', fontSize: '0.76rem', color: '#f85149' }}>
                    💡 <strong>Important:</strong> Offset is currently 0,0. If your needle is mounted alongside your camera, please type your measured distance here or use the <strong>📐 Camera-to-Nozzle Calibration Wizard</strong> in the sidebar/menu to calibrate it automatically!
                  </div>
                )}
              </div>
              <label style={{ gridColumn: '1 / -1' }}>
                <span style={{ color: '#f85149', fontWeight: 600 }}>⬛ Axis Limits (mm)</span>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6, marginTop: 4 }}>
                  <label style={{ fontSize: '0.85em' }}>
                    Max X
                    <input type="number" step="10" min="10" value={axisLimits.maxX}
                      onChange={e => setAxisLimits(l => ({ ...l, maxX: Number(e.target.value) }))}
                      style={{ width: '100%', marginTop: 2 }} />
                  </label>
                  <label style={{ fontSize: '0.85em' }}>
                    Max Y
                    <input type="number" step="10" min="10" value={axisLimits.maxY}
                      onChange={e => setAxisLimits(l => ({ ...l, maxY: Number(e.target.value) }))}
                      style={{ width: '100%', marginTop: 2 }} />
                  </label>
                  <label style={{ fontSize: '0.85em' }}>
                    Max Z
                    <input type="number" step="5" min="5" value={axisLimits.maxZ}
                      onChange={e => setAxisLimits(l => ({ ...l, maxZ: Number(e.target.value) }))}
                      style={{ width: '100%', marginTop: 2 }} />
                  </label>
                </div>
                <small style={{ color: '#8b949e' }}>Min is always 0. Pre-flight will fail if any pad exceeds these.</small>
              </label>
              <label>
                Base Dwell (ms):
                <input type="number" step="10" value={baseDwellTime} onChange={e => setBaseDwellTime(Number(e.target.value))} style={{ width: '100%', marginTop: '4px' }} />
              </label>
              <label>
                Dispense Pressure (PSI):
                <input type="number" step="1" min="5" max="100" value={localPressure} onChange={e => setLocalPressure(Number(e.target.value))} style={{ width: '100%', marginTop: '4px' }} />
                <small style={{ color: '#888' }}>Match to your 983A regulator reading</small>
              </label>
              <label>
                MOSFET PWM Duty (0–255):
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: '4px' }}>
                  <input
                    type="range" min="0" max="255" step="1"
                    defaultValue={pwmDuty}
                    onInput={e => {
                      const v = Number(e.target.value);
                      const pct = (v / 255) * 100;
                      const color = v === 255 ? '#00c49a' : v >= 128 ? '#ffa726' : '#ef5350';
                      e.target.style.background = `linear-gradient(to right, ${color} ${pct}%, #30363d ${pct}%)`;
                      if (pwmDisplayRef.current) {
                        pwmDisplayRef.current.textContent = v;
                        pwmDisplayRef.current.style.color = color;
                      }
                    }}
                    onMouseUp={e => setPwmDuty(Number(e.target.value))}
                    onTouchEnd={e => setPwmDuty(Number(e.target.value))}
                    style={{
                      flex: 1, height: 6, borderRadius: 3, outline: 'none', cursor: 'pointer',
                      WebkitAppearance: 'none', appearance: 'none',
                      background: `linear-gradient(to right, ${pwmDuty === 255 ? '#00c49a' : pwmDuty >= 128 ? '#ffa726' : '#ef5350'} ${(pwmDuty / 255) * 100}%, #30363d ${(pwmDuty / 255) * 100}%)`,
                    }}
                  />
                  <span ref={pwmDisplayRef} style={{ minWidth: 36, textAlign: 'right', fontWeight: 600, color: pwmDuty === 255 ? '#00c49a' : pwmDuty >= 128 ? '#ffa726' : '#ef5350' }}>
                    {pwmDuty}
                  </span>
                </div>
                <small style={{ color: '#888' }}>
                  255 = fully ON &nbsp;|&nbsp; 128 = 50% pulse &nbsp;|&nbsp; 0 = OFF &nbsp;—&nbsp; {Math.round(pwmDuty / 255 * 100)}% duty
                </small>
              </label>
              <label>
                Bead Threshold (mm²):
                <input type="number" step="0.5" min="0.5" max="20" value={beadAreaThreshold} onChange={e => setBeadAreaThreshold(Number(e.target.value))} style={{ width: '100%', marginTop: '4px' }} />
                <small style={{ color: '#888' }}>Pads above this area → bead; below → single dot</small>
              </label>
              <label>
                Bead Speed (mm/min):
                <input type="number" step="25" min="50" max={SAFE_FEEDS.maxXY} value={beadFeedRate} onChange={e => setBeadFeedRate(clampFeedXY(Number(e.target.value), SAFE_FEEDS.dispenseXY))} style={{ width: '100%', marginTop: '4px' }} />
              </label>
              {purgeEnabled && (
                <label>
                  Purge Duration (ms):
                  <input
                    type="number"
                    step="500"
                    min="500"
                    max="10000"
                    value={purgeDurationMs}
                    onChange={e => setPurgeDurationMs(Number(e.target.value))}
                    style={{ width: '100%', marginTop: '4px' }}
                  />
                </label>
              )}
              <br />
              {/* <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', gridColumn: '1 / -1' }}>
                <input
                  type="checkbox"
                  checked={enableSurfaceProbe}
                  onChange={e => setEnableSurfaceProbe(e.target.checked)}
                  style={{ width: 'auto', marginTop: 0 }}
                />
                <span>Z-axis surface probe before dispensing</span>
              </label> */}
              {enableSurfaceProbe && (
                <div style={{ gridColumn: '1 / -1', fontSize: '0.78em', color: '#8b949e', paddingLeft: 22, marginTop: -4 }}>
                  Sends <code>G38.2 Z-30 F50</code> after PCB load — detects actual PCB surface, sets Z=0 there. Dispense Z is then clearance above that surface. Requires a probe/BLTouch wired to the controller.
                </div>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={enableDotVerification}
                  onChange={e => { setEnableDotVerification(e.target.checked); if (!e.target.checked) setClogDetectionEnabled(false); }}
                  style={{ width: 'auto', marginTop: 0 }}
                />
                <span>Verify glue dot after each pad</span>
              </label>
              {enableDotVerification && (
                <div style={{ marginLeft: 24, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', fontSize: '0.88em' }}>
                    <input
                      type="checkbox"
                      checked={clogDetectionEnabled}
                      onChange={e => setClogDetectionEnabled(e.target.checked)}
                      style={{ width: 'auto', marginTop: 2, flexShrink: 0 }}
                    />
                    <span>
                      Auto-pause on clog
                      <span style={{ display: 'block', fontSize: '0.82em', color: '#8b949e', marginTop: 1 }}>
                        Pause the job after N consecutive failed dot checks
                      </span>
                    </span>
                  </label>
                  {clogDetectionEnabled && (
                    <label style={{ fontSize: '0.85em', display: 'flex', alignItems: 'center', gap: 8 }}>
                      Consecutive failures to trigger:
                      <input
                        type="number"
                        min="1"
                        max="10"
                        value={clogThreshold}
                        onChange={e => setClogThreshold(Math.max(1, parseInt(e.target.value) || 1))}
                        style={{ width: 60, marginTop: 0 }}
                      />
                    </label>
                  )}
                </div>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={purgeEnabled}
                  onChange={e => setPurgeEnabled(e.target.checked)}
                  style={{ width: 'auto', marginTop: 0 }}
                />
                <span>Purge nozzle before job</span>
              </label>
              {purgeEnabled && (
                <div style={{ marginLeft: 24, fontSize: '0.8em', color: '#8b949e', marginTop: -2 }}>
                  {nozzleMaintenance.getPurgeStation()?.configured ? (
                    <span style={{ color: '#3fb950' }}>
                      ✓ Station: X{nozzleMaintenance.getPurgeStation().x.toFixed(1)} Y{nozzleMaintenance.getPurgeStation().y.toFixed(1)} Z{nozzleMaintenance.getPurgeStation().z.toFixed(1)}
                    </span>
                  ) : (
                    <span style={{ color: '#e3b341' }}>
                      ⚠ Station not set (purges in place). Configure in Nozzle Maintenance below.
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>{/* end settings lock wrapper */}
          {/* ── Recipe Manager ──────────────────────────────────────────── */}
          <details open style={{ marginTop: 14 }}>
            <summary style={{ cursor: 'pointer', fontWeight: 600, color: '#58a6ff', fontSize: '0.9em', userSelect: 'none' }}>
              Recipe Manager
              {activeRecipe && (
                <span style={{ marginLeft: 8, fontSize: '0.82em', color: '#3fb950', fontWeight: 400 }}>
                  — {activeRecipe}
                </span>
              )}
            </summary>
            <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {/* Save current settings */}
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  placeholder="Recipe name…"
                  value={recipeName}
                  onChange={e => setRecipeName(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && handleSaveRecipe()}
                  style={{ flex: 1, padding: '4px 8px', fontSize: '0.85em', background: '#161b22', border: '1px solid #30363d', color: '#e6edf3', borderRadius: 4 }}
                />
                <button
                  className="btn"
                  style={{ fontSize: '0.82em', padding: '4px 12px', whiteSpace: 'nowrap' }}
                  disabled={!recipeName.trim()}
                  onClick={handleSaveRecipe}
                  title="Save current settings as a recipe"
                >💾 Save</button>
              </div>

              {/* Saved recipes list */}
              {Object.keys(savedRecipes).length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 190, overflowY: 'auto' }}>
                  {Object.keys(savedRecipes).map(name => (
                    <div key={name} style={{
                      display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px',
                      background: activeRecipe === name ? 'rgba(88,166,255,0.1)' : '#161b22',
                      border: `1px solid ${activeRecipe === name ? '#58a6ff44' : '#30363d'}`,
                      borderRadius: 4, fontSize: '0.82em',
                    }}>
                      <span style={{ flex: 1, color: '#e6edf3', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={name}>
                        {activeRecipe === name && <span style={{ color: '#58a6ff', marginRight: 4 }}>▶</span>}
                        {name}
                      </span>
                      <button
                        style={{ fontSize: '0.75em', padding: '2px 8px', background: '#1f6feb', color: '#fff', border: 'none', borderRadius: 3, cursor: 'pointer', flexShrink: 0 }}
                        onClick={() => handleLoadRecipe(name)}
                      >Load</button>
                      <button
                        style={{ fontSize: '0.75em', padding: '2px 6px', background: 'transparent', color: '#f85149', border: '1px solid #f8514966', borderRadius: 3, cursor: 'pointer', flexShrink: 0 }}
                        onClick={() => handleDeleteRecipe(name)}
                        title={`Delete "${name}"`}
                      >✕</button>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ color: '#8b949e', fontSize: '0.8em', fontStyle: 'italic', padding: '4px 0' }}>
                  No saved recipes. Enter a name above and click Save.
                </div>
              )}

              {/* Import / Export */}
              <div style={{ display: 'flex', gap: 6, borderTop: '1px solid #21262d', paddingTop: 8, marginTop: 2 }}>
                <button
                  className="btn secondary"
                  style={{ flex: 1, fontSize: '0.78em', padding: '4px 0' }}
                  disabled={Object.keys(savedRecipes).length === 0}
                  onClick={handleExportRecipes}
                  title="Download all recipes as a JSON file"
                >⬇ Export JSON</button>
                <label
                  className="btn secondary import-json-btn"
                  style={{
                    flex: 1,
                    fontSize: '0.78em',
                    padding: '4px 0',
                    cursor: 'pointer'
                  }}
                >
                  ⬆ Import JSON
                  <input
                    type="file"
                    accept=".json"
                    style={{ display: 'none' }}
                    onChange={handleImportRecipes}
                  />
                </label>
              </div>
            </div>
          </details>

          {/* ── Pick & Place CSV / LDP Import ───────────────────────── */}
          <details style={{ marginTop: 14 }} open={isPnpMode || Boolean(ldpFile)}>
            <summary style={{ cursor: 'pointer', fontWeight: 600, color: (isPnpMode || ldpFile) ? '#3fb950' : '#58a6ff', fontSize: '0.9em', userSelect: 'none' }}>
              {isPnpMode ? '✓ PnP / LDP Import Active' : '📦 Pick & Place / LDP Import'}
            </summary>
            <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={{ fontSize: '0.85em' }}>
                CSV or .LDP File:
                <input
                  type="file"
                  accept=".csv,.txt,.ldp"
                  onChange={async e => {
                    const file = e.target.files[0];
                    if (!file) return;
                    const text = await file.text();
                    if (/\.ldp$/i.test(file.name)) {
                      const parsed = parseLdpFile(text, file.name);
                      if (parsed.components.length === 0) {
                        toast.error('No component pads found in .ldp file.');
                        return;
                      }
                      setLdpMap(parsed.ldpMap);
                      setLdpFile(file.name);
                      if (pnpComponents.length === 0) {
                        setPnpComponents(parsed.components);
                        setPnpFile(file.name);
                        setPnpExcluded(new Set());
                        setPnpOffsetX(0);
                        setPnpOffsetY(0);
                      }
                      toast.success(`LDP loaded: ${parsed.components.length} components, ${parsed.padCount} pads locked`);
                      return;
                    }
                    const comps = parsePnpCsv(text, file.name);
                    if (comps.length === 0) {
                      toast.error('No components found. Check that the CSV has X/Y columns and at least one data row.');
                      return;
                    }
                    setPnpComponents(comps);
                    setPnpFile(file.name);
                    setPnpExcluded(detectDnpComponents(comps));
                    const allAppFiducials = [
                      ...fiducials,
                      ...panelRailFiducials,
                      ...panelBoards.flatMap(b => b.fiducials || []),
                    ];
                    const offset = autoComputePnpOffset(comps, allAppFiducials);
                    if (offset) {
                      setPnpOffsetX(parseFloat(offset.x.toFixed(3)));
                      setPnpOffsetY(parseFloat(offset.y.toFixed(3)));
                      if (typeof offset.flipY === 'boolean') {
                        setPnpFlipY(offset.flipY);
                      }
                      toast.success(`Matched ${offset.matches} fiducials! Offset: X${offset.x.toFixed(3)}, Y${offset.y.toFixed(3)} mm`);
                    } else {
                      setPnpOffsetX(0);
                      setPnpOffsetY(0);
                    }
                  }}
                  style={{ display: 'block', width: '100%', marginTop: 4, fontSize: '0.82em' }}
                />
              </label>
              {isPnpMode && (
                <>
                  <div style={{ fontSize: '0.82em', color: '#3fb950', padding: '4px 8px', background: 'rgba(63,185,80,0.1)', border: '1px solid #3fb95044', borderRadius: 4 }}>
                    ✓ {pnpFile} — {pnpComponents.length} components
                  </div>
                  <label style={{ fontSize: '0.85em' }}>
                    Side filter:
                    <select
                      value={pnpSideFilter}
                      onChange={e => setPnpSideFilter(e.target.value)}
                      style={{ width: '100%', marginTop: 4, background: '#161b22', border: '1px solid #30363d', color: '#e6edf3', padding: '4px', borderRadius: 4 }}
                    >
                      <option value="all">All sides ({pnpComponents.length})</option>
                      <option value="top">Top only ({pnpComponents.filter(c => c.side === 'top').length})</option>
                      <option value="bottom">Bottom only ({pnpComponents.filter(c => c.side === 'bottom').length})</option>
                    </select>
                  </label>
                  <label style={{ fontSize: '0.85em' }}>
                    Glue volume per dot (µL):
                    <input
                      type="number"
                      step="0.001"
                      min="0.001"
                      max="1"
                      value={glueDotVolUl}
                      onChange={e => setGlueDotVolUl(Number(e.target.value))}
                      style={{ width: '100%', marginTop: 4 }}
                    />
                  </label>
                  <label style={{ fontSize: '0.85em' }}>
                    Multi-dot spacing (mm):
                    <input
                      type="number"
                      step="0.5"
                      min="0.5"
                      max="20"
                      value={dotSpacingMm}
                      onChange={e => setDotSpacingMm(Number(e.target.value))}
                      style={{ width: '100%', marginTop: 4 }}
                    />
                    <small style={{ color: '#8b949e', fontSize: '0.78em' }}>
                      Dot-to-dot distance for 2-dot and 4-dot patterns
                    </small>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', fontSize: '0.85em' }}>
                    <input
                      type="checkbox"
                      checked={optimizePath}
                      onChange={e => setOptimizePath(e.target.checked)}
                      style={{ width: 'auto', marginTop: 2, flexShrink: 0 }}
                    />
                    <span>
                      Optimize dispense path
                      <span style={{ display: 'block', fontSize: '0.78em', color: '#8b949e', marginTop: 2 }}>
                        Reorders components nearest-neighbor to minimize nozzle travel
                      </span>
                    </span>
                  </label>
                  <div style={{ fontSize: '0.85em' }}>
                    <div style={{ marginBottom: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ color: '#e6edf3' }}>Origin offset (mm)</span>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        {(pnpOffsetX !== 0 || pnpOffsetY !== 0) ? (
                          <span style={{ fontSize: '0.76em', color: '#3fb950', background: 'rgba(63,185,80,0.1)', border: '1px solid #3fb95044', borderRadius: 3, padding: '1px 6px' }}>
                            ✓ Auto-detected
                          </span>
                        ) : (
                          <span style={{ fontSize: '0.76em', color: '#8b949e' }}>
                            0,0 — no fiducials matched
                          </span>
                        )}
                        <button
                          type="button"
                          className="btn secondary sm"
                          style={{ fontSize: '0.74em', padding: '1px 6px', cursor: 'pointer' }}
                          title="Re-compute offset by matching CSV fiducials against Gerber fiducials"
                          onClick={() => {
                            const allAppFiducials = [
                              ...fiducials,
                              ...panelRailFiducials,
                              ...panelBoards.flatMap(b => b.fiducials || []),
                            ];
                            const offset = autoComputePnpOffset(pnpComponents, allAppFiducials);
                            if (offset) {
                              setPnpOffsetX(parseFloat(offset.x.toFixed(3)));
                              setPnpOffsetY(parseFloat(offset.y.toFixed(3)));
                              if (typeof offset.flipY === 'boolean') setPnpFlipY(offset.flipY);
                              toast.success(`Matched ${offset.matches} fiducials! Offset: X${offset.x.toFixed(3)}, Y${offset.y.toFixed(3)} mm`);
                            } else {
                              toast.warning('No matching fiducials found in CSV.');
                            }
                          }}
                        >
                          🔄 Auto-Detect
                        </button>
                      </div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      <label style={{ fontSize: '0.9em' }}>
                        X offset
                        <input
                          type="number"
                          step="0.01"
                          value={pnpOffsetX}
                          onChange={e => setPnpOffsetX(Number(e.target.value))}
                          style={{ width: '100%', marginTop: 3 }}
                        />
                      </label>
                      <label style={{ fontSize: '0.9em' }}>
                        Y offset
                        <input
                          type="number"
                          step="0.01"
                          value={pnpOffsetY}
                          onChange={e => setPnpOffsetY(Number(e.target.value))}
                          style={{ width: '100%', marginTop: 3 }}
                        />
                      </label>
                    </div>
                    <small style={{ color: '#8b949e', fontSize: '0.78em' }}>
                      Auto-computed from FID rows in CSV matched to Gerber fiducials. Edit manually if needed.
                    </small>
                  </div>
                  {/* PnP Panel Layout */}
                  <div style={{ fontSize: '0.85em', marginTop: 4 }}>
                    <div style={{ marginBottom: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ color: '#e6edf3', fontWeight: 600 }}>Panel layout (multiple identical sub-boards)</span>
                      {(panelInfo && (panelInfo.dimX > 1 || panelInfo.dimY > 1)) || (panelBoards?.length > 1) ? (
                        <span style={{ fontSize: '0.76em', color: '#3fb950', background: 'rgba(63,185,80,0.1)', border: '1px solid #3fb95044', borderRadius: 3, padding: '1px 6px' }}>
                          ✓ Auto-detected from Gerber
                        </span>
                      ) : null}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      <label style={{ fontSize: '0.9em' }}>
                        Rows
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={pnpPanelRows}
                          onChange={e => setPnpPanelRows(Math.max(1, parseInt(e.target.value) || 1))}
                          style={{ width: '100%', marginTop: 3 }}
                        />
                      </label>
                      <label style={{ fontSize: '0.9em' }}>
                        Columns
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={pnpPanelCols}
                          onChange={e => setPnpPanelCols(Math.max(1, parseInt(e.target.value) || 1))}
                          style={{ width: '100%', marginTop: 3 }}
                        />
                      </label>
                      <label style={{ fontSize: '0.9em' }}>
                        Step X (mm)
                        <input
                          type="number"
                          step="0.1"
                          value={pnpPanelStepX}
                          onChange={e => setPnpPanelStepX(Number(e.target.value))}
                          style={{ width: '100%', marginTop: 3 }}
                        />
                      </label>
                      <label style={{ fontSize: '0.9em' }}>
                        Step Y (mm)
                        <input
                          type="number"
                          step="0.1"
                          value={pnpPanelStepY}
                          onChange={e => setPnpPanelStepY(Number(e.target.value))}
                          style={{ width: '100%', marginTop: 3 }}
                        />
                      </label>
                    </div>
                    {(pnpPanelRows > 1 || pnpPanelCols > 1) && (
                      <>
                        <div style={{ marginTop: 6 }}>
                          <label style={{ fontSize: '0.85em', color: '#c9d1d9' }}>
                            Board Sequence Order:
                            <select
                              value={pnpPanelSequence}
                              onChange={e => setPnpPanelSequence(e.target.value)}
                              style={{ width: '100%', marginTop: 3, padding: '4px 8px', fontSize: '0.85em' }}
                            >
                              <option value="row">Row-by-Row (R1C1 → R1C2 → R2C1 → R2C2)</option>
                              <option value="snake">Snake / Zigzag (R1C1 → R1C2 → R2C2 → R2C1)</option>
                              <option value="col">Column-by-Column (Left col bottom-to-top, then Right col)</option>
                            </select>
                          </label>
                        </div>
                        <div style={{ marginTop: 5, padding: '4px 8px', background: 'rgba(63,185,80,0.08)', border: '1px solid #3fb95044', borderRadius: 4, color: '#3fb950', fontSize: '0.82em' }}>
                          ✓ Panel mode — {pnpPanelRows * pnpPanelCols} sub-boards ({pnpPanelRows}×{pnpPanelCols}), step X={pnpPanelStepX} mm, Y={pnpPanelStepY} mm
                        </div>
                      </>
                    )}
                    <small style={{ color: '#8b949e', fontSize: '0.78em', display: 'block', marginTop: 4 }}>
                      Set rows/columns to match your panel. Step = center-to-center distance between identical sub-boards.
                    </small>
                  </div>
                  <button
                    className="btn secondary"
                    style={{ fontSize: '0.82em' }}
                    onClick={() => { setPnpComponents([]); setPnpFile(''); setLdpMap(new Map()); setLdpFile(''); setPnpFlipY(false); setPnpOffsetX(0); setPnpOffsetY(0); setPnpExcluded(new Set()); setPnpPanelRows(1); setPnpPanelCols(1); setPnpPanelStepX(0); setPnpPanelStepY(0); }}
                  >
                    ✕ Clear PnP / LDP Import (revert to Gerber pads)
                  </button>
                  {ldpFile && ldpFile !== pnpFile && (
                    <div style={{ fontSize: '0.8em', color: '#58a6ff', padding: '3px 8px', background: 'rgba(88,166,255,0.08)', border: '1px solid #58a6ff44', borderRadius: 4 }}>
                      ✓ LDP Pad Lock: {ldpFile} ({ldpMap.size} components)
                    </div>
                  )}
                </>
              )}
              <small style={{ color: '#8b949e', fontSize: '0.78em' }}>
                Supports KiCad (Ref, PosX, PosY, Side) and Altium (Designator, Mid X, Mid Y) exports. When loaded, component centroids replace Gerber pad targets.
              </small>
            </div>
          </details>

          {/* ── SPC / Dot Quality Trend  ── */}
          {(() => {
            const jobs = spcData.jobs;
            if (jobs.length === 0 && !enableDotVerification) return null;

            const recent = jobs.slice(-10);
            const passRates = recent.map(j => j.passRate * 100);
            const diameters = recent.filter(j => j.avgDiameter != null).map(j => j.avgDiameter);

            const overallPass = jobs.length > 0
              ? jobs.reduce((s, j) => s + j.passed, 0) / jobs.reduce((s, j) => s + j.checked, 0) * 100
              : null;
            const recentAvgPass = recent.length > 0
              ? recent.reduce((s, j) => s + j.passRate, 0) / recent.length * 100
              : null;

            // Nozzle wear: compare first-half vs second-half avg diameter
            const half = Math.floor(diameters.length / 2);
            const diamTrend = half >= 2
              ? (diameters.slice(half).reduce((a, b) => a + b, 0) / (diameters.length - half)) -
              (diameters.slice(0, half).reduce((a, b) => a + b, 0) / half)
              : 0;

            const qualityAlert = recentAvgPass !== null && recentAvgPass < 80;
            const wearAlert = diamTrend < -0.05;

            return (
              <details style={{ marginTop: 14 }} open={qualityAlert || wearAlert}>
                <summary style={{ cursor: 'pointer', fontWeight: 600, color: qualityAlert || wearAlert ? '#f85149' : '#58a6ff', fontSize: '0.9em', userSelect: 'none' }}>
                  📊 SPC — Dot Quality Trend {(qualityAlert || wearAlert) && '⚠'}
                </summary>
                <div style={{ marginTop: 10, fontSize: '0.82em', display: 'flex', flexDirection: 'column', gap: 8 }}>

                  {/* Alert banners */}
                  {qualityAlert && (
                    <div style={{ padding: '6px 10px', background: 'rgba(220,50,50,0.12)', border: '1px solid #f85149', borderRadius: 5, color: '#f85149' }}>
                      ⚠ Recent pass rate {recentAvgPass.toFixed(0)}% — below 80% threshold. Consider purging or replacing the nozzle.
                    </div>
                  )}
                  {wearAlert && !qualityAlert && (
                    <div style={{ padding: '6px 10px', background: 'rgba(227,179,65,0.12)', border: '1px solid #e3b341', borderRadius: 5, color: '#e3b341' }}>
                      ⚠ Dot diameter shrinking ({(diamTrend * 1000).toFixed(0)} µm/job trend) — possible nozzle clogging.
                    </div>
                  )}

                  {jobs.length === 0 ? (
                    <div style={{ color: '#8b949e', fontStyle: 'italic' }}>
                      No data yet. Enable "Verify glue dot after each pad" and run a job to start tracking.
                    </div>
                  ) : (
                    <>
                      {/* Summary stats */}
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                        <div style={{ background: '#161b22', borderRadius: 5, padding: '6px 8px', textAlign: 'center' }}>
                          <div style={{ color: '#8b949e', fontSize: '0.78em' }}>Jobs tracked</div>
                          <div style={{ color: '#e6edf3', fontWeight: 700, fontSize: '1.1em' }}>{jobs.length}</div>
                        </div>
                        <div style={{ background: '#161b22', borderRadius: 5, padding: '6px 8px', textAlign: 'center' }}>
                          <div style={{ color: '#8b949e', fontSize: '0.78em' }}>Overall pass</div>
                          <div style={{ color: overallPass >= 90 ? '#3fb950' : overallPass >= 75 ? '#e3b341' : '#f85149', fontWeight: 700, fontSize: '1.1em' }}>
                            {overallPass != null ? `${overallPass.toFixed(1)}%` : '—'}
                          </div>
                        </div>
                        <div style={{ background: '#161b22', borderRadius: 5, padding: '6px 8px', textAlign: 'center' }}>
                          <div style={{ color: '#8b949e', fontSize: '0.78em' }}>Avg diameter</div>
                          <div style={{ color: '#58a6ff', fontWeight: 700, fontSize: '1.1em' }}>
                            {diameters.length > 0 ? `${(diameters.reduce((a, b) => a + b, 0) / diameters.length).toFixed(2)} mm` : '—'}
                          </div>
                        </div>
                      </div>

                      {/* Pass rate sparkline */}
                      {passRates.length >= 2 && (
                        <div>
                          <div style={{ color: '#8b949e', marginBottom: 3 }}>Pass rate — last {recent.length} jobs</div>
                          <div style={{ background: '#161b22', borderRadius: 5, padding: '6px 8px' }}>
                            <Sparkline values={passRates} color={recentAvgPass >= 80 ? '#3fb950' : '#f85149'} height={40} />
                            <div style={{ display: 'flex', justifyContent: 'space-between', color: '#8b949e', fontSize: '0.76em', marginTop: 2 }}>
                              <span>← oldest</span>
                              <span>{passRates[passRates.length - 1].toFixed(0)}% latest</span>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Diameter sparkline */}
                      {diameters.length >= 2 && (
                        <div>
                          <div style={{ color: '#8b949e', marginBottom: 3 }}>Avg dot diameter (mm) — last {diameters.length} jobs</div>
                          <div style={{ background: '#161b22', borderRadius: 5, padding: '6px 8px' }}>
                            <Sparkline values={diameters} color={wearAlert ? '#e3b341' : '#58a6ff'} height={40} />
                            <div style={{ display: 'flex', justifyContent: 'space-between', color: '#8b949e', fontSize: '0.76em', marginTop: 2 }}>
                              <span>← oldest</span>
                              <span>{diameters[diameters.length - 1].toFixed(3)} mm latest</span>
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Per-job history table */}
                      <details>
                        <summary style={{ cursor: 'pointer', color: '#8b949e', fontSize: '0.8em' }}>Show job history ({jobs.length} entries)</summary>
                        <div style={{ maxHeight: 160, overflowY: 'auto', marginTop: 6 }}>
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78em' }}>
                            <thead>
                              <tr style={{ color: '#8b949e', textAlign: 'left' }}>
                                <th style={{ padding: '2px 6px' }}>Date</th>
                                <th style={{ padding: '2px 6px' }}>Pass</th>
                                <th style={{ padding: '2px 6px' }}>Fail</th>
                                <th style={{ padding: '2px 6px' }}>Rate</th>
                                <th style={{ padding: '2px 6px' }}>Avg ⌀</th>
                              </tr>
                            </thead>
                            <tbody>
                              {[...jobs].reverse().map((j, i) => (
                                <tr key={i} style={{ borderTop: '1px solid #21262d' }}>
                                  <td style={{ padding: '2px 6px', color: '#8b949e' }}>{j.date}</td>
                                  <td style={{ padding: '2px 6px', color: '#3fb950' }}>{j.passed}</td>
                                  <td style={{ padding: '2px 6px', color: j.failed > 0 ? '#f85149' : '#8b949e' }}>{j.failed}</td>
                                  <td style={{ padding: '2px 6px', color: j.passRate >= 0.9 ? '#3fb950' : j.passRate >= 0.75 ? '#e3b341' : '#f85149', fontWeight: 600 }}>
                                    {(j.passRate * 100).toFixed(0)}%
                                  </td>
                                  <td style={{ padding: '2px 6px', color: '#58a6ff' }}>
                                    {j.avgDiameter != null ? `${j.avgDiameter.toFixed(3)}` : '—'}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </details>

                      <button
                        className="btn secondary"
                        style={{ fontSize: '0.78em', padding: '4px 0', marginTop: 2 }}
                        onClick={() => { if (confirm('Clear all SPC data?')) { localStorage.removeItem(SPC_KEY); setSpcData({ jobs: [] }); } }}
                      >🗑 Clear SPC Data</button>
                    </>
                  )}
                </div>
              </details>
            );
          })()}

          {/* Fine-Tune XY Correction UI disabled — fineTuneX and fineTuneY state removed */}
          <div style={{ marginTop: 14 }}>
            <MaintenanceManager
              manager={nozzleMaintenance}
              onPurge={() => purgeNozzle(purgeDurationMs, localPressure)}
              isPurging={isPurging}
              spcJobs={spcData.jobs}
              machinePosition={machinePosition}
            />
          </div>
        </div>

        {/* Dispense Sequence Preview & Board Info */}
        {(currentBoardSize || boardOutline || isPnpMode || effectiveSequence.length > 0) && (
          <div className="box" style={{ marginTop: '12px' }}>
            <div className="flex-row" style={{ justifyContent: 'space-between', marginBottom: '8px' }}>
              <span>
                {isPnpMode
                  ? <strong style={{ color: '#3fb950' }}>PnP + Gerber Component Mode</strong>
                  : <><strong>PCB Size:</strong> {(currentBoardSize?.width || 0).toFixed(1)} x {(currentBoardSize?.height || 0).toFixed(1)}mm</>}
              </span>
              <span style={{marginRight: 8}}><strong>Components:</strong> {effectiveSequence.length}</span>
            </div>

            {/* ── Interactive 2D CAD Component & Glue-Path Preview ── */}
            {effectiveSequence.length > 0 && (() => {
              const allComps = effectiveSequence;
              const collisionMap = detectBoundaryCollisions(allComps, {
                margin: boundaryMarginMm,
                patternOverrides: compPatternOverrides,
                defaultPattern: defaultBoundaryPattern,
              });
              let minX = boardOutline?.minX ?? Infinity, minY = boardOutline?.minY ?? Infinity;
              let maxX = boardOutline?.maxX ?? -Infinity, maxY = boardOutline?.maxY ?? -Infinity;
              for (const c of allComps) {
                const d = getComponentDimensions(c);
                const r = Math.hypot(d.width, d.height) * 0.6 + Math.max(0, boundaryMarginMm) + 1;
                if (c.x - r < minX) minX = c.x - r;
                if (c.x + r > maxX) maxX = c.x + r;
                if (c.y - r < minY) minY = c.y - r;
                if (c.y + r > maxY) maxY = c.y + r;
              }
              if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
              const padBox = 2.0;
              const vbX = minX - padBox, vbY = -(maxY + padBox);
              const vbW = (maxX - minX) + padBox * 2, vbH = (maxY - minY) + padBox * 2;
              const selComp = allComps.find(c => c.id === selectedCadCompId) || allComps[previewPadIdx] || allComps[0];
              const selDims = selComp ? getComponentDimensions(selComp) : null;
              return (
                <details open style={{ marginBottom: 10 }}>
                  <summary style={{ cursor: 'pointer', fontWeight: 600, color: collisionMap.size > 0 ? '#f85149' : '#58a6ff', fontSize: '0.88em', marginBottom: 6 }}>
                    🗺️ 2D CAD Boundary &amp; Glue Path Preview ({allComps.length} components · clearance +{boundaryMarginMm.toFixed(2)} mm
                    {collisionMap.size > 0 ? ` · ⚠ ${collisionMap.size} collision${collisionMap.size > 1 ? 's' : ''}` : ''})
                  </summary>
                  <div style={{ background: '#0d1117', border: `1px solid ${collisionMap.size > 0 ? '#f8514966' : '#30363d'}`, borderRadius: 6, padding: 8 }}>
                    {collisionMap.size > 0 && (
                      <div style={{ marginBottom: 6, padding: '5px 8px', background: 'rgba(248,81,73,0.12)', border: '1px solid #f85149', borderRadius: 4, color: '#ffa198', fontSize: '0.78em' }}>
                        ⚠ <strong>{collisionMap.size} component(s)</strong> glue path comes close to a neighbor (highlighted in red). Click a red component below to switch it to <strong>2-Side</strong> or reduce Clearance.
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap', fontSize: '0.76em' }}>
                      <button type="button" className="btn secondary"
                        style={{ padding: '2px 8px', borderColor: groupSelectMode ? '#58a6ff' : '#30363d', color: groupSelectMode ? '#58a6ff' : '#c9d1d9' }}
                        onClick={() => { setGroupSelectMode(m => !m); setSelectedGroupIds(new Set()); }}>
                        {groupSelectMode ? '✓ Multi-Select ON (click parts)' : '🔗 Select Pads to Group'}
                      </button>
                      {groupSelectMode && selectedGroupIds.size >= 2 && (
                        <button type="button" className="btn primary" style={{ padding: '2px 8px' }}
                          onClick={() => {
                            const ids = Array.from(selectedGroupIds);
                            setManualMergedGroups(prev => [...prev, { id: `GRP_${prev.length + 1}`, memberIds: ids }]);
                            setSelectedGroupIds(new Set());
                            setGroupSelectMode(false);
                            toast.success(`Grouped ${ids.length} items into 1 component boundary.`);
                          }}>
                          ⊕ Group Selected ({selectedGroupIds.size})
                        </button>
                      )}
                      {selComp?.isManualGroup && (
                        <button type="button" className="btn secondary" style={{ padding: '2px 8px', color: '#f85149' }}
                          onClick={() => {
                            setManualMergedGroups(prev => prev.filter(g => g.id !== selComp.id));
                            toast.info(`Ungrouped ${selComp.id}`);
                          }}>
                          ✂ Ungroup {selComp.id}
                        </button>
                      )}
                    </div>
                    <svg viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`} style={{ width: '100%', height: 210, display: 'block', background: '#08120c', borderRadius: 4 }}>
                      {boardOutline && (
                        <rect x={boardOutline.minX} y={-boardOutline.maxY} width={boardOutline.maxX - boardOutline.minX} height={boardOutline.maxY - boardOutline.minY}
                          fill="none" stroke="#2ea043" strokeWidth={Math.max(0.08, vbW * 0.002)} strokeDasharray="0.8,0.5" opacity={0.5} />
                      )}
                      {(pads || []).slice(0, 1200).map((gp, gi) => {
                        const pw = gp.width || (gp.radius ? gp.radius * 2 : 0.4);
                        const ph = gp.height || (gp.radius ? gp.radius * 2 : 0.4);
                        return (
                          <rect key={gi} x={gp.x - pw / 2} y={-(gp.y + ph / 2)} width={pw} height={ph}
                            fill="#c98a4b" opacity={0.45} />
                        );
                      })}
                      {silkscreenBoxes.slice(0, 600).map((sb, si) => (
                        <rect key={`s${si}`} x={sb.x - sb.width / 2} y={-(sb.y + sb.height / 2)} width={sb.width} height={sb.height}
                          fill="none" stroke="#d29922" strokeWidth={Math.max(0.04, vbW * 0.0012)} strokeDasharray="0.4,0.3" opacity={0.35} />
                      ))}
                      {allComps.map((c, ci) => {
                        const pat = compPatternOverrides[c.id] || defaultBoundaryPattern || 'perimeter';
                        const bodyPts = getComponentBoundaryOffsets(c, { margin: 0, pattern: 'perimeter' });
                        const gluePts = getComponentBoundaryOffsets(c, { margin: boundaryMarginMm, pattern: pat });
                        const isSel = groupSelectMode ? selectedGroupIds.has(c.id) : (selComp && selComp.id === c.id);
                        const isCol = collisionMap.has(c.id);
                        const isEst = (c.sizeSource || 'estimate') === 'estimate';
                        const sw = Math.max(0.06, vbW * 0.0022);
                        const toPath = (pts) => pts.map((pt, pi) => `${(pi === 0 || pt.penUp) ? 'M' : 'L'} ${(c.x + pt.dx).toFixed(3)} ${-(c.y + pt.dy).toFixed(3)}`).join(' ');
                        const strokeCol = isSel ? '#ffffff' : (isCol ? '#f85149' : (isEst ? '#e3b341' : '#3fb950'));
                        return (
                          <g key={c.id || ci} style={{ cursor: 'pointer' }} onClick={() => {
                            if (groupSelectMode) {
                              setSelectedGroupIds(prev => {
                                const next = new Set(prev);
                                if (next.has(c.id)) next.delete(c.id);
                                else next.add(c.id);
                                return next;
                              });
                            } else {
                              setSelectedCadCompId(c.id);
                              setPreviewPadIdx(ci);
                            }
                          }}>
                            <path d={toPath(bodyPts)} fill={isSel ? 'rgba(56,139,253,0.28)' : 'rgba(56,139,253,0.12)'} stroke="#388bfd" strokeWidth={sw * 0.8} />
                            <path d={toPath(gluePts)} fill="none" stroke={strokeCol} strokeWidth={isSel || isCol ? sw * 1.5 : sw} />
                          </g>
                        );
                      })}
                    </svg>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6, fontSize: '0.76em', color: '#8b949e', flexWrap: 'wrap', gap: 6 }}>
                      <span>
                        <span style={{ color: '#c98a4b' }}>■</span> Gerber Pads &nbsp;
                        <span style={{ color: '#388bfd' }}>□</span> Body &nbsp;
                        <span style={{ color: '#3fb950' }}>□</span> Glue Path &nbsp;
                        <span style={{ color: '#e3b341' }}>□</span> Estimated &nbsp;
                        <span style={{ color: '#f85149' }}>□</span> Collision
                      </span>
                      {selComp && collisionMap.has(selComp.id) && (
                        <span style={{ color: '#f85149', fontFamily: 'monospace' }}>
                          ⚠ Overlaps: {collisionMap.get(selComp.id).collidesWith.join(', ')}
                        </span>
                      )}
                    </div>
                    {selComp && selDims && (
                      <div style={{ marginTop: 8, padding: '8px', background: '#161b22', borderRadius: 5, border: '1px solid #30363d', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.78em' }}>
                        <strong style={{ color: '#e6edf3' }}>{selComp.id}</strong>
                        <span style={{ color: '#8b949e' }}>({selComp.pkg || selDims.sizeSource})</span>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#c9d1d9' }}>
                          W:
                          <input type="number" step="0.1" min="0.3"
                            value={Number(selDims.width.toFixed(2))}
                            onChange={e => {
                              const w = parseFloat(e.target.value);
                              if (w > 0.2) setCompSizeOverrides(prev => ({ ...prev, [selComp.id]: { ...prev[selComp.id], width: w, height: prev[selComp.id]?.height ?? selDims.height } }));
                            }}
                            style={{ width: 58, padding: '2px 4px', background: '#0d1117', color: '#fff', border: '1px solid #30363d', borderRadius: 3 }}
                          />
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#c9d1d9' }}>
                          H:
                          <input type="number" step="0.1" min="0.3"
                            value={Number(selDims.height.toFixed(2))}
                            onChange={e => {
                              const h = parseFloat(e.target.value);
                              if (h > 0.2) setCompSizeOverrides(prev => ({ ...prev, [selComp.id]: { ...prev[selComp.id], width: prev[selComp.id]?.width ?? selDims.width, height: h } }));
                            }}
                            style={{ width: 58, padding: '2px 4px', background: '#0d1117', color: '#fff', border: '1px solid #30363d', borderRadius: 3 }}
                          />
                        </label>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 4, color: '#c9d1d9' }}>
                          Rot°:
                          <input type="number" step="15"
                            value={selComp.rotation || 0}
                            onChange={e => {
                              const rot = parseFloat(e.target.value) || 0;
                              setCompSizeOverrides(prev => ({ ...prev, [selComp.id]: { ...prev[selComp.id], rotation: rot } }));
                            }}
                            style={{ width: 54, padding: '2px 4px', background: '#0d1117', color: '#fff', border: '1px solid #30363d', borderRadius: 3 }}
                          />
                        </label>
                        {selComp.pkg && (
                          <button type="button" className="btn secondary"
                            style={{ fontSize: '0.92em', padding: '3px 8px', color: '#3fb950', borderColor: '#238636' }}
                            onClick={() => {
                              savePackageToLibrary(selComp.pkg, selDims.width, selDims.height);
                              setPackageLibVersion(v => v + 1);
                              toast.success(`Saved ${selComp.pkg} (${selDims.width.toFixed(2)}×${selDims.height.toFixed(2)} mm) to Package Library`);
                            }}>
                            💾 Save {selComp.pkg}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </details>
              );
            })()}

            {isPnpMode && sideFilteredComponents.length > 0 && (
              <details open>
                <summary style={{ cursor: 'pointer', fontWeight: 'bold', color: '#3fb950' }}>
                  📦 Component List — {filteredPnpComponents.length} active
                  {pnpExcluded.size > 0 && (
                    <span style={{ marginLeft: 8, color: '#f85149', fontSize: '0.85em' }}>
                      ({pnpExcluded.size} excluded)
                    </span>
                  )}
                  {pathStats && optimizePath && (
                    <span style={{ marginLeft: 10, color: '#3fb950', fontSize: '0.78em', fontWeight: 400 }}>
                      · {pathStats.boards > 1 ? `${pathStats.boards}-board ` : ''}path {pathStats.orig}mm → {pathStats.opt}mm
                      <span style={{ color: '#56d364', fontWeight: 600 }}> −{pathStats.pct}%</span>
                    </span>
                  )}
                </summary>

                {/* Bulk controls */}
                <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                  <button className="btn secondary" style={{ fontSize: '0.75em', padding: '3px 10px' }}
                    onClick={() => setPnpExcluded(new Set())}>
                    ✓ Include all
                  </button>
                  <button className="btn secondary" style={{ fontSize: '0.75em', padding: '3px 10px' }}
                    onClick={() => setPnpExcluded(new Set(sideFilteredComponents.map(c => c.id)))}>
                    ✗ Exclude all
                  </button>
                  <button className="btn secondary" style={{ fontSize: '0.75em', padding: '3px 10px' }}
                    onClick={() => setPnpExcluded(prev => {
                      const next = new Set(sideFilteredComponents.map(c => c.id).filter(id => !prev.has(id)));
                      return next;
                    })}>
                    ⇄ Invert
                  </button>
                  <button className="btn secondary" style={{ fontSize: '0.75em', padding: '3px 10px', color: '#f85149' }}
                    onClick={() => setPnpExcluded(detectDnpComponents(sideFilteredComponents))}>
                    ⚡ Auto-exclude DNP
                  </button>
                </div>

                <div style={{ maxHeight: '280px', overflowY: 'auto', marginTop: 6, border: '1px solid #30363d' }}>
                  <table className="kv small" style={{ width: '100%', textAlign: 'left', borderCollapse: 'collapse', fontSize: '0.82em' }}>
                    <thead style={{ position: 'sticky', top: 0, background: '#161b22', zIndex: 1 }}>
                      <tr>
                        <th style={{ padding: '4px 6px', borderBottom: '1px solid #30363d' }}>
                          <input type="checkbox"
                            style={{ cursor: 'pointer' }}
                            checked={filteredPnpComponents.length === sideFilteredComponents.length}
                            onChange={e => setPnpExcluded(e.target.checked ? new Set() : new Set(sideFilteredComponents.map(c => c.id)))}
                          />
                        </th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#8b949e' }}>#</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#8b949e' }}>Ref</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#8b949e' }}>Package</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#8b949e' }}>X (mm)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#8b949e' }}>Y (mm)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#8b949e' }}>Side</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#ce93d8' }}>Outline (W×H)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#00c49a' }}>Perimeter</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #30363d', color: '#58a6ff' }}>Pattern</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sideFilteredComponents.map(comp => {
                        const excluded = pnpExcluded.has(comp.id);
                        const activeComp = filteredPnpComponents.find(fc => fc.id === comp.id) || comp;
                        const pat = compPatternOverrides[comp.id] || defaultBoundaryPattern || 'perimeter';
                        const compDim = getComponentDimensions(activeComp);
                        const bOffsets = getComponentBoundaryOffsets(activeComp, { margin: boundaryMarginMm, pattern: pat });
                        const perim = calculatePerimeterLength(bOffsets);
                        return (
                          <tr key={comp.id}
                            onClick={() => setSelectedCadCompId(comp.id)}
                            style={{
                              borderBottom: '1px solid #21262d',
                              opacity: excluded ? 0.4 : 1,
                              background: selectedCadCompId === comp.id ? 'rgba(56,139,253,0.12)' : (excluded ? 'rgba(248,81,73,0.05)' : 'transparent'),
                              cursor: 'pointer',
                            }}>
                            <td style={{ padding: '4px 6px' }}>
                              <input type="checkbox"
                                style={{ cursor: 'pointer' }}
                                checked={!excluded}
                                onChange={() => togglePnpExclude(comp.id)}
                              />
                            </td>
                            <td style={{ padding: '4px 8px', color: '#8b949e' }}>{excluded ? '—' : (filteredPnpComponents.findIndex(c => c.id === comp.id) + 1)}</td>
                            <td style={{ padding: '4px 8px', color: '#e6edf3', fontWeight: 600, textDecoration: excluded ? 'line-through' : 'none' }}>{comp.id}</td>
                            <td style={{ padding: '4px 8px', color: '#8b949e', fontSize: '0.9em' }}>{comp.pkg || <span style={{ color: '#f85149', fontSize: '0.85em' }}>no footprint</span>}</td>
                            <td style={{ padding: '4px 8px', fontFamily: 'monospace', color: '#58a6ff' }}>{comp.x.toFixed(3)}</td>
                            <td style={{ padding: '4px 8px', fontFamily: 'monospace', color: '#58a6ff' }}>{comp.y.toFixed(3)}</td>
                            <td style={{ padding: '4px 8px', color: comp.side === 'bottom' ? '#ffa726' : '#e6edf3' }}>{comp.side}</td>
                            <td style={{ padding: '4px 8px', fontFamily: 'monospace', color: '#ce93d8' }}>
                              {compDim.width.toFixed(2)} × {compDim.height.toFixed(2)} mm
                            </td>
                            <td style={{ padding: '4px 8px', fontFamily: 'monospace', color: excluded ? '#555' : '#00c49a' }}>
                              {excluded ? '—' : `${perim.toFixed(2)} mm`}
                            </td>
                            <td style={{ padding: '4px 6px' }} onClick={e => e.stopPropagation()}>
                              <select
                                value={compPatternOverrides[comp.id] || ''}
                                onChange={e => {
                                  const val = e.target.value;
                                  setCompPatternOverrides(prev => {
                                    const next = { ...prev };
                                    if (!val) delete next[comp.id];
                                    else next[comp.id] = val;
                                    return next;
                                  });
                                }}
                                style={{ background: '#161b22', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: 3, fontSize: '0.88em', padding: '1px 4px' }}
                              >
                                <option value="">Default ({defaultBoundaryPattern})</option>
                                <option value="perimeter">4-Side</option>
                                <option value="two-sides">2-Side</option>
                                <option value="l-shape">L-Shape</option>
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            )}

            {!isPnpMode && activeSequence.length > 0 && (
              <details>
                <summary style={{ cursor: 'pointer', fontWeight: 'bold', color: '#0056b3' }}>
                  👀 View Mathematical Volume Mapping & Timings
                </summary>
                <div style={{ maxHeight: '250px', overflowY: 'auto', marginTop: '8px', border: '1px solid #ddd' }}>
                  <table className="kv small" style={{ width: '100%', textAlign: 'left', borderCollapse: 'collapse' }}>
                    <thead style={{ position: 'sticky', top: 0, background: '#f8f9fa', zIndex: 1 }}>
                      <tr>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc' }}>#</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc' }}>Shape</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc' }}>Dimensions (mm)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc' }}>Exact Area (mm²)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc', color: '#d32f2f' }}>Dwell (ms)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc', color: '#00c49a' }}>Dots</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc', color: '#00c49a' }}>Vol (µL)</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc', color: '#ffa726' }}>PSI</th>
                        <th style={{ padding: '4px 8px', borderBottom: '1px solid #ccc', color: '#ce93d8' }}>Mode</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeSequence.map((pad, idx) => {
                        const area = dispensingSequencer.calculatePadArea(pad);
                        const dwell = dispensingSequencer.calculateDwellTime(pad, { customDwellTime: baseDwellTime });
                        const dm = dispensingSequencer.selectDispenseMode(pad, { beadAreaThreshold });
                        return (
                          <tr key={idx} style={{ borderBottom: '1px solid #eee' }}>
                            <td style={{ padding: '4px 8px' }}>{idx + 1}</td>
                            <td style={{ padding: '4px 8px' }}>{pad.isSubDot ? 'SubDot' : (pad.shape || 'Rect')}</td>
                            <td style={{ padding: '4px 8px' }}>{(pad.width || 0).toFixed(2)} × {(pad.height || 0).toFixed(2)}</td>
                            <td style={{ padding: '4px 8px' }}>{area.toFixed(3)}</td>
                            <td style={{ padding: '4px 8px', fontWeight: 'bold', color: '#d32f2f' }}>{dwell}</td>
                            <td style={{ padding: '4px 8px' }}>
                              {glueSummary?.perPad?.[idx]?.dots ?? '—'}
                            </td>
                            <td style={{ padding: '4px 8px', fontWeight: 'bold', color: '#00c49a' }}>
                              {glueSummary?.perPad?.[idx]?.volUl?.toFixed(3) ?? '—'}
                            </td>
                            <td style={{ padding: '4px 8px', color: '#ffa726' }}>
                              {dispensingSequencer.calculatePadPressure(pad, { customPressure: localPressure })}
                            </td>
                            <td style={{ padding: '4px 8px', color: '#ce93d8', fontWeight: 'bold' }}>
                              {dm.mode === 'bead' ? `bead-${dm.axis}` : 'dot'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </div>
        )}

        {!refPoint && <div className="warning">⚠️ No Reference Point Selected</div>}

        {applyXf && (
          <div style={{ marginTop: 12, padding: '10px', background: '#ffebee', color: '#b71c1c', borderRadius: 4, fontSize: '0.86rem', display: 'flex', flexDirection: 'column', gap: 6, border: '1px solid #ffcdd2' }}>
            <label style={{ fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={dynamicPanelCorrection}
                onChange={e => setDynamicPanelCorrection(e.target.checked)}
                style={{ width: 16, height: 16, cursor: 'pointer' }}
              />
              Dynamic Panel Auto-Correction (Recommended)
            </label>
            <span style={{ fontSize: '0.82rem', marginLeft: 22, opacity: 0.9 }}>
              If enabled, the camera instantly re-solves the exact fiducials of each board inside the panel moments before dispensing it. This permanently fixes Y/X drift caused by warped or stretched FR4 panel margins!
            </span>
          </div>
        )}

        {/* ── Camera Alignment Verification / Dry Run Toggle ── */}
        <div style={{
          marginTop: 12,
          padding: '12px 14px',
          background: dryRunMode ? 'rgba(31, 111, 235, 0.12)' : '#161b22',
          border: `1px solid ${dryRunMode ? '#388bfd' : '#30363d'}`,
          borderRadius: 8,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}>
          <label style={{ fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', color: dryRunMode ? '#58a6ff' : '#c9d1d9', fontSize: '0.92rem' }}>
            <input
              type="checkbox"
              checked={dryRunMode}
              onChange={e => setDryRunMode(e.target.checked)}
              style={{ width: 18, height: 18, cursor: 'pointer' }}
            />
            🎥 Dry Run + Glue Valve (983A / Mega D8)
          </label>
          <span style={{ fontSize: '0.82rem', marginLeft: 26, color: '#8b949e', lineHeight: 1.5 }}>
            Same dry-run camera motion, plus real valve signal: <b>{valveOnCmd || 'M8'}</b> = ON/HIGH on pin 8 (983A dispenses), <b>{valveOffCmd || 'M9'}</b> = OFF/LOW. Watch console for <code>[GLUE VALVE ON/OFF]</code> logs during the job.
          </span>
          {dryRunMode && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 26, marginTop: 4 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', color: '#c9d1d9', fontSize: '0.85rem' }}>
                <input
                  type="checkbox"
                  checked={dryRunLowerZ}
                  onChange={e => setDryRunLowerZ(e.target.checked)}
                  style={{ width: 16, height: 16, cursor: 'pointer' }}
                />
                Lower Z to component inspection height (Z: {dispenseHeight}mm) at each point
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', color: '#c9d1d9', fontSize: '0.85rem' }}>
                <input
                  type="checkbox"
                  checked={dryRunAutoCenter}
                  onChange={e => setDryRunAutoCenter(e.target.checked)}
                  style={{ width: 16, height: 16, cursor: 'pointer' }}
                />
                🎯 Optical Auto-Centering (vision servo automatically snaps to component centroid)
              </label>
            </div>
          )}
        </div>

        {/* ── Pad Alignment Preview ─────────────────────────── */}
        {effectiveSequence.length > 0 && (
          <div style={{ marginTop: 14, padding: '12px', background: '#0d1117', border: '1px solid #30363d', borderRadius: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <span style={{ fontWeight: 'bold', color: '#58a6ff', fontSize: '0.9em' }}>🔍 Pad & Component Alignment Preview</span>
              {calibCaptures.length > 0 && (
                <span style={{ fontSize: '0.75em', color: '#3fb950', background: '#0d2a0d', border: '1px solid #3fb950', borderRadius: 4, padding: '2px 6px' }}>
                  ✓ {calibCaptures.length} calibration point{calibCaptures.length > 1 ? 's' : ''} · correction: X{calibCorrection.x >= 0 ? '+' : ''}{calibCorrection.x.toFixed(3)} Y{calibCorrection.y >= 0 ? '+' : ''}{calibCorrection.y.toFixed(3)} mm
                </span>
              )}
            </div>
            <div style={{ fontSize: '0.78em', color: '#8b949e', marginBottom: 10 }}>
              Move camera crosshair over any component to verify alignment. Click <strong style={{ color: '#58a6ff' }}>🎯 Auto-Center</strong> or jog precisely onto the center, then click
              <strong style={{ color: '#f0a500' }}> 📌 Capture True Center</strong> to measure &amp; correct systematic offset.
            </div>

            {calibCaptures.length > 0 && (
              <div style={{ marginBottom: 10, padding: '6px 10px', background: '#161b22', borderRadius: 6, fontSize: '0.78em', border: '1px solid #3fb950' }}>
                <div style={{ color: '#3fb950', fontWeight: 'bold', marginBottom: 4 }}>📐 Active Correction (applied to camera preview & dispensing moves)</div>
                <div style={{ color: '#e6edf3', fontFamily: 'monospace' }}>
                  ΔX = <span style={{ color: '#56d364' }}>{calibCorrection.x >= 0 ? '+' : ''}{calibCorrection.x.toFixed(4)} mm</span>
                  &nbsp;&nbsp;ΔY = <span style={{ color: '#56d364' }}>{calibCorrection.y >= 0 ? '+' : ''}{calibCorrection.y.toFixed(4)} mm</span>
                  &nbsp;&nbsp;<span style={{ color: '#8b949e' }}>(avg of {calibCaptures.length} captures)</span>
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                  {isPnpMode && (
                    <button
                      style={{ fontSize: '0.75em', padding: '3px 8px', background: '#0d2a0d', color: '#3fb950', border: '1px solid #3fb950', borderRadius: 4, cursor: 'pointer', fontWeight: 600 }}
                      onClick={() => {
                        setPnpOffsetX(prev => parseFloat((prev + calibCorrection.x).toFixed(3)));
                        setPnpOffsetY(prev => parseFloat((prev + calibCorrection.y).toFixed(3)));
                        setCalibCaptures([]);
                        toast.success(`Applied ΔX:${calibCorrection.x.toFixed(3)}, ΔY:${calibCorrection.y.toFixed(3)} mm directly to PnP Origin Offset!`);
                      }}
                      title="Apply this measured correction directly to the PnP Origin Offset so all components are permanently aligned"
                    >✓ Apply to PnP Origin Offset</button>
                  )}
                  <button
                    style={{ fontSize: '0.75em', padding: '3px 8px', background: '#3a1111', color: '#f85149', border: '1px solid #f85149', borderRadius: 4, cursor: 'pointer' }}
                    onClick={() => setCalibCaptures([])}
                  >✕ Clear Calibration Points</button>
                </div>
              </div>
            )}

            {(() => {
              const pad = effectiveSequence[previewPadIdx];
              if (!pad) return null;
              const padBoard = getPadBoard(pad);
              const bIdx = padBoard && panelBoards ? Math.max(0, panelBoards.indexOf(padBoard)) : (currentBoardIdx || 0);
              const machineCoord = getPadPredictedMachineCoord(pad, bIdx);
              // Apply calibration correction to show the corrected target
              const correctedCoord = machineCoord
                ? { x: machineCoord.x + calibCorrection.x, y: machineCoord.y + calibCorrection.y }
                : null;

              const captureCurrentAsCenter = () => {
                if (!machineCoord) { toast.warning('No predicted machine coordinate for this pad.'); return; }
                if (!machinePosition || !isConnected) { toast.warning('Machine position unknown. Connect machine first.'); return; }
                const deltaX = machinePosition.x - machineCoord.x;
                const deltaY = machinePosition.y - machineCoord.y;
                const newCapture = {
                  padIdx: previewPadIdx,
                  predicted: { x: machineCoord.x, y: machineCoord.y },
                  actual: { x: machinePosition.x, y: machinePosition.y },
                  delta: { x: deltaX, y: deltaY },
                  timestamp: Date.now()
                };
                setCalibCaptures(prev => {
                  const filtered = prev.filter(c => c.padIdx !== previewPadIdx);
                  return [...filtered, newCapture];
                });
                toast.success(`Captured center for ${pad.id || `Pad #${previewPadIdx + 1}`}: ΔX=${deltaX >= 0 ? '+' : ''}${deltaX.toFixed(3)}, ΔY=${deltaY >= 0 ? '+' : ''}${deltaY.toFixed(3)} mm`);
              };

              const compDim = getComponentDimensions(pad);
              const bOffsets = getComponentBoundaryOffsets(pad);
              const perim = calculatePerimeterLength(bOffsets);

              const handleAutoCenter = async () => {
                if (!isConnected) { toast.warning('Machine not connected'); return; }
                toast.info('Scanning component pads via camera...');
                try {
                  const expQ = `expected_width_mm=${compDim.width}&expected_height_mm=${compDim.height}`;
                  const res = await fetch(`http://localhost:8000/api/find_component_center?${expQ}`, { method: 'POST' });
                  if (res.ok) {
                    const data = await res.json();
                    if (data.found && data.offset_dx !== undefined && data.offset_dy !== undefined) {
                      const dist = Math.hypot(data.offset_dx, data.offset_dy);
                      const expDiag = Math.hypot(compDim.width, compDim.height);
                      const detDiag = Math.hypot(data.boundary_w_mm || 0, data.boundary_h_mm || 0);
                      if (expDiag > 0.3 && detDiag > expDiag * 1.75) {
                        toast.warning(`Vision locked onto neighboring parts (${detDiag.toFixed(1)}mm). Re-center camera on this component and retry.`);
                        return;
                      }
                      if (dist > 0.02 && dist < Math.max(4.0, expDiag)) {
                        const cmds = jogRel({ dx: data.offset_dx, dy: data.offset_dy, feed: 150 });
                        for (const line of cmds) {
                          await sendGcodeWait(line, 4000);
                        }
                        await sendGcodeWait('G4 P0.05', 4000);
                        if (window.serial?.write) await window.serial.write('?');
                        await new Promise(r => setTimeout(r, 250));

                        // Automatically update calibration record for this component
                        if (machineCoord) {
                          const curMach = machinePositionRef.current || machinePosition || { x: 0, y: 0 };
                          const finalMachX = curMach.x + data.offset_dx;
                          const finalMachY = curMach.y + data.offset_dy;
                          const deltaX = finalMachX - machineCoord.x;
                          const deltaY = finalMachY - machineCoord.y;
                          const newCapture = {
                            padIdx: previewPadIdx,
                            padId: pad.id || `Pad_${previewPadIdx + 1}`,
                            design: { x: pad.x, y: pad.y },
                            predicted: { x: machineCoord.x, y: machineCoord.y },
                            actual: { x: finalMachX, y: finalMachY },
                            delta: { x: deltaX, y: deltaY },
                            timestamp: Date.now()
                          };
                          setCalibCaptures(prev => {
                            const filtered = prev.filter(c => c.padIdx !== previewPadIdx);
                            return [...filtered, newCapture];
                          });
                          toast.success(`Auto-centered (${data.comp_type || 'component'}) & saved calibration: ΔX=${deltaX >= 0 ? '+' : ''}${deltaX.toFixed(3)}, ΔY=${deltaY >= 0 ? '+' : ''}${deltaY.toFixed(3)} mm`);
                        } else {
                          toast.success(`Auto-centered! Jogged ΔX:${data.offset_dx >= 0 ? '+' : ''}${data.offset_dx.toFixed(3)}, ΔY:${data.offset_dy >= 0 ? '+' : ''}${data.offset_dy.toFixed(3)} mm`);
                        }
                        return;
                      } else if (dist <= 0.02) {
                        toast.success('Crosshair is already dead-center on component centroid!');
                        return;
                      }
                    }
                  }
                  toast.warning('Vision could not find distinct pad edges. Jog manually to center.');
                } catch (err) {
                  toast.error(`Auto-centering failed: ${err.message}`);
                }
              };

              const handleTraceBoundary = async () => {
                if (!isConnected || !machineCoord) return;
                toast.info(`Tracing outer boundary of ${pad.id || 'component'} (${compDim.width.toFixed(1)}×${compDim.height.toFixed(1)}mm)...`);
                // Transform each design-space corner through the fiducial/board transform
                // so rotated boards still trace ONE component outline correctly.
                for (const bo of bOffsets) {
                  const cornerPad = { ...pad, x: pad.x + bo.dx, y: pad.y + bo.dy };
                  const mc = getPadPredictedMachineCoord(cornerPad, bIdx);
                  if (!mc) continue;
                  await moveCameraToMachineCoord(mc.x + calibCorrection.x, mc.y + calibCorrection.y);
                  await new Promise(r => setTimeout(r, 200));
                }
                toast.success('Outer boundary trace complete!');
              };

              return (
                <>
                  <div style={{ background: '#161b22', borderRadius: 6, padding: '8px 12px', marginBottom: 10, fontFamily: 'monospace', fontSize: '0.82em' }}>
                    <div style={{ color: '#8b949e', marginBottom: 4 }}>
                      {pad.id ? `Component: ${pad.id} (${pad.pkg || 'outline'})` : `Pad ${previewPadIdx + 1}`} · {previewPadIdx + 1} / {effectiveSequence.length}
                    </div>
                    <div>Design: X<span style={{ color: '#79c0ff' }}>{pad.x.toFixed(3)}</span> Y<span style={{ color: '#79c0ff' }}>{pad.y.toFixed(3)}</span> mm</div>
                    <div style={{ marginTop: 2, color: '#ce93d8' }}>
                      Outer Boundary: <strong>{compDim.width.toFixed(2)} × {compDim.height.toFixed(2)} mm</strong> · Perimeter: <strong>{perim.toFixed(2)} mm</strong>
                    </div>
                    {machineCoord ? (
                      <div style={{ marginTop: 4 }}>
                        <div>Predicted: X<span style={{ color: '#56d364' }}>{machineCoord.x.toFixed(3)}</span> Y<span style={{ color: '#56d364' }}>{machineCoord.y.toFixed(3)}</span> mm</div>
                        {calibCaptures.length > 0 && (
                          <div style={{ color: '#f0a500' }}>Corrected: X<span style={{ color: '#f0a500' }}>{correctedCoord.x.toFixed(3)}</span> Y<span style={{ color: '#f0a500' }}>{correctedCoord.y.toFixed(3)}</span> mm</div>
                        )}
                        <div style={{ color: '#6e7681', marginTop: 2 }}>Current machine: X{machinePosition.x.toFixed(3)} Y{machinePosition.y.toFixed(3)}</div>
                      </div>
                    ) : (
                      <div style={{ color: '#f85149', marginTop: 4 }}>⚠ No transform / fiducials available</div>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 }}>
                    <button
                      className="btn secondary" style={{ flex: 1, minWidth: 60 }}
                      disabled={previewPadIdx <= 0}
                      onClick={() => setPreviewPadIdx(i => i - 1)}
                    >◀ Prev</button>

                    <button
                      className="btn"
                      style={{ flex: 2, background: machineCoord ? '#1f6feb' : '#444', minWidth: 80 }}
                      disabled={!machineCoord || !isConnected}
                      onClick={() => machineCoord && moveCameraToMachineCoord(machineCoord.x, machineCoord.y)}
                    >📷 Center</button>

                    <button
                      className="btn secondary"
                      style={{ flex: 2, minWidth: 100, border: '1px solid #ce93d8', color: '#ce93d8', fontWeight: 'bold' }}
                      disabled={!machineCoord || !isConnected}
                      onClick={handleTraceBoundary}
                      title="Move camera crosshair around the outer boundary edges of this component"
                    >📐 Trace Outline</button>

                    <button
                      className="btn secondary" style={{ flex: 1, minWidth: 60 }}
                      disabled={previewPadIdx >= effectiveSequence.length - 1}
                      onClick={() => setPreviewPadIdx(i => i + 1)}
                    >Next ▶</button>
                  </div>

                  {/* Live Calibration Capture */}
                  <div style={{ borderTop: '1px solid #21262d', paddingTop: 8, marginTop: 4 }}>
                    <div style={{ fontSize: '0.75em', color: '#8b949e', marginBottom: 6 }}>
                      <strong style={{ color: '#f0a500' }}>📌 Calibration:</strong> Click "Move Camera Here", then click <strong style={{ color: '#58a6ff' }}>🎯 Auto-Center</strong> or jog the machine until the crosshair is <em>exactly</em> on center, then capture.
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        className="btn secondary"
                        style={{ flex: 1, minWidth: 110, border: '1px solid #388bfd', color: '#58a6ff', fontWeight: 'bold' }}
                        disabled={!isConnected}
                        onClick={handleAutoCenter}
                        title="Uses computer vision to detect component pads and jog the camera to the exact component center"
                      >🎯 Auto-Center</button>
                      <button
                        className="btn"
                        style={{ flex: 1.5, minWidth: 140, background: isConnected && machineCoord ? '#4a3000' : '#333', border: '1px solid #f0a500', color: '#f0a500', fontWeight: 'bold' }}
                        disabled={!isConnected || !machineCoord}
                        onClick={captureCurrentAsCenter}
                        title="Record current machine position as true center of this pad. Computes systematic offset correction."
                      >📌 Capture True Center</button>
                    </div>
                    {calibCaptures.find(c => c.padIdx === previewPadIdx) && (
                      <div style={{ marginTop: 6, fontSize: '0.75em', color: '#3fb950', fontFamily: 'monospace' }}>
                        ✓ This component captured: correction applied (ΔX={calibCaptures.find(c => c.padIdx === previewPadIdx).delta.x.toFixed(3)}, ΔY={calibCaptures.find(c => c.padIdx === previewPadIdx).delta.y.toFixed(3)} mm)
                      </div>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        )}

        {/* Flow UI */}
        <div className="flow-container">
          <div className="flow-header">
            <div className={`stage-indicator ${jobStage !== 'idle' ? 'active' : 'idle'}`}>
              <strong>Status:</strong> {jobStage.toUpperCase()}
              {machineStatus === 'busy' && ' (Busy)'}
              {effectiveBoardCount > 1 && jobStage === 'dispensing' && (
                <span style={{ marginLeft: 8, color: '#58a6ff', fontSize: '0.82em', fontFamily: 'monospace' }}>
                  Board {currentBoardIdx + 1}/{effectiveBoardCount}
                </span>
              )}
            </div>
            <div className="pos-readout">
              Pos: {machinePosition.x.toFixed(3)}, {machinePosition.y.toFixed(3)}, {machinePosition.z.toFixed(3)}
            </div>
          </div>

          {/* STAGE: IDLE */}
          {jobStage === 'idle' && (
            <div className="section">
              <h3>Processing Control</h3>

              {resumeFromPad > 0 && (() => {
                const seqLen = effectiveSequence.length;
                const resumeComp = seqLen > 0 ? effectiveSequence[resumeFromPad % seqLen] : null;
                const resumeName = resumeComp?.id || `P${resumeFromPad + 1}`;
                const boardIdx = seqLen > 0 ? Math.floor(resumeFromPad / seqLen) : 0;
                const totalBoards = effectiveBoardCount;
                return (
                  <div style={{ marginBottom: 10, padding: '8px 12px', background: 'rgba(56,139,253,0.1)', border: '1px solid #388bfd', borderRadius: 6, fontSize: '0.83em' }}>
                    <div style={{ color: '#79c0ff', fontWeight: 600, marginBottom: 6 }}>
                      ↩ Job interrupted at <span style={{ color: '#e6edf3' }}>{resumeName}</span>
                      {totalBoards > 1 && <span style={{ color: '#8b949e', fontWeight: 400 }}> · board {boardIdx + 1} of {totalBoards}</span>}
                      <span style={{ color: '#8b949e', fontWeight: 400, fontSize: '0.9em' }}> ({resumeFromPad} of {seqLen * totalBoards} done)</span>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        className="btn primary"
                        style={{ flex: 1, fontSize: '0.85em' }}
                        disabled={!isConnected}
                        onClick={startResumeCountdown}
                      >
                        Resume from {resumeName}
                      </button>
                      <button
                        className="btn secondary"
                        style={{ fontSize: '0.85em' }}
                        onClick={() => { localStorage.removeItem('resumeFromPad'); setResumeFromPad(0); }}
                      >
                        Start Fresh
                      </button>
                    </div>
                  </div>
                );
              })()}

              <div className="row">
                <button
                  className={`btn ${isJobRunning ? 'danger' : 'primary'}`}
                  onClick={isJobRunning ? cancelJob : () => { if (resumeFromPad > 0) { localStorage.removeItem('resumeFromPad'); setResumeFromPad(0); } startJobFlow(); }}
                  disabled={!isConnected && !isJobRunning}
                >
                  {isJobRunning ? (dryRunMode ? '⏹ ABORT TEST' : '⏹ ABORT JOB') : resumeFromPad > 0 ? '▶ Start From Beginning' : (dryRunMode ? '▶ START CAMERA TEST' : '▶ START JOB')}
                </button>

                {isJobRunning && (
                  <button
                    className={`btn ${isOperatorPaused ? 'primary' : 'secondary'}`}
                    onClick={isOperatorPaused ? resumeOperatorPause : pauseJob}
                    style={{ minWidth: 110 }}
                  >
                    {isOperatorPaused ? '▶ RESUME' : '⏸ PAUSE'}
                  </button>
                )}

                <button
                  className="btn secondary"
                  onClick={handleDownloadGCode}
                  disabled={isJobRunning}
                >
                  💾 Download G-Code
                </button>
              </div>

              {isOperatorPaused && (
                <div style={{
                  marginTop: 8, padding: '8px 12px', borderRadius: 6,
                  background: 'rgba(227,179,65,0.12)', border: '1px solid #e3b341',
                  color: '#e3b341', fontSize: '0.85em', fontWeight: 600, textAlign: 'center',
                }}>
                  ⏸ Job paused — machine will hold after current pad.
                  Click RESUME to continue or ABORT to stop.
                </div>
              )}

            </div>
          )}

          {/* STAGE: PREFLIGHT */}
          {jobStage === 'preflight' && (() => {
            const checks = computePreflightChecks();
            const criticalFailed = checks.some(c => c.critical && !c.passed);
            return (
              <div className="stage-box">
                <h4>Pre-flight Checklist</h4>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14 }}>
                  {checks.map(c => {
                    const icon = c.passed ? '✓' : c.critical ? '✗' : '⚠';
                    const color = c.passed ? '#3fb950' : c.critical ? '#f85149' : '#e3b341';
                    return (
                      <div key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 8px', background: 'rgba(255,255,255,0.03)', borderRadius: 5, border: `1px solid ${color}22` }}>
                        <span style={{ color, fontWeight: 700, fontSize: '1em', minWidth: 16, marginTop: 1 }}>{icon}</span>
                        <div>
                          <div style={{ color: c.passed ? '#e6edf3' : color, fontWeight: 500, fontSize: '0.85em' }}>{c.label}</div>
                          <div style={{ color: '#8b949e', fontSize: '0.76em', marginTop: 1 }}>{c.detail}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                {criticalFailed && (
                  <div style={{ marginBottom: 10, padding: '6px 10px', background: 'rgba(220,50,50,0.1)', border: '1px solid #f85149', borderRadius: 5, fontSize: '0.8em', color: '#f85149' }}>
                    Fix the items marked ✗ before proceeding.
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn secondary full-width" onClick={() => setJobStage('idle')}>Cancel</button>
                  <button
                    className="btn primary full-width"
                    disabled={criticalFailed}
                    onClick={proceedFromPreflight}
                  >
                    {criticalFailed ? 'Fix Issues First' : 'Proceed ▶'}
                  </button>
                </div>
              </div>
            );
          })()}

          {/* STAGE: HOMING */}
          {jobStage === 'homing' && (
            <div className="stage-box">
              <h4>Homing Machine...</h4>
              <div className="spinner"></div>
            </div>
          )}

          {/* STAGE: PURGING */}
          {jobStage === 'purging' && (
            <div className="stage-box">
              <h4>Purging Nozzle...</h4>
              <p style={{ color: '#8b949e', fontSize: '0.85em' }}>
                Priming nozzle for {(purgeDurationMs / 1000).toFixed(1)}s at {localPressure} PSI before first pad.
              </p>
              <div className="spinner"></div>
              <button className="btn danger full-width" style={{ marginTop: 10 }} onClick={cancelJob}>STOP</button>
            </div>
          )}

          {/* STAGE: LOADING */}
          {jobStage === 'loading' && (
            <div className="stage-box">
              <h4>Load PCB</h4>
              <p style={{ color: '#8b949e', fontSize: '0.85em', marginBottom: 10 }}>
                Place and secure the PCB on the bed, then verify it is present before proceeding.
              </p>

              {/* Camera board-presence check */}
              <button
                className="btn secondary full-width"
                style={{ marginBottom: 8 }}
                disabled={boardCheckBusy}
                onClick={async () => {
                  setBoardCheckBusy(true);
                  setBoardCheckResult(null);
                  try {
                    const r = await fetch('http://localhost:8000/api/check_board_present');
                    if (r.ok) {
                      const d = await r.json();
                      setBoardCheckResult(d);
                      if (d.present) setBoardConfirmed(true);
                    } else {
                      setBoardCheckResult({ present: null, reason: 'Vision server error — check manually.' });
                    }
                  } catch {
                    setBoardCheckResult({ present: null, reason: 'Vision server offline — confirm manually below.' });
                  } finally {
                    setBoardCheckBusy(false);
                  }
                }}
              >
                {boardCheckBusy ? 'Checking…' : '📷 Check Board Present'}
              </button>

              {boardCheckResult && (
                <div style={{
                  marginBottom: 10, padding: '6px 10px', borderRadius: 5, fontSize: '0.82em',
                  background: boardCheckResult.present === true ? 'rgba(0,180,100,0.12)' : boardCheckResult.present === false ? 'rgba(220,50,50,0.1)' : 'rgba(227,179,65,0.12)',
                  border: `1px solid ${boardCheckResult.present === true ? '#2da44e' : boardCheckResult.present === false ? '#f85149' : '#e3b341'}`,
                  color: boardCheckResult.present === true ? '#3fb950' : boardCheckResult.present === false ? '#f85149' : '#e3b341',
                }}>
                  {boardCheckResult.present === true && '✓ '}
                  {boardCheckResult.present === false && '✗ '}
                  {boardCheckResult.present === null && '⚠ '}
                  {boardCheckResult.reason}
                  {boardCheckResult.confidence != null && ` (${Math.round(boardCheckResult.confidence * 100)}% confidence)`}
                </div>
              )}

              {/* Manual override confirmation */}
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '0.85em', marginBottom: 12 }}>
                <input
                  type="checkbox"
                  checked={boardConfirmed}
                  onChange={e => setBoardConfirmed(e.target.checked)}
                  style={{ width: 'auto' }}
                />
                PCB is loaded and secured on the bed
              </label>

              {dryRunMode && (
                <div style={{ marginBottom: 10, padding: '6px 10px', background: 'rgba(31, 111, 235, 0.15)', border: '1px solid #388bfd', borderRadius: 5, color: '#79c0ff', fontSize: '0.82em', textAlign: 'center' }}>
                  🎥 Dry Run + Valve Active — will send {valveOnCmd || 'M8'} / {valveOffCmd || 'M9'} to Mega pin 8 (983A) per component
                </div>
              )}

              <button
                className="btn primary lg full-width"
                disabled={!boardConfirmed}
                onClick={proceedToRegistration}
              >
                {boardConfirmed
                  ? (dryRunMode ? 'Next: Start Camera Verification ▶' : 'Next: Start Job ▶')
                  : 'Confirm board loaded first'}
              </button>
            </div>
          )}

          {/* STAGE: PROBING */}
          {jobStage === 'probing' && (
            <div className="stage-box">
              <h4>Probing PCB Surface...</h4>
              <p style={{ color: '#8b949e', fontSize: '0.85em' }}>
                Sending <code>G38.2 Z-30 F50</code> — machine lowers slowly until probe contact, then sets Z=0 at PCB surface.
              </p>
              {probeResult === null && <div className="spinner"></div>}
              {probeResult === 'contact' && (
                <div style={{ marginTop: 8, padding: '6px 10px', background: 'rgba(0,180,100,0.12)', border: '1px solid #2da44e', borderRadius: 5, color: '#3fb950', fontSize: '0.85em', fontFamily: 'monospace' }}>
                  ✓ Contact at Z={probedSurfaceZRef.current?.toFixed(3)} mm — G92 Z0 applied
                </div>
              )}
              {probeResult === 'no-contact' && (
                <div style={{ marginTop: 8, padding: '6px 10px', background: 'rgba(220,50,50,0.1)', border: '1px solid #f85149', borderRadius: 5, color: '#f85149', fontSize: '0.82em' }}>
                  ⚠ No probe contact detected — continuing with current Z (no G92 Z0 applied). Check probe wiring or disable surface probe in settings.
                </div>
              )}
              <button className="btn danger full-width" style={{ marginTop: 10 }} onClick={cancelJob}>STOP</button>
            </div>
          )}

          {/* STAGE: AUTO-ALIGNING */}
          {jobStage === 'auto-aligning' && (
            <div className="stage-box">
              <h4>Vision Alignment</h4>
              <p>Camera is precisely scanning fiducials to eliminate stretch/rotation errors...</p>
              <div className="spinner"></div>
            </div>
          )}

          {/* STAGE: DISPENSING */}
          {jobStage === 'dispensing' && (
            <div className="stage-box">
              <h4>{dryRunMode ? '🎥 Verifying Camera Alignment...' : 'Dispensing...'}</h4>
              {effectiveBoardCount > 1 && (
                <div style={{ marginBottom: 6, padding: '4px 10px', background: '#0d1117', border: '1px solid #30363d', borderRadius: 5, fontFamily: 'monospace', fontSize: '0.82em', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#8b949e' }}>Board</span>
                  <span style={{ color: '#58a6ff', fontWeight: 700 }}>
                    {currentBoardIdx + 1} / {effectiveBoardCount}
                    {activeLoopBoardsRef.current?.[currentBoardIdx]?.name
                      ? ` — ${activeLoopBoardsRef.current[currentBoardIdx].name}`
                      : (isPnpPanel
                        ? ` — R${Math.floor(currentBoardIdx / pnpPanelCols) + 1}C${(currentBoardIdx % pnpPanelCols) + 1}`
                        : (panelBoards[currentBoardIdx]?.name ? ` — ${panelBoards[currentBoardIdx].name}` : ''))}
                  </span>
                </div>
              )}
              <progress value={jobProgress.current} max={jobProgress.total}></progress>
              <p>{jobProgress.current} / {jobProgress.total}</p>
              {currentPadInfo && (
                dryRunMode ? (
                  <div style={{ marginTop: 10, padding: '8px 12px', background: '#0d1117', border: '1px solid #388bfd', borderRadius: 6, fontFamily: 'monospace', fontSize: '0.85em', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ color: '#58a6ff', fontWeight: 600 }}>
                      🎥 Crosshair Targeting: {currentPadInfo.padId || `Pad #${currentPadInfo.padIndex}`}
                    </span>
                    <span style={{ color: '#79c0ff' }}>
                      Position: X {currentPadInfo.x} mm, Y {currentPadInfo.y} mm
                    </span>
                  </div>
                ) : (
                  <div style={{ marginTop: 10, padding: '8px 12px', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, fontFamily: 'monospace', fontSize: '0.82em', display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                    <span style={{ color: '#ce93d8' }}>{currentPadInfo.mode === 'bead' ? '〰 bead' : '● dot'}</span>
                    <span style={{ color: '#ffa726' }}>⊕ {currentPadInfo.pressure} PSI</span>
                    {currentPadInfo.mode !== 'bead' && <span style={{ color: '#d32f2f' }}>⏱ {currentPadInfo.dwellMs} ms</span>}
                    <span style={{ color: '#00c49a' }}>💧 {currentPadInfo.volumeUl} µL</span>
                  </div>
                )
              )}
              {enableDotVerification && !dryRunMode && dotCheckResults.length > 0 && (() => {
                const last = dotCheckResults[dotCheckResults.length - 1];
                // De-duplicate by padIndex — a retried pad that passed should not count as failed
                const latestByPad = new Map();
                for (const r of dotCheckResults) latestByPad.set(r.padIndex, r);
                const failed = Array.from(latestByPad.values()).filter(r => !r.passed).length;
                return (
                  <div style={{ marginTop: 6, padding: '6px 10px', background: last.passed ? 'rgba(0,180,100,0.12)' : 'rgba(220,50,50,0.15)', border: `1px solid ${last.passed ? '#2da44e' : '#f85149'}`, borderRadius: 5, fontFamily: 'monospace', fontSize: '0.80em' }}>
                    <span style={{ color: last.passed ? '#3fb950' : '#f85149', fontWeight: 600 }}>
                      {last.passed ? '✓ Dot OK' : '✗ Dot MISSING'} — pad #{last.padIndex}
                      {last.passed && last.diameter_mm > 0 ? ` (∅${last.diameter_mm}mm)` : ''}
                    </span>
                    {failed > 0 && <span style={{ color: '#f85149', marginLeft: 12 }}>{failed} failed so far</span>}
                  </div>
                );
              })()}
              <button className="btn danger full-width" onClick={cancelJob}>STOP</button>
            </div>
          )}

          {/* STAGE: FINISHED */}
          {jobStage === 'finished' && (
            <div className="stage-box">
              <h4>Job Complete!</h4>
              {jobReport && (
                <table style={{ width: '100%', fontSize: '0.85em', marginBottom: 10, borderCollapse: 'collapse' }}>
                  <tbody>
                    <tr><td style={{ color: '#8b949e', padding: '2px 6px' }}>Components dispensed</td><td style={{ color: '#e6edf3', textAlign: 'right' }}>{jobReport.totalPads}</td></tr>
                    <tr><td style={{ color: '#8b949e', padding: '2px 6px' }}>Total glue used</td><td style={{ color: '#00c49a', textAlign: 'right' }}>{jobReport.totalVolUl} µL</td></tr>
                    <tr><td style={{ color: '#8b949e', padding: '2px 6px' }}>Duration</td><td style={{ color: '#e6edf3', textAlign: 'right' }}>{jobReport.jobDurationSec} s</td></tr>
                    <tr><td style={{ color: '#8b949e', padding: '2px 6px' }}>Avg dwell</td><td style={{ color: '#d32f2f', textAlign: 'right' }}>{jobReport.avgDwellMs} ms</td></tr>
                    <tr><td style={{ color: '#8b949e', padding: '2px 6px' }}>Base pressure</td><td style={{ color: '#ffa726', textAlign: 'right' }}>{jobReport.basePressure} PSI</td></tr>
                    {enableSurfaceProbe && (
                      <tr>
                        <td style={{ color: '#8b949e', padding: '2px 6px' }}>PCB surface (Z probe)</td>
                        <td style={{ textAlign: 'right', fontFamily: 'monospace', color: jobReport.probedSurfaceZ != null ? '#58a6ff' : '#e3b341' }}>
                          {jobReport.probedSurfaceZ != null ? `${jobReport.probedSurfaceZ.toFixed(3)} mm` : '⚠ no contact'}
                        </td>
                      </tr>
                    )}
                    {jobReport.dotsChecked != null && (
                      <tr>
                        <td style={{ color: '#8b949e', padding: '2px 6px' }}>Dot verification</td>
                        <td style={{ textAlign: 'right', color: jobReport.dotsFailed === 0 ? '#3fb950' : '#f85149', fontWeight: 600 }}>
                          {jobReport.dotsFailed === 0
                            ? `✓ All ${jobReport.totalPads} passed`
                            : `✗ ${jobReport.dotsFailed} / ${jobReport.totalPads} failed`}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
              {jobReport?.dotsFailed > 0 && dotCheckResults.length > 0 && (() => {
                const latestByPad = new Map();
                for (const r of dotCheckResults) latestByPad.set(r.padIndex, r);
                const finallyFailed = Array.from(latestByPad.values()).filter(r => !r.passed);
                return (
                  <div style={{ marginBottom: 10, padding: '6px 10px', background: 'rgba(220,50,50,0.1)', border: '1px solid #f85149', borderRadius: 5, fontSize: '0.78em', fontFamily: 'monospace' }}>
                    <div style={{ color: '#f85149', fontWeight: 600, marginBottom: 4 }}>Failed pads:</div>
                    {finallyFailed.map(r => (
                      <div key={r.padIndex} style={{ color: '#e6edf3' }}>Pad #{r.padIndex}</div>
                    ))}
                  </div>
                );
              })()}

              {/* ── Batch Report ─────────────────────────────────────── */}
              {batchHistory.length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  <button
                    onClick={() => setShowBatchReport(v => !v)}
                    style={{ background: 'none', border: 'none', color: '#58a6ff', cursor: 'pointer', fontSize: '0.82em', padding: '2px 0', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 4 }}
                  >
                    {showBatchReport ? '▼' : '▶'} Batch Report ({batchHistory.length} board{batchHistory.length !== 1 ? 's' : ''} logged)
                  </button>
                  {showBatchReport && (
                    <div style={{ background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, padding: '8px 10px' }}>
                      <table style={{ width: '100%', fontSize: '0.78em', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr style={{ color: '#8b949e', borderBottom: '1px solid #30363d' }}>
                            <th style={{ padding: '2px 5px', textAlign: 'left', fontWeight: 500 }}>#</th>
                            <th style={{ padding: '2px 5px', textAlign: 'right', fontWeight: 500 }}>Comps</th>
                            <th style={{ padding: '2px 5px', textAlign: 'right', fontWeight: 500 }}>Vol (µL)</th>
                            <th style={{ padding: '2px 5px', textAlign: 'right', fontWeight: 500 }}>Time (s)</th>
                            <th style={{ padding: '2px 5px', textAlign: 'right', fontWeight: 500 }}>Pass</th>
                          </tr>
                        </thead>
                        <tbody>
                          {batchHistory.map(b => {
                            const passRate = b.dotsChecked != null
                              ? `${Math.round((b.dotsChecked - (b.dotsFailed ?? 0)) / b.dotsChecked * 100)}%`
                              : '—';
                            const passColor = b.dotsChecked == null ? '#8b949e'
                              : b.dotsFailed === 0 ? '#3fb950' : '#f85149';
                            return (
                              <tr key={b.boardNum} style={{ borderBottom: '1px solid #21262d' }}>
                                <td style={{ padding: '3px 5px', color: '#8b949e', fontFamily: 'monospace' }}>B{b.boardNum}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: '#e6edf3' }}>{b.totalPads}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: '#00c49a', fontFamily: 'monospace' }}>{b.totalVolUl.toFixed(2)}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: '#e6edf3', fontFamily: 'monospace' }}>{b.jobDurationSec.toFixed(1)}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: passColor, fontFamily: 'monospace' }}>{passRate}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                        {batchHistory.length > 1 && (() => {
                          const totalComps = batchHistory.reduce((s, b) => s + b.totalPads, 0);
                          const totalVol = batchHistory.reduce((s, b) => s + b.totalVolUl, 0);
                          const avgTime = batchHistory.reduce((s, b) => s + b.jobDurationSec, 0) / batchHistory.length;
                          const totalChk = batchHistory.reduce((s, b) => s + (b.dotsChecked ?? 0), 0);
                          const totalFail = batchHistory.reduce((s, b) => s + (b.dotsFailed ?? 0), 0);
                          const overallPass = totalChk > 0
                            ? `${Math.round((totalChk - totalFail) / totalChk * 100)}%` : '—';
                          const totPassColor = totalChk === 0 ? '#8b949e' : totalFail === 0 ? '#3fb950' : '#f85149';
                          return (
                            <tfoot>
                              <tr style={{ borderTop: '2px solid #30363d', fontWeight: 600 }}>
                                <td style={{ padding: '3px 5px', color: '#8b949e', fontSize: '0.9em' }}>Total</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: '#e6edf3' }}>{totalComps}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: '#00c49a', fontFamily: 'monospace' }}>{totalVol.toFixed(2)}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: '#8b949e', fontFamily: 'monospace', fontSize: '0.85em' }}>avg {avgTime.toFixed(1)}</td>
                                <td style={{ padding: '3px 5px', textAlign: 'right', color: totPassColor, fontFamily: 'monospace' }}>{overallPass}</td>
                              </tr>
                            </tfoot>
                          );
                        })()}
                      </table>
                      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                        <button
                          className="btn secondary"
                          style={{ flex: 1, fontSize: '0.78em', padding: '4px 0' }}
                          onClick={exportBatchCSV}
                        >
                          Export CSV
                        </button>
                        <button
                          className="btn danger"
                          style={{ flex: 1, fontSize: '0.78em', padding: '4px 0' }}
                          onClick={() => { setBatchHistory([]); setShowBatchReport(false); }}
                        >
                          Clear Batch
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div style={{ fontSize: '0.75em', color: '#8b949e', marginBottom: 8, fontFamily: 'monospace', wordBreak: 'break-all' }}>
                Log saved to: Documents/GlueJobLogs/
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className="btn secondary full-width"
                  onClick={() => setJobStage('idle')}
                >
                  Run Next Board
                </button>
                <button className="btn full-width" onClick={() => setJobStage('idle')}>Done</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}