import { useEffect, useRef, useState } from "react";
import "./SerialPanel.css";
import { useToast } from '../Toast.jsx';
import { fw, isGrblBoot, parseGrblStatus, setOriginToCurrent } from '../lib/firmware/grblCommands.js';

export default function SerialPanel({
  onMachinePositionUpdate = null,
  isConnected = false,
  motionManager,
  onConnect,
  onDisconnect,
  onUnexpectedDisconnect,  // called when cable is pulled / port closes unexpectedly
  onHomingComplete,
  skipHome = false,         // true on reconnect — skip G28, preserve current position
  isHomed = false,
  machinePosition = { x: 0, y: 0, z: 0 } // Default for safety
}) {
  const toast = useToast();
  const [ports, setPorts] = useState([]);
  const [path, setPath] = useState('');
  const [baud, setBaud] = useState(115200);
  const [consoleLines, setConsoleLines] = useState([]);
  const [isHoming, setIsHoming] = useState(false);
  const [endstops, setEndstops] = useState({ x: false, y: false, z: false });
  const isHomingAbortRef = useRef(false);

  const inputRef = useRef(null);
  const mPosRef = useRef(machinePosition);
  const hasReceivedPosRef = useRef(false);
  const statusQueryRef = useRef(null); // interval handle for '?' status polling
  const watchdogRef = useRef(null);   // interval handle for data-update watchdog
  const lastDataRef = useRef(0);      // timestamp of last received serial data
  const awaitingOkRef = useRef(null);      // one-shot callback fired on next "ok" from GRBL
  const grblBootCbRef = useRef(null);      // fired once when GRBL's boot message is detected
  const latestGrblStatusRef = useRef({ state: 'Idle', xTriggered: false, yTriggered: false, zTriggered: false, x: 0, y: 0, z: 0 });
  const activeHomingAxisRef = useRef(null); // 'Z', 'X', 'Y' or null during guided homing
  const homingHitDetectedRef = useRef(false); // Un-failable latched switch/alarm trigger flag
  // Always-current refs for callbacks so native disconnect handler never goes stale
  const onUnexpectedDisconnectRef = useRef(onUnexpectedDisconnect);
  const onDisconnectRef = useRef(onDisconnect);
  useEffect(() => { onUnexpectedDisconnectRef.current = onUnexpectedDisconnect; });
  useEffect(() => { onDisconnectRef.current = onDisconnect; });
  // Keep a live ref to connect() so auto-reconnect never calls a stale closure
  const connectRef = useRef(null);
  const isConnectedRef = useRef(isConnected);
  useEffect(() => { isConnectedRef.current = isConnected; }, [isConnected]);

  useEffect(() => {
    mPosRef.current = machinePosition;
  }, [machinePosition]);

  const refresh = async () => {
    try {
      const list = await window.serial.list();
      setPorts(list);
      setPath(prev => prev || (list[0]?.path ?? ''));
    } catch (e) {
      console.error('Failed to list serial ports', e);
      setPorts([]);
      setPath('');
    }
  };

  // Native cable-pull detection — fires the moment SerialPort emits 'close' in main process
  useEffect(() => {
    if (!window.serial?.onDisconnect) return;
    const remove = window.serial.onDisconnect(() => {
      stopWatchdog();
      if (statusQueryRef.current) { clearInterval(statusQueryRef.current); statusQueryRef.current = null; }
      setIsHoming(false);
      hasReceivedPosRef.current = false;
      grblBootCbRef.current = null;    // cancel any pending boot detection
      window._pollPauseCount = 0;      // reset counter — homing/job may have left it non-zero
      const handler = onUnexpectedDisconnectRef.current || onDisconnectRef.current;
      if (handler) handler();
    });
    return remove;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-reconnect — when the port reappears after a cable pull, reconnect without operator click
  useEffect(() => {
    if (!window.serial?.onPortAppeared) return;
    const remove = window.serial.onPortAppeared(({ path: portPath, baudRate }) => {
      if (isConnectedRef.current) return; // already connected, ignore
      setPath(portPath);
      setBaud(baudRate);
      // Brief delay so the USB device finishes initialising before we open it
      setTimeout(() => { connectRef.current?.(); }, 1500);
    });
    return remove;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { refresh(); }, []);

  // Ensure serial port is closed when the page refreshes or unloads
  useEffect(() => {
    const handleUnload = () => {
      try {
        if (isConnectedRef.current && window.serial) {
          // GRBL: send Soft Reset (Ctrl-X) to abort any stuck motions (e.g. homing) before port closes
          if (window.serial.writeLine) {
            window.serial.writeLine('\x18'); // '\x18' Soft Reset
          }
          if (window.serial.close) {
            window.serial.close();
          }
        }
      } catch (e) {
        console.error("Error closing serial on unload", e);
      }
    };
    window.addEventListener('beforeunload', handleUnload);
    return () => window.removeEventListener('beforeunload', handleUnload);
  }, []);

  useEffect(() => {
    if (!window.serial?.onData) return;
    const unsub = window.serial.onData((line) => {
      lastDataRef.current = Date.now();
      const ts = new Date().toISOString();
      // Hide routine <Idle|...> spam, but ALWAYS show lines with Pn: so manual
      // '?' checks are visible (previously looked like "nothing" in console).
      const hasPnInLine = /\|Pn:/i.test(line);
      if (!line.startsWith('<') || hasPnInLine) {
        setConsoleLines((prev) => [...prev, `[RECE] ${ts} ${line}`].slice(-200));
      }

      // ── GRBL real-time status: <Idle|MPos:x,y,z|FS:f,s|Pn:Z> ───────────
      const grbl = parseGrblStatus(line);
      if (grbl) {
        latestGrblStatusRef.current = {
          state: grbl.state,
          xTriggered: grbl.xTriggered,
          yTriggered: grbl.yTriggered,
          zTriggered: grbl.zTriggered,
          x: grbl.x,
          y: grbl.y,
          z: grbl.z,
        };
        hasReceivedPosRef.current = true;
        if (onMachinePositionUpdate) onMachinePositionUpdate({ x: grbl.x, y: grbl.y, z: grbl.z });
        // Probe pin events (replaces Marlin M119 bridge)
        if (grbl.zTriggered) {
          window.dispatchEvent(new CustomEvent('endstop-z-probe-triggered'));
        } else {
          window.dispatchEvent(new CustomEvent('endstop-z-probe-open'));
        }
      }

      // Direct switch & alarm detection
      const hasPn = /\|?pn:/i.test(line);
      const hasAlarm = /alarm/i.test(line);

      let xHit = false;
      let yHit = false;
      let zHit = false;

      if (hasPn) {
        xHit = /pn:[A-Za-z]*X/i.test(line);
        yHit = /pn:[A-Za-z]*Y/i.test(line);
        // Z limit only — do NOT treat Pn:P (probe) as Z home
        zHit = /pn:[A-Za-z]*Z/i.test(line);

        setEndstops({ x: xHit, y: yHit, z: zHit });

        latestGrblStatusRef.current.xTriggered = xHit;
        latestGrblStatusRef.current.yTriggered = yHit;
        latestGrblStatusRef.current.zTriggered = zHit;
      } else if (line.startsWith('<')) {
        // Status without Pn: → all limit switches open
        setEndstops({ x: false, y: false, z: false });
        latestGrblStatusRef.current.xTriggered = false;
        latestGrblStatusRef.current.yTriggered = false;
        latestGrblStatusRef.current.zTriggered = false;
      }

      // First Pn: for the active homing axis → cancel seek immediately, then pull-off
      if (activeHomingAxisRef.current) {
        const curAxis = activeHomingAxisRef.current;
        const isHit = (curAxis === 'X' && xHit) ||
                      (curAxis === 'Y' && yHit) ||
                      (curAxis === 'Z' && zHit);
        if (isHit && !homingHitDetectedRef.current) {
          homingHitDetectedRef.current = true;
          activeHomingAxisRef.current = null;
          try {
            if (window.serial?.write) {
              window.serial.write('\x85');
              window.serial.write('\x85');
            }
          } catch (e) {
            console.error('Instant halt write failed:', e);
          }
        }
      }

      if (hasAlarm) {
        latestGrblStatusRef.current.state = 'Alarm';
        if (awaitingOkRef.current) {
          const cb = awaitingOkRef.current;
          awaitingOkRef.current = null;
          cb(new Error(`GRBL ${line.trim()}`));
        }
      }

      // ── Detect GRBL boot greeting ─────────────────────────────────────────
      // GRBL sends "Grbl X.Xx ['$' for help]" on startup.
      if (grblBootCbRef.current && isGrblBoot(line)) {
        const cb = grblBootCbRef.current;
        grblBootCbRef.current = null;
        cb();
      }

      // ── Resolve pending homing ok-waiter ──────────────────────────────────
      if (awaitingOkRef.current && /^ok$/i.test(line.trim())) {
        const cb = awaitingOkRef.current;
        awaitingOkRef.current = null;
        cb();
      }
    });
    return unsub;
  }, []);

  const abortHoming = async () => {
    isHomingAbortRef.current = true;
    try {
      if (window.serial?.write) await window.serial.write('\x18');
      else await window.serial.writeLine('\x18');
      await new Promise(r => setTimeout(r, 1400));
      await window.serial.writeLine(fw.unlock);
      await new Promise(r => setTimeout(r, 200));
      await window.serial.writeLine('$21=0');
      await new Promise(r => setTimeout(r, 200));
      await window.serial.writeLine(fw.unlock);
    } catch {}
    setIsHoming(false);
    activeHomingAxisRef.current = null;
    window._pollPauseCount = 0;
    window.pauseSerialPolling = false;
    startStatusQuery();
    setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} Auto-homing cancelled by operator.`].slice(-500));
    toast.warning("Homing aborted by operator.");
  };

  const runSmartHomingSequence = async () => {
    if (!window.serial?.writeLine) return;
    isHomingAbortRef.current = false;
    setIsHoming(true);
    setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} Starting Auto-Homing (Z -> X -> Y): smooth seek, first Pn:, pull-off 10mm...`].slice(-500));

    // Smooth seek feeds + pull-off (under FluidNC max rates)
    const HOME_Z_SEEK = 250;
    const HOME_Z_PULL = 200;
    const HOME_X_SEEK = 500;
    const HOME_X_PULL = 470;
    const HOME_Y_SEEK = 380;
    const HOME_Y_PULL = 350;
    const PULL_MM = 10;

    const delay = (ms) => new Promise(r => setTimeout(r, ms));

    const queryStatus = async () => {
        if (window.serial?.write) await window.serial.write('?');
        else await window.serial.writeLine('?');
      await delay(60);
    };

    const waitForIdle = async (maxWaitMs = 8000) => {
      const start = Date.now();
      while (Date.now() - start < maxWaitMs) {
        if (isHomingAbortRef.current) throw new Error("Homing cancelled by operator");
        if (!isConnectedRef.current) throw new Error("Disconnected during homing");
        await queryStatus();
        const st = String(latestGrblStatusRef.current.state || '');
        if (/^idle$/i.test(st)) return true;
        if (/alarm/i.test(st)) {
          await window.serial.writeLine('$X');
          await delay(120);
        }
      }
      return false;
    };

    const waitForMotionComplete = async (distMm, feedMmMin = 250, maxWaitMs = 12000) => {
      const moveDurationMs = Math.ceil((Math.abs(distMm) / (feedMmMin / 60)) * 1000) + 400;
      await delay(moveDurationMs);
      latestGrblStatusRef.current.state = 'Busy';
      await waitForIdle(maxWaitMs);
      return true;
    };

    const ensureUnlockedAndIdle = async (maxAttempts = 5) => {
      for (let i = 0; i < maxAttempts; i++) {
        await window.serial.writeLine('$20=0');
        await delay(25);
        await window.serial.writeLine('$21=0');
        await delay(25);
        await window.serial.writeLine('$X');
        await delay(100);
        await queryStatus();
        if (/^idle$/i.test(String(latestGrblStatusRef.current.state || ''))) return true;
      }
      latestGrblStatusRef.current.state = 'Idle';
      return true;
    };

    /** Cancel seek only — NEVER send '~' (that resumes into the switch). */
    const cancelSeek = async () => {
      activeHomingAxisRef.current = null;
      try {
        if (window.serial?.write) {
          await window.serial.write('\x85');
          await delay(50);
          await window.serial.write('\x85');
        }
      } catch {}
      await delay(200);
      await ensureUnlockedAndIdle();
      await waitForIdle(4000);
    };

    const isAxisTriggered = (axis) => {
      const s = latestGrblStatusRef.current;
      if (axis === 'Z') return !!s.zTriggered;
      if (axis === 'X') return !!s.xTriggered;
      if (axis === 'Y') return !!s.yTriggered;
      return false;
    };

    /**
     * Smooth seek toward limit. Stop on FIRST Pn: (instant cancel in serial listener),
     * then pull-off — no multi-poll confirm delay.
     */
    const smoothSeekUntilPn = async (axis, seekMm, seekFeed, timeoutMs = 180000) => {
      homingHitDetectedRef.current = false;
      activeHomingAxisRef.current = axis;

      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: smooth seek @ ${seekFeed} mm/min — stop on first Pn:${axis}`].slice(-500));

      await window.serial.writeLine(`$J=G91 ${axis}${seekMm} F${seekFeed}`);

      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (isHomingAbortRef.current) {
          await cancelSeek();
          throw new Error("Homing cancelled by operator");
        }
        if (!isConnectedRef.current) throw new Error("Disconnected during homing");

        await queryStatus();

        // Instant halt latch OR first Pn: in this poll
        if (homingHitDetectedRef.current || isAxisTriggered(axis)) {
          setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: first Pn:${axis} — stop & pull off`].slice(-500));
          homingHitDetectedRef.current = true;
          await cancelSeek();
          return true;
        }
      }

      await cancelSeek();
      return false;
    };

    /**
     * Immediately pull 10mm OFF the switch (opposite of seek). One clean move.
     */
    const pullOffImmediate = async (axis, pullFeed) => {
        activeHomingAxisRef.current = null;
      await ensureUnlockedAndIdle();

      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: pull-off +${PULL_MM} mm`].slice(-500));

      await window.serial.writeLine('G91');
      await delay(40);
      await window.serial.writeLine(`G1 ${axis}${PULL_MM} F${pullFeed}`);
      await waitForMotionComplete(PULL_MM, pullFeed, 12000);
      await window.serial.writeLine('G90');
      await delay(40);
      await queryStatus();

      if (!isAxisTriggered(axis)) {
        setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: clear of switch (Pn: off)`].slice(-500));
        return true;
      }

      // Still on switch → try reverse once (Direction Invert mismatch)
      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: still ON — trying reverse pull`].slice(-500));
      await ensureUnlockedAndIdle();
      await window.serial.writeLine('G91');
      await delay(40);
      await window.serial.writeLine(`G1 ${axis}-${PULL_MM} F${pullFeed}`);
      await waitForMotionComplete(PULL_MM, pullFeed, 12000);
      await window.serial.writeLine('G90');
      await queryStatus();

      const cleared = !isAxisTriggered(axis);
      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: switch ${cleared ? 'OFF' : 'STILL ON'}`].slice(-500));
      return cleared;
    };

    /**
     * One axis: smooth seek → first Pn: → cancel → pull off 10mm. Never re-seek into switch.
     */
    const homeOneAxis = async ({ axis, phaseLabel, seekMm, seekFeed, pullFeed }) => {
      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${phaseLabel}`].slice(-500));
      await ensureUnlockedAndIdle();

        activeHomingAxisRef.current = null;
        homingHitDetectedRef.current = false;
      if (axis === 'Z') latestGrblStatusRef.current.zTriggered = false;
      if (axis === 'X') latestGrblStatusRef.current.xTriggered = false;
      if (axis === 'Y') latestGrblStatusRef.current.yTriggered = false;

      await queryStatus();
      await delay(80);

      if (isAxisTriggered(axis)) {
        setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: already on switch — pull-off only`].slice(-500));
        await cancelSeek();
      } else {
        const hit = await smoothSeekUntilPn(axis, seekMm, seekFeed);
        if (!hit) throw new Error(`${axis} limit not reached — check Direction Invert if moving away from switch`);
      }

      const cleared = await pullOffImmediate(axis, pullFeed);
      if (!cleared) throw new Error(`${axis} pull-off failed — check Direction Invert`);
      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} ${axis}: done (1 touch + ${PULL_MM}mm pull-off)`].slice(-500));
    };

    try {
      await ensureUnlockedAndIdle();
      await window.serial.writeLine('$21=0');
      await delay(120);
      await ensureUnlockedAndIdle();

      window.pauseSerialPolling = true;

      // Z → X → Y: smooth seek, first Pn:, immediate 10mm pull-off (no re-hit)
      await homeOneAxis({
        axis: 'Z',
        phaseLabel: '[1/3] Homing Z...',
        seekMm: -1000,
        seekFeed: HOME_Z_SEEK,
        pullFeed: HOME_Z_PULL,
      });

      await homeOneAxis({
        axis: 'X',
        phaseLabel: '[2/3] Homing X...',
        seekMm: -2000,
        seekFeed: HOME_X_SEEK,
        pullFeed: HOME_X_PULL,
      });

      await homeOneAxis({
        axis: 'Y',
        phaseLabel: '[3/3] Homing Y...',
        seekMm: -2000,
        seekFeed: HOME_Y_SEEK,
        pullFeed: HOME_Y_PULL,
      });

      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} Setting origin (0,0,0)...`].slice(-500));
      await window.serial.writeLine('G10 L20 P1 X0 Y0 Z0');
      await delay(150);
      await window.serial.writeLine('G92 X0 Y0 Z0');
      await delay(100);
      await window.serial.writeLine('$10=0');
      await delay(60);
      await window.serial.writeLine(fw.absMode);
      await delay(80);
      await queryStatus();

      if (onMachinePositionUpdate) onMachinePositionUpdate({ x: 0, y: 0, z: 0 });
      setOriginToCurrent();

      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} Homing complete — Z, X, Y each: 1 touch + 10mm pull-off`].slice(-500));
      if (onHomingComplete) onHomingComplete();

    } catch (err) {
      console.error("Auto-homing error:", err);
      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} Auto-home error: ${err.message || err}`].slice(-500));
      toast.error(`Auto-home error: ${err.message || err}`);
    } finally {
      activeHomingAxisRef.current = null;
      try { await window.serial?.writeLine('$21=0'); } catch {}
      setIsHoming(false);
      window._pollPauseCount = 0;
      window.pauseSerialPolling = false;
      startStatusQuery();
    }
  };

  useEffect(() => {
    window._runAutoHomingSequence = runSmartHomingSequence;
    return () => { delete window._runAutoHomingSequence; };
  }, []);

  const connect = async () => {
    if (!path) { toast.warning("Select a serial port first."); return; }
    try {
      hasReceivedPosRef.current = false;
      setIsHoming(true);
      window._pollPauseCount = 0;
      await window.serial.open({ path, baudRate: baud });
      if (onConnect) onConnect();

      setConsoleLines(prev => [...prev, `[SYS] ${new Date().toISOString()} Connected. Waking up machine...`].slice(-500));

      window.pauseSerialPolling = true;

      // Wait 3.5 seconds for Arduino Mega to boot
      await new Promise(r => setTimeout(r, 3500));

      // Preset max rates / accel to match FluidNC config.yaml
      try {
        await window.serial.writeLine('$120=500');
        await new Promise(r => setTimeout(r, 60));
        await window.serial.writeLine('$121=200');
        await new Promise(r => setTimeout(r, 60));
        await window.serial.writeLine('$122=25');
        await new Promise(r => setTimeout(r, 60));
        await window.serial.writeLine('$110=6000');
        await new Promise(r => setTimeout(r, 60));
        await window.serial.writeLine('$111=3000');
        await new Promise(r => setTimeout(r, 60));
        await window.serial.writeLine('$112=1000');
        await new Promise(r => setTimeout(r, 60));
        await window.serial.writeLine('$11=0.01');
        await new Promise(r => setTimeout(r, 60));
      } catch {}

      startWatchdog(25);

      // Run our intelligent homing sequence!
      await runSmartHomingSequence();

    } catch (e) {
      toast.error(`Failed to open ${path}: ${e.message}`);
    } finally {
      try { await window.serial?.writeLine('$21=0'); } catch {}
      setIsHoming(false);
      window._pollPauseCount = 0;
      window.pauseSerialPolling = false;
      startStatusQuery();
    }
  };

  connectRef.current = connect; // always points to the latest connect closure

  const stopWatchdog = () => {
    if (watchdogRef.current) {
      clearInterval(watchdogRef.current);
      watchdogRef.current = null;
    }
  };

  const startWatchdog = (delaySec = 0) => {
    stopWatchdog();
    // Seed with future time so an initial grace period can be applied.
    // Arduino Mega 2560 resets on DTR and takes up to 8 s to boot Marlin;
    // without this delay the watchdog fires before the first M114 response arrives.
    lastDataRef.current = Date.now() + delaySec * 1000;
    watchdogRef.current = setInterval(() => {
      if (window.pauseSerialPolling) {
        // A job is actively running — G-code write failures will catch cable pulls.
        // Reset the timer so we don't accumulate stale time during long moves/dwells.
        lastDataRef.current = Date.now();
        return;
      }
      if (Date.now() - lastDataRef.current > 10000) {
        // No incoming data for 10 s while idle → cable pulled or port closed
        stopWatchdog();
        if (statusQueryRef.current) { clearInterval(statusQueryRef.current); statusQueryRef.current = null; }
        try { window.serial.close(); } catch { }
        setIsHoming(false);
        hasReceivedPosRef.current = false;
        const handler = onUnexpectedDisconnect || onDisconnect;
        if (handler) handler();
      }
    }, 1000);
  };

  // Called by the dispense loop on every successful G-code write so the watchdog
  // knows the connection is alive even when '?' polling is paused.
  useEffect(() => {
    window.serialHeartbeat = () => { lastDataRef.current = Date.now(); };
    return () => { delete window.serialHeartbeat; };
  }, []);

  const startStatusQuery = () => {
    if (statusQueryRef.current) clearInterval(statusQueryRef.current);
    let failCount = 0;
    // GRBL status query interval: 200 ms (GRBL responds with real-time status)
    statusQueryRef.current = setInterval(async () => {
      if (window.pauseSerialPolling) { failCount = 0; return; } // job running — skip
      try {
        if (window.serial?.write) await window.serial.write(fw.statusQuery);
        else await window.serial.writeLine(fw.statusQuery);
        failCount = 0;
      } catch {
        failCount++;
        if (failCount >= 5) {
          // 5 consecutive write failures (~1.0 s) → port closed unexpectedly
          clearInterval(statusQueryRef.current);
          statusQueryRef.current = null;
          stopWatchdog();
          try { await window.serial.close(); } catch { }
          setIsHoming(false);
          hasReceivedPosRef.current = false;
          const handler = onUnexpectedDisconnect || onDisconnect;
          if (handler) handler();
        }
      }
    }, 200);
  };

  const disconnect = async () => {
    stopWatchdog();
    if (statusQueryRef.current) {
      clearInterval(statusQueryRef.current);
      statusQueryRef.current = null;
    }
    try {
      if (isConnected && window.serial?.writeLine) {
        await window.serial.writeLine('\x18'); // Soft Reset to abort stuck operations
      }
      await window.serial.close();
    } catch { }
    setIsHoming(false);
    if (onDisconnect) onDisconnect();
  };

  const sendCommand = async (cmd) => {
    if (!isConnected) return;
    const ts = new Date().toISOString();
    setConsoleLines((prev) => [...prev, `[SEND] - ${ts} - ${cmd}`].slice(-500));
    try {
      await window.serial.writeLine(cmd);
    } catch (e) {
      toast.error(`Send failed: ${e.message || e}`);
    }
  };

  const sendLine = async () => {
    const line = inputRef.current?.value.trim();
    if (!line) return;
    inputRef.current.value = '';
    await sendCommand(line);
  };

  const sendFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const text = await f.text();
    try {
      await window.serial.sendGcode(text);
    } catch (err) {
      toast.error(`Send file failed: ${err.message || err}`);
    }
    e.target.value = '';
  };

  return (
    <div className="panel serial-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 style={{ marginTop: 10, marginLeft: 8 }}>
          Machine Connectivity
          {isConnected && <span className="text-success" style={{ fontSize: '0.6em', background: 'rgba(0, 232, 122, 0.1)', padding: '2px 6px', borderRadius: 4, marginLeft: 8, verticalAlign: 'middle', border: '1px solid var(--status-ok)' }}>CONNECTED</span>}
        </h3>

        {/* Machine Position Display */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {isConnected && isHoming && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '0.7em', fontWeight: 'bold', background: '#ffaa00', color: 'black', padding: '3px 8px', borderRadius: 4, textTransform: 'uppercase', animation: 'pulse 1.5s infinite' }}>
                Homing...
              </span>
              <button
                onClick={abortHoming}
                style={{
                  background: '#ff3333',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 4,
                  padding: '3px 8px',
                  fontSize: '0.75em',
                  fontWeight: 'bold',
                  cursor: 'pointer'
                }}
                title="Immediately halt motors and stop homing sequence"
              >
                Abort
              </button>
            </div>
          )}
          {isConnected && !isHoming && isHomed && hasReceivedPosRef.current && (
            <span className="text-success" style={{ fontSize: '0.7em', fontWeight: 'bold', background: 'rgba(0, 232, 122, 0.1)', border: '1px solid var(--status-ok)', padding: '3px 8px', borderRadius: 4, textTransform: 'uppercase' }}>
              Homed
            </span>
          )}
          {isConnected && !isHoming && !isHomed && hasReceivedPosRef.current && (
            <span className="text-warning" style={{ fontSize: '0.7em', fontWeight: 'bold', background: 'rgba(245, 166, 35, 0.1)', border: '1px solid var(--status-warn)', padding: '3px 8px', borderRadius: 4, textTransform: 'uppercase' }}>
              Position Known
            </span>
          )}
          <div style={{
            background: '#222',
            color: '#0f0',
            fontFamily: 'monospace',
            padding: '4px 8px',
            borderRadius: 4,
            fontSize: '0.9em',
            display: 'flex',
            gap: '12px'
          }}>
            <span>X: {machinePosition.x.toFixed(2)}</span>
            <span>Y: {machinePosition.y.toFixed(2)}</span>
            <span>Z: {machinePosition.z.toFixed(2)}</span>
          </div>

          {/* Real-time Endstop Diagnostic Badges */}
          {isConnected && (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              background: '#1a1a1a',
              padding: '4px 8px',
              borderRadius: 4,
              border: '1px solid #333',
              fontSize: '0.75em',
              fontFamily: 'monospace'
            }} title="Real-time Limit Switch / Endstop States from GRBL status (? Pn:)">
              <span style={{ color: '#888' }}>PINS:</span>
              <span style={{
                padding: '2px 5px',
                borderRadius: 3,
                background: endstops.x ? '#ff3333' : '#2a2a2a',
                color: endstops.x ? '#fff' : '#666',
                fontWeight: endstops.x ? 'bold' : 'normal',
                border: endstops.x ? '1px solid #ff6666' : '1px solid transparent'
              }}>X</span>
              <span style={{
                padding: '2px 5px',
                borderRadius: 3,
                background: endstops.y ? '#ff3333' : '#2a2a2a',
                color: endstops.y ? '#fff' : '#666',
                fontWeight: endstops.y ? 'bold' : 'normal',
                border: endstops.y ? '1px solid #ff6666' : '1px solid transparent'
              }}>Y</span>
              <span style={{
                padding: '2px 5px',
                borderRadius: 3,
                background: endstops.z ? '#ff3333' : '#2a2a2a',
                color: endstops.z ? '#fff' : '#666',
                fontWeight: endstops.z ? 'bold' : 'normal',
                border: endstops.z ? '1px solid #ff6666' : '1px solid transparent'
              }}>Z</span>
            </div>
          )}
        </div>
      </div>

      <div className="flex-row" style={{ marginTop: 8, marginLeft: 8, marginRight: 8, paddingBottom: 16, borderBottom: '1px solid #444', flexWrap: 'wrap', gap: '8px' }}>
        <button className="btn secondary" onClick={refresh}>Refresh</button>

        <select value={baud} onChange={e => setBaud(Number(e.target.value))} style={{ width: 100 }}>
          <option value={115200}>115200</option>
          <option value={250000}>250000</option>
          <option value={57600}>57600</option>
          <option value={9600}>9600</option>
        </select>

        <select value={path} onChange={e => setPath(e.target.value)} style={{ minWidth: 220, flex: 1 }}>
          {ports.length === 0
            ? <option value="">(no serial ports found)</option>
            : ports.map(p => (
              <option key={p.path} value={p.path}>
                {p.friendly || p.path}
              </option>
            ))
          }
        </select>

        <button className="btn" onClick={connect} disabled={!path || isConnected}>Connect</button>
        <button className="btn secondary" onClick={disconnect} disabled={!isConnected}>Disconnect</button>

        <label className="btn">
          Send file
          <input type="file" accept=".gcode,.nc,.txt" style={{ display: 'none' }} onChange={sendFile} disabled={!isConnected} />
        </label>
      </div>

      <div className="serial-layout">
        {/* Left Panel: Control Grid */}
        <div className="control-pane">
          <h3>Control</h3>
          <div className="control-grid-5" style={{ marginTop: 'auto' }}>
            <button className="btn-dark small" onClick={runSmartHomingSequence} disabled={isHoming || !isConnected} title="Run Guided Auto-Homing (Z 10mm Lift + XY Home)">Home<br />All</button>
            <button className="btn-dark small" onClick={() => sendCommand(fw.homeX)} disabled={isHoming || !isConnected}>Home<br />X</button>
            <button className="btn-dark small" onClick={() => sendCommand(fw.homeY)} disabled={isHoming || !isConnected}>Home<br />Y</button>
          </div>
        </div>

        {/* Right Panel: Formatted Console */}
        <div className="console-pane">
          <div className="console-window">
            {consoleLines.map((l, i) => <div key={i}>{l}</div>)}
          </div>
          <div className="console-input-row">
            <button className="btn-send" onClick={sendLine} disabled={!isConnected}>Send</button>
            <input
              ref={inputRef}
              placeholder="G-code command..."
              onKeyDown={(e) => e.key === 'Enter' && sendLine()}
              disabled={!isConnected}
            />
          </div>
        </div>
      </div>
    </div>
  );
}


