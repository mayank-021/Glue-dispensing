import { useState, useEffect, useCallback } from 'react';
import { fw } from '../lib/firmware/grblCommands.js';

export function useMotionManager(payloadStatus, isEmergencyStopped) {
  // Speeds are mm/s. At job time they are ×60 → mm/min, then clamped to SAFE_FEEDS (maxXY=3000).
  // FluidNC Y max 3000 mm/min → 50 mm/s; Rapid uses ~42 mm/s (2500 mm/min travel).
  const MAX_SPEED_MMS = 50;
  
  const defaultProfiles = {
    Rapid: { speed: 42, accel: 200, decel: 200 },
    Soldering: { speed: 15, accel: 100, decel: 100 },
    Calibration: { speed: 10, accel: 80, decel: 80 },
    Homing: { speed: 25, accel: 150, decel: 150 }
  };

  const [profiles, setProfiles] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem('motionProfiles'));
      if (stored) {
        const merged = { ...defaultProfiles };
        for (const name of Object.keys(defaultProfiles)) {
          if (!stored[name]) continue;
          merged[name] = { ...defaultProfiles[name], ...stored[name] };
          // Migrate old Mega-era slow profiles (≤5 mm/s) up to FluidNC defaults
          if ((Number(merged[name].speed) || 0) < defaultProfiles[name].speed * 0.5) {
            merged[name].speed = defaultProfiles[name].speed;
            merged[name].accel = defaultProfiles[name].accel;
            merged[name].decel = defaultProfiles[name].decel;
          }
        }
        return merged;
      }
    } catch {
      // fallback
    }
    return defaultProfiles;
  });

  const [activeProfileName, setActiveProfileName] = useState('Rapid');
  
  // Safe state computation
  const isSafeToMoveFast = !isEmergencyStopped && payloadStatus !== 'OVER_LIMIT';
  const restrictionReason = isEmergencyStopped ? 'Emergency Stop Active' :
                            payloadStatus === 'OVER_LIMIT' ? 'Payload exceeds safe limits' : null;

  useEffect(() => {
    localStorage.setItem('motionProfiles', JSON.stringify(profiles));
  }, [profiles]);

  const updateProfile = useCallback((name, updates) => {
    setProfiles(prev => {
      const current = prev[name];
      const nextSpeed = Math.min(MAX_SPEED_MMS, Math.max(0, updates.speed !== undefined ? updates.speed : current.speed));
      return {
        ...prev,
        [name]: { ...current, ...updates, speed: nextSpeed }
      };
    });
  }, []);

  const getActiveSettings = useCallback(() => {
    let settings = profiles[activeProfileName];
    if (!isSafeToMoveFast) {
      settings = { ...settings, speed: Math.min(settings.speed, 20) };
    }
    return settings;
  }, [profiles, activeProfileName, isSafeToMoveFast]);

  const applyProfileToMachine = useCallback(async (profileName) => {
    setActiveProfileName(profileName);
    console.log('[MotionManager] Switched active profile to: ' + profileName);
  }, []);

  return {
    profiles,
    activeProfileName,
    updateProfile,
    applyProfileToMachine,
    getActiveSettings,
    maxSpeedMmS: MAX_SPEED_MMS,
    isSafeToMoveFast,
    restrictionReason
  };
}

