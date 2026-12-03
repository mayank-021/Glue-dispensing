import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useToast } from './Toast.jsx';
import "./App.css";

import LayerList from "./components/LayerList.jsx";
import Viewer from "./components/Viewer.jsx";
import CameraPanel from "./components/CameraPanel.jsx";
import SerialPanel from "./components/SerialPanel.jsx";
import BedCalibrationPanel from "./components/BedCalibrationPanel.jsx";
import ComponentList from "./components/ComponentList.jsx";
import JogPanel from "./components/JogPanel.jsx";
import FiducialPanel from "./components/FiducialPanel.jsx";
import AutomatedDispensingPanel from "./components/AutomatedDispensingPanel.jsx";
import { analyzeFiducialsWithRails } from "./lib/gerber/fiducialDetection.js";
import { detectPcbOrigins } from "./lib/gerber/originDetection.js";
import { FiducialVisionDetector } from "./lib/vision/fiducialVision.js";
import { fitSimilarity, fitAffine, fitTranslation, fitHomography, applyTransform, rmsError } from "./lib/utils/transform2d.js";
import { PadDetector } from "./lib/vision/padDetection.js";
import { QualityController } from "./lib/quality/qualityControl.js";
import { NozzleMaintenanceManager } from "./lib/maintenance/nozzleMaintenance.js";
import { generatePath } from "./lib/motion/pathGeneration.js";
import { DispensingSequencer } from "./lib/automation/dispensingSequence.js";
import { groupPadsIntoComponents } from "./components/dispensingHelpers.jsx";
import { SafePathPlanner } from "./lib/automation/safePathPlanner.js";
import { extractPadsWithPanel } from "./lib/gerber/extractPads.js";
import { detectPanelFromFiducials } from "./components/dispensingHelpers.jsx";
import ToolOffsetCalibration from "./components/ToolOffsetCalibration.jsx";
import { useSerialMachine } from "./hooks/useSerialMachine.js";
import { useGerberFiles } from "./hooks/useGerberFiles.js";
import AppHeader from "./components/AppHeader.jsx";
import GuidedTour from "./components/GuidedTour.jsx";
import NetworkManagerPanel from "./components/NetworkManagerPanel.jsx";
import OperatorDashboard from "./components/OperatorDashboard.jsx";
import OperatorAnalytics from "./components/OperatorAnalytics.jsx";
import OperationResultPanel from "./components/OperationResultPanel.jsx";
import { usePayloadManager } from "./hooks/usePayloadManager.js";
import HeadConfigPanel from "./components/HeadConfigPanel.jsx";
import { useMotionManager } from "./hooks/useMotionManager.js";
import MotionConfigPanel from "./components/MotionConfigPanel.jsx";
import { useCameraSystem } from "./hooks/useCameraSystem.js";
import { useTipManager } from "./hooks/useTipManager.js";
import TipManagementPanel from "./components/TipManagementPanel.jsx";
import { useSafetySystem, FAULT_LEVEL } from "./hooks/useSafetySystem.js";
import { useFluxManager } from "./hooks/useFluxManager.js";
import FluxPanel from "./components/FluxPanel.jsx";
import { useFumeManager } from "./hooks/useFumeManager.js";
import FumePanel from "./components/FumePanel.jsx";
import { useTipCleanerManager } from "./hooks/useTipCleanerManager.js";
import TipCleanerPanel from "./components/TipCleanerPanel.jsx";
import { useTipRotationManager } from "./hooks/useTipRotationManager.js";
import TipRotationPanel from "./components/TipRotationPanel.jsx";
import SafetyPanel from "./components/SafetyPanel.jsx";

function calculatePadCenter(p) {
  if (typeof p.x === "number" && typeof p.y === "number") {
    return { x: p.x, y: p.y, valid: true, method: 'gerber_flash_center', width: p.width, height: p.height };
  }
  return { x: 0, y: 0, valid: false, method: 'fallback' };
}

function padCenter(p) {
  const result = calculatePadCenter(p);
  return { ...p, x: result.x, y: result.y };
}

function processPads(points) {
  return points.map((pad, idx) => {
    const c = calculatePadCenter(pad);
    return {
      ...pad, x: c.x, y: c.y, id: pad.componentIdentifier || `P${idx + 1}`,
      width: pad.width || c.width || 1, height: pad.height || c.height || 1,
      centerValid: c.valid, centerMethod: c.method, originalPad: pad
    };
  });
}

export default function App() {
  const toast = useToast();
  const {
    isSerialConnected, machinePos,
    isEmergencyStopped,
    handleSerialConnect, handleSerialDisconnect,
    triggerEmergencyStop, resetEmergencyStop,
  } = useSerialMachine();

  // Connection toast tracking
  const hasConnectedRef = useRef(false);  // true after first-ever connect this session
  const prevSerialConnectedRef = useRef(false);
  const intentionalDisconnectRef = useRef(false);

  useEffect(() => {
    const wasConnected = prevSerialConnectedRef.current;
    prevSerialConnectedRef.current = isSerialConnected;

    if (!wasConnected && isSerialConnected) {
      if (!hasConnectedRef.current) {
        hasConnectedRef.current = true;
      }
      intentionalDisconnectRef.current = false;
    } else if (wasConnected && !isSerialConnected) {
      if (!intentionalDisconnectRef.current) {
        toast.warning("Connection lost — cable may be loose or disconnected.");
      }
      intentionalDisconnectRef.current = false;
    }
  }, [isSerialConnected]);

  const prevEmergencyStoppedRef = useRef(false);
  useEffect(() => {
    if (isEmergencyStopped && !prevEmergencyStoppedRef.current) {
      toast.error("Emergency stop triggered — machine halted.");
    }
    prevEmergencyStoppedRef.current = isEmergencyStopped;
  }, [isEmergencyStopped]);

  // Vision server lifecycle toasts
  useEffect(() => {
    if (!window.vision) return;
    // Register listeners for future events
    const offReady = window.vision.onReady(() => {});
    const offStopped = window.vision.onStopped(({ code, error } = {}) => {
      if (error) toast.error(`Vision server failed to start: ${error}`);
      else toast.warning("Vision server stopped — camera offline.");
    });
    // Query current state — handles the race where server started/failed before React mounted
    window.vision.status().then(({ ready, startupError }) => {
      if (!ready && startupError) toast.error(`Vision server failed to start: ${startupError}`);
    });
    return () => { offReady(); offStopped(); };
  }, []);

  const {
    layers, setLayers, side, setSide, svg,
    pads, setPads, pasteIdx, setPasteIdx,
    boardOutline, setBoardOutline, layerData,
    rebuild, toggleLayer: toggleLayerFn, changeSide: changeSideFn, parseFiles,
  } = useGerberFiles();

  const toggleLayer = (idx) => toggleLayerFn(idx, layers, side);

  const [, forceRender] = useState({});

  const [selectedMm, setSelectedMm] = useState(null);
  const [padDistances, setPadDistances] = useState([]);
  const [generatedPath, setGeneratedPath] = useState(null);
  const [pathType, setPathType] = useState('direct');
  const [componentOverlays, setComponentOverlays] = useState([]);

  const cameraPanelRef = useRef(null);

  const [fidPickMode, setFidPickMode] = useState(false);
  const [fidActiveId, setFidActiveId] = useState(null);
  const [panelBoards, setPanelBoards] = useState([
    {
      id: 1,
      name: 'Board 1',
      fiducials: [
        { id: "F1", design: null, machine: null, color: "#2ea8ff" },
        { id: "F2", design: null, machine: null, color: "#8e2bff" },
        { id: "F3", design: null, machine: null, color: "#00c49a" },
      ],
      xf: null
    }
  ]);
  const [activeBoardIndexState, _setActiveBoardIndex] = useState(0);
  const activeBoardIndexRef = useRef(0);
  const setActiveBoardIndex = useCallback((idx) => {
    activeBoardIndexRef.current = idx;
    _setActiveBoardIndex(idx);
  }, []);

  const fiducials = panelBoards[activeBoardIndexState]?.fiducials || [];
  const setFiducials = useCallback((updater) => {
    setPanelBoards(prev => {
      const idx = activeBoardIndexRef.current;
      const newBoards = [...prev];
      const activeBoard = { ...newBoards[idx] };
      activeBoard.fiducials = typeof updater === 'function' ? updater(activeBoard.fiducials) : updater;
      newBoards[idx] = activeBoard;
      return newBoards;
    });
  }, []);
  const [fiducialDetectionResult, setFiducialDetectionResult] = useState(null);
  const [originCandidates, setOriginCandidates] = useState([]);
  const [selectedOrigin, setSelectedOrigin] = useState(null);
  const [pcbOriginOffset, setPcbOriginOffset] = useState({ x: 0, y: 0 });

  const effectiveOrigin = useMemo(() => {
    if (!selectedOrigin) return null;
    return {
      ...selectedOrigin,
      x: selectedOrigin.x + (pcbOriginOffset?.x || 0),
      y: selectedOrigin.y + (pcbOriginOffset?.y || 0)
    };
  }, [selectedOrigin, pcbOriginOffset]);

  const [referencePoint, setReferencePoint] = useState(null);
  const [referenceType, setReferenceType] = useState('origin');

  const xf = panelBoards[activeBoardIndexState]?.xf || null;
  const setXf = useCallback((newXf) => {
    setPanelBoards(prev => {
      const idx = activeBoardIndexRef.current;
      const newBoards = [...prev];
      newBoards[idx] = { ...newBoards[idx], xf: typeof newXf === 'function' ? newXf(newBoards[idx].xf) : newXf };
      return newBoards;
    });
  }, []);

  const [applyXf, setApplyXf] = useState(false);
  const [panelInfo, setPanelInfo] = useState(null);
  const [panelRailFiducials, setPanelRailFiducials] = useState([]);
  const [panelXf, setPanelXf] = useState(null);
  const [activeComponent, setActiveComponent] = useState('Dashboard')

  // Move nozzle to the PCB's Gerber origin point in machine coordinates
  const goToPcbOrigin = useCallback(async () => {
    if (!window.serial?.writeLine) {
      toast.warning("Machine not connected.");
      return;
    }

    let targetX, targetY;

    if (xf && applyXf && selectedOrigin) {
      // Best case: fiducials solved — transform Gerber origin → machine coords
      const machineOrigin = applyTransform(xf, { x: selectedOrigin.x, y: selectedOrigin.y });
      targetX = machineOrigin.x;
      targetY = machineOrigin.y;
    } else if (pcbOriginOffset) {
      // Fallback: use manually entered origin offset
      targetX = pcbOriginOffset.x;
      targetY = pcbOriginOffset.y;
    } else {
      toast.warning("No PCB origin set. Please solve fiducials or set an origin offset first.");
      return;
    }

    const confirmed = window.confirm(
      `Move nozzle to PCB Origin?\nTarget: X${targetX.toFixed(3)}, Y${targetY.toFixed(3)} mm`
    );
    if (!confirmed) return;

    await window.serial.writeLine(`G90`);
    await window.serial.writeLine(`G1 X${targetX.toFixed(3)} Y${targetY.toFixed(3)} F500`);
  }, [xf, applyXf, selectedOrigin, pcbOriginOffset]);

  // Always-fresh ref so the homing callback (fired from SerialPanel timeout) gets current origin state
  const originStateRef = useRef({ xf, applyXf, selectedOrigin, pcbOriginOffset });
  useEffect(() => {
    originStateRef.current = { xf, applyXf, selectedOrigin, pcbOriginOffset };
  }, [xf, applyXf, selectedOrigin, pcbOriginOffset]);

  const [isHomed, setIsHomed] = useState(false);
  const [isJobRunning, setIsJobRunning] = useState(false);
  const [isAdminMode, setIsAdminMode] = useState(true); // Force Admin mode always

  const handleHomingComplete = useCallback(async () => {
    setIsHomed(true);
    const { xf: curXf, applyXf: curApplyXf, selectedOrigin: curOrigin, pcbOriginOffset: curOffset } = originStateRef.current;
    let targetX, targetY;

    if (curXf && curApplyXf && curOrigin) {
      // Transform exists — map gerber origin → machine coords
      const mo = applyTransform(curXf, { x: curOrigin.x, y: curOrigin.y });
      targetX = mo.x; targetY = mo.y;
    } else if (curOrigin) {
      // Treat gerber origin coords as machine coords (best guess before first solve)
      targetX = curOrigin.x; targetY = curOrigin.y;
    } else if (curOffset && (curOffset.x !== 0 || curOffset.y !== 0)) {
      targetX = curOffset.x; targetY = curOffset.y;
    } else {
      console.log('[AutoMove] No PCB origin configured — skipping auto-move after homing.');
      return;
    }

    // Clamp to bed limits (235×235 mm)
    targetX = Math.max(0, Math.min(235, targetX));
    targetY = Math.max(0, Math.min(235, targetY));

    if (window.serial?.writeLine) {
      console.log(`[AutoMove] Homing done — moving to PCB origin X${targetX} Y${targetY}`);
      await window.serial.writeLine(`G90`);
      await window.serial.writeLine(`G1 X${targetX} Y${targetY} F500`);
    }
  }, []);

  const [padDetector] = useState(() => new PadDetector());
  const [qualityController] = useState(() => new QualityController());
  const [maintenanceManager] = useState(() => new NozzleMaintenanceManager());
  const [fiducialVisionDetector] = useState(() => new FiducialVisionDetector());
  const [dispensingSequencer] = useState(() => new DispensingSequencer());
  const [safePathPlanner] = useState(() => new SafePathPlanner());
  const payloadManager = usePayloadManager();
  const motionManager = useMotionManager(payloadManager.payloadStatus, isEmergencyStopped);
  const cameraSystem = useCameraSystem();
  const tipManager = useTipManager();

  const serialWriteWrapper = useCallback(async (cmd) => {
    if (window.serial?.writeLine) await window.serial.writeLine(cmd);
    else if (window.serial?.write) await window.serial.write(cmd);
  }, []);
  const safetySystem = useSafetySystem(serialWriteWrapper);

  useEffect(() => {
    const handleFault = (e) => {
      const { code, message, level } = e.detail || {};
      console.error(`[Hardware Fault Event] Code: ${code} | Level: ${level} | Message: "${message}"`, e);
      safetySystem.triggerFault(code, message, level);
    };
    window.addEventListener('hardware-fault', handleFault);
    return () => window.removeEventListener('hardware-fault', handleFault);
  }, [safetySystem]);

  const handleEmergencyStop = useCallback(() => {
    triggerEmergencyStop();
    safetySystem.triggerFault('E001', 'Emergency Stop Activated', FAULT_LEVEL.EMERGENCY);
  }, [triggerEmergencyStop, safetySystem]);

  const handleResetEmergencyStop = useCallback(() => {
    resetEmergencyStop();
    safetySystem.clearAllFaults();
  }, [resetEmergencyStop, safetySystem]);

  const fluxManager = useFluxManager();
  const prevFluxLevelRef = useRef(fluxManager.levelState);

  useEffect(() => {
    const current = fluxManager.levelState;
    const prev = prevFluxLevelRef.current;

    if (current !== prev) {
      if (current === 'LOW') {
        toast.warning("Flux Tank is running low (20% or less). Please prepare to refill.");
      } else if (current === 'EMPTY') {
        toast.error("Flux Tank is EMPTY! Dispensing operations paused.");
      }
      prevFluxLevelRef.current = current;
    }
  }, [fluxManager.levelState, toast]);

  const fumeManager = useFumeManager();
  const tipCleanerManager = useTipCleanerManager();
  const tipRotationManager = useTipRotationManager();

  const [showPasteDots, setShowPasteDots] = useState(false);
  const [dispensingSequence, setDispensingSequence] = useState([]);
  const [safeSequence, setSafeSequence] = useState([]);
  const [jobStatistics, setJobStatistics] = useState(null);
  const [panelJobStage, setPanelJobStage] = useState('idle');
  const [operationReport, setOperationReport] = useState(null);
  const [operationFailure, setOperationFailure] = useState(null);
  const [jobHistory, setJobHistory] = useState(() => {
    try { return JSON.parse(localStorage.getItem('jobHistoryDB') || '[]'); } catch { return []; }
  });
  const [glueStatus, setGlueStatus] = useState(null);
  const [nozzleHealth, setNozzleHealth] = useState(null);
  const [useSafePathPlanning, setUseSafePathPlanning] = useState(true);
  const [componentHeights, setComponentHeights] = useState([]);
  const [livePreview, setLivePreview] = useState({
    isActive: false,
    currentPadIndex: -1,
    machinePosition: null,
    completedPads: []
  });

  // Keep machine position in a ref so SVG overlay can read it without triggering
  // a React re-render on every M114 position report.
  const machinePosRef = useRef(null);

  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedPadIndices, setSelectedPadIndices] = useState([]);

  const [alignment, setAlignment] = useState({ p1: null, p2: null, transform: null });
  const prevOriginLogRef = useRef(null);
  const prevActiveRefLogRef = useRef(null);

  const handleAlignmentCapture = useCallback((refIndex) => {
    const currentMPos = machinePosRef.current || livePreview.machinePosition;
    if (!currentMPos) {
      toast.warning("No machine position available. Connect machine first.");
      return;
    }

    setAlignment(prev => {
      const next = { ...prev };
      if (refIndex === 1) next.p1 = { ...currentMPos };
      if (refIndex === 2) next.p2 = { ...currentMPos };

      if (next.p1 && next.p2) {
        let width = 100, height = 100;

        if (boardOutline) {
          width = boardOutline.width;
          height = boardOutline.height;
        } else if (pads.length > 0) {
          const xs = pads.map(p => p.x);
          const ys = pads.map(p => p.y);
          width = Math.max(...xs) - Math.min(...xs);
          height = Math.max(...ys) - Math.min(...ys);
        }

        // Guard against degenerate dimensions
        if (width < 1 || height < 1) {
          console.warn("Alignment failed: board dimensions too small or undefined", { width, height });
          toast.warning("Cannot compute alignment: board dimensions are invalid. Please load a board outline or paste layer first.");
          return prev;
        }
        const designPts = [
          { x: 0, y: 0 },
          { x: width, y: height }
        ];
        const machinePts = [
          next.p1,
          next.p2
        ];

        try {
          const T = fitSimilarity(designPts, machinePts);
          next.transform = T;
          setXf(T);
          setApplyXf(true);
        } catch (err) {
          console.error("Alignment failed:", err);
          next.transform = null;
          setXf(null);
          setApplyXf(false);
        }
      }
      return next;
    });
  }, [livePreview.machinePosition, boardOutline, pads]);

  const handleMachinePositionUpdate = useCallback((newPos) => {
    // Always keep the ref up to date for immediate reads (SVG overlay, jog panel etc.)
    machinePosRef.current = newPos;
    // Only push into livePreview state when position actually changes (avoids re-rendering the root app every 200ms when idle)
    setLivePreview(prev => {
      const cur = prev.machinePosition;
      if (cur && Math.abs(cur.x - newPos.x) < 0.001 && Math.abs(cur.y - newPos.y) < 0.001 && Math.abs(cur.z - newPos.z) < 0.001) {
        return prev;
      }
      return {
        ...prev,
        machinePosition: newPos
      };
    });
  }, []);

  const handleFiducialsUpdate = useCallback((newFids) => {
    setFiducials(newFids);
  }, []);

  const [maintenanceAlert, setMaintenanceAlert] = useState(null);
  const [toolOffset, setToolOffset] = useState(() => {
    try {
      const stored = localStorage.getItem("toolOffset") || localStorage.getItem("nozzleMaintenance_toolOffset");
      return stored ? JSON.parse(stored) : { dx: 0, dy: 0 };
    } catch (error) {
      return { dx: 0, dy: 0 };
    }
  });

  const handleUpdateToolOffset = useCallback((newOffset) => {
    setToolOffset(newOffset);
    if (maintenanceManager) {
      maintenanceManager.setToolOffset(newOffset);
    }
    try {
      localStorage.setItem("toolOffset", JSON.stringify(newOffset));
      localStorage.setItem("nozzleMaintenance_toolOffset", JSON.stringify(newOffset));
      window.dispatchEvent(new Event('storage'));
    } catch (e) {}
    forceRender({});
  }, [maintenanceManager, forceRender]);

  useEffect(() => {
    try {
      localStorage.setItem("toolOffset", JSON.stringify(toolOffset));
      localStorage.setItem("nozzleMaintenance_toolOffset", JSON.stringify(toolOffset));
    } catch {}
    if (maintenanceManager) {
      maintenanceManager.setToolOffset(toolOffset);
    }
  }, [toolOffset, maintenanceManager]);

  useEffect(() => {
    localStorage.setItem("pcbOriginOffset", JSON.stringify(pcbOriginOffset));
  }, [pcbOriginOffset]);

  useEffect(() => {
    maintenanceManager.setReminderCallback((alert) => {
      setMaintenanceAlert(alert);
    });
  }, [maintenanceManager]);

  const [nozzleDia, setNozzleDia] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("nozzleDia") || "0.6");
    } catch (error) {
      return 0.6;
    }
  });

  const [pressureSettings, setPressureSettings] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("pressureSettings") || '{"viscosity": "medium", "customPressure": 25, "customDwellTime": 120}');
    } catch (error) {
      return { viscosity: "medium", customPressure: 25, customDwellTime: 120 };
    }
  });

  const [speedSettings, setSpeedSettings] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("speedSettings") || '{"autoAdjust": true, "globalMultiplier": 1.0, "travelSpeed": 500}');
    } catch (error) {
      return { autoAdjust: true, globalMultiplier: 1.0, travelSpeed: 500 };
    }
  });

  useEffect(() => {
    localStorage.setItem("nozzleDia", JSON.stringify(nozzleDia));
  }, [nozzleDia]);

  useEffect(() => {
    localStorage.setItem("pressureSettings", JSON.stringify(pressureSettings));
  }, [pressureSettings]);

  useEffect(() => {
    localStorage.setItem("speedSettings", JSON.stringify(speedSettings));
  }, [speedSettings]);

  const transformSummary = useMemo(() => {
    if (!xf) return null;
    // Homography has no tx/ty — extract translation from last column of H matrix
    const tx = xf.type === "homography" ? xf.H?.[0]?.[2] : xf.tx;
    const ty = xf.type === "homography" ? xf.H?.[1]?.[2] : xf.ty;
    const out = { type: xf.type, tx: tx ?? 0, ty: ty ?? 0 };
    if (xf.type === "similarity") {
      out.thetaDeg = xf.theta * 180 / Math.PI;
      out.scale = xf.scale;
    }
    const pairs = fiducials.filter(f => f.design && f.machine);
    if (pairs.length >= 2) {
      out.rms = rmsError(xf, pairs.map(f => f.design), pairs.map(f => f.machine));
    }
    return out;
  }, [xf, fiducials]);

  // Verify coordinate transformation
  const verifyTransform = useCallback((designPt) => {
    if (!xf || !applyXf) return designPt;
    const transformed = applyTransform(xf, designPt);
    return transformed;
  }, [xf, applyXf]);

  const FID_COLORS = ["#2ea8ff", "#8e2bff", "#b7c400", "#ff6b35", "#9c27b0", "#25d9be"];
  const RAIL_COLORS = ["#ff9800", "#ff5722", "#ffc107", "#ff6d00"];

  const buildPanelBoards = (detectedFiducials, effectivePanelGrid, isFlatPanel, currentPads = pads, outline = boardOutline) => {
    if (effectivePanelGrid && (effectivePanelGrid.dimX > 1 || effectivePanelGrid.dimY > 1)) {
      const { dimX, dimY, stepX, stepY } = effectivePanelGrid;
      const boards = [];
      let bid = 1;

      if (isFlatPanel && detectedFiducials && detectedFiducials.length > 0) {
        // Flat panel: detectedFiducials contains fiducials for ALL boards across the panel.
        // Partition them to individual boards based on their spatial grid position.
        const xs = detectedFiducials.map(f => f.x);
        const ys = detectedFiducials.map(f => f.y);
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);

        for (let j = 0; j < dimY; j++) {
          for (let i = 0; i < dimX; i++) {
            const ox = parseFloat((i * stepX).toFixed(4));
            const oy = parseFloat((j * stepY).toFixed(4));
            const currentBid = bid++;
            const label = `Board ${currentBid}`;

            // Filter fiducials belonging to this board cell (j, i)
            const cellFids = detectedFiducials.filter(f => {
              const col = stepX > 0 ? Math.max(0, Math.min(dimX - 1, Math.floor((f.x - minX + 0.1) / stepX))) : 0;
              const row = stepY > 0 ? Math.max(0, Math.min(dimY - 1, Math.floor((f.y - minY + 0.1) / stepY))) : 0;
              return col === i && row === j;
            });

            // Sort fiducials deterministically within this board (ascending Y, then X)
            const sorted = [...cellFids].sort((a, b) => Math.abs(a.y - b.y) < 1.5 ? a.x - b.x : a.y - b.y);

            const bFids = sorted.length > 0
              ? sorted.map((fid, idx) => ({
                  id: `F${idx + 1}`,
                  design: { x: parseFloat(fid.x.toFixed(4)), y: parseFloat(fid.y.toFixed(4)) },
                  machine: null,
                  color: FID_COLORS[idx % FID_COLORS.length],
                  confidence: fid.confidence,
                }))
              : [
                  { id: "F1", design: { x: parseFloat((ox + 5).toFixed(4)), y: parseFloat((oy + 5).toFixed(4)) }, machine: null, color: "#2ea8ff" },
                  { id: "F2", design: { x: parseFloat((ox + 45).toFixed(4)), y: parseFloat((oy + 45).toFixed(4)) }, machine: null, color: "#8e2bff" },
                ];

            boards.push({
              id: currentBid,
              name: label,
              gridRow: j + 1,
              gridCol: i + 1,
              offsetX: ox,
              offsetY: oy,
              isFlatPanel: true,
              fiducials: bFids,
              xf: null,
            });
          }
        }
      } else {
        // Step-and-repeat (%SR%) or replicated single-board panel:
        for (let j = 0; j < dimY; j++) {
          for (let i = 0; i < dimX; i++) {
            const ox = parseFloat((i * stepX).toFixed(4));
            const oy = parseFloat((j * stepY).toFixed(4));
            const currentBid = bid++;
            const label = `Board ${currentBid}`;
            const bFids = detectedFiducials && detectedFiducials.length > 0
              ? detectedFiducials.map((fid, idx) => ({
                  id: fid.id || `F${idx + 1}`,
                  design: { x: parseFloat((fid.x + ox).toFixed(4)), y: parseFloat((fid.y + oy).toFixed(4)) },
                  machine: null,
                  color: FID_COLORS[idx % FID_COLORS.length],
                  confidence: fid.confidence,
                }))
              : [
                  { id: "F1", design: { x: parseFloat((ox + 5).toFixed(4)), y: parseFloat((oy + 5).toFixed(4)) }, machine: null, color: "#2ea8ff" },
                  { id: "F2", design: { x: parseFloat((ox + 45).toFixed(4)), y: parseFloat((oy + 45).toFixed(4)) }, machine: null, color: "#8e2bff" },
                ];
            const defaultXf = { type: 'translation', a: 1, b: 0, c: 0, d: 1, tx: ox, ty: oy };
            boards.push({
              id: currentBid,
              name: label,
              gridRow: j + 1,
              gridCol: i + 1,
              offsetX: ox,
              offsetY: oy,
              isFlatPanel: false,
              fiducials: bFids,
              xf: defaultXf,
            });
          }
        }
      }
      return boards;
    }

    // Single board
    let singleFids = detectedFiducials && detectedFiducials.length > 0
      ? detectedFiducials.map((fid, idx) => ({
          id: fid.id || `F${idx + 1}`,
          design: { x: parseFloat(fid.x.toFixed(4)), y: parseFloat(fid.y.toFixed(4)) },
          machine: null,
          color: FID_COLORS[idx % FID_COLORS.length],
          confidence: fid.confidence,
        }))
      : [];

    if (singleFids.length === 1 && currentPads && currentPads.length > 0) {
      const f1 = singleFids[0].design;
      const sorted = [...currentPads].sort((a, b) => Math.hypot(b.x - f1.x, b.y - f1.y) - Math.hypot(a.x - f1.x, a.y - f1.y));
      const f2Pad = sorted[0];
      if (f2Pad) {
        singleFids.push({
          id: 'F2',
          design: { x: parseFloat(f2Pad.x.toFixed(4)), y: parseFloat(f2Pad.y.toFixed(4)) },
          machine: null,
          color: FID_COLORS[1],
          confidence: 0.8
        });
      }
    } else if (singleFids.length === 0) {
      if (currentPads && currentPads.length >= 2) {
        const xs = currentPads.map(p => p.x), ys = currentPads.map(p => p.y);
        const minX = Math.min(...xs), maxX = Math.max(...xs);
        const minY = Math.min(...ys), maxY = Math.max(...ys);
        const bl = [...currentPads].sort((a, b) => Math.hypot(a.x - minX, a.y - minY) - Math.hypot(b.x - minX, b.y - minY))[0];
        const tr = [...currentPads].filter(p => p !== bl).sort((a, b) => Math.hypot(a.x - maxX, a.y - maxY) - Math.hypot(b.x - maxX, b.y - maxY))[0];
        singleFids = [
          { id: "F1", design: { x: parseFloat(bl.x.toFixed(4)), y: parseFloat(bl.y.toFixed(4)) }, machine: null, color: "#2ea8ff", confidence: 0.85 },
          { id: "F2", design: { x: parseFloat(tr.x.toFixed(4)), y: parseFloat(tr.y.toFixed(4)) }, machine: null, color: "#8e2bff", confidence: 0.85 }
        ];
      } else if (outline && outline.minX !== undefined && outline.maxX !== undefined) {
        const ox1 = parseFloat((outline.minX + 3).toFixed(4));
        const oy1 = parseFloat((outline.minY + 3).toFixed(4));
        const ox2 = parseFloat((outline.maxX - 3).toFixed(4));
        const oy2 = parseFloat((outline.maxY - 3).toFixed(4));
        singleFids = [
          { id: "F1", design: { x: ox1, y: oy1 }, machine: null, color: "#2ea8ff", confidence: 0.8 },
          { id: "F2", design: { x: ox2, y: oy2 }, machine: null, color: "#8e2bff", confidence: 0.8 },
        ];
      } else {
        singleFids = [
          { id: "F1", design: { x: 5, y: 5 }, machine: null, color: "#2ea8ff", confidence: 0.5 },
          { id: "F2", design: { x: 45, y: 45 }, machine: null, color: "#8e2bff", confidence: 0.5 },
        ];
      }
    }

    return [{ id: 1, name: 'Board 1', fiducials: singleFids, xf: null }];
  };

  // Full re-initialisation for a given side: re-detects fiducials, replaces the fiducial
  // table, clears machine coords and the transform. Called on side-switch and on file load.
  const reinitSideState = useCallback((s, currentLayers) => {
    if (!currentLayers || currentLayers.length === 0) return;

    const { localFiducials: detected, railFiducials: detectedRail } =
      analyzeFiducialsWithRails(currentLayers, s, pads);

    setFiducialDetectionResult(detected.length > 0 ? detected : []);

    const newRailFids = detectedRail.map((fid, idx) => ({
      id: fid.id || `R${idx + 1}`,
      design: { x: parseFloat(fid.x.toFixed(4)), y: parseFloat(fid.y.toFixed(4)) },
      machine: null, color: RAIL_COLORS[idx % RAIL_COLORS.length], isRail: true,
    }));

    const isFlat = !panelInfo?.fromSr;
    const newBoards = buildPanelBoards(detected, panelInfo, isFlat, pads, boardOutline);
    setPanelBoards(newBoards);

    setPanelRailFiducials(newRailFids);
    setFidActiveId(newRailFids[0]?.id ?? (newBoards[0]?.fiducials?.[0]?.id ? `${newBoards[0].name}_${newBoards[0].fiducials[0].id}` : 'F1'));
    setXf(null);
    setPanelXf(null);
  }, [analyzeFiducialsWithRails, panelInfo, pads, boardOutline]);

  const changeSide = (s, skip = false) => {
    changeSideFn(s, layers, skip);
    reinitSideState(s, layers);
    setSelectedMm(null);
    setGeneratedPath(null);
    setSelectedPadIndices([]);
    setPadDistances([]);
    setMultiSelectMode(false);
  };

  const pickFiles = async (e) => handleFiles(e.target.files);
  const onDrop = async (e) => { e.preventDefault(); await handleFiles(e.dataTransfer.files); };

  async function handleFiles(fileList) {
    if (!fileList || fileList.length === 0) return;
    toast.info("Parsing Gerber files...");
    await new Promise(r => setTimeout(r, 20));

    try {
      const result = await parseFiles(fileList);
      if (!result) return;
      const { detectedFiducials, detectedRailFiducials, detectedPanelGrid, origins, pads: resPads, boardOutline: resOutline } = result;

      setFiducialDetectionResult(detectedFiducials);

      const autoRailFids = (detectedRailFiducials || []).map((fid, idx) => ({
        id: fid.id || `R${idx + 1}`,
        design: { x: parseFloat(fid.x.toFixed(4)), y: parseFloat(fid.y.toFixed(4)) },
        machine: null, color: RAIL_COLORS[idx % RAIL_COLORS.length], isRail: true,
      }));
      setPanelRailFiducials(autoRailFids);
      setFidActiveId(autoRailFids[0]?.id ?? null); // default arm to R1 on every Gerber load
      setPanelXf(null);

      const autoPanel = detectedPanelGrid || (detectedFiducials?.length >= 4 ? detectPanelFromFiducials(detectedFiducials) : null);
      const effectivePanelGrid = autoPanel ? {
        dimX: autoPanel.dimX || autoPanel.cols || 1,
        dimY: autoPanel.dimY || autoPanel.rows || 1,
        stepX: autoPanel.stepX != null ? autoPanel.stepX : 0,
        stepY: autoPanel.stepY != null ? autoPanel.stepY : 0,
        fromSr: !!detectedPanelGrid,
      } : null;

      const isFlatPanel = !detectedPanelGrid && (effectivePanelGrid && (effectivePanelGrid.dimX > 1 || effectivePanelGrid.dimY > 1));
      const boards = buildPanelBoards(detectedFiducials, effectivePanelGrid, isFlatPanel, resPads, resOutline);
      setPanelBoards(boards);
      _setActiveBoardIndex(0);
      setPanelInfo(effectivePanelGrid);
      setApplyXf(true);
      if (!autoRailFids.length && boards[0]?.fiducials?.[0]?.id) {
        setFidActiveId(`${boards[0].name}_${boards[0].fiducials[0].id}`);
      }

      if (origins && origins.length > 0) {
        const origin = { ...origins[0], id: 'O1' };
        setOriginCandidates(origins);
        setSelectedOrigin(origin);
        setPcbOriginOffset({ x: origin.x, y: origin.y });
      } else {
        setOriginCandidates([]);
      }

      setSelectedMm(null);
      setXf(null);
      if (!detectedPanelGrid) setApplyXf(false);
      setFidPickMode(false);
      queueMicrotask(() => { updateOverlay(); });

      const fidCount = (detectedFiducials?.length || 0) + (autoRailFids.length || 0);
      toast.success(`Gerber loaded: ${resPads?.length || 0} pads, ${fidCount} fiducials`);
    } catch (err) {
      console.error("Failed to parse Gerber files:", err);
      toast.error(`Gerber parse error: ${err.message || err}`);
    }
  }

  const NS = "http://www.w3.org/2000/svg";
  const getSvgEl = useCallback(() => document.querySelector(".viewer .canvas svg"), []);

  const getSvgGeom = useCallback(() => {
    const svgEl = getSvgEl(); if (!svgEl) return null;

    const vb = svgEl.getAttribute('viewBox'); if (!vb) return null;
    const [minX, minY, vbW, vbH] = vb.split(/\s+/).map(Number);

    const toMm = (val) => {
      if (!val) return null;
      const m = String(val).match(/^([\d.]+)\s*(mm|in|px)?$/i);
      if (!m) return null;
      const v = parseFloat(m[1]);
      const u = (m[2] || 'px').toLowerCase();
      if (u === 'mm') return v;
      if (u === 'in') return v * 25.4;
      if (u === 'px') return (v / 96) * 25.4;
      return null;
    };

    let mmPerUnit = 1;
    const wMm = toMm(svgEl.getAttribute('width'));
    if (wMm && vbW) mmPerUnit = wMm / vbW;
    else {
      const hMm = toMm(svgEl.getAttribute('height'));
      if (hMm && vbH) mmPerUnit = hMm / vbH;
    }

    return { svgEl, minX, minY, vbW, vbH, mmPerUnit };
  }, [getSvgEl]);

  function ensureGroup(id) {
    const svgEl = getSvgEl(); if (!svgEl) return null;
    let g = svgEl.querySelector('#' + id);
    if (!g) {
      g = document.createElementNS(NS, "g");
      g.setAttribute("id", id);
      g.setAttribute("pointer-events", "none");
      svgEl.appendChild(g);
    }
    while (g.firstChild) g.removeChild(g.firstChild);
    return g;
  }

  const inView = (u) => {
    if (!u || !u._vb) return false;
    const { minX, minY, vbW, vbH } = u._vb;
    return u.x >= minX && u.x <= (minX + vbW) && u.y >= minY && u.y <= (minY + vbH);
  }

  const drawCircle = (g, x, y, r, fill, stroke) => {
    const c1 = document.createElementNS(NS, "circle");
    c1.setAttribute("cx", x); c1.setAttribute("cy", y); c1.setAttribute("r", r * 1.2);
    c1.setAttribute("fill", fill); g.appendChild(c1);
    const c2 = document.createElementNS(NS, "circle");
    c2.setAttribute("cx", x); c2.setAttribute("cy", y); c2.setAttribute("r", r);
    c2.setAttribute("fill", "none"); c2.setAttribute("stroke", stroke); c2.setAttribute("stroke-width", r * 0.25);
    g.appendChild(c2);
  };

  const drawText = (g, x, y, text, size, fill = "#000", stroke = "#fff") => {
    const t = document.createElementNS(NS, "text");
    t.setAttribute("x", x); t.setAttribute("y", y);
    t.setAttribute("fill", fill); t.setAttribute("font-size", String(size));
    t.setAttribute("paint-order", "stroke"); t.setAttribute("stroke", stroke);
    t.setAttribute("stroke-width", String(size * 0.2)); t.textContent = String(text || '');
    g.appendChild(t);
  };

  const updateOverlay = useCallback(() => {
    const gm = ensureGroup("overlay-markers"); if (!gm) return;
    const svgEl = getSvgEl(); if (!svgEl) return;

    const geom = getSvgGeom(); if (!geom) return;

    const mmToCurrentUnits = (ptMm) => {
      // Y: FLIP — Gerber Y grows up, SVG Y grows down
      const yUnits = (2 * geom.minY + geom.vbH) - (ptMm.y / geom.mmPerUnit);
      // X: pcb-stackup mirrors the bottom SVG, so we mirror the coordinate to match
      const xRaw = ptMm.x / geom.mmPerUnit;
      const xUnits = side === 'bottom'
        ? (2 * geom.minX + geom.vbW) - xRaw
        : xRaw;
      return { x: xUnits, y: yUnits, r: 1 / geom.mmPerUnit, _vb: geom };
    };

    if (livePreview.isActive) {
      const glive = ensureGroup("overlay-live");

      livePreview.completedPads.forEach(pad => {
        const u = mmToCurrentUnits({ x: pad.x, y: pad.y });
        const completedCircle = document.createElementNS(NS, "circle");
        completedCircle.setAttribute("cx", u.x);
        completedCircle.setAttribute("cy", u.y);
        completedCircle.setAttribute("r", u.r * 0.8);
        completedCircle.setAttribute("fill", "rgba(40, 167, 69, 0.7)");
        completedCircle.setAttribute("stroke", "#28a745");
        completedCircle.setAttribute("stroke-width", u.r * 0.1);
        glive.appendChild(completedCircle);

        const checkmark = document.createElementNS(NS, "text");
        checkmark.setAttribute("x", u.x);
        checkmark.setAttribute("y", u.y + u.r * 0.3);
        checkmark.setAttribute("text-anchor", "middle");
        checkmark.setAttribute("font-size", u.r * 0.8);
        checkmark.setAttribute("fill", "white");
        checkmark.setAttribute("font-weight", "bold");
        checkmark.textContent = "✓";
        glive.appendChild(checkmark);
      });

      if (livePreview.currentPadIndex >= 0 && dispensingSequence[livePreview.currentPadIndex]) {
        const currentPad = dispensingSequence[livePreview.currentPadIndex];
        const u = mmToCurrentUnits({ x: currentPad.x, y: currentPad.y });

        const currentCircle = document.createElementNS(NS, "circle");
        currentCircle.setAttribute("cx", u.x);
        currentCircle.setAttribute("cy", u.y);
        currentCircle.setAttribute("r", u.r * 1.2);
        currentCircle.setAttribute("fill", "rgba(255, 193, 7, 0.8)");
        currentCircle.setAttribute("stroke", "#ffc107");
        currentCircle.setAttribute("stroke-width", u.r * 0.15);

        const animate = document.createElementNS(NS, "animate");
        animate.setAttribute("attributeName", "r");
        animate.setAttribute("values", `${u.r * 1.0};${u.r * 1.4};${u.r * 1.0}`);
        animate.setAttribute("dur", "1.5s");
        animate.setAttribute("repeatCount", "indefinite");
        currentCircle.appendChild(animate);

        glive.appendChild(currentCircle);

        const label = document.createElementNS(NS, "text");
        label.setAttribute("x", u.x);
        label.setAttribute("y", u.y - u.r * 1.8);
        label.setAttribute("text-anchor", "middle");
        label.setAttribute("font-size", u.r * 0.6);
        label.setAttribute("fill", "#dc3545");
        label.setAttribute("font-weight", "bold");
        label.textContent = "DISPENSING";
        glive.appendChild(label);
      }

      // Machine position crosshair is drawn by the dedicated rAF loop (updateCrosshairOverlay)
      // to avoid triggering a full overlay redraw on every position tick.
    } else {
      ensureGroup("overlay-live");
    }

    const activeRef = referencePoint || selectedOrigin;
    if (activeRef) {
      const prev = prevActiveRefLogRef.current;
      const hasChanged = !prev || prev.id !== activeRef.id || Math.abs(prev.x - activeRef.x) > 0.001 || Math.abs(prev.y - activeRef.y) > 0.001;

      if (hasChanged) {
        prevActiveRefLogRef.current = { ...activeRef };
      }
      const uh = mmToCurrentUnits({ x: activeRef.x, y: activeRef.y });
      const isOrigin = activeRef === selectedOrigin;
      const color = isOrigin ? "rgba(196, 42, 193, 1)" : (activeRef.color || "#2ea8ff");
      const label = isOrigin ? "ORIGIN" : `${activeRef.id || 'FIDUCIAL'}`;
      const size = uh.r * 1.5;
      const l1 = document.createElementNS(NS, "line");
      l1.setAttribute("x1", uh.x - size); l1.setAttribute("y1", uh.y);
      l1.setAttribute("x2", uh.x + size); l1.setAttribute("y2", uh.y);
      l1.setAttribute("stroke", color); l1.setAttribute("stroke-width", uh.r * 0.2);
      gm.appendChild(l1);

      const l2 = document.createElementNS(NS, "line");
      l2.setAttribute("x1", uh.x); l2.setAttribute("y1", uh.y - size);
      l2.setAttribute("x2", uh.x); l2.setAttribute("y2", uh.y + size);
      l2.setAttribute("stroke", color); l2.setAttribute("stroke-width", uh.r * 0.2);
      gm.appendChild(l2);

      drawCircle(gm, uh.x, uh.y, uh.r, isOrigin ? "rgba(0,180,0,0.25)" : hexToRgba(color, 0.25), color);
      drawText(gm, uh.x + uh.r * 1.6, uh.y - uh.r * 0.8, label, uh.r * 1.0, color);
    }

    if (selectedPadIndices.length > 0) {

      selectedPadIndices.forEach(idx => {
        const pad = pads[idx];
        if (!pad) return;

        const pt = { x: pad.x, y: pad.y };
        const u = mmToCurrentUnits(pt);
        if (!inView(u)) return;

        const r = u.r * (Math.max(pad.width || 1, pad.height || 1) * 0.6);
        const sel = document.createElementNS(NS, "circle");
        sel.setAttribute("cx", u.x); sel.setAttribute("cy", u.y);
        sel.setAttribute("r", r * 1.1);
        sel.setAttribute("fill", "none");
        sel.setAttribute("stroke", "#FFA500");
        sel.setAttribute("stroke-width", u.r * 0.3);
        sel.setAttribute("stroke-dasharray", "4,2");
        gm.appendChild(sel);

        drawText(gm, u.x + r, u.y - r, `#${idx + 1}`, r * 0.5, "#FFA500");
      });
    }

    if (selectedMm) {
      const origin = selectedOrigin;
      let searchCoords = selectedMm;

      if (origin) {
        searchCoords = {
          x: selectedMm.x + origin.x,
          y: selectedMm.y - origin.y
        };
      }

      const selectedPad = selectedMm.originalPad || pads.find(p => Math.abs(p.x - searchCoords.x) < 0.1 && Math.abs(p.y - searchCoords.y) < 0.1);
      if (selectedPad) {

        const markerCoords = { x: selectedPad.x, y: selectedPad.y };
        const u = mmToCurrentUnits(markerCoords);

        // Retrieve actual pad dimensions, if available (fallback to 0 so we just draw 1 dot if unknown)
        const padWidth = selectedPad.width || 0;
        const padHeight = selectedPad.height || 0;

        // Enhanced center marking with validation indicator
        const centerColor = selectedPad.centerValid ? "#00ff00" : "#ff6600";
        const centerCoords = mmToCurrentUnits(selectedMm);

        // Fix: Increase radius so it is actually visible to the user
        const absoluteDotRadius = 0.5 / geom.mmPerUnit;

        // Draw the highlight ring that the user is missing!
        const r = u.r * (Math.max(padWidth || 1, padHeight || 1) * 0.8);
        const sel = document.createElementNS(NS, "circle");
        sel.setAttribute("cx", u.x); sel.setAttribute("cy", u.y);
        sel.setAttribute("r", r * 1.5 + absoluteDotRadius * 2);
        sel.setAttribute("fill", "none");
        sel.setAttribute("stroke", "#ff00ff");
        sel.setAttribute("stroke-width", u.r * 0.3);
        sel.setAttribute("stroke-dasharray", "4,2");
        gm.appendChild(sel);

        const centerDot = document.createElementNS(NS, "circle");
        centerDot.setAttribute("cx", centerCoords.x);
        centerDot.setAttribute("cy", centerCoords.y);
        centerDot.setAttribute("r", absoluteDotRadius); // Visible dot
        centerDot.setAttribute("fill", centerColor);
        centerDot.setAttribute("stroke", "#ffffff");
        centerDot.setAttribute("stroke-width", absoluteDotRadius * 0.2); // Crisp border
        gm.appendChild(centerDot);

        if (showPasteDots) {
          const dotRadiusMm = nozzleDia * 0.4;
          const dotRadiusSvg = dotRadiusMm / geom.mmPerUnit;
          const spacingMm = dotRadiusMm * 2.5;
          const spacingSvg = spacingMm / geom.mmPerUnit;

          let dotsX = 1;
          let dotsY = 1;

          if (padWidth > 0 && padHeight > 0) {
            // Strictly calculate how many dot centers can fit within the pad's inner bounds
            const availableXMm = padWidth - (dotRadiusMm * 2);
            const availableYMm = padHeight - (dotRadiusMm * 2);

            dotsX = availableXMm >= 0 ? Math.floor(availableXMm / spacingMm) + 1 : 1;
            dotsY = availableYMm >= 0 ? Math.floor(availableYMm / spacingMm) + 1 : 1;
          }

          const startX = centerCoords.x - ((dotsX - 1) * spacingSvg) / 2;
          const startY = centerCoords.y - ((dotsY - 1) * spacingSvg) / 2;

          let dotIndex = 1;
          for (let row = 0; row < dotsY; row++) {
            for (let col = 0; col < dotsX; col++) {
              const dotX = startX + col * spacingSvg;
              const dotY = startY + row * spacingSvg;

              const pasteCircle = document.createElementNS(NS, "circle");
              pasteCircle.setAttribute("cx", dotX);
              pasteCircle.setAttribute("cy", dotY);
              pasteCircle.setAttribute("r", dotRadiusSvg);
              pasteCircle.setAttribute("fill", "rgba(0, 255, 0, 0.7)");
              pasteCircle.setAttribute("stroke", "#00ff00ff");
              pasteCircle.setAttribute("stroke-width", dotRadiusSvg * 0.1);
              gm.appendChild(pasteCircle);

              const dotText = document.createElementNS(NS, "text");
              dotText.setAttribute("x", dotX);
              dotText.setAttribute("y", dotY + dotRadiusSvg * 0.25);
              dotText.setAttribute("text-anchor", "middle");
              dotText.setAttribute("font-size", dotRadiusSvg * 0.8);
              dotText.setAttribute("fill", "#ffffff");
              dotText.setAttribute("font-weight", "bold");
              dotText.textContent = dotIndex++;
              gm.appendChild(dotText);
            }
          }
        }
      }
    }

    if (dispensingSequence && dispensingSequence.length > 0 && selectedPadIndices.length > 0) {
      const gs = ensureGroup("overlay-sequence");
      if (activeRef) {
        const start = mmToCurrentUnits({ x: activeRef.x, y: activeRef.y });
        const end = mmToCurrentUnits({ x: dispensingSequence[0].x, y: dispensingSequence[0].y });

        const line = document.createElementNS(NS, "line");
        line.setAttribute("x1", start.x); line.setAttribute("y1", start.y);
        line.setAttribute("x2", end.x); line.setAttribute("y2", end.y);

        line.setAttribute("stroke", "#ccff00");
        line.setAttribute("stroke-width", start.r * 0.5);
        line.setAttribute("stroke-opacity", "0.8");
        gs.appendChild(line);
      }

      if (dispensingSequence.length > 1) {
        for (let i = 0; i < dispensingSequence.length - 1; i++) {
          const p1 = dispensingSequence[i];
          const p2 = dispensingSequence[i + 1];

          const start = mmToCurrentUnits({ x: p1.x, y: p1.y });
          const end = mmToCurrentUnits({ x: p2.x, y: p2.y });

          const line = document.createElementNS(NS, "line");
          line.setAttribute("x1", start.x); line.setAttribute("y1", start.y);
          line.setAttribute("x2", end.x); line.setAttribute("y2", end.y);

          line.setAttribute("stroke", "#ccff00");
          line.setAttribute("stroke-width", start.r * 0.5);
          line.setAttribute("stroke-opacity", "0.8");
          gs.appendChild(line);
        }
      }
    } else {
      ensureGroup("overlay-sequence");
    }

    if (generatedPath && activeRef && (selectedMm || multiSelectMode)) {
      const gp = ensureGroup("overlay-path");

      generatedPath.segments.forEach((segment, idx) => {
        const start = mmToCurrentUnits(segment.start);
        const end = mmToCurrentUnits(segment.end);

        const line = document.createElementNS(NS, "line");
        line.setAttribute("x1", start.x); line.setAttribute("y1", start.y);
        line.setAttribute("x2", end.x); line.setAttribute("y2", end.y);

        const color = segment.type === 'lift' ? '#00ff00' :
          segment.type === 'travel' ? '#00ccff' :
            segment.type === 'lower' ? '#ff9900' : '#ffff00';

        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", start.r * 0.6);

        line.setAttribute("stroke-dasharray", segment.type === 'travel' ? "4,2" : "none");
        line.setAttribute("stroke-linecap", "round");
        line.setAttribute("opacity", "0.9");
        gp.appendChild(line);
      });

      if (generatedPath.points) {
        generatedPath.points.forEach((point, idx) => {
          if (point.type === 'waypoint') {
            const up = mmToCurrentUnits(point);
            drawCircle(gp, up.x, up.y, up.r * 0.5, "rgba(255,255,0,0.5)", "#ffff00");
          }
        });
      }

      if (selectedMm && generatedPath.totalDistance !== undefined) {
        const start = mmToCurrentUnits({ x: activeRef.x, y: activeRef.y });
        const end = mmToCurrentUnits(selectedMm);
        const midX = (start.x + end.x) / 2, midY = (start.y + end.y) / 2 - start.r * 0.6;
        drawText(gp, midX, midY, `${generatedPath.totalDistance.toFixed(3)} mm`, start.r * 1.2, "#222", "#fffb");
      }
    } else {
      ensureGroup("overlay-path");
    }

    if (!multiSelectMode && activeRef && selectedMm) {
      const uh = mmToCurrentUnits({ x: activeRef.x, y: activeRef.y });
      const origin = selectedOrigin;
      let searchCoords = selectedMm;
      if (origin) {
        searchCoords = {
          x: selectedMm.x + origin.x,
          y: selectedMm.y - origin.y
        };
      }
      const uf = mmToCurrentUnits(selectedMm);
      const line = document.createElementNS(NS, "line");
      line.setAttribute("x1", uh.x);
      line.setAttribute("y1", uh.y);
      line.setAttribute("x2", uf.x);
      line.setAttribute("y2", uf.y);
      line.setAttribute("stroke", "#ff0");
      line.setAttribute("stroke-width", uh.r * 0.15);
      line.setAttribute("stroke-dasharray", `${uh.r * 0.8},${uh.r * 0.6}`);
      gm.appendChild(line);

      const dx = selectedMm.x - activeRef.x;
      const dy = selectedMm.y - activeRef.y;
      const dist = Math.hypot(dx, dy);
      const midX = (uh.x + uf.x) / 2, midY = (uh.y + uf.y) / 2 - uh.r * 0.6;
      drawText(gm, midX, midY, `${dist.toFixed(3)} mm`, uh.r * 1.2, "#222", "#fffb");
    }

    const gf = ensureGroup("overlay-fids");
    panelBoards.forEach((board, bIdx) => {
      const isBoardActive = bIdx === activeBoardIndexState;
      board.fiducials.forEach(f => {
        if (!f.design) return;
        if (activeRef && f.id === activeRef.id && isBoardActive) return;

        const u = mmToCurrentUnits(f.design);
        if (u.x >= geom.minX && u.x <= (geom.minX + geom.vbW) &&
          u.y >= geom.minY && u.y <= (geom.minY + geom.vbH)) {

          const opacity = isBoardActive ? 0.20 : 0.05;
          const label = isBoardActive ? f.id : `${board.name} ${f.id}`;

          drawCircle(gf, u.x, u.y, u.r, hexToRgba(f.color, opacity), f.color);
        }
      });
    });

    // Draw Gerber-detected fiducials — both sides (mmToCurrentUnits handles bottom X-mirror)
    const ggf = ensureGroup("overlay-gerber-fids");
    if (fiducialDetectionResult && fiducialDetectionResult.length > 0) {
      fiducialDetectionResult.forEach((fid) => {
        const u = mmToCurrentUnits({ x: fid.x, y: fid.y });
        const fidColor = '#00e5ff';
        const ringR = u.r * 1.5;
        const crossSize = u.r * 2.2;

        const ring = document.createElementNS(NS, 'circle');
        ring.setAttribute('cx', u.x); ring.setAttribute('cy', u.y);
        ring.setAttribute('r', ringR);
        ring.setAttribute('fill', 'rgba(0,229,255,0.15)');
        ring.setAttribute('stroke', fidColor);
        ring.setAttribute('stroke-width', u.r * 0.2);
        ggf.appendChild(ring);

        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('cx', u.x); dot.setAttribute('cy', u.y);
        dot.setAttribute('r', u.r * 0.3);
        dot.setAttribute('fill', fidColor);
        ggf.appendChild(dot);

        const hLine = document.createElementNS(NS, 'line');
        hLine.setAttribute('x1', u.x - crossSize); hLine.setAttribute('y1', u.y);
        hLine.setAttribute('x2', u.x + crossSize); hLine.setAttribute('y2', u.y);
        hLine.setAttribute('stroke', fidColor); hLine.setAttribute('stroke-width', u.r * 0.15);
        ggf.appendChild(hLine);

        const vLine = document.createElementNS(NS, 'line');
        vLine.setAttribute('x1', u.x); vLine.setAttribute('y1', u.y - crossSize);
        vLine.setAttribute('x2', u.x); vLine.setAttribute('y2', u.y + crossSize);
        vLine.setAttribute('stroke', fidColor); vLine.setAttribute('stroke-width', u.r * 0.15);
        ggf.appendChild(vLine);

        drawText(ggf, u.x + u.r * 2.4, u.y - u.r * 0.6, fid.id, u.r * 1.0, fidColor, 'rgba(0,0,0,0.7)');
      });
    }

    // Draw panel rail fiducials — same crosshair style as local fiducials, orange colour
    const ggr = ensureGroup("overlay-rail-fids");
    if (panelRailFiducials.length > 0) {
      panelRailFiducials.forEach(fid => {
        if (!fid.design) return;
        const u = mmToCurrentUnits({ x: fid.design.x, y: fid.design.y });
        const color = fid.color || '#ff9800';
        const ringR = u.r * 1.5;
        const crossSize = u.r * 2.2;

        const ring = document.createElementNS(NS, 'circle');
        ring.setAttribute('cx', u.x); ring.setAttribute('cy', u.y);
        ring.setAttribute('r', ringR);
        ring.setAttribute('fill', 'rgba(255,152,0,0.15)');
        ring.setAttribute('stroke', color);
        ring.setAttribute('stroke-width', u.r * 0.2);
        ggr.appendChild(ring);

        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('cx', u.x); dot.setAttribute('cy', u.y);
        dot.setAttribute('r', u.r * 0.3);
        dot.setAttribute('fill', color);
        ggr.appendChild(dot);

        const hLine = document.createElementNS(NS, 'line');
        hLine.setAttribute('x1', u.x - crossSize); hLine.setAttribute('y1', u.y);
        hLine.setAttribute('x2', u.x + crossSize); hLine.setAttribute('y2', u.y);
        hLine.setAttribute('stroke', color); hLine.setAttribute('stroke-width', u.r * 0.15);
        ggr.appendChild(hLine);

        const vLine = document.createElementNS(NS, 'line');
        vLine.setAttribute('x1', u.x); vLine.setAttribute('y1', u.y - crossSize);
        vLine.setAttribute('x2', u.x); vLine.setAttribute('y2', u.y + crossSize);
        vLine.setAttribute('stroke', color); vLine.setAttribute('stroke-width', u.r * 0.15);
        ggr.appendChild(vLine);

        drawText(ggr, u.x + u.r * 2.4, u.y - u.r * 0.6, `${fid.id} (Rail)`, u.r * 1.0, color, 'rgba(0,0,0,0.7)');
      });
    }

    if (selectedOrigin) {
      const go = ensureGroup("overlay-origin");
      const uo = mmToCurrentUnits({ x: selectedOrigin.x, y: selectedOrigin.y });

      const size = uo.r * 1.5;
      const cross1 = document.createElementNS(NS, "line");
      cross1.setAttribute("x1", uo.x - size); cross1.setAttribute("y1", uo.y);
      cross1.setAttribute("x2", uo.x + size); cross1.setAttribute("y2", uo.y);
      cross1.setAttribute("stroke", "#ff4500"); cross1.setAttribute("stroke-width", uo.r * 0.3);
      go.appendChild(cross1);

      const cross2 = document.createElementNS(NS, "line");
      cross2.setAttribute("x1", uo.x); cross2.setAttribute("y1", uo.y - size);
      cross2.setAttribute("x2", uo.x); cross2.setAttribute("y2", uo.y + size);
      cross2.setAttribute("stroke", "#ff4500"); cross2.setAttribute("stroke-width", uo.r * 0.3);
      go.appendChild(cross2);

      drawCircle(go, uo.x, uo.y, uo.r * 0.8, "rgba(255,69,0,0.15)", "#ff4500");
      drawText(go, uo.x + uo.r * 1.8, uo.y - uo.r * 0.8, "ORIGIN (0,0)", uo.r * 1.0, "#ff4500");
    } else {
      ensureGroup("overlay-origin");
    }

    if (xf) {
      const grect = ensureGroup("overlay-ghost");

      // Fix: Draw the actual board outline in DESIGN SPACE (no machine transform).
      // The xf transform is design→machine. The SVG viewer is in design space.
      // Applying xf here shifts the overlay by the full machine offset (~70mm) — wrong!
      let boardCorners;
      if (boardOutline) {
        const { minX, minY, width, height } = boardOutline;
        boardCorners = [
          { x: minX, y: minY },
          { x: minX + width, y: minY },
          { x: minX + width, y: minY + height },
          { x: minX, y: minY + height },
        ];
      } else {
        // Fallback: use viewBox corners in design mm (no transform applied)
        boardCorners = [
          { x: geom.minX * geom.mmPerUnit, y: geom.minY * geom.mmPerUnit },
          { x: (geom.minX + geom.vbW) * geom.mmPerUnit, y: geom.minY * geom.mmPerUnit },
          { x: (geom.minX + geom.vbW) * geom.mmPerUnit, y: (geom.minY + geom.vbH) * geom.mmPerUnit },
          { x: geom.minX * geom.mmPerUnit, y: (geom.minY + geom.vbH) * geom.mmPerUnit },
        ];
      }

      const poly = document.createElementNS(NS, "polyline");
      // Map design-space mm → SVG display units (no xf applied)
      const pts = boardCorners.map(mmToCurrentUnits).map(u => `${u.x},${u.y}`).join(" ");
      poly.setAttribute("points", pts + " " + pts.split(" ")[0]);
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", "#00c4ff");
      poly.setAttribute("stroke-width", (1 / geom.mmPerUnit) * 0.25);
      poly.setAttribute("stroke-dasharray", "6,6");
      grect.appendChild(poly);
    } else {
      ensureGroup("overlay-ghost");
    }

    // ── Component Body & Glue Perimeter Overlays on Main PCB SVG ──────────
    const gc = ensureGroup("overlay-components");
    if (gc && Array.isArray(componentOverlays) && componentOverlays.length > 0) {
      const strokeBase = (1 / geom.mmPerUnit);
      for (const comp of componentOverlays) {
        if (typeof comp.x !== 'number' || typeof comp.y !== 'number') continue;
        const src = String(comp.sizeSource || '').toLowerCase();
        // Color-code component body by data source / size confidence
        const bodyColor = comp.isSelected
          ? '#ffffff'
          : (src === 'silkscreen' || src === 'manual_group')
            ? '#d500f9'
            : (src === 'estimate')
              ? '#ffab00'
              : '#00e5ff';

        // 1. Draw Component Body Fill + Outline (with inline fallback so a label never renders without a box)
        const makeFallbackBox = (extraMargin = 0) => {
          const fw = Math.max(0.4, (Number.isFinite(comp.width) && comp.width > 0.05 ? comp.width : 1.6) + extraMargin * 2);
          const fh = Math.max(0.4, (Number.isFinite(comp.height) && comp.height > 0.05 ? comp.height : 0.8) + extraMargin * 2);
          const rad = ((Number.isFinite(Number(comp.rotation)) ? Number(comp.rotation) : 0) * Math.PI) / 180;
          const c = Math.cos(rad), s = Math.sin(rad);
          const fRot = (dx, dy) => ({ dx: dx * c - dy * s, dy: dx * s + dy * c });
          return [fRot(-fw / 2, -fh / 2), fRot(fw / 2, -fh / 2), fRot(fw / 2, fh / 2), fRot(-fw / 2, fh / 2), fRot(-fw / 2, -fh / 2)];
        };
        const hasSpan = (arr) => {
          if (!arr || arr.length < 2) return false;
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          for (const p of arr) {
            if (p.dx < minX) minX = p.dx;
            if (p.dx > maxX) maxX = p.dx;
            if (p.dy < minY) minY = p.dy;
            if (p.dy > maxY) maxY = p.dy;
          }
          return (maxX - minX) > 0.05 && (maxY - minY) > 0.05;
        };
        const rawValidBody = Array.isArray(comp.bodyOffsets)
          ? comp.bodyOffsets.filter(pt => pt && Number.isFinite(pt.dx) && Number.isFinite(pt.dy))
          : [];
        const validBody = (rawValidBody.length >= 3 && hasSpan(rawValidBody)) ? rawValidBody : makeFallbackBox(0);
        if (validBody.length >= 3) {
          const pts = validBody
            .map(pt => mmToCurrentUnits({ x: comp.x + pt.dx, y: comp.y + pt.dy }))
            .map(u => `${u.x},${u.y}`)
            .join(' ');
          const poly = document.createElementNS(NS, "polygon");
          poly.setAttribute("points", pts);
          poly.setAttribute("fill", bodyColor);
          poly.setAttribute("fill-opacity", comp.isSelected ? "0.28" : "0.18");
          poly.setAttribute("stroke", bodyColor);
          poly.setAttribute("stroke-width", strokeBase * (comp.isSelected ? 0.16 : 0.10));
          poly.setAttribute("pointer-events", "none");
          gc.appendChild(poly);
        }

        // 2. Draw Outer Glue Dispensing Perimeter Path
        const rawValidGlue = Array.isArray(comp.glueOffsets)
          ? comp.glueOffsets.filter(pt => pt && Number.isFinite(pt.dx) && Number.isFinite(pt.dy))
          : [];
        const validGlue = (rawValidGlue.length >= 2 && hasSpan(rawValidGlue)) ? rawValidGlue : makeFallbackBox(0.25);
        if (validGlue.length >= 2) {
          const glueColor = comp.hasCollision ? '#ff1744' : (comp.isSelected ? '#ffffff' : '#00e676');
          let dStr = '';
          validGlue.forEach((pt, idx) => {
            const u = mmToCurrentUnits({ x: comp.x + pt.dx, y: comp.y + pt.dy });
            dStr += `${(idx === 0 || pt.penUp) ? 'M' : 'L'} ${u.x} ${u.y} `;
          });
          const path = document.createElementNS(NS, "path");
          path.setAttribute("d", dStr.trim());
          path.setAttribute("fill", "none");
          path.setAttribute("stroke", glueColor);
          path.setAttribute("stroke-width", strokeBase * (comp.isSelected || comp.hasCollision ? 0.20 : 0.13));
          path.setAttribute("stroke-linecap", "round");
          path.setAttribute("stroke-linejoin", "round");
          path.setAttribute("pointer-events", "none");
          gc.appendChild(path);
        }

        // 3. Draw Component Ref Label
        if (comp.id) {
          const uc = mmToCurrentUnits({ x: comp.x, y: comp.y });
          const lbl = document.createElementNS(NS, "text");
          lbl.setAttribute("x", uc.x);
          lbl.setAttribute("y", uc.y);
          lbl.setAttribute("fill", bodyColor);
          lbl.setAttribute("font-size", Math.max(strokeBase * 0.45, Math.min(strokeBase * 1.1, strokeBase * Math.min(comp.width || 1.5, comp.height || 1.2) * 0.5)));
          lbl.setAttribute("font-family", "monospace");
          lbl.setAttribute("font-weight", "bold");
          lbl.setAttribute("text-anchor", "middle");
          lbl.setAttribute("dominant-baseline", "central");
          lbl.setAttribute("pointer-events", "none");
          lbl.textContent = comp.id;
          gc.appendChild(lbl);
        }
      }
    }
    // livePreview.machinePosition removed from deps — crosshair drawn separately via rAF
  }, [multiSelectMode, selectedMm, fiducials, xf, selectedOrigin, generatedPath, pads, getSvgEl, getSvgGeom, livePreview.isActive, livePreview.currentPadIndex, livePreview.completedPads, dispensingSequence, showPasteDots, nozzleDia, side, boardOutline, fiducialDetectionResult, componentOverlays]);

  const hexToRgba = (hex, a = 0.3) => {
    const h = hex.replace("#", "");
    const bigint = parseInt(h, 16);
    const r = (bigint >> 16) & 255, g = (bigint >> 8) & 255, b = bigint & 255;
    return `rgba(${r},${g},${b},${a})`;
  };

  useEffect(() => { updateOverlay(); }, [updateOverlay]);
  useEffect(() => { updateOverlay(); }, [panelRailFiducials]);

  // ── Standalone machine-position crosshair ──────────────────────────────────
  // This runs on a rAF loop independently of React state so the nozzle crosshair
  // updates smoothly without triggering any re-renders or SVG overlay rebuilds.
  const crosshairRafRef = useRef(null);
  useEffect(() => {
    const NS_SVG = "http://www.w3.org/2000/svg";
    let hLine, vLine, centerDot;

    const ensureCrosshairEls = (g) => {
      if (!hLine || !g.contains(hLine)) {
        hLine = document.createElementNS(NS_SVG, "line"); hLine.id = "__mpos_h"; g.appendChild(hLine);
        vLine = document.createElementNS(NS_SVG, "line"); vLine.id = "__mpos_v"; g.appendChild(vLine);
        centerDot = document.createElementNS(NS_SVG, "circle"); centerDot.id = "__mpos_c"; g.appendChild(centerDot);
        [hLine, vLine].forEach(el => { el.setAttribute("stroke", "#007bff"); el.setAttribute("stroke-linecap", "round"); });
        centerDot.setAttribute("fill", "#007bff");
      }
    };

    const hideCrosshair = () => {
      [hLine, vLine, centerDot].forEach(el => el && el.setAttribute("display", "none"));
    };

    const tick = () => {
      crosshairRafRef.current = requestAnimationFrame(tick);
      const pos = machinePosRef.current;
      const svgEl = document.querySelector(".viewer .canvas svg");
      if (!pos || !svgEl) { hideCrosshair(); return; }

      const vbAttr = svgEl.getAttribute("viewBox");
      const wAttr = svgEl.getAttribute("width");
      if (!vbAttr || !wAttr) return;
      const [minX, minY, vbW, vbH] = vbAttr.split(" ").map(Number);

      const toMm = (v) => {
        const n = parseFloat(v);
        if (!v || isNaN(n)) return null;
        if (String(v).includes("mm")) return n;
        if (String(v).includes("in")) return n * 25.4;
        return null;
      };
      const wMm = toMm(wAttr);
      if (!wMm) return;
      const mmPerUnit = wMm / vbW;

      const isSideBottom = side === "bottom";
      const xRaw = pos.x / mmPerUnit;
      const xU = isSideBottom ? (2 * minX + vbW) - xRaw : xRaw;
      const yU = (2 * minY + vbH) - (pos.y / mmPerUnit);
      const r = 1 / mmPerUnit;
      const cross = r * 0.8;
      const sw = r * 0.1;

      const glive = svgEl.querySelector("#overlay-live") || svgEl;
      ensureCrosshairEls(glive);

      hLine.setAttribute("x1", xU - cross); hLine.setAttribute("y1", yU);
      hLine.setAttribute("x2", xU + cross); hLine.setAttribute("y2", yU);
      hLine.setAttribute("stroke-width", sw); hLine.setAttribute("display", "");

      vLine.setAttribute("x1", xU); vLine.setAttribute("y1", yU - cross);
      vLine.setAttribute("x2", xU); vLine.setAttribute("y2", yU + cross);
      vLine.setAttribute("stroke-width", sw); vLine.setAttribute("display", "");

      centerDot.setAttribute("cx", xU); centerDot.setAttribute("cy", yU);
      centerDot.setAttribute("r", r * 0.2); centerDot.setAttribute("display", "");
    };

    crosshairRafRef.current = requestAnimationFrame(tick);
    return () => { if (crosshairRafRef.current) cancelAnimationFrame(crosshairRafRef.current); };
  }, [side]); // re-init only when side (bottom/top) changes

  useEffect(() => {
    const refPoint = referencePoint || selectedOrigin;
    if (refPoint && pads.length > 0) {
      const distances = pads.map(pad => {
        const trueCenterY = pad.y;
        let dx, dy;
        if (refPoint === selectedOrigin) {
          dx = pad.x - selectedOrigin.x;
          dy = trueCenterY - selectedOrigin.y;
        } else {
          dx = pad.x - refPoint.x;
          dy = trueCenterY - refPoint.y;
        }

        const dist = Math.hypot(dx, dy);

        return {
          ...pad,
          distance: dist,
          dx,
          dy,
          transformedX: pad.x - (selectedOrigin?.x || 0),
          transformedY: trueCenterY - (selectedOrigin?.y || 0),
          trueCenterY: trueCenterY
        };
      });
      setPadDistances(distances);
    } else {
      setPadDistances(pads);
    }
  }, [referencePoint, selectedOrigin, pads]);

  useEffect(() => {
    const refPoint = referencePoint || selectedOrigin;
    if (refPoint && selectedMm) {
      const path = generatePath(refPoint, selectedMm, pads, {
        pathType,
        avoidPads: pathType !== 'direct',
        safeHeight: 2
      });
      setGeneratedPath(path);
    } else {
      setGeneratedPath(null);
    }
  }, [referencePoint, selectedOrigin, selectedMm, pads, pathType]);

  useEffect(() => {
    const refPoint = referencePoint || selectedOrigin;

    const rawPads = selectedPadIndices.length > 0
      ? selectedPadIndices.map(i => pads[i]).filter(Boolean)
      : pads;

    // Group copper flashes by refdes → one outline per COMPONENT (not per pad).
    // VO1/Q1 multi-pad footprints become a single bbox around all their pads.
    const padsToUse = groupPadsIntoComponents(rawPads);

    if (refPoint && padsToUse.length > 0) {
      if (useSafePathPlanning) {
        const safeSeq = safePathPlanner.calculateSafeSequence(refPoint, padsToUse, boardOutline, componentHeights);
        setSafeSequence(safeSeq);
        setDispensingSequence(safeSeq);

        let segments = [];
        safeSeq.forEach(pad => {
          if (pad.safePath && pad.safePath.segments) {
            segments.push(...pad.safePath.segments);
          }
        });
        setGeneratedPath({ segments });

        const stats = {
          totalPads: safeSeq.length,
          totalDistance: safeSeq.reduce((sum, pad) => sum + (pad.pathDistance || 0), 0).toFixed(3),
          estimatedTime: Math.ceil(safeSeq.length * 3 + safeSeq.reduce((sum, pad) => sum + (pad.pathDistance || 0), 0) / 50),
          averageDistance: safeSeq.length > 0 ? (safeSeq.reduce((sum, pad) => sum + (pad.pathDistance || 0), 0) / safeSeq.length).toFixed(3) : "0.000",
          safePathsUsed: safeSeq.filter(p => !p.requiresHighClearance).length,
          highClearancePaths: safeSeq.filter(p => p.requiresHighClearance).length
        };
        setJobStatistics(stats);
      } else {
        // Outline mode: never expand into sub-dots (that would outline each pad fragment)
        const sequence = dispensingSequencer.calculateOptimalSequence(refPoint, padsToUse, {
          nozzleDia: parseFloat(nozzleDia) || 0.8,
          enableMultiDot: false
        });
        setDispensingSequence(sequence);
        setSafeSequence([]);

        let segments = [];
        let curr = refPoint;
        sequence.forEach(pad => {
          segments.push({
            start: { x: curr.x, y: curr.y, z: 0 },
            end: { x: pad.x, y: pad.y, z: 0 },
            type: 'travel'
          });
          curr = pad;
        });
        setGeneratedPath({ segments });

        const stats = dispensingSequencer.calculateJobStatistics(refPoint, sequence);
        setJobStatistics(stats);
      }
    } else {
      setDispensingSequence([]);
      setSafeSequence([]);
      setJobStatistics(null);
    }
  }, [referencePoint, selectedOrigin, pads, selectedPadIndices, dispensingSequencer, safePathPlanner, useSafePathPlanning, boardOutline, componentHeights]);

  const getEventMm = (evt) => {
    const svgEl = getSvgEl(); if (!svgEl) return null;
    const geom = getSvgGeom(); if (!geom) return null;
    const pt = svgEl.createSVGPoint(); pt.x = evt.clientX; pt.y = evt.clientY;
    const innerNode = svgEl.querySelector('g') || svgEl;
    const ctm = innerNode.getScreenCTM(); if (!ctm) return null;
    const local = pt.matrixTransform(ctm.inverse());

    // Y: inverse of the Y-flip applied in mmToCurrentUnits
    const mmY = (2 * geom.minY + geom.vbH - local.y) * geom.mmPerUnit;
    // X: inverse of the bottom X-mirror applied in mmToCurrentUnits
    const mmX = side === 'bottom'
      ? (2 * geom.minX + geom.vbW - local.x) * geom.mmPerUnit
      : local.x * geom.mmPerUnit;
    return { x: mmX, y: mmY };
  };

  function isClickInsidePad(clickMm) {
    if (pads.length === 0) {
      console.warn('No pads loaded. Please select a paste layer from the dropdown.');
      return null;
    }

    let bestMatch = null;
    let minDistance = Infinity;

    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      const halfWidth = (pad.width || 1) / 2;
      const halfHeight = (pad.height || 1) / 2;

      const distanceToCenter = Math.hypot(clickMm.x - pad.x, clickMm.y - pad.y);

      const withinBounds = clickMm.x >= pad.x - halfWidth &&
        clickMm.x <= pad.x + halfWidth &&
        clickMm.y >= pad.y - halfHeight &&
        clickMm.y <= pad.y + halfHeight;

      if (withinBounds && distanceToCenter < minDistance) {
        minDistance = distanceToCenter;
        bestMatch = {
          pad: i,
          pos: {
            x: pad.x,
            y: pad.y,
            width: pad.width,
            height: pad.height,
            centerValid: pad.centerValid,
            centerMethod: pad.centerMethod
          },
          distanceToCenter
        };
      }
    }

    return bestMatch;
  }

  const [dragFid, setDragFid] = useState(null);

  const handleFiducialMouseDown = (e) => {
    if (!fidPickMode) return;

    const svgEl = getSvgEl();
    if (!svgEl) return;

    const mm = getEventMm(e); if (!mm) return;

    let targetId = null;
    let targetIsRail = false;
    let best = { id: null, d: Infinity, isRail: false };

    // Check local fiducials
    for (const f of fiducials) {
      if (!f.design) continue;
      const d = Math.hypot(f.design.x - mm.x, f.design.y - mm.y);
      if (d < best.d) best = { id: f.id, d, isRail: false };
    }

    // Check rail fiducials
    for (const f of panelRailFiducials) {
      if (!f.design) continue;
      const d = Math.hypot(f.design.x - mm.x, f.design.y - mm.y);
      if (d < best.d) best = { id: f.id, d, isRail: true };
    }

    if (best.d <= 2) {
      targetId = best.id;
      targetIsRail = best.isRail;
    } else if (fidActiveId) {
      targetId = fidActiveId;
      targetIsRail = panelRailFiducials.some(f => f.id === fidActiveId);
    }

    if (targetId) {
      if (targetIsRail) {
        setPanelRailFiducials(prev => prev.map(f => f.id === targetId ? { ...f, design: mm } : f));
      } else {
        setFiducials(prev => prev.map(f => f.id === targetId ? { ...f, design: mm } : f));
      }
      setDragFid(targetId);
    }
  };

  // Effect to handle global mouse move/up for dragging (local + rail fiducials)
  useEffect(() => {
    if (!fidPickMode) return;

    const onMove = (e) => {
      if (!dragFid) return;
      const mm = getEventMm(e); if (!mm) return;
      const isRail = panelRailFiducials.some(f => f.id === dragFid);
      if (isRail) {
        setPanelRailFiducials(prev => prev.map(f => f.id === dragFid ? { ...f, design: mm } : f));
      } else {
        setFiducials(prev => prev.map(f => f.id === dragFid ? { ...f, design: mm } : f));
      }
    };

    const onUp = () => setDragFid(null);

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);

    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [fidPickMode, dragFid, fiducials, panelRailFiducials, getSvgEl]);

  useEffect(() => {
    const svgEl = document.querySelector(".viewer .canvas svg");
    if (!svgEl) return;

    const obs = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "attributes" && m.attributeName === "viewBox") {
          updateOverlay();
          break;
        }
      }
    });

    obs.observe(svgEl, { attributes: true, attributeFilter: ["viewBox"] });
    return () => obs.disconnect();
  }, [svg, updateOverlay]);

  // Update overlay when origin changes
  useEffect(() => {
    if (selectedOrigin) {
      const prev = prevOriginLogRef.current;
      const hasChanged = !prev || Math.abs(prev.x - selectedOrigin.x) > 0.001 || Math.abs(prev.y - selectedOrigin.y) > 0.001;

      if (hasChanged) {
        prevOriginLogRef.current = { ...selectedOrigin };
        setTimeout(() => updateOverlay(), 300);
      }
    }
  }, [selectedOrigin, updateOverlay]);

  const handleCanvasClick = useCallback((evt) => {
    if (fidPickMode) return;

    const mm = getEventMm(evt);
    if (!mm) return;

    const boundsSvg = getSvgEl();
    const geom = getSvgGeom();
    if (geom) {
      const widthMm = geom.vbW * geom.mmPerUnit;
      const heightMm = geom.vbH * geom.mmPerUnit;
      if (mm.x < 0 || mm.x > widthMm || mm.y < 0 || mm.y > heightMm) {
        return;
      }
    }

    const hit = isClickInsidePad(mm);

    if (!hit) {
      if (!multiSelectMode) {
        setSelectedMm(null);
        setSelectedPadIndices([]);
      }
      return;
    }

    if (multiSelectMode) {
      setSelectedPadIndices(prev => {
        if (prev.includes(hit.pad)) {
          return prev.filter(i => i !== hit.pad);
        } else {
          return [...prev, hit.pad];
        }
      });
      return;
    }

    // Clear previous multi-selection
    setSelectedPadIndices([hit.pad]);

    // Transform pad coordinates relative to origin
    const origin = selectedOrigin;
    let padCenter;

    if (origin) {
      padCenter = {
        x: hit.pos.x,
        y: hit.pos.y,
        centerValid: hit.pos.centerValid,
        centerMethod: hit.pos.centerMethod,
        originalPad: pads[hit.pad]
      };
    } else {
      padCenter = {
        x: hit.pos.x,
        y: hit.pos.y,
        centerValid: hit.pos.centerValid,
        centerMethod: hit.pos.centerMethod,
        originalPad: pads[hit.pad]
      };
    }

    if (!hit.pos.centerValid) {
      console.warn('Pad center calculation may be inaccurate:', hit.pos.centerMethod);
    }
    setSelectedMm(padCenter);

    const refPoint = referencePoint || selectedOrigin;
    let distInfo = "";
    if (refPoint) {
      const dx = padCenter.x - refPoint.x;
      const dy = padCenter.y - refPoint.y;
      const dist = Math.hypot(dx, dy);
      const refName = refPoint === selectedOrigin ? 'PCB Origin' : `Fiducial ${refPoint.id || ''}`;
      distInfo = `\n\nDistance from ${refName}: ${dist.toFixed(3)} mm (ΔX: ${dx.toFixed(2)}, ΔY: ${dy.toFixed(2)})`;
    }

    if (window.serial && window.serial.writeLine && xf && applyXf) {
      setTimeout(() => {
        const targetMachine = applyTransform(xf, padCenter);
        const move = window.confirm(
          `Pad Selected.${distInfo}\n\n` +
          `Drive camera perfectly to this pad now?\n` +
          `Machine Target: X${targetMachine.x.toFixed(3)} Y${targetMachine.y.toFixed(3)}`
        );

        if (move) {
          window.serial.writeLine(`G90`);
          window.serial.writeLine(`G1 X${targetMachine.x.toFixed(3)} Y${targetMachine.y.toFixed(3)} F4000`);

          window.dispatchEvent(new CustomEvent('camera-auto-align-pad', {
            detail: { targetMachine, padCenter }
          }));
        }
      }, 50);
    }
  }, [
    fidPickMode,
    multiSelectMode,
    selectedOrigin,
    pads,
    getEventMm
  ]);

  const onInputMachine = (id, partial, targetBoardIdx) => {
    if (targetBoardIdx !== undefined && targetBoardIdx !== null && typeof targetBoardIdx === 'number') {
      setPanelBoards(prev => {
        const newBoards = [...prev];
        if (!newBoards[targetBoardIdx]) return prev;
        const b = { ...newBoards[targetBoardIdx] };
        b.fiducials = (b.fiducials || []).map(f => f.id === id ? {
          ...f,
          machine: { x: (partial.x ?? f.machine?.x ?? null), y: (partial.y ?? f.machine?.y ?? null) }
        } : f);
        newBoards[targetBoardIdx] = b;
        return newBoards;
      });
    } else {
      setFiducials(prev => prev.map(f => f.id === id ? { ...f, machine: { x: (partial.x ?? f.machine?.x ?? null), y: (partial.y ?? f.machine?.y ?? null) } } : f));
    }
  };
  const onClearMachine = (id, targetBoardIdx) => {
    if (targetBoardIdx !== undefined && targetBoardIdx !== null && typeof targetBoardIdx === 'number') {
      setPanelBoards(prev => {
        const newBoards = [...prev];
        if (!newBoards[targetBoardIdx]) return prev;
        const b = { ...newBoards[targetBoardIdx] };
        b.fiducials = (b.fiducials || []).map(f => f.id === id ? { ...f, machine: null } : f);
        newBoards[targetBoardIdx] = b;
        return newBoards;
      });
    } else {
      setFiducials(prev => prev.map(f => f.id === id ? { ...f, machine: null } : f));
    }
  };
  const onClearOne = (id, targetBoardIdx) => {
    if (targetBoardIdx !== undefined && targetBoardIdx !== null && typeof targetBoardIdx === 'number') {
      setPanelBoards(prev => {
        const newBoards = [...prev];
        if (!newBoards[targetBoardIdx]) return prev;
        const b = { ...newBoards[targetBoardIdx] };
        b.fiducials = (b.fiducials || []).map(f => f.id === id ? { ...f, design: null, machine: null } : f);
        newBoards[targetBoardIdx] = b;
        return newBoards;
      });
    } else {
      setFiducials(prev => prev.map(f => f.id === id ? { ...f, design: null, machine: null } : f));
    }
  };
  const onClearAll = () => {
    setPanelBoards(prev => prev.map(b => ({
      ...b,
      fiducials: (b.fiducials || []).map(f => ({ ...f, machine: null })),
      xf: null,
    })));
    setFiducials(prev => prev.map(f => ({ ...f, design: null, machine: null })));
    setXf(null);
  };

  // Auto-advance arm dropdown after each successful fiducial save.
  const onAdvanceArmedFid = useCallback((justSavedId) => {
    setFidActiveId(currentId => {
      const boardFids = [];
      if (panelBoards && panelBoards.length > 0) {
        panelBoards.forEach((b, bIdx) => {
          (b.fiducials || []).forEach(f => {
            boardFids.push({
              ...f,
              _isRail: false,
              boardId: b.id,
              uniqueKey: `${b.name || `Board_${bIdx + 1}`}_${f.id}`
            });
          });
        });
      } else {
        (fiducials || []).forEach(f => {
          boardFids.push({ ...f, _isRail: false, uniqueKey: f.id });
        });
      }
      const sequence = [
        ...panelRailFiducials.map(f => ({ ...f, _isRail: true, uniqueKey: f.id })),
        ...boardFids,
      ];
      const justSavedIdx = sequence.findIndex(f => (f.uniqueKey || f.id) === justSavedId);
      if (justSavedIdx === -1) return currentId;
      const nextFid = sequence.slice(justSavedIdx + 1).find(f => !f.machine);
      return nextFid ? (nextFid.uniqueKey || nextFid.id) : null;
    });
  }, [panelRailFiducials, panelBoards, fiducials]);

  const onSolve2 = () => {
    const P = fiducials.filter(f => f.design && f.machine);
    if (P.length < 2) return;
    const T = fitSimilarity(P.map(f => f.design), P.map(f => f.machine));
    setXf(T);
  };
  const onSolve3 = () => {
    const P = fiducials.filter(f => f.design && f.machine);
    if (P.length < 3) return;
    const T = P.length >= 4
      ? fitHomography(P.map(f => f.design), P.map(f => f.machine))
      : fitAffine(P.map(f => f.design), P.map(f => f.machine));
    setXf(T);
  };

  const onSolvePanelXf = () => {
    const P = panelRailFiducials.filter(f => f.design && f.machine);
    if (P.length < 2) return;
    const T = P.length >= 4
      ? fitHomography(P.map(f => f.design), P.map(f => f.machine))
      : P.length >= 3
        ? fitAffine(P.map(f => f.design), P.map(f => f.machine))
        : fitSimilarity(P.map(f => f.design), P.map(f => f.machine));
    setPanelXf(T);
  };

  // ── Auto-solve board transform once ALL detected fiducials have machine coords ──
  useEffect(() => {
    const withDesign = fiducials.filter(f => f.design);
    if (withDesign.length < 2) return;                       // need at least 2 points
    if (!withDesign.every(f => f.machine)) return;           // not all detected yet — wait
    const T = withDesign.length >= 4
      ? fitHomography(withDesign.map(f => f.design), withDesign.map(f => f.machine))
      : withDesign.length >= 3
        ? fitAffine(withDesign.map(f => f.design), withDesign.map(f => f.machine))
        : fitSimilarity(withDesign.map(f => f.design), withDesign.map(f => f.machine));
    setApplyXf(true);  // check "Apply transform to output" first
    setXf(T);
  }, [fiducials]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Auto-solve panel rail transform once ALL rail fiducials have machine coords ──
  useEffect(() => {
    const withDesign = panelRailFiducials.filter(f => f.design);
    if (withDesign.length < 2) return;
    if (!withDesign.every(f => f.machine)) return;
    const T = withDesign.length >= 4
      ? fitHomography(withDesign.map(f => f.design), withDesign.map(f => f.machine))
      : withDesign.length >= 3
        ? fitAffine(withDesign.map(f => f.design), withDesign.map(f => f.machine))
        : fitSimilarity(withDesign.map(f => f.design), withDesign.map(f => f.machine));
    setPanelXf(T);
  }, [panelRailFiducials]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Auto-solve board transform for ANY board in panelBoards once 2+ fiducials have machine coords ──
  useEffect(() => {
    if (!panelBoards || panelBoards.length === 0) return;
    let anyChanged = false;
    const updated = panelBoards.map(board => {
      const solved = (board.fiducials || []).filter(f => f.design && f.machine);
      if (solved.length >= 2 && !board.xf) {
        try {
          const T = solved.length >= 4
            ? fitHomography(solved.map(f => f.design), solved.map(f => f.machine))
            : solved.length >= 3
              ? fitAffine(solved.map(f => f.design), solved.map(f => f.machine))
              : fitSimilarity(solved.map(f => f.design), solved.map(f => f.machine));
          anyChanged = true;
          return { ...board, xf: T };
        } catch (e) {
          console.warn(`[App] Auto-solve failed for ${board.name}:`, e);
        }
      }
      return board;
    });
    if (anyChanged) {
      setPanelBoards(updated);
      setApplyXf(true);
    }
  }, [panelBoards]);

  const onRedetectFiducials = () => {
    if (layers.length === 0) return;
    reinitSideState(side, layers);
  };

  const onAutoAlign = () => {
    const alignedFiducials = fiducials.map(f => {
      if (f.design && f.design.x !== null && f.design.y !== null) {
        return {
          ...f,
          machine: {
            x: f.design.x + (pcbOriginOffset?.x || 0) - (toolOffset?.dx || 0),
            y: f.design.y + (pcbOriginOffset?.y || 0) - (toolOffset?.dy || 0)
          }
        };
      }
      return f;
    });

    setFiducials(alignedFiducials);

    const validFiducials = alignedFiducials.filter(f => f.design && f.machine);
    if (validFiducials.length === 1) {
      const T = fitTranslation(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
      setXf(T);
    } else if (validFiducials.length === 2) {
      const T = fitSimilarity(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
      setXf(T);
    } else if (validFiducials.length >= 4) {
      const T = fitHomography(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
      setXf(T);
    } else if (validFiducials.length >= 3) {
      const T = fitAffine(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
      setXf(T);
    }
  };

  const onAutoDetectCamera = async () => {
    if (!window.cameraControl || !window.cameraControl.autoDetect) {
      alert("Camera auto-detection is not supported in this environment.");
      return;
    };
  };

  const onDetectOrigins = () => {
    if (layers.length === 0) return;

    const origins = detectPcbOrigins(layers);
    setOriginCandidates(origins);

    if (origins.length > 0) {
      const origin = { ...origins[0], id: 'O1' };
      setSelectedOrigin(origin);
      setPcbOriginOffset({ x: origin.x, y: origin.y });
    } else {
      setSelectedOrigin(null);
    }
  };

  useEffect(() => {
    window.updateFiducialsFromCamera = (detectedFiducials) => {
      const colors = ["#2ea8ff", "#8e2bff", "#00c49a", "#ff6b35", "#9c27b0", "#4caf50"];

      const updatedFiducials = detectedFiducials.map((detected, idx) => ({
        id: detected.id || `F${idx + 1}`,
        design: fiducials[idx]?.design || null,
        machine: detected.machine,
        color: colors[idx % colors.length],
        confidence: detected.confidence,
        autoDetected: true
      }));

      while (updatedFiducials.length < 3) {
        updatedFiducials.push({
          id: `F${updatedFiducials.length + 1}`,
          design: null,
          machine: null,
          color: colors[updatedFiducials.length % colors.length]
        });
      }

      setFiducials(updatedFiducials);

      const validFiducials = updatedFiducials.filter(f => f.design && f.machine);
      if (validFiducials.length === 1) {
        const T = fitTranslation(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
        setXf(T);
      } else if (validFiducials.length === 2) {
        const T = fitSimilarity(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
        setXf(T);
      } else if (validFiducials.length >= 4) {
        const T = fitHomography(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
        setXf(T);
      } else if (validFiducials.length >= 3) {
        const T = fitAffine(validFiducials.map(f => f.design), validFiducials.map(f => f.machine));
        setXf(T);
      }
    };

    return () => {
      delete window.updateFiducialsFromCamera;
    };
  }, [fiducials]);

  const workflowSteps = [
    { id: 'SerialPanel', num: '1', label: 'Connect', sub: 'Serial / Machine' },
    { id: 'Viewer', num: '2', label: 'Load PCB', sub: 'Gerber / Layers' },
    { id: 'JogPanel', num: '3', label: 'Jog', sub: 'Manual Positioning' },
    { id: 'FiducialPanel', num: '4', label: 'Fiducials', sub: 'Alignment & Solve' },
    { id: 'CameraPanel', num: '5', label: 'Camera', sub: 'Vision Servo' },
    { id: 'BedCalibration', num: '6', label: 'Calibrate', sub: 'Bed Leveling' },
    { id: 'AutomatedDispensingPanel', num: '7', label: 'Dispense', sub: 'Run Job' },
    { id: 'HeadConfig', num: '⚙', label: 'Head Config', sub: 'Payload & Settings' },
    { id: 'MotionConfig', num: '🏃', label: 'Motion', sub: 'Speed Profiles' },
    { id: 'TipManagement', num: '🔧', label: 'Tip Change', sub: 'Tip Manager' },
    { id: 'FluxPanel', num: '🧪', label: 'Flux', sub: 'Spraying System' },
    { id: 'FumePanel', num: '💨', label: 'Fumes', sub: 'Extraction System' },
    { id: 'TipCleanerPanel', num: '🧹', label: 'Tip Cleaner', sub: 'Auto Cleaning' },
    { id: 'TipRotationPanel', num: '🔄', label: 'Tip Rotation', sub: 'Angle Control' },
    { id: 'SafetyPanel', num: '🛡️', label: 'SAFETY', sub: 'EMERGENCY / DIAGNOSTICS' },
    { id: 'NetworkManagerPanel', num: '📡', label: 'Network', sub: 'Wi-Fi / Bluetooth / Fleet' },
  ];

  // Compute whether all fiducials (across all panel boards and rails) have been captured
  const allFidsCaptured = useMemo(() => {
    const railsDone = !panelRailFiducials?.length || panelRailFiducials.every(f => f.machine);
    const boardsDone = panelBoards && panelBoards.length > 0
      ? panelBoards.every(b => b.fiducials?.length > 0 && b.fiducials.every(f => f.machine))
      : (fiducials && fiducials.length > 0 && fiducials.every(f => f.machine));
    return Boolean(railsDone && boardsDone);
  }, [panelRailFiducials, panelBoards, fiducials]);

  // Step done heuristics
  const stepDone = (id) => {
    if (id === 'SerialPanel') return isSerialConnected;
    if (id === 'Viewer') return layers.length > 0;
    if (id === 'FiducialPanel') return allFidsCaptured;
    return false;
  };

  return (
    <div id="root" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <GuidedTour
        isConnected={isSerialConnected}
        isHomed={isHomed}
        hasFileLoaded={generatedPath !== null && generatedPath.segments && generatedPath.segments.length > 0}
        hasFiducialsSet={allFidsCaptured}
        isJobRunning={isJobRunning}
        jobStage={panelJobStage}
      />

      {/* ── TOP HEADER BAR ─────────────────────────────────── */}
      <AppHeader
        isEmergencyStopped={isEmergencyStopped}
        onStop={handleEmergencyStop}
        onReset={handleResetEmergencyStop}
        onQuit={window.appControl ? () => window.appControl.quit() : null}
        isAdminMode={isAdminMode}
        onToggleAdmin={setIsAdminMode}
      />

      {/* ── BODY: Sidebar + Content ─────────────────────────── */}
      <div className="app-body">
        <aside className="sidebar">

          <div className="operator-nav">
            <div className="sidebar-section-label">Operator Console</div>
            <button
              className={`operator-nav-btn ${activeComponent === 'Dashboard' ? 'active' : ''}`}
              onClick={() => setActiveComponent('Dashboard')}
            >
              <span className="operator-nav-icon">◈</span>
              <span><strong>Dashboard</strong><small>Control room overview</small></span>
            </button>
          </div>

          {/* Workflow Steps */}
          <div className="sidebar-workflow">
            <div className="sidebar-section-label">Workflow</div>
            {workflowSteps.map((step, i) => (
              <div key={step.id}>
                <button
                  className={`step-btn ${activeComponent === step.id ? 'active' : ''} ${stepDone(step.id) ? 'done' : ''}`}
                  onClick={() => setActiveComponent(step.id)}
                >
                  {activeComponent === step.id && <span className="step-active-bar" />}
                  <span className="step-num">
                    {stepDone(step.id) ? '✓' : step.num}
                  </span>
                  <div>
                    <div className="step-label">{step.label}</div>
                    <div className="step-sublabel">{step.sub}</div>
                  </div>
                </button>
                {i < workflowSteps.length - 1 && <div className="workflow-step-connector" />}
              </div>
            ))}
          </div>

          {/* Scrollable controls area */}
          <div className="sidebar-controls">

            {/* File input (hidden) */}
            <input
              type="file"
              id="fileInput"
              multiple
              accept=".zip,.grb,.gbr,.cmp,.sol,.drd,.exc,.txt"
              onChange={pickFiles}
              className="d-none"
            />

            <div className="section">
              <h3>View Controls</h3>
              <div className="row">
                <button className={`btn ${side === 'top' ? 'active' : ''}`} onClick={() => changeSide("top")}>Top</button>
                <button className={`btn ${side === 'bottom' ? 'active' : ''}`} onClick={() => changeSide("bottom")}>Bottom</button>
              </div>

              <div style={{ marginTop: 8 }}>
                <select value={pasteIdx ?? ""} onChange={(e) => {
                  const idx = e.target.value === "" ? null : +e.target.value;
                  setPasteIdx(idx);
                  if (idx != null) {
                    const selectedLayer = layers[idx];
                    if (selectedLayer.type === "solderpaste") {
                      const { pads: basePads } = extractPadsWithPanel(selectedLayer.text);
                      const padData = basePads.map(padCenter);
                      setPads(processPads(padData));
                      console.log('Solderpaste layer loaded:', padData.length, 'pads');
                      if (selectedLayer.side === 'top') { changeSide('top', true); }
                      else if (selectedLayer.side === 'bottom') { changeSide('bottom', true); }
                    } else { setPads([]); }
                  } else setPads([]);
                  setSelectedMm(null);
                }}>
                  <option value="">(Select Paste Layer)</option>
                  {layers.map((l, i) => {
                    if (l.type === "solderpaste") {
                      return <option key={l.filename} value={i}>{l.filename} ({l.side})</option>;
                    }
                    return null;
                  })}
                </select>
              </div>
            </div>{/* end View Controls section */}

            <div className="section" style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
              <h3>Layers</h3>
              <LayerList layers={layers} layerData={layerData} onToggle={toggleLayer} />
            </div>


            <ToolOffsetCalibration
              toolOffset={toolOffset}
              setToolOffset={handleUpdateToolOffset}
              machinePosition={livePreview.machinePosition || machinePos}
              isConnected={isSerialConnected}
              onAutoDetect={async () => {
                if (cameraPanelRef.current) {
                  return await cameraPanelRef.current.autoDetectTarget();
                }
                return false;
              }}
            />

            <div className="section">
              <h3>Components</h3>
              <ComponentList
                components={padDistances}
                onFocus={(pad) => {
                  setSelectedMm({ x: pad.x, y: pad.y, centerValid: pad.centerValid, centerMethod: pad.centerMethod, originalPad: pad });
                }}
                onItemClick={async (pad, index) => {
                  if (multiSelectMode) {
                    setSelectedPadIndices(prev => {
                      const s = [...prev];
                      const ei = s.indexOf(index);
                      if (ei >= 0) s.splice(ei, 1); else s.push(index);
                      return s;
                    });
                  } else {
                    setSelectedPadIndices([index]);
                    setSelectedMm({ x: pad.x, y: pad.y, centerValid: pad.centerValid, centerMethod: pad.centerMethod, originalPad: pad });

                    // Jog machine to component
                    if (!window.serial?.writeLine) {
                      toast.warning("Machine not connected. Cannot jog.");
                      return;
                    }
                    let targetX, targetY;
                    if (applyXf && xf) {
                      const machinePt = applyTransform(xf, { x: pad.x, y: pad.y });
                      console.log('Jogging to machine coordinates:', machinePt);
                      targetX = machinePt.x;
                      targetY = machinePt.y;
                    } else if (selectedOrigin && pcbOriginOffset) {
                      targetX = pad.x - selectedOrigin.x + pcbOriginOffset.x;
                      targetY = pad.y - selectedOrigin.y + pcbOriginOffset.y;
                    } else {
                      targetX = pad.x;
                      targetY = pad.y;
                    }
                    const speed = speedSettings?.travelSpeed || 500;
                    await window.serial.writeLine(`G1 X${targetX.toFixed(3)} Y${targetY.toFixed(3)} F${speed}`);
                  }
                }}
                multiSelectMode={multiSelectMode}
                selectedIndices={selectedPadIndices}
              />
            </div>

            <div className="section">
              <h3>PCB Origin</h3>
              {selectedOrigin && (
                <div style={{ marginBottom: 8, padding: 8, background: 'rgba(0,0,0,0.3)', borderRadius: 4, fontSize: '0.75rem' }}>
                  <strong style={{ color: 'var(--accent-primary)' }}>{selectedOrigin.description}</strong><br />
                  <span style={{ color: 'var(--text-secondary)' }}>Gerber: ({selectedOrigin.x.toFixed(1)}, {selectedOrigin.y.toFixed(1)}) mm</span>
                </div>
              )}
              <button className="btn primary" onClick={() => {
                if (!selectedOrigin) { toast.warning("Please load a Gerber file first."); return; }
                if (!livePreview.machinePosition) { toast.warning("Machine position unknown."); return; }
                const lmp = livePreview.machinePosition;
                const tOff = maintenanceManager.getToolOffset();
                setPcbOriginOffset({ x: lmp.x + (tOff?.dx || 0), y: lmp.y + (tOff?.dy || 0) });
              }} style={{ width: '100%', marginBottom: 6 }}>
                🎯 Set Camera Origin Here
              </button>
              <div className="flex-row">
                <button className="btn sm" style={{ flex: 1 }} onClick={onDetectOrigins} disabled={layers.length === 0}>Detect Origins</button>
                <button className="btn sm" style={{ flex: 1 }} onClick={() => { setSelectedOrigin(null); setPcbOriginOffset({ x: 0, y: 0 }); }}>Clear</button>
              </div>
            </div>

            <div className="section">
              <h3>Reference Point</h3>
              <div className="flex-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1 }}>
                  <label><input type="radio" name="refType" checked={referenceType === 'origin'} onChange={() => { setReferenceType('origin'); setReferencePoint(null); }} /> Gerber Origin</label>
                  <label><input type="radio" name="refType" checked={referenceType === 'fiducial'} onChange={() => setReferenceType('fiducial')} /> Fiducial</label>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <button className="btn sm" disabled={!isSerialConnected || (referenceType === 'fiducial' && !referencePoint)}
                    onClick={async () => {
                      let t = null;
                      if (referenceType === 'origin') {
                        if (applyXf && xf && selectedOrigin) t = applyTransform(xf, { x: selectedOrigin.x, y: selectedOrigin.y });
                        else if (pcbOriginOffset?.x || pcbOriginOffset?.y) t = { x: pcbOriginOffset.x, y: pcbOriginOffset.y };
                        else { toast.warning("No PCB origin mapped."); return; }
                      } else if (referenceType === 'fiducial' && referencePoint) {
                        const fid = fiducials.find(f => f.id === referencePoint.id);
                        if (fid?.machine) t = { x: fid.machine.x, y: fid.machine.y };
                        else if (applyXf && xf && fid?.design) t = applyTransform(xf, { x: fid.design.x, y: fid.design.y });
                        else { toast.error(`Fiducial ${referencePoint.id} has no machine coordinate.`); return; }
                      }
                      if (t && confirm(`Move to X${t.x.toFixed(3)} Y${t.y.toFixed(3)}?`)) {
                        await window.serial?.writeLine(`G1 X${t.x.toFixed(3)} Y${t.y.toFixed(3)} F${speedSettings?.travelSpeed || 500}`);
                      }
                    }}>Move To</button>
                  <button className="btn sm" disabled={!isSerialConnected}
                    onClick={async () => {
                      if (confirm("Set Work Zero (G92 X0 Y0)?")) {
                        const lmp = livePreview.machinePosition;
                        if (!lmp) { toast.warning("Machine position unknown."); return; }
                        const shiftX = -lmp.x, shiftY = -lmp.y;
                        await window.serial.writeLine("G92 X0 Y0");
                        setPcbOriginOffset({ x: 0, y: 0 });
                        setFiducials(prev => prev.map(f => f.machine ? { ...f, machine: { x: f.machine.x + shiftX, y: f.machine.y + shiftY } } : f));
                        setXf(null); setApplyXf(false);
                      }
                    }}>Set Zero</button>
                </div>
              </div>
              {referenceType === 'fiducial' && (
                <select style={{ marginTop: 6 }} value={referencePoint?.id || ''} onChange={(e) => {
                  const fid = fiducials.find(f => f.id === e.target.value && f.design);
                  setReferencePoint(fid ? { x: fid.design.x, y: fid.design.y, id: fid.id } : null);
                }}>
                  <option value="">(select fiducial)</option>
                  {fiducials.filter(f => f.design).map(f => (
                    <option key={f.id} value={f.id}>{f.id} ({f.design.x.toFixed(2)}, {f.design.y.toFixed(2)})</option>
                  ))}
                </select>
              )}
            </div>
          </div>
        </aside>

        {/* ── MAIN CONTENT ───────────────────────────────────── */}
        <div className="main">

          {/* Breadcrumb strip */}
          <div className="breadcrumb-bar">
            <span className="breadcrumb-step">Operator Console</span>
            <span className="breadcrumb-sep">›</span>
            <span className="breadcrumb-step active">
              {workflowSteps.find(s => s.id === activeComponent)?.label ?? activeComponent}
            </span>
            <span className="breadcrumb-desc">
              {workflowSteps.find(s => s.id === activeComponent)?.sub}
            </span>
          </div>

          <div className="content-area">
            <div style={{ display: activeComponent === 'Dashboard' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header">
                  <h3 className="panel-title">CONTROL ROOM OVERVIEW</h3>
                  <span className="badge info">LIVE SYSTEM VIEW</span>
                </div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <OperatorDashboard
                    isConnected={isSerialConnected}
                    isHomed={isHomed}
                    isJobRunning={isJobRunning}
                    jobStage={panelJobStage}
                    jobStatistics={jobStatistics}
                    operationReport={operationReport}
                    operationFailure={operationFailure}
                    glueStatus={glueStatus}
                    nozzleHealth={nozzleHealth}
                    machinePosition={livePreview.machinePosition || machinePos}
                    maintenanceAlert={maintenanceAlert}
                    payloadStatus={payloadManager.payloadStatus}
                    motionManager={motionManager}
                    cameraSystem={cameraSystem}
                    alignmentInfo={alignment}
                    tipManager={tipManager}
                    safetySystem={safetySystem}
                    fluxManager={fluxManager}
                    fumeManager={fumeManager}
                    tipCleanerManager={tipCleanerManager}
                    tipRotationManager={tipRotationManager}
                    onOpen={setActiveComponent}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'HeadConfig' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">HEAD CONFIGURATION</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <HeadConfigPanel payloadManager={payloadManager} />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'MotionConfig' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">MOTION CONFIGURATION</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <MotionConfigPanel motionManager={motionManager} />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'TipManagement' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">TIP MANAGEMENT</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <TipManagementPanel
                    tipManager={tipManager}
                    machinePosition={machinePos}
                    isConnected={isSerialConnected}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'FluxPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">FLUX SPRAYING SYSTEM</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <FluxPanel fluxManager={fluxManager} />
                </div>
              </div>
            </div>
            <div style={{ display: activeComponent === 'FumePanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">FUME EXTRACTION SYSTEM</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <FumePanel fumeManager={fumeManager} />
                </div>
              </div>
            </div>
            <div style={{ display: activeComponent === 'TipCleanerPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">AUTOMATIC TIP CLEANER</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <TipCleanerPanel tipCleanerManager={tipCleanerManager} />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'TipRotationPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">QUICK TIP ROTATION</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <TipRotationPanel tipRotationManager={tipRotationManager} />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'Analytics' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">ANALYTICS</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <OperatorAnalytics jobStatistics={jobStatistics} operationReport={operationReport} jobHistory={jobHistory} onOpen={setActiveComponent} />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'OperationResult' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header"><h3 className="panel-title">SUCCESS / FAILURE</h3></div>
                <div style={{ padding: 12, height: '100%', overflow: 'auto' }}>
                  <OperationResultPanel jobStage={panelJobStage} jobStatistics={jobStatistics} operationReport={operationReport} operationFailure={operationFailure} onOpen={setActiveComponent} />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'SerialPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel full-height">
                <div className="panel-header">
                  <h3 className="panel-title">MACHINE CONTROL</h3>
                </div>
                <div style={{ padding: 12 }}>
                  <SerialPanel
                    isConnected={isSerialConnected}
                    skipHome={isHomed}
                    isHomed={isHomed}
                    motionManager={motionManager}
                    onConnect={() => {
                      handleSerialConnect(true);
                      setIsHomed(false); // always re-home on connect; onHomingComplete sets it true
                    }}
                    onDisconnect={() => {
                      intentionalDisconnectRef.current = true;
                      handleSerialDisconnect();
                      setIsHomed(false);
                    }}
                    onUnexpectedDisconnect={() => {
                      // intentionalDisconnectRef stays false → "cable lost" toast fires
                      handleSerialDisconnect();
                      setIsHomed(false);
                    }}
                    onHomingComplete={handleHomingComplete}
                    dispensingSequence={dispensingSequence}
                    onJobStageChange={setPanelJobStage}
                    jobStatistics={jobStatistics}
                    pressureSettings={pressureSettings}
                    speedSettings={speedSettings}
                    referencePoint={referencePoint}
                    selectedOrigin={effectiveOrigin}
                    fiducials={fiducials}
                    onInputMachine={onInputMachine}
                    onAutoAlign={onAutoAlign}
                    onSolve2={onSolve2}
                    onSolve3={onSolve3}
                    xf={xf}
                    applyXf={applyXf}
                    onJobStart={(gcode) => {
                      console.log('Dispensing job started via SerialPanel');
                      maintenanceManager.recordDispense();
                    }}
                    onJobComplete={() => {
                      console.log('Dispensing job completed');
                      toast.success('Dispensing job completed successfully!');
                    }}
                    onMachinePositionUpdate={handleMachinePositionUpdate}
                    machinePosition={machinePos}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'JogPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">MANUAL JOG</h3>
                </div>
                <div style={{ padding: 12 }}>
                  <JogPanel
                    isConnected={isSerialConnected}
                    machinePosition={livePreview.machinePosition || machinePos}
                    motionManager={motionManager}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'Viewer' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="viewer-container">
                <Viewer
                  svg={svg}
                  side={side}
                  onClickSvg={handleCanvasClick}
                  onMouseDown={handleFiducialMouseDown}
                  multiSelectMode={multiSelectMode}
                  onToggleMultiSelect={() => {
                    if (!multiSelectMode) setSelectedMm(null);
                    setMultiSelectMode(prev => !prev);
                  }}
                  selectedCount={selectedPadIndices.length}
                  onOptimize={() => {
                    if (selectedPadIndices.length < 2) return;
                    const refPoint = referencePoint || effectiveOrigin || { x: 0, y: 0 };
                    const currentPads = selectedPadIndices.map(i => pads[i]);
                    // enableMultiDot:false — sub-dot expansion is for job execution only;
                    // here we reorder the selected pads themselves (1-in → 1-out per pad)
                    const sortedPads = dispensingSequencer.calculateOptimalSequence(refPoint, currentPads, {
                      nozzleDia: parseFloat(nozzleDia) || 0.8,
                      enableMultiDot: false
                    });
                    // Map each sorted pad back to its original index in the full pads array
                    const sortedIndices = sortedPads.map(p => {
                      const idx = pads.findIndex(orig => orig === p);
                      if (idx !== -1) return idx;
                      // fallback: match by position
                      return pads.findIndex(orig => Math.abs(orig.x - p.x) < 0.001 && Math.abs(orig.y - p.y) < 0.001);
                    }).filter(i => i !== -1);
                    setSelectedPadIndices(sortedIndices);
                  }}
                  onClearPath={() => {
                    setSelectedPadIndices([]);
                    setMultiSelectMode(false);
                    setGeneratedPath(null);
                  }}
                  hasPath={selectedPadIndices.length > 0}
                  pickMode={fidPickMode}
                  onTogglePickMode={() => setFidPickMode(v => !v)}
                />

                {(referencePoint || effectiveOrigin) && selectedMm && (
                  <div className="distance-info">
                    <div className="row">
                      <span className="badge active">FROM: {referencePoint ? `FID ${referencePoint.id}` : 'ORIGIN'}</span>
                    </div>
                    <div className="kvs">
                      <span>DX: <span className="lcd-text">{(selectedMm.x - (referencePoint || effectiveOrigin).x).toFixed(3)}mm </span></span>
                      <span>DY: <span className="lcd-text">{(selectedMm.y - (referencePoint || effectiveOrigin).y).toFixed(3)}mm </span></span>
                      <span>DIST: <span className="lcd-text">{Math.hypot(selectedMm.x - (referencePoint || effectiveOrigin).x, selectedMm.y - (referencePoint || effectiveOrigin).y).toFixed(3)}mm</span></span>
                    </div>
                  </div>
                )}
                <label style={{ marginLeft: 8, fontSize: 12 }}>
                  <input type="checkbox" checked={showPasteDots} onChange={(e) => setShowPasteDots(e.target.checked)} />
                  Show Paste Dots
                </label>
              </div>
            </div>

            {
              maintenanceAlert && (
                <div className="maintenance-alert" style={{
                  position: 'fixed', top: 20, right: 20, background: '#ff6b35', color: 'white',
                  padding: 16, borderRadius: 8, zIndex: 1000, maxWidth: 300
                }}>
                  <h4>🔧 Nozzle Maintenance Required</h4>
                  <p>{maintenanceAlert.type === 'cleaning_reminder' ?
                    `Dispenses: ${maintenanceAlert.dispenseCount}, Hours: ${Math.round(maintenanceAlert.hoursSinceLastCleaning)}` :
                    'Cleaning completed'}
                  </p>
                  <div className="flex-row" style={{ gap: 8, marginTop: 8 }}>
                    <button className="btn sm" onClick={() => {
                      maintenanceManager.markCleaned();
                      setMaintenanceAlert(null);
                    }}>Mark Cleaned</button>
                    <button className="btn sm secondary" onClick={() => setMaintenanceAlert(null)}>Dismiss</button>
                  </div>
                </div>
              )
            }

            <div style={{ display: activeComponent === 'FiducialPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              {side === 'bottom' && (
                <div style={{ margin: '0 0 10px 0', padding: '8px 12px', background: 'rgba(255,152,0,0.12)', border: '1px solid #ff9800', borderRadius: 6, fontSize: '0.83em' }}>
                  <span style={{ color: '#ffb74d', fontWeight: 600 }}>⟳ Bottom Side</span>
                  <span style={{ color: '#90a4ae', marginLeft: 8 }}>SVG is X-mirrored. Click fiducials on the flipped view — design coords are stored in Gerber space and the transform will account for the mirror automatically.</span>
                </div>
              )}
              {panelInfo && (
                <div style={{ margin: '0 0 10px 0', padding: '8px 12px', background: 'rgba(56,139,253,0.1)', border: '1px solid #388bfd', borderRadius: 6, fontSize: '0.83em', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span style={{ color: '#79c0ff', fontWeight: 600 }}>
                    Panel: {panelInfo.dimX}×{panelInfo.dimY} grid ({panelBoards.length} boards) — step {panelInfo.stepX}×{panelInfo.stepY} mm
                  </span>
                </div>
              )}
              <div className="fiducial-panel">
                <FiducialPanel
                  fiducials={fiducials}
                  activeId={fidActiveId}
                  setActiveId={setFidActiveId}
                  pickMode={fidPickMode}
                  togglePickMode={() => setFidPickMode(v => !v)}
                  onInputMachine={onInputMachine}
                  onClearMachine={onClearMachine}
                  onClearOne={onClearOne}
                  onClearAll={onClearAll}
                  onSolve2={onSolve2}
                  onSolve3={onSolve3}
                  transformSummary={transformSummary}
                  applyTransform={applyXf}
                  setApplyTransform={setApplyXf}
                  detectionResult={fiducialDetectionResult}
                  onRedetectFiducials={onRedetectFiducials}
                  onAutoAlign={onAutoAlign}
                  onAutoDetectCamera={onAutoDetectCamera}
                  alignmentInfo={alignment}
                  onCaptureAlignment={handleAlignmentCapture}
                  boardOutline={boardOutline}
                  panelBoards={panelBoards}
                  setPanelBoards={setPanelBoards}
                  activeBoardIndex={activeBoardIndexState}
                  setActiveBoardIndex={setActiveBoardIndex}
                  panelInfo={panelInfo}
                  panelRailFiducials={panelRailFiducials}
                  setPanelRailFiducials={setPanelRailFiducials}
                  panelXf={panelXf}
                  onSolvePanelXf={onSolvePanelXf}
                />
                {effectiveOrigin && selectedMm && xf && applyXf && (
                  <div style={{ padding: 8, background: '#f8f9fa', border: '1px solid #dee2e6', borderRadius: 4, marginTop: 8 }}>
                    <small><strong>Transform Verification:</strong></small>
                    <div style={{ fontSize: '0.8em', fontFamily: 'monospace' }}>
                      Origin: {effectiveOrigin.x.toFixed(3)}, {effectiveOrigin.y.toFixed(3)} → {verifyTransform(effectiveOrigin).x.toFixed(3)}, {verifyTransform(effectiveOrigin).y.toFixed(3)}
                    </div>
                    <div style={{ fontSize: '0.8em', fontFamily: 'monospace' }}>
                      Target: {selectedMm.x.toFixed(3)}, {selectedMm.y.toFixed(3)} → {verifyTransform(selectedMm).x.toFixed(3)}, {verifyTransform(selectedMm).y.toFixed(3)}
                    </div>
                  </div>
                )}
              </div>
              <button
                className="btn"
                onClick={goToPcbOrigin}
                disabled={!isSerialConnected || (!xf && !pcbOriginOffset)}
                title="Move nozzle to PCB Gerber Origin"
              >
                🎯 Go to PCB Origin
              </button>
            </div>

            <div style={{ display: activeComponent === 'CameraPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <CameraPanel
                ref={cameraPanelRef}
                fiducials={fiducials}
                xf={xf}
                applyXf={applyXf}
                selectedDesign={selectedOrigin ? selectedOrigin : (selectedMm ? { x: selectedMm.x, y: selectedMm.y } : null)}
                effectiveOrigin={effectiveOrigin}
                toolOffset={toolOffset}
                setToolOffset={handleUpdateToolOffset}
                pixelsPerMm={maintenanceManager.getPixelsPerMm()}
                setPixelsPerMm={(val) => {
                  maintenanceManager.setPixelsPerMm(val);
                  if (typeof forceRender === 'function') forceRender({});
                }}
                padDetector={padDetector}
                qualityController={qualityController}
                onCaptureAlignment={handleAlignmentCapture}
                alignmentInfo={alignment}
                machinePosition={livePreview.machinePosition || machinePos}
                fiducialVisionDetector={fiducialVisionDetector}
                layerData={layerData}
                onUpdateFiducials={handleFiducialsUpdate}
                activeBoardName={panelBoards[activeBoardIndexState]?.name || 'Unknown Board'}
                panelBoards={panelBoards}
                setPanelBoards={setPanelBoards}
                pads={pads}
                gerberFiducials={fiducialDetectionResult || []}
                fidActiveId={fidActiveId}
                setFidActiveId={setFidActiveId}
                panelRailFiducials={panelRailFiducials}
                setPanelRailFiducials={setPanelRailFiducials}
                onAdvanceArmedFid={onAdvanceArmedFid}
                panelXf={panelXf}
                side={side}
                isJobRunning={isJobRunning}
              />
            </div>

            <div style={{ display: activeComponent === 'BedCalibration' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <div className="panel">
                <div className="panel-header">
                  <h3 className="panel-title">PCB SURFACE LEVELING</h3>
                </div>
                <div style={{ padding: 12 }}>
                  <BedCalibrationPanel
                    machinePosition={livePreview.machinePosition || machinePos}
                    boardOutline={boardOutline}
                    xf={xf}
                    applyXf={applyXf}
                    isConnected={isSerialConnected}
                    onSetPcbOrigin={(machineOrigin) => {
                      setPcbOriginOffset({ x: -machineOrigin.x, y: -machineOrigin.y });
                      if (selectedOrigin) setSelectedOrigin(prev => prev ? { ...prev } : null);
                    }}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: activeComponent === 'AutomatedDispensingPanel' ? 'block' : 'none', width: '100%', height: '100%' }}>
              <AutomatedDispensingPanel
                side={side}
                pads={pads}
                layers={layers}
                onComponentOverlaysChange={setComponentOverlays}
                dispensingSequencer={dispensingSequencer}
                dispensingSequence={dispensingSequence}
                safeSequence={safeSequence}
                onJobStageChange={setPanelJobStage}
                jobStatistics={jobStatistics}
                referencePoint={referencePoint}
                selectedOrigin={effectiveOrigin}
                pressureSettings={pressureSettings}
                speedSettings={speedSettings}
                motionManager={motionManager}
                tipManager={tipManager}
                safetySystem={safetySystem}
                fluxManager={fluxManager}
                fumeManager={fumeManager}
                tipCleanerManager={tipCleanerManager}
                tipRotationManager={tipRotationManager}
                boardOutline={boardOutline}
                useSafePathPlanning={useSafePathPlanning}
                setUseSafePathPlanning={setUseSafePathPlanning}
                toolOffset={toolOffset}
                componentHeights={componentHeights}
                setComponentHeights={setComponentHeights}
                fiducials={fiducials}
                onInputMachine={onInputMachine}
                onAutoAlign={onAutoAlign}
                onSolve2={onSolve2}
                onSolve3={onSolve3}
                panelBoards={panelBoards}
                setPanelBoards={setPanelBoards}
                activeBoardIndex={activeBoardIndexState}
                setActiveBoardIndex={setActiveBoardIndex}
                panelInfo={panelInfo}
                panelXf={panelXf}
                panelRailFiducials={panelRailFiducials}
                xf={xf}
                applyXf={applyXf}
                isConnected={isSerialConnected}
                isHomed={isHomed}
                machinePosition={machinePos}
                onStartJob={(gcode, mode) => {
                  setIsJobRunning(true);
                  maintenanceManager.recordDispense();
                }}
                onDownloadGCode={(gcode) => {
                  const blob = new Blob([gcode.join('\n')], { type: 'text/plain' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `dispensing-${Date.now()}.gcode`;
                  a.click();
                }}
                onJobComplete={() => {
                  setIsJobRunning(false);
                }}
                onJobReportChange={(report) => { 
                  setOperationReport(report); 
                  setOperationFailure(null); 
                  setJobHistory(prev => {
                    const next = [...prev, report].slice(-100); // keep last 100
                    localStorage.setItem('jobHistoryDB', JSON.stringify(next));
                    return next;
                  });
                }}
                onJobFailure={(failure) => { setOperationFailure(failure); setOperationReport(null); }}
                onGlueStatusChange={setGlueStatus}
                onNozzleHealthChange={setNozzleHealth}
                isAdminMode={isAdminMode}
              />
            </div>
            <div style={{ display: activeComponent === 'SafetyPanel' ? 'flex' : 'none', width: '100%', height: '100%', flexDirection: 'column' }}>
              <SafetyPanel safetySystem={safetySystem} />
            </div>

            {/* ── Network Manager Panel ─────────────────────────────────── */}
            <div style={{ display: activeComponent === 'NetworkManagerPanel' ? 'flex' : 'none', width: '100%', height: '100%', flexDirection: 'column' }}>
              <NetworkManagerPanel />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
