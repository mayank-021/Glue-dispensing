"""
Python Vision Co-Processor for Glue Dispensing Machine
=======================================================
Architecture: FastAPI server that exclusively owns the USB camera.
- Streams smooth MJPEG video to the React frontend at /video_feed
- Detects fiducials via Hough Circle Transform and calculates offsets
- Reports sharpness score for future Z-axis Auto-Focus logic
- Exposes REST API for React to trigger detection and read results
"""

import os
import sys

# Suppress low-level OpenCV C++ debug logs
os.environ["OPENCV_LOG_LEVEL"] = "ERROR"
os.environ["OPENCV_VIDEOIO_DEBUG"] = "0"

import cv2
import numpy as np
import threading
import time
import json
import itertools
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, JSONResponse
from pydantic import BaseModel

# ──────────────────────────────────────────────
# Configuration
# ──────────────────────────────────────────────
CAMERA_INDEX = 1 if os.name == 'nt' else 0  # 1 on Windows (laptop camera=0, USB=1), 0 on Linux/Raspberry Pi
FRAME_WIDTH  = 1280
FRAME_HEIGHT = 720
MJPEG_QUALITY = 68 if os.name != 'nt' else 85  # Optimized JPEG quality for Pi 4 CPU
DETECTION_INTERVAL = 0.06  # Real-time 60ms detection response for responsive motion tracking

# Hough Circle parameters — tune these for your fiducial size
HOUGH_DP          = 1.2
HOUGH_MIN_DIST    = 22    # Allow inner metal pad to be found even if outer clearance ring is also detected
HOUGH_PARAM1      = 80    # Canny upper threshold
HOUGH_PARAM2      = 22    # Accumulator threshold (lowered to find smaller/dimmer fiducials)
HOUGH_MIN_RADIUS  = 10    # Min fiducial radius (tiny silver dots are small!)
HOUGH_MAX_RADIUS  = 80    # Max fiducial radius in pixels
PX_PER_MM         = 98.5  # Calibrated pixels-per-mm

# ──────────────────────────────────────────────
# Shared state (thread-safe via a lock)
# ──────────────────────────────────────────────
state_lock = threading.Lock()
shared_state = {
    "detecting":     True,     # Always active by default so camera tracks fiducials immediately
    "target_info":   None,     # Optional dict: expected geometry & label for armed fiducial
    "locked":        False,    # True when confirmed fiducial is tracked
    "confidence":    0.0,      # Current detection confidence score (0.0 to 1.0)
    "circles":       [],       # List of detected circles [{x, y, r, offset_dx, offset_dy}]
    "best_circle":   None,     # The single best/nearest-to-crosshair circle
    "offset_dx":     0.0,      # mm offset to move camera crosshair onto best circle
    "offset_dy":     0.0,
    "sharpness":     0.0,      # Laplacian variance (higher = sharper = more in-focus)
    "frame_count":   0,
    "camera_ok":     True,
    "tried_indices": [],       # Populated if camera open failed — lists all indices tried
}

# ──────────────────────────────────────────────
# Lens distortion calibration state
# ──────────────────────────────────────────────
CALIBRATION_DIR  = os.path.join(os.path.dirname(__file__), "calibration_frames")
CALIBRATION_FILE = os.path.join(os.path.dirname(__file__), "lens_calibration.json")
CHESSBOARD_SIZE  = (9, 6)   # inner corners (columns, rows) on your printed pattern

calib_lock = threading.Lock()
calib_state = {
    "calibrated":    False,
    "camera_matrix": None,   # 3×3 np array, None until computed
    "dist_coeffs":   None,   # 1×5 np array, None until computed
    "captures":      0,      # number of accepted calibration frames
    "rms_error":     None,
}

def _load_calibration():
    """Try to restore lens calibration from the saved JSON file on disk."""
    if not os.path.exists(CALIBRATION_FILE):
        return
    try:
        with open(CALIBRATION_FILE, "r") as f:
            data = json.load(f)
        mtx = np.array(data["camera_matrix"], dtype=np.float64)
        dist = np.array(data["dist_coeffs"], dtype=np.float64)
        with calib_lock:
            calib_state["camera_matrix"] = mtx
            calib_state["dist_coeffs"]   = dist
            calib_state["calibrated"]    = True
            calib_state["rms_error"]     = data.get("rms_error")
            calib_state["captures"]      = data.get("captures", 0)
        print(f"[Calibration] Loaded from {CALIBRATION_FILE} (RMS={data.get('rms_error')})")
    except Exception as e:
        print(f"[Calibration] Load failed: {e}")

_load_calibration()

# ──────────────────────────────────────────────
# Camera capture (runs in a dedicated background thread)
# ──────────────────────────────────────────────
latest_frame = None
frame_lock = threading.Lock()
camera_thread_running = True
camera_cap = None          # Global reference so API endpoints can adjust camera properties

def camera_loop():
    """
    Continuously reads frames from the USB camera and stores the latest one.
    Runs in its own daemon thread so it never blocks the web server or the
    vision analysis thread.
    """
    global latest_frame, camera_cap
    _backend = cv2.CAP_DSHOW if os.name == 'nt' else cv2.CAP_V4L2

    # Helper to configure camera properties BEFORE reading frames
    def setup_cap(c):
        try:
            c.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
            c.set(cv2.CAP_PROP_FRAME_WIDTH,  FRAME_WIDTH)
            c.set(cv2.CAP_PROP_FRAME_HEIGHT, FRAME_HEIGHT)
            c.set(cv2.CAP_PROP_FPS, 30)
            # On Linux V4L2, keep standard buffer size (4) to prevent driver queue underflow stalls!
            # BUFFERSIZE=1 should only be used on Windows DSHOW.
            if os.name == 'nt':
                c.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            else:
                c.set(cv2.CAP_PROP_BUFFERSIZE, 4)
        except Exception as e:
            print(f"[Vision] Warning: Failed to set camera properties: {e}", flush=True)

    # On Linux/Pi, prioritize index 0, then even indices 2, 4 (capture nodes), then others
    if os.name == 'nt':
        indices_to_try = [CAMERA_INDEX] + [i for i in range(4) if i != CAMERA_INDEX]
    else:
        indices_to_try = [0, 2, 4, 1, 3]

    cap = None
    opened_index = None

    for idx in indices_to_try:
        try:
            print(f"[Vision] Trying camera index {idx}...", flush=True)
            candidate = cv2.VideoCapture(idx, _backend)
            if candidate is None or not candidate.isOpened():
                candidate = cv2.VideoCapture(idx)

            if candidate is not None and candidate.isOpened():
                # Configure format and dimensions BEFORE reading frames to prevent V4L2 pipeline stall
                setup_cap(candidate)
                ret, test_frame = candidate.read()
                if ret and test_frame is not None:
                    cap = candidate
                    opened_index = idx
                    print(f"[Vision] Camera successfully found and opened at index {idx}", flush=True)
                    break
                else:
                    candidate.release()
            else:
                if candidate is not None:
                    candidate.release()
        except Exception as e:
            print(f"[Vision] Exception trying index {idx}: {e}", flush=True)

    if cap is None or not cap.isOpened():
        print(f"[Vision] ERROR: No camera found on indices {indices_to_try}. Check USB connection and group permissions (sudo usermod -a -G video $USER).", flush=True)
        with state_lock:
            shared_state["camera_ok"] = False
            shared_state["tried_indices"] = indices_to_try
        return

    actual_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    actual_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    actual_fps = int(cap.get(cv2.CAP_PROP_FPS))

    camera_cap = cap  # Expose to API endpoints for live property changes
    with state_lock:
        shared_state["camera_ok"] = True
        shared_state["actual_width"] = actual_w
        shared_state["actual_height"] = actual_h
    print(f"[Vision] Camera opened on index {opened_index}: requested {FRAME_WIDTH}x{FRAME_HEIGHT}, ACTUAL: {actual_w}x{actual_h} @ {actual_fps}fps", flush=True)

    consec_fails = 0
    while camera_thread_running:
        ret, frame = cap.read()
        if ret and frame is not None:
            consec_fails = 0
            with frame_lock:
                latest_frame = frame
            with state_lock:
                shared_state["frame_count"] += 1
        else:
            consec_fails += 1
            if consec_fails % 30 == 0:
                print(f"[Vision] Warning: Frame read returned False ({consec_fails} drops)", flush=True)
            if consec_fails > 60:
                # 2 seconds of consecutive drops: camera stalled, attempt driver reconnect
                print(f"[Vision] Camera feed stalled on index {opened_index}. Attempting reconnection...", flush=True)
                cap.release()
                time.sleep(0.3)
                rec = cv2.VideoCapture(opened_index, _backend)
                if not rec.isOpened():
                    rec = cv2.VideoCapture(opened_index)
                if rec.isOpened():
                    setup_cap(rec)
                    ret_test, _ = rec.read()
                    if ret_test:
                        cap = rec
                        camera_cap = cap
                        consec_fails = 0
                        print(f"[Vision] Camera restart succeeded!", flush=True)
                time.sleep(0.5)
            time.sleep(0.01)

    camera_cap = None
    cap.release()
    print("[Vision] Camera released.")


def get_effective_px_per_mm(w: int) -> float:
    """
    PX_PER_MM is calibrated at reference width 1280.
    If the camera negotiated 640 width on Linux, scale proportionally so physical mm is identical!
    """
    base_val = PX_PER_MM if PX_PER_MM > 40 else 98.5
    if w <= 0 or w == 1280:
        return base_val
    return base_val * (float(w) / 1280.0)


def get_frame() -> np.ndarray | None:
    with frame_lock:
        if latest_frame is None:
            return None
        frame = latest_frame.copy()
    with calib_lock:
        if calib_state["calibrated"] and calib_state["camera_matrix"] is not None:
            frame = cv2.undistort(frame, calib_state["camera_matrix"], calib_state["dist_coeffs"])
    return frame


def refine_fiducial_to_metal_pad(gray: np.ndarray, px: int, py: int, pr: int):
    """
    HoughCircles frequently locks onto the dark solder-mask clearance ring
    (larger than the copper/HASL pad). Snap centre + radius to the bright
    metallic pad so downstream isolation/fill checks see the real fiducial.
    Returns (px, py, pr) refined, or the originals if refinement fails.
    """
    h, w = gray.shape[:2]
    margin = max(pr + 8, int(pr * 1.15))
    x1 = max(0, px - margin)
    y1 = max(0, py - margin)
    x2 = min(w, px + margin)
    y2 = min(h, py + margin)
    roi = gray[y1:y2, x1:x2]
    if roi.size < 25:
        return px, py, pr

    # Mask out corners beyond 1.15*pr so an adjacent white bed edge cannot skew Otsu
    blurred = cv2.GaussianBlur(roi, (5, 5), 0)
    roi_cx, roi_cy = px - x1, py - y1
    ry_i, rx_i = np.ogrid[:roi.shape[0], :roi.shape[1]]
    in_circle = np.hypot(rx_i - roi_cx, ry_i - roi_cy) <= max(10, pr * 1.12)
    circle_vals = blurred[in_circle]
    if circle_vals.size < 25:
        return px, py, pr
    otsu_t, _ = cv2.threshold(circle_vals.reshape(-1, 1), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    _, thresh = cv2.threshold(blurred, float(otsu_t), 255, cv2.THRESH_BINARY)
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    best_cnt = None
    best_score = float("inf")
    expected_area = max(1.0, np.pi * (pr * pr))

    for cnt in contours or []:
        area = cv2.contourArea(cnt)
        if area < 12:
            continue
        peri = cv2.arcLength(cnt, True)
        if peri <= 0:
            continue
        circularity = (4 * np.pi * area) / (peri * peri)
        if circularity < 0.35:
            continue
        M = cv2.moments(cnt)
        if M["m00"] == 0:
            continue
        cx_cnt = M["m10"] / M["m00"]
        cy_cnt = M["m01"] / M["m00"]
        dist = np.hypot(cx_cnt - roi_cx, cy_cnt - roi_cy)
        # Prefer the bright blob near the Hough centre whose size is at most
        # the Hough radius (metal pad ⊆ clearance ring).
        size_ratio = area / expected_area
        if size_ratio > 1.35 or dist > max(pr * 1.15, 18):
            continue
        score = dist + abs(size_ratio - 0.55) * 12.0  # metal pad often ~50-70% of clearance r
        if score < best_score:
            best_score = score
            best_cnt = cnt

    if best_cnt is not None:
        (fx, fy), fr = cv2.minEnclosingCircle(best_cnt)
        if max(20, pr * 0.42) <= fr <= pr * 1.15:
            return int(round(x1 + fx)), int(round(y1 + fy)), int(round(fr))

    # Fallback: radial brightness drop (metal → dark clearance) when Otsu contours
    # are jagged from glare, JPEG artifacts, or crosshair lines.
    max_r = min(pr + 6, px, py, w - px - 1, h - py - 1)
    if max_r >= 8:
        ys, xs = np.ogrid[-max_r:max_r + 1, -max_r:max_r + 1]
        dist_map = np.sqrt(xs.astype(np.float32) ** 2 + ys.astype(np.float32) ** 2)
        patch = gray[py - max_r:py + max_r + 1, px - max_r:px + max_r + 1]
        if patch.shape == dist_map.shape:
            profile = []
            for r in range(2, max_r):
                ring = (dist_map >= r - 0.5) & (dist_map < r + 0.5)
                profile.append(float(patch[ring].mean()) if np.any(ring) else 0.0)
            if len(profile) >= 4:
                diffs = np.diff(np.asarray(profile, dtype=np.float32))
                best_r, best_drop = None, 10.0
                for i, drop in enumerate(diffs):
                    r = i + 2
                    if r < max(6, int(pr * 0.30)) or r > pr:
                        continue
                    if drop > best_drop:
                        best_drop = float(drop)
                        best_r = r
                if best_r is not None:
                    return px, py, int(best_r)

    return px, py, pr


def get_pad_geometric_center(gray: np.ndarray, px: int, py: int, pr: int):
    """
    Computes the glare-immune subpixel geometric centre of a metallic fiducial pad
    using ring-relative midpoint thresholding + convexHull + minEnclosingCircle.
    Returns (cx_subpx, cy_subpx, r_subpx) or None if segmentation fails.
    """
    h, w = gray.shape[:2]
    bs = max(24, int(pr * 1.85))
    x1, y1 = max(0, int(px) - bs), max(0, int(py) - bs)
    x2, y2 = min(w, int(px) + bs), min(h, int(py) + bs)
    if x2 - x1 < 12 or y2 - y1 < 12:
        return None
    roi = gray[y1:y2, x1:x2]
    rcx, rcy = float(px - x1), float(py - y1)
    ry, rx = np.ogrid[:roi.shape[0], :roi.shape[1]]
    rd = np.hypot(rx - rcx, ry - rcy)
    cz = rd <= pr * 0.90
    rz = (rd >= pr * 1.20) & (rd <= pr * 1.65)
    if not np.any(cz) or not np.any(rz):
        return None
    cmed = float(np.median(roi[cz]))
    rmed = float(np.median(roi[rz]))
    seg_t = int(max(75, min(195, (cmed + rmed) * 0.5)))
    _, th = cv2.threshold(cv2.GaussianBlur(roi, (5, 5), 0), seg_t, 255, cv2.THRESH_BINARY)
    th = cv2.morphologyEx(th, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    cnts, _ = cv2.findContours(th, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cnts:
        return None
    best_cnt = None
    best_score = float("inf")
    exp_area = np.pi * (pr * pr)
    for c in cnts:
        area = cv2.contourArea(c)
        if area < exp_area * 0.35 or area > exp_area * 2.2:
            continue
        if cv2.pointPolygonTest(c, (rcx, rcy), False) >= 0:
            best_cnt = c
            break
        M = cv2.moments(c)
        if M["m00"] == 0:
            continue
        d = np.hypot(M["m10"] / M["m00"] - rcx, M["m01"] / M["m00"] - rcy)
        if d < best_score:
            best_score = d
            best_cnt = c
    if best_cnt is None:
        return None
    hull = cv2.convexHull(best_cnt)
    (fx, fy), fr = cv2.minEnclosingCircle(hull)
    if fr < max(10.0, pr * 0.55) or fr > pr * 1.55:
        return None
    if np.hypot(fx - rcx, fy - rcy) > pr * 0.85:
        return None
    return float(x1 + fx), float(y1 + fy), float(fr)


# ──────────────────────────────────────────────
# Vision Analysis (runs in a dedicated background thread)
# ──────────────────────────────────────────────
def vision_loop():
    """
    Continuously analyses frames for fiducials and sharpness.
    Runs at DETECTION_INTERVAL rate (not at camera frame rate) to
    avoid consuming too much CPU during dispensing.
    """
    sticky_best_circle = None
    lock_decay_frames = 0

    while camera_thread_running:
        frame = get_frame()
        if frame is None:
            time.sleep(DETECTION_INTERVAL)
            continue

        with state_lock:
            is_detecting = shared_state["detecting"]
            target_info  = shared_state.get("target_info")

        if not is_detecting:
            time.sleep(0.2)
            continue

        h, w = frame.shape[:2]
        cx, cy = w // 2, h // 2  # Crosshair centre in pixels

        # ── Sharpness (Optimized Laplacian on downscaled frame) ────
        gray        = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        small_gray  = cv2.resize(gray, (320, 180), interpolation=cv2.INTER_NEAREST)
        sharpness   = float(cv2.Laplacian(small_gray, cv2.CV_16S).var())

        # ── Fiducial Detection ───────────────────────────────────────
        detected_circles = []
        best_circle = None
        offset_dx = 0.0
        offset_dy = 0.0
        locked_state = False
        conf_state = 0.0

        if is_detecting:
            # Optimize for Pi 4: Crop central 600x600 region where fiducials are positioned
            roi_w = min(600, w)
            roi_h = min(600, h)
            rx1 = (w - roi_w) // 2
            ry1 = (h - roi_h) // 2
            gray_crop = gray[ry1:ry1+roi_h, rx1:rx1+roi_w]
            # CLAHE boosts metal-pad edges so Hough does not only see the larger clearance ring
            clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
            enhanced = clahe.apply(gray_crop)
            blurred = cv2.GaussianBlur(enhanced, (7, 7), 1.5)

            # Target fiducial expectations (if armed from UI)
            exp_radius_mm = float(target_info.get("expected_radius_mm", 0.5)) if target_info else 0.5
            exp_dx = float(target_info.get("expected_dx", 0.0)) if target_info else 0.0
            exp_dy = float(target_info.get("expected_dy", 0.0)) if target_info else 0.0
            target_label = str(target_info.get("target_id", "FID")) if target_info else "TARGET"

            # Dynamic search radius bounds tightly centered around expected fiducial
            # Allow smaller radii so metal pad (inside clearance) is findable, and slightly
            # larger max so clearance-ring hits can still be refined down to the pad.
            eff_px_mm = get_effective_px_per_mm(w)
            hough_min_r = max(6, int(exp_radius_mm * 0.35 * eff_px_mm))
            hough_max_r = min(120, int(exp_radius_mm * 1.80 * eff_px_mm))

            raw = cv2.HoughCircles(
                blurred,
                cv2.HOUGH_GRADIENT,
                dp=HOUGH_DP,
                minDist=HOUGH_MIN_DIST,
                param1=HOUGH_PARAM1,
                param2=HOUGH_PARAM2,
                minRadius=hough_min_r,
                maxRadius=hough_max_r
            )

            # Collect candidates from BOTH HoughCircles and adaptive-threshold contours
            # so matte grey pads, shiny HASL domes, and board-edge fiducials are all found.
            candidate_list = []
            if raw is not None:
                for (cpx, cpy, pr) in np.round(raw[0, :]).astype(int):
                    candidate_list.append((int(cpx + rx1), int(cpy + ry1), int(pr)))

            try:
                blk = max(31, min(65, int(exp_radius_mm * 1.2 * eff_px_mm) | 1))
                if blk % 2 == 0:
                    blk += 1
                adap = cv2.adaptiveThreshold(
                    blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, blk, -6
                )
                c_contours, _ = cv2.findContours(adap, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                min_c_area = np.pi * (hough_min_r ** 2) * 0.65
                max_c_area = np.pi * (hough_max_r ** 2) * 1.45
                for cnt in c_contours or []:
                    c_area = cv2.contourArea(cnt)
                    if c_area < min_c_area or c_area > max_c_area:
                        continue
                    c_peri = cv2.arcLength(cnt, True)
                    if c_peri <= 0:
                        continue
                    c_circ = (4.0 * np.pi * c_area) / (c_peri * c_peri)
                    if c_circ < 0.62:
                        continue
                    (fx, fy), fr = cv2.minEnclosingCircle(cnt)
                    fx_full = int(round(fx + rx1))
                    fy_full = int(round(fy + ry1))
                    fr_int = int(round(fr))
                    if fr_int < hough_min_r or fr_int > hough_max_r:
                        continue
                    if not any(np.hypot(fx_full - ex, fy_full - ey) < max(12, fr_int * 0.6) for (ex, ey, _) in candidate_list):
                        candidate_list.append((fx_full, fy_full, fr_int))
            except Exception:
                pass

            is_locked = False
            if candidate_list:
                # Convert pixel coordinates to machine-space mm offsets from crosshair
                for (raw_px, raw_py, raw_pr) in candidate_list:
                    rx_p, ry_p, rr_p = refine_fiducial_to_metal_pad(gray, raw_px, raw_py, int(raw_pr))
                    # Keep refined circle unless shrinking degraded core-vs-ring contrast (e.g., dome highlight)
                    px, py, pr = rx_p, ry_p, rr_p
                    if (rx_p, ry_p, rr_p) != (raw_px, raw_py, int(raw_pr)) and rr_p < int(raw_pr) * 0.85:
                        def _quick_contrast(cx0, cy0, cr0):
                            b0 = int(cr0 * 1.8)
                            xa, ya = max(0, cx0 - b0), max(0, cy0 - b0)
                            xb, yb = min(w, cx0 + b0), min(h, cy0 + b0)
                            p0 = gray[ya:yb, xa:xb]
                            if p0.size < 25: return -999.0
                            yy, xx = np.ogrid[:p0.shape[0], :p0.shape[1]]
                            dd = np.hypot(xx - (cx0 - xa), yy - (cy0 - ya))
                            cz0, rz0 = dd <= cr0 * 0.9, (dd >= cr0 * 1.2) & (dd <= cr0 * 1.65)
                            if not np.any(cz0) or not np.any(rz0): return -999.0
                            return float(np.median(p0[cz0])) - float(np.median(p0[rz0]))
                        if _quick_contrast(rx_p, ry_p, rr_p) < _quick_contrast(raw_px, raw_py, int(raw_pr)) - 4.0:
                            px, py, pr = raw_px, raw_py, int(raw_pr)

                    # Deduplicate after refinement
                    if any(np.hypot(px - c["pixel_x"], py - c["pixel_y"]) < max(12, pr * 0.6) for c in detected_circles):
                        continue

                    box_size = int(pr * 2.5)
                    x1 = max(0, px - box_size)
                    y1 = max(0, py - box_size)
                    x2 = min(w, px + box_size)
                    y2 = min(h, py + box_size)
                    if x2 - x1 < 5 or y2 - y1 < 5: continue
                    
                    roi = gray[y1:y2, x1:x2]
                    roi_cx, roi_cy = px - x1, py - y1

                    ry_idx, rx_idx = np.ogrid[:roi.shape[0], :roi.shape[1]]
                    r_dist = np.hypot(rx_idx - roi_cx, ry_idx - roi_cy)
                    r_ang = np.arctan2(ry_idx - roi_cy, rx_idx - roi_cx)

                    core_zone = r_dist <= (pr * 0.90)
                    inner_zone = r_dist <= max(2.0, pr * 0.38)
                    annular_zone = (r_dist >= pr * 0.48) & (r_dist <= pr * 0.90)
                    ring_zone = (r_dist >= pr * 1.20) & (r_dist <= pr * 1.65)
                    outer_zone = (r_dist >= pr * 1.40) & (r_dist <= pr * 2.50)

                    if not np.any(core_zone) or not np.any(ring_zone):
                        continue

                    core_pixels = roi[core_zone]
                    ring_pixels = roi[ring_zone]
                    core_mean = float(core_pixels.mean())
                    core_median = float(np.median(core_pixels))
                    boundary_mean = float(ring_pixels.mean())
                    ring_median = float(np.median(ring_pixels))
                    outer_mean = float(roi[outer_zone].mean()) if np.any(outer_zone) else boundary_mean
                    inner_core_mean = float(roi[inner_zone].mean()) if np.any(inner_zone) else core_mean
                    annular_mean = float(roi[annular_zone].mean()) if np.any(annular_zone) else core_mean

                    # CHECK 0: Through-Hole Rejection (dark drill center inside bright copper ring)
                    # Note: HASL domes with ring-light reflection can have inner=146, ann=176 — that is bright metal, NOT a drill hole!
                    if inner_core_mean < 95 and ((inner_core_mean < core_mean - 28) or (annular_mean - inner_core_mean > 26)):
                        continue

                    # CHECK 1: Core Brightness
                    if core_median < 55:
                        continue

                    # CHECK 2: Physical Size Constraint (allows real 18-35px fiducials even if px/mm is ~98.5)
                    radius_mm = pr / eff_px_mm
                    min_allow_r = max(0.17, exp_radius_mm * 0.34)
                    max_allow_r = min(1.25, exp_radius_mm * 1.55)
                    if radius_mm < min_allow_r or radius_mm > max_allow_r:
                        continue

                    # CHECK 3: Local Isolation Contrast (metal pad vs olive clearance ring)
                    isolation_contrast = core_median - ring_median
                    if isolation_contrast < 10:
                        continue

                    # CHECK 4: 8-Sector 360-degree Clearance Ring Check (1.20r - 1.65r)
                    # Real fiducials have the olive clearance ring all 360° around the metal pad,
                    # even near a PCB edge. Square pad corners fail because 2-3 sectors stay bright metal.
                    dark_sectors = 0
                    adj_bright = 0
                    prev_bright = False
                    for s_i in range(8):
                        a_lo = -np.pi + s_i * (np.pi / 4.0)
                        a_hi = a_lo + (np.pi / 4.0)
                        sec_mask = ring_zone & (r_ang >= a_lo) & (r_ang < a_hi)
                        if np.any(sec_mask):
                            sec_med = float(np.median(roi[sec_mask]))
                            is_dark = sec_med < (core_median - 10) and sec_med < 175
                            if is_dark:
                                dark_sectors += 1
                                prev_bright = False
                            else:
                                if prev_bright:
                                    adj_bright += 1
                                prev_bright = True
                        else:
                            dark_sectors += 1
                            prev_bright = False
                    if dark_sectors < 7 or adj_bright > 0:
                        continue

                    # CHECK 5: Solder Mask Glare, Ring Light & Pure-White Silkscreen Rejection
                    if core_median > 205 and ring_median > 155:
                        continue  # Saturated specular reflection / bed surface

                    if 0 <= px < w and 0 <= py < h:
                        c_box = max(2, int(pr * 0.45))
                        c_x1, c_y1 = max(0, px - c_box), max(0, py - c_box)
                        c_x2, c_y2 = min(w, px + c_box), min(h, py + c_box)
                        c_patch = frame[c_y1:c_y2, c_x1:c_x2]
                        if c_patch.size > 0:
                            b_c, g_c, r_c = cv2.mean(c_patch)[:3]
                            if g_c > r_c + 15 and g_c > b_c + 15 and core_mean > 140:
                                continue  # Glare reflection on green solder mask
                            if core_median > 205 and r_c > 200 and g_c > 200 and b_c > 200 and abs(r_c - b_c) < 18:
                                continue  # Pure white silkscreen

                    # CHECK 6: Ring-Relative Solid Fill (handles BOTH matte grey pads AND shiny HASL domes!)
                    fill_thresh = min(core_median - 6, ring_median + 8)
                    fill_ratio = float(np.mean(core_pixels > fill_thresh))
                    if fill_ratio < 0.60:
                        continue

                    # CHECK 7: Connected-Blob Shape & Area Check (kills square pad corners & traces)
                    # Midpoint between metal pad and olive clearance ring cleanly segments the pad alone
                    seg_thresh = int(max(75, min(195, (core_median + ring_median) * 0.5)))
                    blurred_roi = cv2.GaussianBlur(roi, (5, 5), 0)
                    _, thresh = cv2.threshold(blurred_roi, seg_thresh, 255, cv2.THRESH_BINARY)
                    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
                    thresh = cv2.morphologyEx(thresh, cv2.MORPH_CLOSE, kernel)
                    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                    if not contours: continue

                    best_cnt = None
                    min_dist = float('inf')
                    for cnt in contours:
                        if cv2.pointPolygonTest(cnt, (float(roi_cx), float(roi_cy)), False) >= 0:
                            best_cnt = cnt
                            break
                        M = cv2.moments(cnt)
                        if M["m00"] == 0: continue
                        cx_cnt = int(M["m10"] / M["m00"])
                        cy_cnt = int(M["m01"] / M["m00"])
                        dist = (cx_cnt - roi_cx)**2 + (cy_cnt - roi_cy)**2
                        if dist < min_dist:
                            min_dist = dist
                            best_cnt = cnt

                    if best_cnt is None: continue

                    # Use convex hull so minor HASL edge notches don't blow up perimeter
                    hull = cv2.convexHull(best_cnt)
                    area = cv2.contourArea(hull)
                    perimeter = cv2.arcLength(hull, True)
                    if perimeter == 0 or area == 0: continue

                    expected_area = np.pi * (pr * pr)
                    area_ratio = area / max(1.0, expected_area)
                    if area_ratio > 1.95:
                        continue  # Connected to a larger square pad / copper pour / bed

                    circularity = (4 * np.pi * area) / (perimeter * perimeter)
                    if circularity < 0.72:
                        continue  # Reject non-circular shapes, silkscreen digits, and pad corners

                    _, _, bw, bh = cv2.boundingRect(hull)
                    aspect = min(bw, bh) / max(1, max(bw, bh))
                    if aspect < 0.72:
                        continue

                    # Snap to true geometric outer-rim centre of the convex hull (immune to dome glare)
                    (fx_hull, fy_hull), fr_hull = cv2.minEnclosingCircle(hull)
                    px_geo = float(x1 + fx_hull)
                    py_geo = float(y1 + fy_hull)
                    if np.hypot(px_geo - px, py_geo - py) <= pr * 0.65 and fr_hull >= max(10.0, pr * 0.6):
                        px = int(round(px_geo))
                        py = int(round(py_geo))
                        pr = int(round(fr_hull))
                        radius_mm = pr / eff_px_mm

                    dx_px = px_geo - cx if np.hypot(px_geo - px, py_geo - py) <= pr * 0.65 else float(px - cx)
                    dy_px = cy - (py_geo if np.hypot(px_geo - px, py_geo - py) <= pr * 0.65 else float(py))
                    dx_mm = round(dx_px / eff_px_mm, 4)
                    dy_mm = round(dy_px / eff_px_mm, 4)

                    # --- COMPOSITE FIDUCIAL CONFIDENCE SCORING ---
                    size_err = abs(radius_mm - exp_radius_mm) / exp_radius_mm
                    size_score = max(0.0, 1.0 - (size_err * 2.0))
                    circ_score = max(0.0, min(1.0, (circularity - 0.55) / 0.45))
                    contrast_score = max(0.0, min(1.0, max(0.0, isolation_contrast) / 40.0))
                    dist_from_cross = np.hypot(dx_mm, dy_mm)
                    prox_score = max(0.0, 1.0 - (dist_from_cross / 12.0))

                    conf = round(float((size_score * 0.40) + (circ_score * 0.30) + (contrast_score * 0.20) + (prox_score * 0.10)), 3)

                    detected_circles.append({
                        "pixel_x": int(px), "pixel_y": int(py), "radius": int(pr),
                        "offset_dx": dx_mm, "offset_dy": dy_mm,
                        "confidence": conf,
                        "radius_mm": round(radius_mm, 3)
                    })

                if detected_circles:
                    lock_decay_frames = 0
                    best_candidate = max(detected_circles, key=lambda c: c["confidence"])
                    if sticky_best_circle is not None:
                        nearby = [c for c in detected_circles if np.hypot(c["pixel_x"] - sticky_best_circle["pixel_x"],
                                                                         c["pixel_y"] - sticky_best_circle["pixel_y"]) < 60.0]
                        if nearby:
                            local_best = max(nearby, key=lambda c: c["confidence"])
                            if best_candidate["confidence"] > local_best["confidence"] + 0.15:
                                current_best = best_candidate
                            else:
                                current_best = local_best
                        else:
                            current_best = best_candidate
                    else:
                        current_best = best_candidate

                    is_locked = current_best["confidence"] >= 0.55

                    # --- ANTI-JITTER & INSTANT MOTION TRACKING ---
                    if sticky_best_circle is not None:
                        dist = np.hypot(current_best["pixel_x"] - sticky_best_circle["pixel_x"],
                                        current_best["pixel_y"] - sticky_best_circle["pixel_y"])
                        if dist < 3.0:
                            # Subtle subpixel smoothing only when stationary (prevents jitter)
                            alpha = 0.85
                            best_circle = {
                                "pixel_x": int(alpha * current_best["pixel_x"] + (1 - alpha) * sticky_best_circle["pixel_x"]),
                                "pixel_y": int(alpha * current_best["pixel_y"] + (1 - alpha) * sticky_best_circle["pixel_y"]),
                                "radius": int(alpha * current_best["radius"] + (1 - alpha) * sticky_best_circle["radius"]),
                                "confidence": current_best["confidence"],
                                "locked": is_locked,
                                "target_label": target_label
                            }
                            dx_px = best_circle["pixel_x"] - cx
                            dy_px = cy - best_circle["pixel_y"]
                            best_circle["offset_dx"] = round(dx_px / eff_px_mm, 4)
                            best_circle["offset_dy"] = round(dy_px / eff_px_mm, 4)
                        else:
                            # Direct 100% instantaneous tracking when machine moves (no lag, no shift!)
                            best_circle = {**current_best, "locked": is_locked, "target_label": target_label}
                    else:
                        best_circle = {**current_best, "locked": is_locked, "target_label": target_label}

                    sticky_best_circle = best_circle
                    offset_dx = best_circle["offset_dx"]
                    offset_dy = best_circle["offset_dy"]
                    locked_state = is_locked
                    conf_state = best_circle["confidence"]
                elif sticky_best_circle is not None and lock_decay_frames < 6:
                    # Bridge over brief motion-blur frames while machine is physically moving
                    lock_decay_frames += 1
                    best_circle = sticky_best_circle
                    offset_dx = best_circle["offset_dx"]
                    offset_dy = best_circle["offset_dy"]
                    locked_state = bool(best_circle.get("locked", False))
                    conf_state = best_circle.get("confidence", 0.7)
                else:
                    sticky_best_circle = None
                    lock_decay_frames = 0
                    locked_state = False
                    conf_state = 0.0

        with state_lock:
            shared_state["circles"]     = detected_circles
            shared_state["best_circle"] = best_circle
            shared_state["offset_dx"]   = offset_dx
            shared_state["offset_dy"]   = offset_dy
            shared_state["locked"]      = locked_state
            shared_state["confidence"]  = conf_state
            shared_state["sharpness"]   = round(sharpness, 2)

        time.sleep(DETECTION_INTERVAL)


# ──────────────────────────────────────────────
# Frame Annotator (draw overlays onto the live frame)
# ──────────────────────────────────────────────
def annotate_frame(frame: np.ndarray) -> np.ndarray:
    """
    Draws crosshair, detected fiducial circles, offset text, and sharpness
    score onto the frame before it is JPEG-encoded for streaming.
    """
    h, w = frame.shape[:2]
    cx, cy = w // 2, h // 2
    out = frame.copy()

    # ── Crosshair ─────────────────────────────────────────────────
    CROSS_COLOR = (0, 220, 255)   # Cyan
    CROSS_LEN   = 40
    CROSS_THICK = 2
    cv2.line(out, (cx - CROSS_LEN, cy), (cx + CROSS_LEN, cy), CROSS_COLOR, CROSS_THICK)
    cv2.line(out, (cx, cy - CROSS_LEN), (cx, cy + CROSS_LEN), CROSS_COLOR, CROSS_THICK)
    # Centre dot
    cv2.circle(out, (cx, cy), 4, CROSS_COLOR, -1)

    with state_lock:
        circles     = shared_state["circles"]
        best_circle = shared_state["best_circle"]
        offset_dx   = shared_state["offset_dx"]
        offset_dy   = shared_state["offset_dy"]
        sharpness   = shared_state["sharpness"]
        detecting   = shared_state["detecting"]
        target_info = shared_state.get("target_info")
        locked      = shared_state.get("locked", False)
        confidence  = shared_state.get("confidence", 0.0)

    target_label = target_info.get("target_id", "FID") if target_info else "TARGET"

    # ── High-Speed Per-Frame Target Lock ──────────────────────────
    # Locks the green overlay directly onto the physical fiducial on EVERY video frame,
    # completely eliminating any shifting, lagging, or detachment while the machine moves.
    if detecting and best_circle is not None:
        last_x = best_circle["pixel_x"]
        last_y = best_circle["pixel_y"]
        pr = best_circle.get("radius", 20)
        gray_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        geo = get_pad_geometric_center(gray_frame, last_x, last_y, pr)
        if geo is not None:
            tracked_x = int(round(geo[0]))
            tracked_y = int(round(geo[1]))
            best_circle["pixel_x"] = tracked_x
            best_circle["pixel_y"] = tracked_y
            best_circle["radius"]  = int(round(geo[2]))
            eff_px_mm = get_effective_px_per_mm(w)
            dx_px = geo[0] - cx
            dy_px = cy - geo[1]
            offset_dx = round(dx_px / eff_px_mm, 4)
            offset_dy = round(dy_px / eff_px_mm, 4)
            best_circle["offset_dx"] = offset_dx
            best_circle["offset_dy"] = offset_dy

            with state_lock:
                shared_state["best_circle"] = best_circle
                shared_state["offset_dx"]   = offset_dx
                shared_state["offset_dy"]   = offset_dy

    # ── Detected Circles ──────────────────────────────────────────
    # Draw all alternative raw circles in faint orange
    for c in circles:
        px, py, pr = c["pixel_x"], c["pixel_y"], c["radius"]
        is_best = (best_circle is not None and
                   abs(px - best_circle["pixel_x"]) < 5 and abs(py - best_circle["pixel_y"]) < 5)
        if not is_best:
            cv2.circle(out, (px, py), pr, (0, 140, 240), 1)

    # Draw the primary tracking circle with lock brackets
    if best_circle is not None:
        bx, by, br = best_circle["pixel_x"], best_circle["pixel_y"], best_circle["radius"]
        circle_color = (0, 255, 0)
        circle_thick = 2

        cv2.circle(out, (bx, by), br, circle_color, circle_thick)
        cv2.circle(out, (bx, by), 3, circle_color, -1)

        # Draw lock brackets (cyan during tracking, bright green when locked)
        b_len = 10
        pad = 6
        bracket_color = (0, 255, 0) if locked else (0, 220, 255)
        cv2.line(out, (bx - br - pad, by - br - pad), (bx - br - pad + b_len, by - br - pad), bracket_color, 2)
        cv2.line(out, (bx - br - pad, by - br - pad), (bx - br - pad, by - br - pad + b_len), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by - br - pad), (bx + br + pad - b_len, by - br - pad), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by - br - pad), (bx + br + pad, by - br - pad + b_len), bracket_color, 2)
        cv2.line(out, (bx - br - pad, by + br + pad), (bx - br - pad + b_len, by + br + pad), bracket_color, 2)
        cv2.line(out, (bx - br - pad, by + br + pad), (bx - br - pad, by + br + pad - b_len), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by + br + pad), (bx + br + pad - b_len, by + br + pad), bracket_color, 2)
        cv2.line(out, (bx + br + pad, by + br + pad), (bx + br + pad, by + br + pad - b_len), bracket_color, 2)

    # ── Offset HUD ───────────────────────────────────────────────
    if detecting and best_circle:
        lock_txt = f"LOCKED: {target_label} ({int(confidence*100)}%)" if locked else f"TRACKING: {target_label} ({int(confidence*100)}%)"
        hud_txt = [
            lock_txt,
            f"dx: {offset_dx:+.3f} mm",
            f"dy: {offset_dy:+.3f} mm",
        ]
        for i, line in enumerate(hud_txt):
            cv2.putText(out, line, (cx + 12, cy - 10 + i * 20),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 0), 2, cv2.LINE_AA)

    # ── Detected Component Outer Boundary Outline ─────────────────
    with state_lock:
        comp_boundary = shared_state.get("component_boundary")
    if comp_boundary and (time.time() - comp_boundary.get("ts", 0) < 6.0):
        try:
            box_pts = np.int32(comp_boundary["box"])
            cv2.polylines(out, [box_pts], isClosed=True, color=(0, 255, 0), thickness=2, lineType=cv2.LINE_AA)
            for pt in box_pts:
                cv2.circle(out, (int(pt[0]), int(pt[1])), 3, (0, 255, 255), -1)
            w_mm = comp_boundary.get("w_mm", 0)
            h_mm = comp_boundary.get("h_mm", 0)
            lbl = f"OUTLINE: {w_mm:.1f}x{h_mm:.1f}mm"
            min_y_pt = min(box_pts, key=lambda p: p[1])
            cv2.putText(out, lbl, (int(min_y_pt[0]) - 20, max(20, int(min_y_pt[1]) - 10)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 0), 2, cv2.LINE_AA)
        except Exception:
            pass

    # ── Status Bar ───────────────────────────────────────────────
    bar_y = h - 12
    status = "DETECTING" if detecting else "IDLE"
    status_color = (0, 255, 80) if detecting else (180, 180, 180)
    cv2.putText(out, f"{status}  |  Sharpness: {sharpness:.0f}",
                (10, bar_y), cv2.FONT_HERSHEY_SIMPLEX, 0.5, status_color, 1, cv2.LINE_AA)

    return out


def make_placeholder_frame():
    """Generates a standard 1280x720 dark grey placeholder image with status text."""
    frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    frame[:] = (30, 30, 30) # Dark grey background

    # Title text
    font = cv2.FONT_HERSHEY_SIMPLEX
    title_text = "CAMERA FEED OFFLINE"
    title_sz = cv2.getTextSize(title_text, font, 1.2, 3)[0]
    tx = (1280 - title_sz[0]) // 2
    ty = (720 + title_sz[1]) // 2 - 20
    cv2.putText(frame, title_text, (tx, ty), font, 1.2, (80, 80, 240), 3, cv2.LINE_AA)

    # Subtitle text — show which indices were tried
    with state_lock:
        tried = shared_state.get("tried_indices", [])
    if tried:
        indices_str = ", ".join(str(i) for i in tried)
        sub_text = f"Tried camera indices: {indices_str}. Check USB connection."
    else:
        sub_text = "Waiting for camera... Check USB connection."
    sub_sz = cv2.getTextSize(sub_text, font, 0.65, 1)[0]
    sx = (1280 - sub_sz[0]) // 2
    sy = ty + 45
    cv2.putText(frame, sub_text, (sx, sy), font, 0.65, (120, 120, 120), 1, cv2.LINE_AA)

    # Hint text
    hint_text = "If camera is connected, set CAMERA_INDEX in python-vision/server.py"
    hint_sz = cv2.getTextSize(hint_text, font, 0.5, 1)[0]
    hx = (1280 - hint_sz[0]) // 2
    hy = sy + 32
    cv2.putText(frame, hint_text, (hx, hy), font, 0.5, (80, 80, 80), 1, cv2.LINE_AA)

    return frame


def generate_mjpeg():
    """
    Generator function that yields annotated JPEG frames in MJPEG multipart format.
    Crash-proof: any single bad frame is skipped rather than killing the whole stream.
    """
    encode_params = [cv2.IMWRITE_JPEG_QUALITY, MJPEG_QUALITY]
    FRAME_DELAY = 1.0 / 22 if os.name != 'nt' else 1.0 / 30  # 22fps on Pi 4 keeps CPU cool & video fluid
    placeholder_frame = make_placeholder_frame()

    while True:
        frame_start = time.time()
        try:
            frame = get_frame()
            if frame is None:
                # Instead of silently looping and freezing the UI image tag,
                # yield a clean placeholder frame to maintain the aspect ratio.
                ret, jpeg = cv2.imencode(".jpg", placeholder_frame, encode_params)
                if ret and jpeg is not None:
                    data = jpeg.tobytes()
                    yield (
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        b"Content-Length: " + str(len(data)).encode('ascii') + b"\r\n\r\n" +
                        data +
                        b"\r\n"
                    )
                time.sleep(0.066) # slower refresh for placeholder to save CPU
                continue

            annotated = annotate_frame(frame)
            ret, jpeg = cv2.imencode(".jpg", annotated, encode_params)
            if not ret or jpeg is None:
                time.sleep(0.033)
                continue

            data = jpeg.tobytes()
            yield (
                b"--frame\r\n"
                b"Content-Type: image/jpeg\r\n"
                b"Content-Length: " + str(len(data)).encode('ascii') + b"\r\n\r\n" +
                data +
                b"\r\n"
            )
        except Exception as e:
            # Log but DO NOT break — skip this frame and keep streaming
            print(f"[Stream] Frame error (skipped): {e}")
            time.sleep(0.033)
            continue

        # Maintain frame rate cap
        elapsed = time.time() - frame_start
        sleep_time = FRAME_DELAY - elapsed
        if sleep_time > 0:
            time.sleep(sleep_time)



# ──────────────────────────────────────────────
# Camera thread management helpers
# ──────────────────────────────────────────────

# ──────────────────────────────────────────────
# FastAPI App
# ──────────────────────────────────────────────
from contextlib import asynccontextmanager

@asynccontextmanager
async def lifespan(app):
    cam_thread    = threading.Thread(target=camera_loop,  daemon=True)
    vision_thread = threading.Thread(target=vision_loop,  daemon=True)
    cam_thread.start()
    vision_thread.start()
    print("[Vision] Server ready — stream at http://localhost:8000/video_feed")
    yield
    global camera_thread_running
    camera_thread_running = False

app = FastAPI(title="Glue Dispenser Vision Server", lifespan=lifespan)

# Allow requests from the Electron/Vite dev server on localhost
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],   # Electron file:// and http://localhost:5173
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Models ────────────────────────────────────────────────────────
class VisionData(BaseModel):
    offset_dx: float
    offset_dy: float
    radius: float

class PadQuery(BaseModel):
    width_mm: float
    height_mm: float

# ── Routes ────────────────────────────────────────────────────────

@app.get("/")
def root_status():
    """Root health check to prevent 404 logs from network probes."""
    return {"status": "ok", "service": "pcb-vision"}

@app.get("/video_feed")
def video_feed():
    """MJPEG stream endpoint — point <img src="http://localhost:8000/video_feed" /> at this."""
    return StreamingResponse(
        generate_mjpeg(),
        media_type="multipart/x-mixed-replace; boundary=frame"
    )


@app.get("/api/status")
def api_status():
    """Health check — React polls this to know the server is alive."""
    with state_lock:
        return JSONResponse({
            "ok": True,
            "camera_ok": shared_state["camera_ok"],
            "frames": shared_state["frame_count"]
        })


@app.post("/api/start_detect")
def api_start_detect():
    """Tell Python to start running the Hough circle detection loop."""
    with state_lock:
        shared_state["detecting"] = True
    print("[Vision] Detection STARTED")
    return {"detecting": True}


@app.post("/api/stop_detect")
def api_stop_detect():
    """Stop fiducial detection (don't waste CPU during free-running dispensing)."""
    with state_lock:
        shared_state["detecting"] = False
        shared_state["circles"]   = []
        shared_state["best_circle"] = None
        shared_state["offset_dx"] = 0.0
        shared_state["offset_dy"] = 0.0
    print("[Vision] Detection STOPPED")
    return {"detecting": False}


@app.post("/api/set_target")
async def api_set_target(data: dict = None):
    """
    Sets target fiducial design expectations to reject surrounding pads/vias/silkscreen.
    Body format: { "target_id": "F1", "expected_radius_mm": 0.5, "expected_dx": 0.0, "expected_dy": 0.0 }
    """
    data = data or {}
    with state_lock:
        shared_state["target_info"] = data
        shared_state["locked"] = False
    target_id = data.get("target_id", "FID")
    print(f"[Vision] Target fiducial armed: {target_id} (exp_r: {data.get('expected_radius_mm', 0.5)}mm)")
    return JSONResponse({"status": "ok", "target": data})


@app.post("/api/clear_target")
def api_clear_target():
    """Clears target fiducial expectations back to free search."""
    with state_lock:
        shared_state["target_info"] = None
        shared_state["locked"] = False
    return JSONResponse({"status": "ok"})


@app.get("/api/vision_data")
def api_vision_data():
    """
    Returns the latest detection result in one JSON payload.
    React polls this after triggering a detection to get the offset to jog.
    """
    with state_lock:
        return JSONResponse({
            "detecting":   shared_state["detecting"],
            "target_info": shared_state.get("target_info"),
            "locked":      shared_state.get("locked", False),
            "confidence":  shared_state.get("confidence", 0.0),
            "offset_dx":   shared_state["offset_dx"],   # mm to move X to centre fiducial
            "offset_dy":   shared_state["offset_dy"],   # mm to move Y to centre fiducial
            "sharpness":   shared_state["sharpness"],
            "circles":     shared_state["circles"],
            "best_circle": shared_state["best_circle"],
            "camera_ok":   shared_state["camera_ok"],
        })


@app.get("/api/snap_offset")
def api_snap_offset():
    """
    Subpixel-accurate fiducial centre offset using a FRESH camera frame.
    Unlike /api/vision_data (which is polled/cached), this grabs the newest frame
    right now, crops a tight ROI around the already-detected circle, and computes
    the brightness centroid via Otsu thresholding — more accurate than HoughCircles
    integer rounding. One call → one precise jog → crosshair lands on centre.
    """
    with state_lock:
        bc = shared_state["best_circle"]
    if bc is None:
        return JSONResponse({"found": False, "error": "no_detection"})

    frame = get_frame()
    if frame is None:
        return JSONResponse({"found": False, "error": "no_frame"})

    h, w = frame.shape[:2]
    cx_frame, cy_frame = w // 2, h // 2

    px, py, pr = bc["pixel_x"], bc["pixel_y"], bc["radius"]
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    eff_px_mm = get_effective_px_per_mm(w)
    geo = get_pad_geometric_center(gray, px, py, pr)
    if geo is not None:
        dx_mm = round((geo[0] - cx_frame) / eff_px_mm, 4)
        dy_mm = round((cy_frame - geo[1]) / eff_px_mm, 4)
    else:
        dx_mm = bc.get("offset_dx", round((px - cx_frame) / eff_px_mm, 4))
        dy_mm = bc.get("offset_dy", round((cy_frame - py) / eff_px_mm, 4))

    return JSONResponse({
        "found": True,
        "offset_dx": dx_mm,
        "offset_dy": dy_mm,
    })


@app.post("/api/find_component_center")
@app.get("/api/find_component_center")
async def api_find_component_center(
    expected_width_mm: float = 0.0,
    expected_height_mm: float = 0.0,
):
    """
    Detects the true center of the electronic component currently under the camera crosshair.
    Anchors on the nearest pad under the crosshair so neighboring components are never merged
    into one outline. Optional expected_width/height constrain the search cluster.
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({"found": False, "error": "Camera offline"})

    h, w = frame.shape[:2]
    cx, cy = w / 2.0, h / 2.0
    eff_px_mm = get_effective_px_per_mm(w)

    exp_w = float(expected_width_mm) if expected_width_mm and expected_width_mm > 0.2 else 0.0
    exp_h = float(expected_height_mm) if expected_height_mm and expected_height_mm > 0.2 else 0.0
    exp_body_mm = max(exp_w, exp_h) if (exp_w and exp_h) else 0.0
    # Max pad-to-pad span for ONE component. Without size hints keep tight (~3.2mm)
    # so adjacent discrete parts are not glued into a single "pair".
    max_cluster_mm = min(12.0, max(3.2, exp_body_mm * 1.25)) if exp_body_mm else 3.2
    max_cluster_px = max_cluster_mm * eff_px_mm
    if exp_body_mm:
        max_boundary_diag_mm = float(np.hypot(exp_w, exp_h) * 1.55)
    else:
        max_boundary_diag_mm = 5.5

    # Inpaint any existing crosshair or annotation lines (e.g. yellow) so they don't corrupt contours
    b_ch, g_ch, r_ch = cv2.split(frame)
    is_yellow = (r_ch > 150) & (g_ch > 150) & (b_ch < 100)
    cleaned = frame.copy()
    if np.any(is_yellow):
        cleaned = cv2.inpaint(frame, is_yellow.astype(np.uint8) * 255, 3, cv2.INPAINT_TELEA)

    # 1. Mask out green solder mask (PCB substrate)
    hsv = cv2.cvtColor(cleaned, cv2.COLOR_BGR2HSV)
    h_ch, s_ch, v_ch = cv2.split(hsv)
    is_green = (h_ch >= 33) & (h_ch <= 88) & (s_ch >= 28)

    # 2. Non-substrate features (metallic pads, silkscreen, vias, copper)
    non_mask = (~is_green) & (v_ch > 60)

    # 3. Morphological cleanup — 2 iterations severs nearly-touching neighbor pads
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
    eroded = cv2.erode(non_mask.astype(np.uint8) * 255, kernel, iterations=2)
    mask = cv2.morphologyEx(eroded, cv2.MORPH_OPEN, kernel)

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return JSONResponse({"found": False, "error": "No contours found"})

    # Filter contours: pads are solid geometric shapes (solidity >= 0.60)
    min_area_px = 40
    # Reject blobs larger than ~one large IC — stops merged neighbor-components
    max_area_px = int(min(24000, (max_cluster_px * 1.4) ** 2))
    all_cnts = []

    for cnt in contours:
        area = cv2.contourArea(cnt)
        if area < min_area_px or area > max_area_px:
            continue
        x, y, cw, ch = cv2.boundingRect(cnt)
        hull = cv2.convexHull(cnt)
        solidity = area / max(1.0, cv2.contourArea(hull))
        aspect = max(cw, ch) / max(1.0, min(cw, ch))

        if solidity < 0.60:
            continue
        if solidity < 0.82 and aspect > 3.5:
            continue

        M = cv2.moments(cnt)
        if M["m00"] == 0:
            continue
        mcx = M["m10"] / M["m00"]
        mcy = M["m01"] / M["m00"]
        dist = float(np.hypot(mcx - cx, mcy - cy))
        all_cnts.append({
            "cnt": cnt,
            "area": area,
            "cx": mcx,
            "cy": mcy,
            "w": cw,
            "h": ch,
            "solidity": solidity,
            "dist": dist
        })

    if not all_cnts:
        return JSONResponse({"found": False, "error": "No valid pads near crosshair"})

    near = [c for c in all_cnts if c["dist"] < 2.0 * eff_px_mm]
    max_area = max([c["area"] for c in near]) if near else max([c["area"] for c in all_cnts])
    min_comp_area = max(45.0, max_area * 0.18)
    pads = [c for c in all_cnts if c["area"] >= min_comp_area]
    if not pads:
        pads = all_cnts

    # Sort by proximity to crosshair — nearest pad is the ANCHOR for this component only
    pads.sort(key=lambda p: p["dist"])
    anchor = pads[0]

    # Restrict all multi-pad grouping to pads belonging to the SAME component as the anchor.
    # This prevents pairing a pad from component A with a pad from neighboring component B.
    cluster = [
        p for p in pads
        if np.hypot(p["cx"] - anchor["cx"], p["cy"] - anchor["cy"]) <= max_cluster_px
    ]
    if not cluster:
        cluster = [anchor]
    cluster.sort(key=lambda p: np.hypot(p["cx"] - anchor["cx"], p["cy"] - anchor["cy"]))

    def _boundary_ok(pts) -> bool:
        rect = cv2.minAreaRect(pts)
        bw = float(max(rect[1]) / eff_px_mm)
        bh = float(min(rect[1]) / eff_px_mm)
        return float(np.hypot(bw, bh)) <= max_boundary_diag_mm + 1e-6

    # ── Category 1: Multi-pin ICs inside anchor cluster (5+ pins) ──
    if len(cluster) >= 5:
        med_area = float(np.median([p["area"] for p in cluster]))
        homo_pads = [p for p in cluster if 0.35 * med_area <= p["area"] <= 2.8 * med_area]
        if len(homo_pads) >= 5:
            pts = np.vstack([p["cnt"] for p in homo_pads])
            if _boundary_ok(pts):
                ic_cx = float(np.mean([p["cx"] for p in homo_pads]))
                ic_cy = float(np.mean([p["cy"] for p in homo_pads]))
                rect = cv2.minAreaRect(pts)
                box = cv2.boxPoints(rect)
                bw_mm = round(float(max(rect[1]) / eff_px_mm), 3)
                bh_mm = round(float(min(rect[1]) / eff_px_mm), 3)
                perim_mm = round(float(2.0 * (bw_mm + bh_mm)), 3)
                with state_lock:
                    shared_state["component_boundary"] = {
                        "box": box.tolist(), "w_mm": bw_mm, "h_mm": bh_mm, "ts": time.time()
                    }
                dx_px = ic_cx - cx
                dy_px = cy - ic_cy
                return JSONResponse({
                    "found": True,
                    "comp_type": "ic_multi_pin",
                    "offset_dx": round(float(dx_px / eff_px_mm), 4),
                    "offset_dy": round(float(dy_px / eff_px_mm), 4),
                    "pixel_dx": round(float(dx_px), 1),
                    "pixel_dy": round(float(dy_px), 1),
                    "dist_mm": round(float(np.hypot(dx_px, dy_px) / eff_px_mm), 4),
                    "pads_detected": len(homo_pads),
                    "boundary_w_mm": bw_mm,
                    "boundary_h_mm": bh_mm,
                    "perimeter_mm": perim_mm,
                    "boundary_corners_px": box.tolist()
                })

    # ── Category 2: 4-pad components inside anchor cluster ──
    best_quad = None
    best_quad_pads = None
    best_quad_score = float("inf")
    if len(cluster) >= 4:
        for q in itertools.combinations(cluster[:8], 4):
            areas = [p["area"] for p in q]
            if max(areas) / max(1.0, min(areas)) >= 2.6:
                continue
            q_cx = sum(p["cx"] for p in q) / 4.0
            q_cy = sum(p["cy"] for p in q) / 4.0
            # Cluster must still contain the anchor pad
            if not any(p is anchor or (p["cx"] == anchor["cx"] and p["cy"] == anchor["cy"]) for p in q):
                if min(np.hypot(p["cx"] - anchor["cx"], p["cy"] - anchor["cy"]) for p in q) > 1.0:
                    # Allow if anchor is one of q by proximity
                    if not any(np.hypot(p["cx"] - anchor["cx"], p["cy"] - anchor["cy"]) < 2.0 for p in q):
                        continue
            pts = [(p["cx"], p["cy"]) for p in q]
            best_sym = float("inf")
            for (i1, i2), (i3, i4) in [((0, 1), (2, 3)), ((0, 2), (1, 3)), ((0, 3), (1, 2))]:
                m1 = ((pts[i1][0] + pts[i2][0]) / 2.0, (pts[i1][1] + pts[i2][1]) / 2.0)
                m2 = ((pts[i3][0] + pts[i4][0]) / 2.0, (pts[i3][1] + pts[i4][1]) / 2.0)
                diff = float(np.hypot(m1[0] - m2[0], m1[1] - m2[1]))
                if diff < best_sym:
                    best_sym = diff
            if best_sym >= 16.0:
                continue
            stacked = np.vstack([p["cnt"] for p in q])
            if not _boundary_ok(stacked):
                continue
            # Prefer groups whose centroid is near crosshair AND includes nearby pads
            dist_to_center = float(np.hypot(q_cx - cx, q_cy - cy))
            score = dist_to_center + 0.15 * min(np.hypot(p["cx"] - anchor["cx"], p["cy"] - anchor["cy"]) for p in q)
            if score < best_quad_score:
                best_quad_score = score
                best_quad = (q_cx, q_cy)
                best_quad_pads = q

    # ── Category 3: 3-pad (SOT-23 family) inside anchor cluster ──
    best_triplet = None
    best_triplet_pads = None
    best_triplet_score = float("inf")
    if len(cluster) >= 3:
        for t in itertools.combinations(cluster[:6], 3):
            areas = [p["area"] for p in t]
            if max(areas) / max(1.0, min(areas)) >= 3.2:
                continue
            if not any(np.hypot(p["cx"] - anchor["cx"], p["cy"] - anchor["cy"]) < 2.0 for p in t):
                continue
            t_cx = sum(p["cx"] for p in t) / 3.0
            t_cy = sum(p["cy"] for p in t) / 3.0
            p_dists = [
                np.hypot(t[0]["cx"] - t[1]["cx"], t[0]["cy"] - t[1]["cy"]),
                np.hypot(t[1]["cx"] - t[2]["cx"], t[1]["cy"] - t[2]["cy"]),
                np.hypot(t[0]["cx"] - t[2]["cx"], t[0]["cy"] - t[2]["cy"])
            ]
            max_d_mm = max(p_dists) / eff_px_mm
            if not (0.35 <= max_d_mm <= max_cluster_mm):
                continue
            stacked = np.vstack([p["cnt"] for p in t])
            if not _boundary_ok(stacked):
                continue
            dist_to_center = float(np.hypot(t_cx - cx, t_cy - cy))
            if dist_to_center < best_triplet_score:
                best_triplet_score = dist_to_center
                best_triplet = (t_cx, t_cy)
                best_triplet_pads = t

    # ── Category 4: 2-pad discrete — ONLY pair anchor with a nearby partner ──
    best_pair = None
    best_pair_pads = None
    best_pair_score = float("inf")
    max_pair_mm = max_cluster_mm
    for p2 in cluster[1:6]:
        area_ratio = max(anchor["area"], p2["area"]) / max(1.0, min(anchor["area"], p2["area"]))
        if area_ratio >= 3.0:
            continue
        pad_dist_mm = float(np.hypot(anchor["cx"] - p2["cx"], anchor["cy"] - p2["cy"]) / eff_px_mm)
        if not (0.20 <= pad_dist_mm <= max_pair_mm):
            continue
        # Reject if a third similar-sized pad sits between them (two neighbor components)
        mid_x = (anchor["cx"] + p2["cx"]) / 2.0
        mid_y = (anchor["cy"] + p2["cy"]) / 2.0
        gap = float(np.hypot(anchor["cx"] - p2["cx"], anchor["cy"] - p2["cy"]))
        interloper = False
        for p3 in pads:
            if p3 is anchor or p3 is p2:
                continue
            if abs(p3["area"] - anchor["area"]) / max(1.0, anchor["area"]) > 1.5:
                continue
            d_mid = float(np.hypot(p3["cx"] - mid_x, p3["cy"] - mid_y))
            if d_mid < gap * 0.45:
                interloper = True
                break
        if interloper:
            continue
        stacked = np.vstack([anchor["cnt"], p2["cnt"]])
        if not _boundary_ok(stacked):
            continue
        # Score: prefer partners close to anchor; midpoint should not wander far from crosshair
        dist_mid = float(np.hypot(mid_x - cx, mid_y - cy))
        score = dist_mid + 0.35 * pad_dist_mm * eff_px_mm
        if score < best_pair_score:
            best_pair_score = score
            best_pair = (mid_x, mid_y)
            best_pair_pads = (anchor, p2)

    # If crosshair is clearly sitting on the anchor pad itself, prefer single-pad
    # over a weak distant pair (stops "rotating around two components").
    anchor_half = 0.5 * max(anchor["w"], anchor["h"])
    crosshair_on_anchor = anchor["dist"] <= max(anchor_half * 1.15, 0.35 * eff_px_mm)

    # Hierarchy within the anchor cluster only
    if best_quad and (not best_pair or best_quad_score < best_pair_score * 0.75):
        comp_cx, comp_cy = best_quad
        comp_type = "quad"
        all_pts = np.vstack([p["cnt"] for p in best_quad_pads])
        pad_count = len(best_quad_pads)
    elif best_triplet and (not best_pair or best_triplet_score < best_pair_score * 0.65):
        comp_cx, comp_cy = best_triplet
        comp_type = "sot23_triplet"
        all_pts = np.vstack([p["cnt"] for p in best_triplet_pads])
        pad_count = len(best_triplet_pads)
    elif best_pair and not (crosshair_on_anchor and best_pair_score > anchor["dist"] + 0.6 * eff_px_mm):
        comp_cx, comp_cy = best_pair
        comp_type = "pair"
        all_pts = np.vstack([best_pair_pads[0]["cnt"], best_pair_pads[1]["cnt"]])
        pad_count = 2
    else:
        comp_cx, comp_cy = anchor["cx"], anchor["cy"]
        comp_type = "single"
        all_pts = anchor["cnt"]
        pad_count = 1

    rect = cv2.minAreaRect(all_pts)
    raw_bw_mm = float(max(rect[1]) / eff_px_mm)
    raw_bh_mm = float(min(rect[1]) / eff_px_mm)

    # Final guard: refuse absurd merged outlines (check RAW pad cloud before size snap)
    if float(np.hypot(raw_bw_mm, raw_bh_mm)) > max_boundary_diag_mm * 1.05 and pad_count > 1:
        comp_cx, comp_cy = anchor["cx"], anchor["cy"]
        comp_type = "single"
        all_pts = anchor["cnt"]
        pad_count = 1
        rect = cv2.minAreaRect(all_pts)
        raw_bw_mm = float(max(rect[1]) / eff_px_mm)
        raw_bh_mm = float(min(rect[1]) / eff_px_mm)

    angle = rect[2]
    # Prefer design body size for the green outline so it matches ONE component,
    # not a merged cloud of neighboring pads.
    if exp_w > 0.2 and exp_h > 0.2:
        long_mm, short_mm = max(exp_w, exp_h), min(exp_w, exp_h)
        box = cv2.boxPoints(((comp_cx, comp_cy), (long_mm * eff_px_mm, short_mm * eff_px_mm), angle))
        bw_mm = round(long_mm, 3)
        bh_mm = round(short_mm, 3)
    else:
        box = cv2.boxPoints(rect)
        bw_mm = round(raw_bw_mm, 3)
        bh_mm = round(raw_bh_mm, 3)

    perim_mm = round(float(2.0 * (bw_mm + bh_mm)), 3)

    with state_lock:
        shared_state["component_boundary"] = {
            "box": box.tolist(),
            "w_mm": bw_mm,
            "h_mm": bh_mm,
            "ts": time.time()
        }

    dx_px = comp_cx - cx
    dy_px = cy - comp_cy
    offset_dx = round(float(dx_px / eff_px_mm), 4)
    offset_dy = round(float(dy_px / eff_px_mm), 4)

    return JSONResponse({
        "found": True,
        "comp_type": comp_type,
        "offset_dx": offset_dx,
        "offset_dy": offset_dy,
        "pixel_dx": round(float(dx_px), 1),
        "pixel_dy": round(float(dy_px), 1),
        "dist_mm": round(float(np.hypot(offset_dx, offset_dy)), 4),
        "pads_detected": pad_count,
        "boundary_w_mm": bw_mm,
        "boundary_h_mm": bh_mm,
        "perimeter_mm": perim_mm,
        "boundary_corners_px": box.tolist()
    })


@app.post("/api/find_pad")
async def find_pad(query: PadQuery):
    frame = get_frame()
    if frame is None:
        return {"found": False, "error": "Camera offline"}
    
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    blurred = cv2.GaussianBlur(gray, (5, 5), 0)
    
    # Pads are bright metallic rectangles on a dark green board
    # Otsu's method perfectly separates the two distinct colors
    _, thresh = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    
    expected_w_px = query.width_mm * PX_PER_MM
    expected_h_px = query.height_mm * PX_PER_MM
    expected_area = expected_w_px * expected_h_px
    
    h, w = frame.shape[:2]
    cx, cy = w // 2, h // 2
    
    best_cnt = None
    min_dist = float('inf')
    best_cx = 0
    best_cy = 0
    
    for cnt in contours:
        area = cv2.contourArea(cnt)
        if expected_area > 0:
            # Allow 30% to 300% area match (solder mask layers and varying lighting change apparent sizes)
            if area < expected_area * 0.3 or area > expected_area * 3.0:
                continue
                
        M = cv2.moments(cnt)
        if M["m00"] == 0: continue
        cx_cnt = int(M["m10"] / M["m00"])
        cy_cnt = int(M["m01"] / M["m00"])
        
        # The pad must be somewhat near the center (e.g., within 5mm) to avoid snapping to neighboring pads
        dist = np.hypot(cx_cnt - cx, cy_cnt - cy)
        if dist > (5.0 * PX_PER_MM):
            continue
            
        if dist < min_dist:
            min_dist = dist
            best_cnt = cnt
            best_cx = cx_cnt
            best_cy = cy_cnt
            
    if best_cnt is not None:
        dx_px = best_cx - cx
        dy_px = cy - best_cy
        return {
            "found": True,
            "offset_dx": round(dx_px / PX_PER_MM, 4),
            "offset_dy": round(dy_px / PX_PER_MM, 4)
        }
        
    return {"found": False}


@app.get("/api/check_glue_dot")
def api_check_glue_dot():
    """
    Detect whether a glue dot is present at the camera crosshair centre.
    Called by the dispense loop after each pad to verify the dot was deposited.
    Strategy: glue dots appear as a raised shiny blob — brighter than the board
    and roughly circular. We compare a tight centre ROI against the board baseline
    using Otsu thresholding, then check blob size and circularity.
    Returns: { found, confidence, area_mm2, diameter_mm }
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({"found": False, "error": "no_frame"})

    h, w = frame.shape[:2]
    cx, cy = w // 2, h // 2

    # Crop a 12mm square region centred on crosshair — generous enough to catch
    # any glue dot within the pad area regardless of minor placement error
    search_radius_px = int(6.0 * PX_PER_MM)
    x1 = max(0, cx - search_radius_px)
    y1 = max(0, cy - search_radius_px)
    x2 = min(w, cx + search_radius_px)
    y2 = min(h, cy + search_radius_px)

    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    roi = gray[y1:y2, x1:x2]
    if roi.size == 0:
        return JSONResponse({"found": False, "error": "empty_roi"})

    # Otsu's threshold: separates glue dot (bright reflective blob) from board background
    blurred = cv2.GaussianBlur(roi, (5, 5), 0)
    _, thresh = cv2.threshold(blurred, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return JSONResponse({"found": False, "confidence": 0.0, "area_mm2": 0.0, "diameter_mm": 0.0})

    # Find the largest blob near the crosshair centre (within 3mm)
    roi_cx = x2 - x1  # roi centre in roi coords
    roi_cy = y2 - y1
    max_search_px = int(3.0 * PX_PER_MM)

    best = None
    best_area = 0
    for cnt in contours:
        area = cv2.contourArea(cnt)
        if area < 50:  # discard noise
            continue
        M = cv2.moments(cnt)
        if M["m00"] == 0:
            continue
        cx_cnt = int(M["m10"] / M["m00"])
        cy_cnt = int(M["m01"] / M["m00"])
        dist = np.hypot(cx_cnt - roi_cx // 2, cy_cnt - roi_cy // 2)
        if dist > max_search_px:
            continue
        if area > best_area:
            best_area = area
            best = cnt

    if best is None:
        return JSONResponse({"found": False, "confidence": 0.0, "area_mm2": 0.0, "diameter_mm": 0.0})

    # Circularity check — glue dots are roughly round
    perimeter = cv2.arcLength(best, True)
    circularity = (4 * np.pi * best_area / (perimeter * perimeter)) if perimeter > 0 else 0

    area_mm2 = round(best_area / (PX_PER_MM ** 2), 4)
    diameter_mm = round(2 * np.sqrt(best_area / np.pi) / PX_PER_MM, 3)

    # Confidence: blend circularity and size reasonableness (0.1–10 mm² is normal for a glue dot)
    size_score = min(1.0, area_mm2 / 0.5) if area_mm2 < 10 else max(0.0, 1.0 - (area_mm2 - 10) / 10)
    confidence = round((circularity * 0.5 + size_score * 0.5), 3)

    found = circularity > 0.3 and area_mm2 > 0.05

    return JSONResponse({
        "found": found,
        "confidence": confidence,
        "area_mm2": area_mm2,
        "diameter_mm": diameter_mm,
        "circularity": round(circularity, 3),
    })


@app.post("/api/set_px_per_mm/{value}")
def api_set_px_per_mm(value: float):
    """Allow React to update the px/mm calibration value at runtime."""
    global PX_PER_MM
    PX_PER_MM = value
    print(f"[Vision] px/mm updated to {PX_PER_MM}")
    return {"px_per_mm": PX_PER_MM}


# ──────────────────────────────────────────────
# Lens distortion calibration endpoints
# ──────────────────────────────────────────────

@app.post("/api/calibration/capture")
def api_calibration_capture():
    """
    Save the current camera frame as a calibration image.
    The caller should show a printed 9×6 chessboard to the camera, move it to
    different positions/angles, then POST here once per position.
    OpenCV will try to locate the inner corners — the frame is only accepted if
    the full pattern is found.
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({"ok": False, "error": "no_frame"})

    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    ret, corners = cv2.findChessboardCorners(gray, CHESSBOARD_SIZE, None)
    if not ret:
        return JSONResponse({"ok": False, "error": "chessboard_not_found", "captures": calib_state["captures"]})

    os.makedirs(CALIBRATION_DIR, exist_ok=True)
    idx = calib_state["captures"] + 1
    path = os.path.join(CALIBRATION_DIR, f"calib_{idx:03d}.jpg")
    cv2.imwrite(path, frame)
    with calib_lock:
        calib_state["captures"] = idx
    print(f"[Calibration] Captured frame {idx}: {path}")
    return JSONResponse({"ok": True, "captures": idx, "path": path})


@app.post("/api/calibration/compute")
def api_calibration_compute():
    """
    Run full OpenCV camera calibration using all previously captured frames.
    Requires ≥10 frames for a reliable result.  Saves the calibration matrix
    to lens_calibration.json and activates undistortion immediately.
    """
    if not os.path.exists(CALIBRATION_DIR):
        return JSONResponse({"ok": False, "error": "no_frames_captured"})

    image_files = sorted(f for f in os.listdir(CALIBRATION_DIR) if f.endswith(".jpg"))
    if len(image_files) < 6:
        return JSONResponse({"ok": False, "error": f"need ≥6 frames, have {len(image_files)}"})

    obj_points = []  # 3D points in real-world space
    img_points = []  # 2D points in image plane
    objp = np.zeros((CHESSBOARD_SIZE[0] * CHESSBOARD_SIZE[1], 3), np.float32)
    objp[:, :2] = np.mgrid[0:CHESSBOARD_SIZE[0], 0:CHESSBOARD_SIZE[1]].T.reshape(-1, 2)

    criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 30, 0.001)
    accepted = 0

    for fname in image_files:
        img = cv2.imread(os.path.join(CALIBRATION_DIR, fname))
        if img is None:
            continue
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        ret, corners = cv2.findChessboardCorners(gray, CHESSBOARD_SIZE, None)
        if not ret:
            continue
        corners2 = cv2.cornerSubPix(gray, corners, (11, 11), (-1, -1), criteria)
        obj_points.append(objp)
        img_points.append(corners2)
        accepted += 1

    if accepted < 6:
        return JSONResponse({"ok": False, "error": f"only {accepted} usable frames after re-detection"})

    h, w = img.shape[:2]
    rms, mtx, dist, _, _ = cv2.calibrateCamera(obj_points, img_points, (w, h), None, None)

    # Persist to disk
    data = {
        "camera_matrix": mtx.tolist(),
        "dist_coeffs":   dist.tolist(),
        "rms_error":     round(float(rms), 4),
        "captures":      accepted,
    }
    with open(CALIBRATION_FILE, "w") as f:
        json.dump(data, f)

    with calib_lock:
        calib_state["camera_matrix"] = mtx
        calib_state["dist_coeffs"]   = dist
        calib_state["calibrated"]    = True
        calib_state["rms_error"]     = data["rms_error"]
        calib_state["captures"]      = accepted

    print(f"[Calibration] Computed from {accepted} frames. RMS={rms:.4f}. Saved to {CALIBRATION_FILE}")
    return JSONResponse({"ok": True, "rms_error": data["rms_error"], "frames_used": accepted})


@app.get("/api/calibration/status")
def api_calibration_status():
    """Return current calibration state (calibrated, rms_error, captures)."""
    with calib_lock:
        return JSONResponse({
            "calibrated": calib_state["calibrated"],
            "rms_error":  calib_state["rms_error"],
            "captures":   calib_state["captures"],
        })


@app.post("/api/calibration/reset")
def api_calibration_reset():
    """Clear saved calibration data and captured frames."""
    import shutil
    if os.path.exists(CALIBRATION_DIR):
        shutil.rmtree(CALIBRATION_DIR)
    if os.path.exists(CALIBRATION_FILE):
        os.remove(CALIBRATION_FILE)
    with calib_lock:
        calib_state["calibrated"]    = False
        calib_state["camera_matrix"] = None
        calib_state["dist_coeffs"]   = None
        calib_state["captures"]      = 0
        calib_state["rms_error"]     = None
    print("[Calibration] Reset — all calibration data cleared.")
    return JSONResponse({"ok": True})


@app.get("/api/check_board_present")
def api_check_board_present():
    """
    Snap the current camera frame and decide whether a PCB is likely present.

    Method: compare the std-dev of pixel intensities in the centre region of
    the frame against a threshold.  An empty, uniform machine bed has low
    std-dev (< ~18).  A PCB with copper traces, solder mask and pads produces
    high contrast → high std-dev (> ~28).

    Returns:
        present   : bool   – best guess
        confidence: float  – 0-1 (higher = more certain)
        std_dev   : float  – raw grayscale std-dev of the centre crop
        reason    : str    – human-readable explanation
    """
    frame = get_frame()
    if frame is None:
        return JSONResponse({
            "present": False, "confidence": 0.0,
            "std_dev": 0.0, "reason": "Camera not available"
        })

    h, w = frame.shape[:2]
    # Analyse only the centre 60% of the frame to ignore rig borders
    x1, y1 = int(w * 0.2), int(h * 0.2)
    x2, y2 = int(w * 0.8), int(h * 0.8)
    crop = cv2.cvtColor(frame[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)

    std_dev   = float(np.std(crop))
    mean_val  = float(np.mean(crop))

    # Thresholds tuned for typical FR4 PCB under white-light / ring-light
    EMPTY_MAX = 18.0   # below this → almost certainly empty bed
    BOARD_MIN = 28.0   # above this → PCB almost certainly present

    if std_dev >= BOARD_MIN:
        present    = True
        confidence = min(1.0, (std_dev - BOARD_MIN) / 20.0 + 0.75)
        reason     = f"High contrast detected (σ={std_dev:.1f}) — board likely present"
    elif std_dev <= EMPTY_MAX:
        present    = False
        confidence = min(1.0, (EMPTY_MAX - std_dev) / 10.0 + 0.6)
        reason     = f"Low contrast (σ={std_dev:.1f}, mean={mean_val:.0f}) — bed appears empty"
    else:
        present    = std_dev >= (EMPTY_MAX + BOARD_MIN) / 2
        confidence = 0.4
        reason     = f"Ambiguous (σ={std_dev:.1f}) — check camera position or lighting"

    return JSONResponse({
        "present":    present,
        "confidence": round(confidence, 2),
        "std_dev":    round(std_dev, 2),
        "reason":     reason,
    })


# ──────────────────────────────────────────────────────────────────────────────
# Option A: Camera exposure / gain / brightness control
#   Sliders in CameraPanel.jsx call these endpoints to adjust how the camera
#   sees the PCB without needing any additional hardware.
#   This directly improves fiducial detection under varying ambient lighting.
# ──────────────────────────────────────────────────────────────────────────────

class CameraSettingsModel(BaseModel):
    auto_exposure: bool  = None   # True = let camera auto-expose, False = manual
    exposure:      float = None   # Manual exposure (DirectShow log scale: -13 to -1)
    gain:          float = None   # Sensor gain 0–255
    brightness:    float = None   # Image brightness 0–255

@app.post("/api/camera/settings")
def api_set_camera_settings(s: CameraSettingsModel):
    """Apply exposure / gain / brightness to the live camera capture object."""
    if camera_cap is None:
        return JSONResponse({"ok": False, "error": "Camera not running"}, status_code=503)

    if s.auto_exposure is not None:
        # DirectShow: 0.75 = auto, 0.25 = manual
        camera_cap.set(cv2.CAP_PROP_AUTO_EXPOSURE, 0.75 if s.auto_exposure else 0.25)

    if s.exposure is not None and not (s.auto_exposure is True):
        camera_cap.set(cv2.CAP_PROP_EXPOSURE, s.exposure)

    if s.gain is not None:
        camera_cap.set(cv2.CAP_PROP_GAIN, s.gain)

    if s.brightness is not None:
        camera_cap.set(cv2.CAP_PROP_BRIGHTNESS, s.brightness)

    return JSONResponse({"ok": True})


@app.get("/api/camera/settings")
def api_get_camera_settings():
    """Read current camera property values."""
    if camera_cap is None:
        return JSONResponse({"ok": False, "error": "Camera not running"}, status_code=503)

    return JSONResponse({
        "ok":           True,
        "auto_exposure": camera_cap.get(cv2.CAP_PROP_AUTO_EXPOSURE),
        "exposure":      camera_cap.get(cv2.CAP_PROP_EXPOSURE),
        "gain":          camera_cap.get(cv2.CAP_PROP_GAIN),
        "brightness":    camera_cap.get(cv2.CAP_PROP_BRIGHTNESS),
    })


# ──────────────────────────────────────────────
# Camera device selection (index + resolution)
# ──────────────────────────────────────────────



# ──────────────────────────────────────────────
# Entry point
# ──────────────────────────────────────────────
if __name__ == "__main__":
    import uvicorn
    uvicorn.run("server:app", host="0.0.0.0", port=8000, reload=False)
