import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CNC_GUARDRAILS,
  DEFAULT_MIN_PART_GAP_MM,
  REMNANT_MODES,
  buildCollisionContext,
  buildSimulationTimeline,
  checkEditCollisions,
  clampRemnantRectEdge,
  collectSubtreeContourIds,
  computeArcGeometry,
  computeRecommendedRipCutX,
  computeSelectionPivot,
  computeSheetBounds,
  findNearestStartPointOnPart,
  findPartAtPoint,
  findPartsInSelectionBox,
  findStrayOrErrorContourAtPoint,
  getDeletableCamductStrayIds,
  resolveConstrainedRotation,
  resolveConstrainedTranslation,
  resolveEdit2DMaxY,
  resolveScanBounds,
  round1,
  sampleStepPoint,
  sampleTimelineAtDistance,
} from '../core/index.js';
import {
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconEdit,
  IconSidebar,
} from './UiIcons.jsx';

const RULER_LEFT = 46;
const RULER_TOP = 24;
const MIN_SCALE = 0.04;
const MAX_SCALE = 15;
const BASE_SIM_SPEED_MM_PER_SEC = 500;
const SPEED_PRESETS = [1, 2, 3, 5, 10, 25, 50];
const EDGE_HIT_PX = 9;
const RIGHT_ROTATE_DRAG_THRESHOLD_PX = 5;

const simulationTimelineCache = new WeakMap();
const contourPolylineCache = new WeakMap();

function getCachedSimulationTimeline(program) {
  if (!program) return null;
  const cached = simulationTimelineCache.get(program);
  if (cached) return cached;
  const built = buildSimulationTimeline(program);
  simulationTimelineCache.set(program, built);
  return built;
}

function getContourPolyline(contour) {
  if (!contour?.segments?.length) return null;
  const cached = contourPolylineCache.get(contour);
  if (cached) return cached;

  const coords = [contour.startPoint.x, contour.startPoint.y];
  for (let sIdx = 0; sIdx < contour.segments.length; sIdx += 1) {
    const seg = contour.segments[sIdx];
    if (seg.type === 'G02' || seg.type === 'G03') {
      const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
      if (!arc) {
        coords.push(seg.to.x, seg.to.y);
        continue;
      }
      const arcLen = Math.abs(arc.sweep) * arc.radius;
      const steps = Math.max(12, Math.ceil(arcLen / 4));
      for (let i = 1; i <= steps; i += 1) {
        const angle = arc.startAngle + (arc.sweep * i) / steps;
        coords.push(
          arc.cx + arc.radius * Math.cos(angle),
          arc.cy + arc.radius * Math.sin(angle),
        );
      }
    } else {
      coords.push(seg.to.x, seg.to.y);
    }
  }
  const flat = new Float64Array(coords);
  contourPolylineCache.set(contour, flat);
  return flat;
}

function normalizeDeltaDeg(delta) {
  let d = delta % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

function snapRotationAngleDeg(rawDeg, shiftHeld) {
  if (shiftHeld) {
    return { angle: round1(Math.round(rawDeg / 15) * 15), snapLabel: 'Hít 15°' };
  }
  const nearestRight = Math.round(rawDeg / 90) * 90;
  if (Math.abs(rawDeg - nearestRight) <= 2.0) {
    const displayRight = ((nearestRight % 360) + 360) % 360;
    return { angle: round1(nearestRight), snapLabel: `Hít ${displayRight}°` };
  }
  return { angle: round1(rawDeg), snapLabel: null };
}

function chooseGridStep(scale) {
  const targetPx = 85;
  const rawMm = targetPx / scale;
  const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];
  for (const s of steps) {
    if (s >= rawMm) return s;
  }
  return 2000;
}

function traceContourPath(ctx, contour, worldToScreen) {
  const flat = getContourPolyline(contour);
  if (!flat || flat.length < 2) return;
  const p0 = worldToScreen(flat[0], flat[1]);
  ctx.moveTo(p0.sx, p0.sy);
  for (let i = 2; i < flat.length; i += 2) {
    const pt = worldToScreen(flat[i], flat[i + 1]);
    ctx.lineTo(pt.sx, pt.sy);
  }
}

function traceContourPathRotated(ctx, contour, angleDeg, pivot, offsetX, offsetY, scale) {
  const flat = getContourPolyline(contour);
  if (!flat || flat.length < 2) return;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const px = pivot.x;
  const py = pivot.y;

  const rx0 = flat[0] - px;
  const ry0 = flat[1] - py;
  ctx.moveTo(
    offsetX + (px + rx0 * cos - ry0 * sin) * scale,
    offsetY - (py + rx0 * sin + ry0 * cos) * scale,
  );
  for (let i = 2; i < flat.length; i += 2) {
    const rx = flat[i] - px;
    const ry = flat[i + 1] - py;
    ctx.lineTo(
      offsetX + (px + rx * cos - ry * sin) * scale,
      offsetY - (py + rx * sin + ry * cos) * scale,
    );
  }
}

function traceStepSegment(ctx, step, worldToScreen, maxLocalDist = null) {
  const frac =
    maxLocalDist === null || step.length <= 1e-6
      ? 1
      : Math.max(0, Math.min(1, maxLocalDist / step.length));

  const start = worldToScreen(step.from.x, step.from.y);
  ctx.moveTo(start.sx, start.sy);

  if (step.type === 'G02' || step.type === 'G03') {
    const arc = computeArcGeometry(step.from, step.to, step.radius, step.type);
    if (!arc) {
      const pt = sampleStepPoint(step, step.length * frac);
      const sPt = worldToScreen(pt.x, pt.y);
      ctx.lineTo(sPt.sx, sPt.sy);
      return;
    }
    const sweep = arc.sweep * frac;
    const arcLen = Math.abs(sweep) * arc.radius;
    const steps = Math.max(8, Math.ceil(arcLen / 4));
    for (let i = 1; i <= steps; i += 1) {
      const angle = arc.startAngle + (sweep * i) / steps;
      const wx = arc.cx + arc.radius * Math.cos(angle);
      const wy = arc.cy + arc.radius * Math.sin(angle);
      const pt = worldToScreen(wx, wy);
      ctx.lineTo(pt.sx, pt.sy);
    }
  } else {
    const endW =
      frac >= 1
        ? step.to
        : {
            x: step.from.x + (step.to.x - step.from.x) * frac,
            y: step.from.y + (step.to.y - step.from.y) * frac,
          };
    const endS = worldToScreen(endW.x, endW.y);
    ctx.lineTo(endS.sx, endS.sy);
  }
}

function drawArrowHead(ctx, fromS, toS, color, size = 7) {
  const dx = toS.sx - fromS.sx;
  const dy = toS.sy - fromS.sy;
  const len = Math.hypot(dx, dy);
  if (len < 12) return;

  const angle = Math.atan2(dy, dx);
  const mx = (fromS.sx + toS.sx) / 2;
  const my = (fromS.sy + toS.sy) / 2;

  ctx.save();
  ctx.translate(mx, my);
  ctx.rotate(angle);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(size * 0.7, 0);
  ctx.lineTo(-size * 0.65, -size * 0.45);
  ctx.lineTo(-size * 0.35, 0);
  ctx.lineTo(-size * 0.65, size * 0.45);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawOriginMarker(ctx, p00) {
  ctx.save();
  ctx.fillStyle = 'rgba(34, 197, 94, 0.24)';
  ctx.beginPath();
  ctx.arc(p00.sx, p00.sy, 11, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = '#22c55e';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(p00.sx, p00.sy, 6, 0, Math.PI * 2);
  ctx.moveTo(p00.sx - 10, p00.sy);
  ctx.lineTo(p00.sx + 10, p00.sy);
  ctx.moveTo(p00.sx, p00.sy - 10);
  ctx.lineTo(p00.sx, p00.sy + 10);
  ctx.stroke();

  ctx.fillStyle = '#4ade80';
  ctx.beginPath();
  ctx.arc(p00.sx, p00.sy, 2.5, 0, Math.PI * 2);
  ctx.fill();

  const label = 'Gốc máy (0,0)';
  ctx.font = 'bold 11px system-ui, sans-serif';
  const textW = ctx.measureText(label).width;
  const padX = 6;
  const boxW = textW + padX * 2;
  const boxH = 20;
  const bx = p00.sx - 4;
  const by = p00.sy + 12;

  ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
  ctx.strokeStyle = '#22c55e';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(bx, by, boxW, boxH, 5);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#86efac';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, bx + padX, by + boxH / 2);
  ctx.restore();
}

function drawSingleRemnantRect(
  ctx,
  rect,
  idx,
  worldToScreen,
  isRemnantView,
  hoveredEdge,
  activeDragEdge,
  hideHandles = false,
) {
  const pBL = worldToScreen(rect.x1, rect.y1);
  const pTR = worldToScreen(rect.x2, rect.y2);
  const x = Math.min(pBL.sx, pTR.sx);
  const y = Math.min(pBL.sy, pTR.sy);
  const w = Math.abs(pTR.sx - pBL.sx);
  const h = Math.abs(pBL.sy - pTR.sy);

  ctx.fillStyle = hideHandles
    ? 'rgba(16, 185, 129, 0.08)'
    : isRemnantView
      ? 'rgba(16, 185, 129, 0.34)'
      : 'rgba(16, 185, 129, 0.16)';
  ctx.fillRect(x, y, w, h);

  if (isRemnantView && w > 12 && h > 12) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.strokeStyle = 'rgba(110, 231, 183, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let d = -h; d < w + h; d += 14) {
      ctx.moveTo(x + d, y);
      ctx.lineTo(x + d + h, y + h);
    }
    ctx.stroke();
    ctx.restore();
  }

  ctx.strokeStyle = hideHandles ? 'rgba(16, 185, 129, 0.45)' : '#10b981';
  ctx.lineWidth = isRemnantView ? 2.4 : hideHandles ? 1.2 : 1.9;
  ctx.strokeRect(x, y, w, h);

  const highlightKey = hideHandles
    ? null
    : activeDragEdge?.rectId === rect.id
      ? activeDragEdge.edgeKey
      : hoveredEdge?.rectId === rect.id
        ? hoveredEdge.edgeKey
        : null;
  if (highlightKey) {
    ctx.save();
    ctx.strokeStyle = '#fef08a';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    if (highlightKey === 'x1') {
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + h);
    } else if (highlightKey === 'x2') {
      ctx.moveTo(x + w, y);
      ctx.lineTo(x + w, y + h);
    } else if (highlightKey === 'y1') {
      ctx.moveTo(x, y + h);
      ctx.lineTo(x + w, y + h);
    } else if (highlightKey === 'y2') {
      ctx.moveTo(x, y);
      ctx.lineTo(x + w, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  if (!hideHandles && w > 22 && h > 22) {
    const handles = [
      { key: 'x1', hx: x, hy: y + h / 2, hw: 6, hh: 18 },
      { key: 'x2', hx: x + w, hy: y + h / 2, hw: 6, hh: 18 },
      { key: 'y1', hx: x + w / 2, hy: y + h, hw: 18, hh: 6 },
      { key: 'y2', hx: x + w / 2, hy: y, hw: 18, hh: 6 },
    ];
    for (const hd of handles) {
      const isHot = highlightKey === hd.key;
      ctx.fillStyle = isHot ? '#fde047' : '#34d399';
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(hd.hx - hd.hw / 2, hd.hy - hd.hh / 2, hd.hw, hd.hh, 3);
      ctx.fill();
      ctx.stroke();
    }
  }

  if (w > 56 && h > 26) {
    const label = `Tôn thừa #${idx + 1}: ${rect.width.toFixed(0)} × ${rect.height.toFixed(0)} mm`;
    const sub = `${rect.areaM2.toFixed(2)} m² · khe ${rect.minClearanceMm.toFixed(1)} mm`;
    ctx.font = 'bold 11px system-ui, sans-serif';
    const tw1 = ctx.measureText(label).width;
    ctx.font = '10px system-ui, sans-serif';
    const tw2 = ctx.measureText(sub).width;
    const boxW = Math.min(w - 10, Math.max(tw1, tw2) + 14);
    const boxH = h > 44 ? 34 : 20;
    const bx = x + (w - boxW) / 2;
    const by = y + (h - boxH) / 2;

    ctx.fillStyle = 'rgba(6, 28, 24, 0.86)';
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, boxH, 5);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#a7f3d0';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (boxH >= 32) {
      ctx.fillText(label, x + w / 2, by + 11, boxW - 8);
      ctx.fillStyle = '#6ee7b7';
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText(sub, x + w / 2, by + 24, boxW - 8);
    } else {
      ctx.fillText(`${rect.width.toFixed(0)}×${rect.height.toFixed(0)}`, x + w / 2, by + 10, boxW - 6);
    }
  }
}

/**
 * Vẽ lớp phủ Tôn thừa (3 dạng: Chữ nhật / Đường chéo sạch / Trong lỗ 0 mm) & Bảo toàn Khung chữ L.
 */
function drawRemnantOverlayLayer(
  ctx,
  remnantPlan,
  worldToScreen,
  isRemnantView,
  hoveredEdge,
  activeDragEdge,
  hideHandles = false,
  excludeRectId = null,
) {
  if (!remnantPlan || remnantPlan.effectiveMode === REMNANT_MODES.OFF) return;

  ctx.save();

  // 1a. Dạng (1): Khoanh chữ nhật (hỗ trợ kéo thả 4 cạnh ở cả 2 chế độ Tự động thông minh & Chỉ khoanh tôn thừa)
  if (remnantPlan.rects?.length > 0) {
    remnantPlan.rects.forEach((rect, idx) => {
      if (excludeRectId && rect.id === excludeRectId) return;
      drawSingleRemnantRect(
        ctx,
        rect,
        idx,
        worldToScreen,
        isRemnantView,
        hoveredEdge,
        activeDragEdge,
        hideHandles,
      );
    });
  }

  // 1a-ext. Mảng tôn thừa mở rộng bám biên sạch (hình thang vát chéo hoặc đa giác bậc thang vuông góc)
  if (remnantPlan.extendedPolygons?.length > 0) {
    remnantPlan.extendedPolygons.forEach((ext, idx) => {
      if (!ext.points?.length) return;
      ctx.beginPath();
      const p0 = worldToScreen(ext.points[0].x, ext.points[0].y);
      ctx.moveTo(p0.sx, p0.sy);
      let sumX = p0.sx;
      let sumY = p0.sy;
      let minSx = p0.sx;
      let maxSx = p0.sx;
      let minSy = p0.sy;
      let maxSy = p0.sy;
      for (let i = 1; i < ext.points.length; i += 1) {
        const pi = worldToScreen(ext.points[i].x, ext.points[i].y);
        ctx.lineTo(pi.sx, pi.sy);
        sumX += pi.sx;
        sumY += pi.sy;
        if (pi.sx < minSx) minSx = pi.sx;
        if (pi.sx > maxSx) maxSx = pi.sx;
        if (pi.sy < minSy) minSy = pi.sy;
        if (pi.sy > maxSy) maxSy = pi.sy;
      }
      ctx.closePath();
      ctx.fillStyle = isRemnantView
        ? 'rgba(16, 185, 129, 0.34)'
        : 'rgba(16, 185, 129, 0.17)';
      ctx.fill();

      const w = maxSx - minSx;
      const h = maxSy - minSy;
      if (isRemnantView && w > 12 && h > 12) {
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = 'rgba(110, 231, 183, 0.22)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let d = -h; d < w + h; d += 14) {
          ctx.moveTo(minSx + d, minSy);
          ctx.lineTo(minSx + d + h, minSy + h);
        }
        ctx.stroke();
        ctx.restore();
      }

      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = isRemnantView ? 2.2 : 1.8;
      ctx.stroke();

      if (w > 56 && h > 26) {
        const anchorS = ext.labelAnchor
          ? worldToScreen(ext.labelAnchor.x, ext.labelAnchor.y)
          : { sx: sumX / ext.points.length, sy: sumY / ext.points.length };
        const cx = anchorS.sx;
        const cy = anchorS.sy;
        const label = `Bám biên #${idx + 1}: ${ext.areaM2.toFixed(2)} m²`;
        const sub = `${ext.width.toFixed(0)} × ${ext.height.toFixed(0)} mm · khe ${ext.minClearanceMm.toFixed(1)} mm`;
        ctx.font = 'bold 11px system-ui, sans-serif';
        const tw1 = ctx.measureText(label).width;
        ctx.font = '10px system-ui, sans-serif';
        const tw2 = ctx.measureText(sub).width;
        const boxW = Math.min(w - 8, Math.max(tw1, tw2) + 14);
        const boxH = h > 44 ? 34 : 20;
        const bx = cx - boxW / 2;
        const by = cy - boxH / 2;

        ctx.fillStyle = 'rgba(6, 28, 24, 0.88)';
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.8)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(bx, by, boxW, boxH, 5);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#a7f3d0';
        ctx.font = 'bold 11px system-ui, sans-serif';
        if (boxH >= 32) {
          ctx.fillText(label, cx, by + 11, boxW - 8);
          ctx.fillStyle = '#6ee7b7';
          ctx.font = '10px system-ui, sans-serif';
          ctx.fillText(sub, cx, by + 24, boxW - 8);
        } else {
          ctx.fillText(`${ext.areaM2.toFixed(2)} m²`, cx, by + 10, boxW - 6);
        }
      }
    });
  }

  // 1b. Dạng (2): Cắt 1 đường chéo sạch (mảng tam giác/vát lớn giáp biên)
  if (remnantPlan.diagonalRemnants?.length > 0) {
    remnantPlan.diagonalRemnants.forEach((diag, idx) => {
      if (!diag.points?.length) return;
      ctx.beginPath();
      const p0 = worldToScreen(diag.points[0].x, diag.points[0].y);
      ctx.moveTo(p0.sx, p0.sy);
      let sumX = p0.sx;
      let sumY = p0.sy;
      for (let i = 1; i < diag.points.length; i += 1) {
        const pi = worldToScreen(diag.points[i].x, diag.points[i].y);
        ctx.lineTo(pi.sx, pi.sy);
        sumX += pi.sx;
        sumY += pi.sy;
      }
      ctx.closePath();
      ctx.fillStyle = isRemnantView
        ? 'rgba(16, 185, 129, 0.34)'
        : 'rgba(16, 185, 129, 0.17)';
      ctx.fill();
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      const cx = sumX / diag.points.length;
      const cy = sumY / diag.points.length;
      const label = `Tôn thừa chéo #${idx + 1}: ${diag.areaM2.toFixed(2)} m²`;
      const sub = `1 nhát · khe ${diag.minClearanceMm.toFixed(1)} mm`;
      ctx.font = 'bold 11px system-ui, sans-serif';
      const tw = Math.max(ctx.measureText(label).width, ctx.measureText(sub).width);
      ctx.fillStyle = 'rgba(6, 28, 24, 0.88)';
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.8)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(cx - tw / 2 - 8, cy - 17, tw + 16, 34, 5);
      ctx.fill();
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#a7f3d0';
      ctx.fillText(label, cx, cy - 6);
      ctx.fillStyle = '#6ee7b7';
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText(sub, cx, cy + 8);
    });
  }

  // 1c. Dạng (3): Tôn thừa trong lỗ trống hoàn toàn (0 mm cắt thêm — tô màu phẳng chính xác theo biên lỗ thực tế, bỏ khung nét đứt)
  if (remnantPlan.inHoleRemnants?.length > 0) {
    remnantPlan.inHoleRemnants.forEach((hRem) => {
      const pBL = worldToScreen(hRem.x1, hRem.y1);
      const pTR = worldToScreen(hRem.x2, hRem.y2);
      const x = Math.min(pBL.sx, pTR.sx);
      const y = Math.min(pBL.sy, pTR.sy);
      const w = Math.abs(pTR.sx - pBL.sx);
      const h = Math.abs(pBL.sy - pTR.sy);

      ctx.save();
      ctx.fillStyle = isRemnantView
        ? 'rgba(20, 184, 166, 0.34)'
        : 'rgba(20, 184, 166, 0.18)';
      ctx.beginPath();
      if (hRem.contour?.segments?.length) {
        traceContourPath(ctx, hRem.contour, worldToScreen);
        ctx.closePath();
        ctx.fill();
      } else if (Array.isArray(hRem.points) && hRem.points.length >= 3) {
        const p0 = worldToScreen(hRem.points[0].x, hRem.points[0].y);
        ctx.moveTo(p0.sx, p0.sy);
        for (let i = 1; i < hRem.points.length; i += 1) {
          const pi = worldToScreen(hRem.points[i].x, hRem.points[i].y);
          ctx.lineTo(pi.sx, pi.sy);
        }
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillRect(x, y, w, h);
      }
      ctx.restore();

      if (w > 46 && h > 24) {
        const label = `${hRem.width.toFixed(0)} × ${hRem.height.toFixed(0)} mm`;
        const sub = `Trong lỗ · ${hRem.areaM2.toFixed(2)} m² (0 mm cắt)`;
        ctx.font = 'bold 11px system-ui, sans-serif';
        const tw1 = ctx.measureText(label).width;
        ctx.font = '10px system-ui, sans-serif';
        const tw2 = ctx.measureText(sub).width;
        const boxW = Math.min(w - 8, Math.max(tw1, tw2) + 14);
        const boxH = h > 42 ? 32 : 20;
        const bx = x + (w - boxW) / 2;
        const by = y + (h - boxH) / 2;

        ctx.fillStyle = 'rgba(4, 47, 46, 0.88)';
        ctx.strokeStyle = 'rgba(45, 212, 191, 0.8)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(bx, by, boxW, boxH, 5);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#99f6e4';
        ctx.font = 'bold 11px system-ui, sans-serif';
        if (boxH >= 30) {
          ctx.fillText(label, x + w / 2, by + 10, boxW - 8);
          ctx.fillStyle = '#5eead4';
          ctx.font = '10px system-ui, sans-serif';
          ctx.fillText(sub, x + w / 2, by + 23, boxW - 8);
        } else {
          ctx.fillText(label, x + w / 2, by + 10, boxW - 6);
        }
      }
    });
  }

  // 2. Đường cắt chia đoạn (<= 3000 mm cho dễ bê vác)
  if (remnantPlan.splitLines?.length > 0) {
    ctx.save();
    ctx.strokeStyle = '#a7f3d0';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    for (const seg of remnantPlan.splitLines) {
      const a = worldToScreen(seg.from.x, seg.from.y);
      const b = worldToScreen(seg.to.x, seg.to.y);
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 3. Đường cắt tách tôn thừa Tầng 1 (xanh ngọc — đường ngăn chữ nhật hoặc 1 đường chéo sạch)
  if (remnantPlan.remnantContours?.length > 0) {
    ctx.strokeStyle = isRemnantView ? '#34d399' : 'rgba(52, 211, 153, 0.9)';
    ctx.lineWidth = isRemnantView ? 2.6 : 2.1;
    for (const c of remnantPlan.remnantContours) {
      ctx.beginPath();
      traceContourPath(ctx, c, worldToScreen);
      ctx.stroke();
    }
  }

  // 4. Đường xẻ bảo toàn Khung chữ L (tím hồng sáng — cắt từ trong ra ngoài)
  if (remnantPlan.reliefContours?.length > 0) {
    const color = isRemnantView ? '#e879f9' : 'rgba(232, 121, 249, 0.88)';
    ctx.strokeStyle = color;
    ctx.lineWidth = isRemnantView ? 2.5 : 2.0;
    for (const c of remnantPlan.reliefContours) {
      ctx.beginPath();
      traceContourPath(ctx, c, worldToScreen);
      ctx.stroke();
      const sA = worldToScreen(c.startPoint.x, c.startPoint.y);
      const sB = worldToScreen(c.endPoint.x, c.endPoint.y);
      drawArrowHead(ctx, sA, sB, color, 6.5);
    }
  }

  ctx.restore();
}

/**
 * Vẽ chế độ "Tôn thừa sau lấy phôi":
 * - Tô phần tấm tôn thực tế còn lại sau khi đục rỗng phôi theo đúng quy tắc chẵn-lẻ đa tầng
 *   (Cấp 0 đục phôi -> Lỗ Cấp 1 giữ tôn thừa trong lỗ -> Phôi Cấp 2 đục phôi con).
 * - Đồng bộ hiển thị 3 dạng tôn thừa, đường xẻ bảo toàn Khung chữ L, mạch Cắt nối cầu,
 *   đường cắt đứt cuối tấm trọn vẹn và chấm đỏ Gap giữ phôi.
 */
function drawRemnantSkeletonLayer(
  ctx,
  width,
  height,
  dpr,
  validation,
  ripCutInfo,
  bridges,
  microJoints,
  remnantPlan,
  params,
  worldToScreen,
  hoveredEdge,
  activeDragEdge,
  excludeRectId = null,
) {
  const offscreen = document.createElement('canvas');
  offscreen.width = Math.floor(width * dpr);
  offscreen.height = Math.floor(height * dpr);
  const rCtx = offscreen.getContext('2d');
  if (!rCtx) return;

  rCtx.save();
  rCtx.scale(dpr, dpr);

  const sheetLengthX = ripCutInfo ? ripCutInfo.x : Math.max(validation.bounds.maxX, 100);
  const actualYMin = ripCutInfo
    ? Math.min(ripCutInfo.adjustedStartY, ripCutInfo.adjustedEndY)
    : 0;
  const actualYMax = ripCutInfo
    ? Math.max(ripCutInfo.adjustedStartY, ripCutInfo.adjustedEndY)
    : params.maxY;
  const pBL = worldToScreen(0, actualYMin);
  const pTR = worldToScreen(sheetLengthX, actualYMax);
  const left = pBL.sx;
  const top = pTR.sy;
  const rectW = pTR.sx - pBL.sx;
  const rectH = pBL.sy - pTR.sy;

  const paintSteelFill = (targetCtx) => {
    targetCtx.fillStyle = 'rgba(100, 116, 139, 0.68)';
    targetCtx.fillRect(left, top, rectW, rectH);
  };

  // 1. Phủ nền tấm tôn nguyên bản màu thép sáng + vân gạch chéo theo khung biên tôn thực tế
  paintSteelFill(rCtx);

  rCtx.save();
  rCtx.beginPath();
  rCtx.rect(left, top, rectW, rectH);
  rCtx.clip();
  rCtx.strokeStyle = 'rgba(203, 213, 225, 0.16)';
  rCtx.lineWidth = 1;
  const step = 12;
  rCtx.beginPath();
  for (let d = -rectH; d < rectW + rectH; d += step) {
    rCtx.moveTo(left + d, top);
    rCtx.lineTo(left + d - rectH, top + rectH);
  }
  rCtx.stroke();
  rCtx.restore();

  // 2. Đục rỗng phôi theo đúng quy tắc chẵn-lẻ đa tầng (Cấp 0 đục -> Cấp 1 lỗ đắp lại -> Cấp 2 đục)
  const layeredItems = (validation.classifiedContours || [])
    .filter((item) => item.role === 'part' || item.role === 'hole')
    .sort((a, b) => (a.nestingLevel ?? 0) - (b.nestingLevel ?? 0));

  for (const item of layeredItems) {
    if (item.role === 'part') {
      rCtx.globalCompositeOperation = 'destination-out';
      rCtx.fillStyle = '#000000';
      rCtx.beginPath();
      traceContourPath(rCtx, item.contour, worldToScreen);
      rCtx.closePath();
      rCtx.fill();
    } else if (item.role === 'hole') {
      rCtx.globalCompositeOperation = 'source-over';
      rCtx.fillStyle = 'rgba(100, 116, 139, 0.68)';
      rCtx.beginPath();
      traceContourPath(rCtx, item.contour, worldToScreen);
      rCtx.closePath();
      rCtx.fill();
    }
  }

  rCtx.globalCompositeOperation = 'destination-out';

  // Đục khe mảnh dọc theo các đường Cắt nối cầu
  if (Array.isArray(bridges) && bridges.length > 0) {
    rCtx.strokeStyle = '#000000';
    rCtx.lineWidth = 3.2;
    rCtx.beginPath();
    for (const br of bridges) {
      const a = worldToScreen(br.from.x, br.from.y);
      const b = worldToScreen(br.to.x, br.to.y);
      rCtx.moveTo(a.sx, a.sy);
      rCtx.lineTo(b.sx, b.sy);
    }
    rCtx.stroke();
  }

  // Đục khe mảnh dọc theo các đường xẻ Khung chữ L
  if (remnantPlan?.reliefContours?.length > 0) {
    rCtx.strokeStyle = '#000000';
    rCtx.lineWidth = 3.0;
    for (const c of remnantPlan.reliefContours) {
      rCtx.beginPath();
      traceContourPath(rCtx, c, worldToScreen);
      rCtx.stroke();
    }
  }

  rCtx.restore();

  // Ghép lớp tôn thừa lên bản vẽ chính
  ctx.drawImage(offscreen, 0, 0, width, height);

  // 3. Viền rõ mép ngoài tấm tôn thực tế & mép các khoang đã lấy phôi
  ctx.save();
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(left, top, rectW, rectH);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.75)';
  ctx.lineWidth = 1.1;
  for (const part of validation.parts) {
    ctx.beginPath();
    traceContourPath(ctx, part.contour, worldToScreen);
    ctx.closePath();
    ctx.stroke();
  }

  // 4. Vẽ lớp Tôn thừa & Khung chữ L đồng bộ trên lớp tôn thừa sau lấy phôi
  drawRemnantOverlayLayer(
    ctx,
    remnantPlan,
    worldToScreen,
    true,
    hoveredEdge,
    activeDragEdge,
    false,
    excludeRectId,
  );

  // 5. Tô nổi bật các mạch Cắt nối cầu
  if (Array.isArray(bridges) && bridges.length > 0) {
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    for (const br of bridges) {
      const a = worldToScreen(br.from.x, br.from.y);
      const b = worldToScreen(br.to.x, br.to.y);
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
    }
    ctx.stroke();

    ctx.fillStyle = '#fda4af';
    for (const br of bridges) {
      const a = worldToScreen(br.from.x, br.from.y);
      const b = worldToScreen(br.to.x, br.to.y);
      ctx.beginPath();
      ctx.arc(a.sx, a.sy, 2.8, 0, Math.PI * 2);
      ctx.arc(b.sx, b.sy, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 6. Đường cắt đứt cuối tấm LUÔN cắt trọn vẹn (tuyệt đối không cắt ngắn hay xóa)
  if (ripCutInfo) {
    const rA = worldToScreen(ripCutInfo.x, ripCutInfo.adjustedStartY);
    const rB = worldToScreen(ripCutInfo.x, ripCutInfo.adjustedEndY);
    ctx.strokeStyle = '#f97316';
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(rA.sx, rA.sy);
    ctx.lineTo(rB.sx, rB.sy);
    ctx.stroke();
  }

  // 7. Chấm đỏ Gap giữ phôi còn dính với khung xương
  if (Array.isArray(microJoints) && microJoints.length > 0) {
    for (const mj of microJoints) {
      const pt = worldToScreen(mj.x, mj.y);
      ctx.fillStyle = '#ef4444';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(pt.sx, pt.sy, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();
}

function getSimStatusLabel(currentKind, isPlaying, progress) {
  if (progress <= 0.0001 && !isPlaying) return 'Sẵn sàng';
  if (currentKind === 'done' || progress >= 0.9999) return 'Hoàn tất';
  if (currentKind === 'rapid') return 'Chạy không tải';
  if (currentKind === 'bridge') return 'Cắt nối cầu';
  if (currentKind === 'cut') return 'Đang cắt';
  return 'Sẵn sàng';
}

/**
 * Lấy tối đa 4 đỉnh góc nổi bật trên chi tiết để người vận hành chọn nhanh điểm bắt đầu trong hộp thoại Đúp chuột.
 */
function extractCornerStartCandidates(part) {
  if (!part?.contour?.segments?.length) return [];
  const b = part.bounds;
  const targets = [
    { label: 'Góc dưới-trái', x: b.minX, y: b.minY },
    { label: 'Góc dưới-phải', x: b.maxX, y: b.minY },
    { label: 'Góc trên-phải', x: b.maxX, y: b.maxY },
    { label: 'Góc trên-trái', x: b.minX, y: b.maxY },
  ];

  const picked = [];
  for (const t of targets) {
    const snapped = findNearestStartPointOnPart(part, t);
    if (!snapped) continue;
    const dup = picked.some(
      (p) => Math.hypot(p.point.x - snapped.x, p.point.y - snapped.y) < 1.0,
    );
    if (!dup) {
      picked.push({ label: t.label, point: snapped });
    }
  }
  return picked;
}

export const CadCanvasPanel = memo(function CadCanvasPanel({
  sheet,
  validation,
  ripCutInfo,
  activeProgram,
  activeModeLabel,
  microJoints,
  bridges,
  remnantPlan,
  activeMicroJointIds,
  activeBridgePartIds,
  customStartPoints,
  sheetIndex = -1,
  sheetCount = 0,
  onSelectPrevSheet,
  onSelectNextSheet,
  isLeftCollapsed = false,
  onExpandLeftPanel,
  isEdit2DMode = false,
  onToggleEdit2DMode,
  hasUnsavedEdit2DChanges = false,
  onSaveEdit2DDraft,
  showDraftRemnantRef = true,
  onToggleDraftRemnantRef,
  sheetRemnantMode = null,
  autoShiftRipCut = true,
  onToggleAutoShiftRipCut,
  canUndo = false,
  canRedo = false,
  undoCount = 0,
  hasGeometryEdits = false,
  editBlockedNotice = null,
  onDismissEditBlockedNotice,
  onSelectionCountChange,
  onTranslateSelection,
  onRotateSelection,
  onDeleteSelection,
  onDeleteAllStrayCuts,
  onUpdateRipCutX,
  onUndoGeometry,
  onRedoGeometry,
  onResetGeometryToOriginal,
  onTogglePartMicroJoint,
  onBatchSetMicroJoint,
  onTogglePartBridgeCut,
  onBatchSetBridgeCut,
  onSetPartStartPoint,
  onClearPartStartPoint,
  onUpdateCustomRemnantRects,
  params,
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const cursorTextRef = useRef(null);
  const canvasPixelSizeRef = useRef({ w: 0, h: 0 });
  const staticBgRef = useRef({ canvas: null, key: null });
  const gestureIdRef = useRef(1);
  const drawRafRef = useRef(0);
  const renderStateRef = useRef(null);
  const drawCanvasNowRef = useRef(null);
  const hoveredPartIdRef = useRef(null);
  const hoveredEdgeRef = useRef(null);
  const liveDragPreviewRef = useRef(null);
  const liveRotatePreviewRef = useRef(null);
  const marqueeBoxRef = useRef(null);
  const dragBlockedKeyRef = useRef('');

  const viewRef = useRef({ scale: 0.15, offsetX: 80, offsetY: 400 });
  const dragRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
  });
  const rectDragRef = useRef({
    active: false,
    rectId: null,
    edgeKey: null,
    workingRects: null,
    initialRects: null,
    scanBounds: null,
    partGeos: null,
    pendingCoord: null,
    dirty: false,
  });
  const editDragRef = useRef({
    active: false,
    startWorld: { x: 0, y: 0 },
    selectedIds: [],
    subtreeIds: new Set(),
    collisionContext: null,
    lastValidDelta: { x: 0, y: 0 },
    appliedDelta: { x: 0, y: 0 },
    pendingWorld: null,
    moved: false,
  });
  const rightRotateRef = useRef({
    active: false,
    startClientX: 0,
    startClientY: 0,
    selectedIds: [],
    subtreeIds: new Set(),
    pivot: { x: 0, y: 0 },
    prevPointerAngleDeg: 0,
    accumulatedRawDeg: 0,
    lastValidAngleDeg: 0,
    appliedAngleDeg: 0,
    collisionContext: null,
    pendingMove: null,
    moved: false,
  });
  const suppressContextMenuRef = useRef(false);
  const marqueeRef = useRef({
    active: false,
    startWorld: { x: 0, y: 0 },
    currentWorld: { x: 0, y: 0 },
    additive: false,
    moved: false,
  });
  const spacePanRef = useRef(false);

  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hoveredPartId, setHoveredPartId] = useState(null);
  const [hoveredEdge, setHoveredEdge] = useState(null);
  const [activeDragEdge, setActiveDragEdge] = useState(null);
  const [quickEditPartInfo, setQuickEditPartInfo] = useState(null);
  const [contextMenu, setContextMenu] = useState(null);
  const [showRemnantView, setShowRemnantView] = useState(false);
  const [zoomPercent, setZoomPercent] = useState(100);

  // Trạng thái Chỉnh sửa 2D (chỉ giữ trạng thái ít thay đổi trong React; dữ liệu khung hình 60 FPS nằm hoàn toàn ở ref)
  const [selectedIds, setSelectedIds] = useState([]);
  const [freeAngleInput, setFreeAngleInput] = useState('45');
  const [dragBlockedBanner, setDragBlockedBanner] = useState(null);
  const [isSpacePanning, setIsSpacePanning] = useState(false);

  // Trạng thái trình mô phỏng đường cắt 2D
  const [isPlaying, setIsPlaying] = useState(false);
  const [simSpeed, setSimSpeed] = useState(10);
  const [simDistance, setSimDistance] = useState(0);
  const [showRapidArrows, setShowRapidArrows] = useState(true);

  const isRebuiltSheet = Boolean(sheet?.isRebuiltFile);
  const edit2DActive = Boolean(isEdit2DMode && sheet && !isRebuiltSheet);

  const timeline = useMemo(
    () => (activeProgram ? getCachedSimulationTimeline(activeProgram) : null),
    [activeProgram],
  );

  const syncDragBlockedBanner = useCallback((isBlocked, violation) => {
    if (!isBlocked || !violation?.hasViolation) {
      if (dragBlockedKeyRef.current !== '') {
        dragBlockedKeyRef.current = '';
        setDragBlockedBanner(null);
      }
      return;
    }
    const key = `${violation.issues.length}|${violation.issues[0]?.message || ''}`;
    if (dragBlockedKeyRef.current !== key) {
      dragBlockedKeyRef.current = key;
      setDragBlockedBanner({ isBlocked: true, violation });
    }
  }, []);

  const setCanvasTransformCursor = useCallback((active) => {
    const el = canvasRef.current;
    if (el) el.classList.toggle('cad-canvas-move', Boolean(active));
  }, []);

  const clearTransientEditRefs = useCallback(() => {
    editDragRef.current.active = false;
    editDragRef.current.pendingWorld = null;
    rightRotateRef.current.active = false;
    rightRotateRef.current.pendingMove = null;
    marqueeRef.current.active = false;
    liveDragPreviewRef.current = null;
    liveRotatePreviewRef.current = null;
    marqueeBoxRef.current = null;
    staticBgRef.current.key = null;
    setCanvasTransformCursor(false);
    syncDragBlockedBanner(false, null);
  }, [setCanvasTransformCursor, syncDragBlockedBanner]);

  // Hủy rAF khi unmount
  useEffect(
    () => () => {
      if (drawRafRef.current) {
        window.cancelAnimationFrame(drawRafRef.current);
        drawRafRef.current = 0;
      }
    },
    [],
  );

  // Khi đổi tấm hoặc đổi chế độ cắt, mặc định hiển thị 100% đường cắt và đóng menu
  useEffect(() => {
    setIsPlaying(false);
    setSimDistance(timeline ? timeline.totalLength : 0);
    setContextMenu(null);
  }, [sheet?.id, timeline]);

  // Đóng hộp thoại đúp chuột và xóa sạch danh sách chọn khi đổi tấm
  useEffect(() => {
    setQuickEditPartInfo(null);
    setSelectedIds([]);
    rectDragRef.current.active = false;
    rectDragRef.current.pendingCoord = null;
    clearTransientEditRefs();
  }, [sheet?.id, clearTransientEditRefs]);

  // Khi bật Chỉnh sửa 2D: tắt mô phỏng, tắt chế độ Tôn thừa sau lấy phôi và đóng menu nổi
  useEffect(() => {
    if (edit2DActive) {
      setIsPlaying(false);
      setShowRemnantView(false);
      setContextMenu(null);
      setQuickEditPartInfo(null);
      hoveredEdgeRef.current = null;
      setHoveredEdge(null);
      setActiveDragEdge(null);
      rectDragRef.current.active = false;
      rectDragRef.current.pendingCoord = null;
      staticBgRef.current.key = null;
    } else {
      setSelectedIds([]);
      clearTransientEditRefs();
    }
  }, [edit2DActive, clearTransientEditRefs]);

  // Tự loại bỏ ID đã bị xóa khỏi danh sách chọn sau mỗi lần validation cập nhật
  useEffect(() => {
    if (!validation?.classifiedContours?.length) {
      setSelectedIds((prev) => (prev.length ? [] : prev));
      return;
    }
    const validIdSet = new Set(
      validation.classifiedContours.filter((c) => c.role !== 'rip_cut').map((c) => c.id),
    );
    setSelectedIds((prev) => {
      if (prev.length === 0) return prev;
      const filtered = prev.filter((id) => validIdSet.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [validation]);

  // Báo số lượng đối tượng đang chọn lên App.jsx để phối hợp phím mũi tên
  useEffect(() => {
    onSelectionCountChange?.(edit2DActive ? selectedIds.length : 0);
  }, [edit2DActive, selectedIds.length, onSelectionCountChange]);

  const selectedSubtreeIds = useMemo(
    () => (edit2DActive && validation ? collectSubtreeContourIds(validation, selectedIds) : new Set()),
    [edit2DActive, validation, selectedIds],
  );

  const selectedPartIds = useMemo(() => {
    if (!edit2DActive || !validation || selectedIds.length === 0) return [];
    const partSet = new Set((validation.parts || []).map((p) => p.id));
    return selectedIds.filter((id) => partSet.has(id));
  }, [edit2DActive, validation, selectedIds]);

  const selectionPivot = useMemo(() => {
    if (!edit2DActive || !sheet?.parsed || selectedSubtreeIds.size === 0) return null;
    return computeSelectionPivot(sheet.parsed, selectedSubtreeIds);
  }, [edit2DActive, sheet?.parsed, selectedSubtreeIds]);

  const strayCutIds = useMemo(
    () => (validation && !isRebuiltSheet ? getDeletableCamductStrayIds(validation) : []),
    [validation, isRebuiltSheet],
  );

  const edit2DMaxY = useMemo(
    () => resolveEdit2DMaxY(params.maxY, sheet?.yAutoFix),
    [params.maxY, sheet?.yAutoFix],
  );

  const edit2DNudgeStepMm = useMemo(() => {
    const raw = Number(params?.edit2DNudgeStepMm);
    if (!Number.isFinite(raw) || raw <= 0) {
      return CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MM;
    }
    return round1(
      Math.max(
        CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MIN_MM,
        Math.min(CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MAX_MM, raw),
      ),
    );
  }, [params?.edit2DNudgeStepMm]);

  const edit2DNudgeStepLabel = Number.isInteger(edit2DNudgeStepMm)
    ? `${edit2DNudgeStepMm} mm`
    : `${edit2DNudgeStepMm.toFixed(1)} mm`;

  const staticEditCollision = useMemo(() => {
    if (!edit2DActive || !sheet?.parsed || !validation) return null;
    return checkEditCollisions(sheet.parsed, {
      validation,
      maxY: edit2DMaxY,
      maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
      minGapMm: DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut,
    });
  }, [edit2DActive, sheet?.parsed, validation, edit2DMaxY, autoShiftRipCut]);

  const activeEditCollision = dragBlockedBanner?.violation ?? staticEditCollision;

  const recommendedRipCutX = useMemo(
    () => (validation && !isRebuiltSheet ? computeRecommendedRipCutX(validation) : null),
    [validation, isRebuiltSheet],
  );

  const currentRipCutX = validation?.ripCut?.contour?.startPoint?.x ?? null;
  const showUpdateRipCutBtn =
    edit2DActive &&
    currentRipCutX !== null &&
    recommendedRipCutX !== null &&
    Math.abs(recommendedRipCutX - currentRipCutX) >= 1.0;

  // Đóng menu chuột phải / hộp thoại đúp chuột khi bấm phím Esc
  useEffect(() => {
    if (!contextMenu && !quickEditPartInfo) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
        setQuickEditPartInfo(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [contextMenu, quickEditPartInfo]);

  // Phím tắt chế độ Chỉnh sửa 2D: đẩy tinh đồng bộ theo Bước đẩy tinh chỉnh 2D
  // (ArrowUp=+Y, ArrowDown=-Y, ArrowRight=+X, ArrowLeft=-X),
  // Delete xóa đối tượng chọn, Esc hủy/bỏ chọn, Space giữ để kéo bản vẽ (chặn hoàn toàn trong INPUT/TEXTAREA)
  useEffect(() => {
    if (!edit2DActive) return undefined;

    const isEditableTarget = (target) => {
      const tag = target?.tagName;
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable)
      );
    };

    const onKeyDown = (e) => {
      if (isEditableTarget(e.target)) return;

      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (!spacePanRef.current) {
          spacePanRef.current = true;
          setIsSpacePanning(true);
        }
        return;
      }

      if (e.key === 'Escape') {
        if (editDragRef.current.active || rightRotateRef.current.active || marqueeRef.current.active) {
          clearTransientEditRefs();
          drawCanvasNowRef.current?.();
        } else {
          setSelectedIds([]);
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIds.length > 0) {
        e.preventDefault();
        const toRemove = [...selectedIds];
        setSelectedIds([]);
        onDeleteSelection?.(toRemove);
        return;
      }

      if (selectedIds.length > 0) {
        const step = e.shiftKey ? round1(edit2DNudgeStepMm * 10) : edit2DNudgeStepMm;
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          onTranslateSelection?.(selectedIds, 0, step, { fromKeyboard: true });
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          onTranslateSelection?.(selectedIds, 0, -step, { fromKeyboard: true });
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          onTranslateSelection?.(selectedIds, step, 0, { fromKeyboard: true });
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          onTranslateSelection?.(selectedIds, -step, 0, { fromKeyboard: true });
        }
      }
    };

    const onKeyUp = (e) => {
      if (e.code === 'Space') {
        spacePanRef.current = false;
        setIsSpacePanning(false);
      }
    };

    const onBlur = () => {
      spacePanRef.current = false;
      setIsSpacePanning(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [edit2DActive, selectedIds, edit2DNudgeStepMm, onDeleteSelection, onTranslateSelection]);

  // Vòng lặp animation mô phỏng ở tốc độ 1x–50x (dừng tại cuối tấm, không quay về gốc)
  useEffect(() => {
    if (!isPlaying || !timeline || timeline.totalLength <= 0) return undefined;

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now) => {
      const dtSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;

      setSimDistance((prev) => {
        const next = prev + dtSec * BASE_SIM_SPEED_MM_PER_SEC * simSpeed;
        if (next >= timeline.totalLength) {
          setIsPlaying(false);
          return timeline.totalLength;
        }
        return next;
      });

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, simSpeed, timeline]);

  const simState = useMemo(
    () => (timeline ? sampleTimelineAtDistance(timeline, simDistance) : null),
    [timeline, simDistance],
  );

  const handleTogglePlay = () => {
    if (!timeline || timeline.totalLength <= 0) return;
    if (showRemnantView) setShowRemnantView(false);
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (simDistance >= timeline.totalLength - 1e-3) {
      setSimDistance(0);
    }
    setIsPlaying(true);
  };

  const handleRestart = () => {
    if (!timeline || timeline.totalLength <= 0) return;
    if (showRemnantView) setShowRemnantView(false);
    setSimDistance(0);
    setIsPlaying(true);
  };

  const handleScrub = (e) => {
    const val = Number.parseFloat(e.target.value);
    if (Number.isFinite(val)) {
      if (showRemnantView) setShowRemnantView(false);
      setIsPlaying(false);
      setSimDistance(val);
    }
  };

  const fitView = useCallback(() => {
    const { width, height } = size;
    if (!width || !height || !validation) return;

    const plotW = Math.max(100, width - RULER_LEFT - 28);
    const plotH = Math.max(100, height - RULER_TOP - 44);

    const maxX = Math.max(validation.bounds.maxX, 1000);
    const maxY = Math.max(
      validation.bounds.maxY,
      params.maxY,
      ripCutInfo ? ripCutInfo.yHigh : 0,
      1200,
    );
    const minY = Math.min(validation.bounds.minY, ripCutInfo ? ripCutInfo.yLow : 0, 0);

    const worldW = maxX + 180;
    const worldH = maxY - minY + 180;
    const scale = Math.max(MIN_SCALE, Math.min(plotW / worldW, plotH / worldH));

    const offsetX = RULER_LEFT + (plotW - maxX * scale) / 2 + 14;
    const midY = (minY + maxY) / 2;
    const offsetY = RULER_TOP + plotH / 2 + midY * scale + 6;

    viewRef.current = { scale, offsetX, offsetY };
    staticBgRef.current.key = null;
    setZoomPercent(Math.round(scale * 100));
    drawCanvasNowRef.current?.();
  }, [size, validation, params.maxY, ripCutInfo]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) {
        setSize({
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (sheet && size.width > 0 && size.height > 0) {
      fitView();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet?.id, size.width > 0 && size.height > 0]);

  /**
   * Kiểm tra chuột có đang trỏ vào 1 trong 4 cạnh của khung chữ nhật tôn thừa không.
   * Khi đang bật Chỉnh sửa 2D, luôn trả null để không xung đột chuột kéo phôi.
   */
  const hitTestRemnantRectEdge = useCallback(
    (sx, sy) => {
      if (
        edit2DActive ||
        !remnantPlan ||
        remnantPlan.effectiveMode === REMNANT_MODES.OFF ||
        !remnantPlan.rects?.length ||
        sx <= RULER_LEFT ||
        sy <= RULER_TOP
      ) {
        return null;
      }

      const { scale, offsetX, offsetY } = viewRef.current;
      let best = null;

      for (const rect of remnantPlan.rects) {
        const sx1 = offsetX + rect.x1 * scale;
        const sx2 = offsetX + rect.x2 * scale;
        const sy1 = offsetY - rect.y1 * scale; // đáy (sy lớn hơn)
        const sy2 = offsetY - rect.y2 * scale; // đỉnh (sy nhỏ hơn)

        const top = Math.min(sy1, sy2);
        const bottom = Math.max(sy1, sy2);
        const left = Math.min(sx1, sx2);
        const right = Math.max(sx1, sx2);

        const checks = [
          {
            edgeKey: 'x1',
            dist: sy >= top - EDGE_HIT_PX && sy <= bottom + EDGE_HIT_PX ? Math.abs(sx - left) : Infinity,
          },
          {
            edgeKey: 'x2',
            dist: sy >= top - EDGE_HIT_PX && sy <= bottom + EDGE_HIT_PX ? Math.abs(sx - right) : Infinity,
          },
          {
            edgeKey: 'y2',
            dist: sx >= left - EDGE_HIT_PX && sx <= right + EDGE_HIT_PX ? Math.abs(sy - top) : Infinity,
          },
          {
            edgeKey: 'y1',
            dist: sx >= left - EDGE_HIT_PX && sx <= right + EDGE_HIT_PX ? Math.abs(sy - bottom) : Infinity,
          },
        ];

        for (const c of checks) {
          if (c.dist <= EDGE_HIT_PX && (!best || c.dist < best.dist)) {
            best = {
              rectId: rect.id,
              edgeKey: c.edgeKey,
              dist: c.dist,
            };
          }
        }
      }

      return best;
    },
    [edit2DActive, remnantPlan],
  );

  /**
   * Kiến trúc bắt trúng chi tiết & đỉnh bắt đầu dùng chung cho Chuột phải và Đúp chuột.
   */
  const hitTestAtScreen = useCallback(
    (sx, sy) => {
      if (!validation || sx <= RULER_LEFT || sy <= RULER_TOP) return null;
      const { scale, offsetX, offsetY } = viewRef.current;
      const wx = (sx - offsetX) / scale;
      const wy = (offsetY - sy) / scale;
      const part = findPartAtPoint(validation, wx, wy);
      if (!part) return null;
      const snappedStartPoint = findNearestStartPointOnPart(part, { x: wx, y: wy });
      return {
        part,
        worldPoint: { x: wx, y: wy },
        snappedStartPoint,
      };
    },
    [validation],
  );

  // Lưu ảnh chụp mới nhất của props/state vẽ để hàm rAF vẽ trực tiếp mà không qua React re-render
  renderStateRef.current = {
    sheet,
    validation,
    ripCutInfo,
    timeline,
    simDistance,
    simState,
    isPlaying,
    showRapidArrows,
    showRemnantView,
    showDraftRemnantRef,
    edit2DActive,
    selectedSubtreeIds,
    selectionPivot,
    activeEditCollision,
    microJoints,
    bridges,
    remnantPlan,
    activeMicroJointIds,
    customStartPoints,
    hoveredPartId,
    hoveredEdge,
    activeDragEdge,
    quickEditPartInfo,
    params,
    size,
  };

  const renderBaseScene = useCallback((ctx, st, view, opts = {}) => {
    const {
      sheet: sh,
      validation: val,
      ripCutInfo: ripInfo,
      timeline: tl,
      simDistance: simDist,
      simState: simSt,
      isPlaying: playing,
      showRapidArrows: rapidArrows,
      showRemnantView: remView,
      showDraftRemnantRef: draftRemRef,
      edit2DActive: edit2D,
      selectedSubtreeIds: selSubIds,
      activeEditCollision: editCol,
      microJoints: mjs,
      bridges: brs,
      remnantPlan: remPlan,
      activeMicroJointIds: activeMjIds,
      customStartPoints: customStarts,
      hoveredPartId: hovPartId,
      hoveredEdge: hovEdge,
      activeDragEdge: actDragEdge,
      quickEditPartInfo: quickInfo,
      params: p,
      size: sz,
    } = st;

    const W = sz.width;
    const H = sz.height;
    const dpr = window.devicePixelRatio || 1;
    const { scale, offsetX, offsetY } = view;
    const {
      dimSubtreeIds = null,
      forceDimRemnant = false,
      excludeRectId = null,
    } = opts;

    const worldToScreen = (wx, wy) => ({
      sx: offsetX + wx * scale,
      sy: offsetY - wy * scale,
    });
    const screenToWorld = (sx, sy) => ({
      wx: (sx - offsetX) / scale,
      wy: (offsetY - sy) / scale,
    });

    // 1. Nền vùng bản vẽ (phân biệt rõ nền xanh kỹ thuật CAD khi Chỉnh sửa 2D)
    ctx.fillStyle = edit2D ? '#071425' : '#0a0f16';
    ctx.fillRect(0, 0, W, H);

    if (!sh || !val) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(RULER_LEFT, RULER_TOP, W - RULER_LEFT, H - RULER_TOP);
    ctx.clip();

    // 2. Lưới tọa độ ngang (X: Trái->Phải, Y: Dưới->Trên)
    const stepMm = chooseGridStep(scale);
    const c1 = screenToWorld(RULER_LEFT, RULER_TOP);
    const c2 = screenToWorld(W, H);

    const startX = Math.floor(Math.min(c1.wx, c2.wx) / stepMm) * stepMm;
    const endX = Math.ceil(Math.max(c1.wx, c2.wx) / stepMm) * stepMm;
    const startY = Math.floor(Math.min(c1.wy, c2.wy) / stepMm) * stepMm;
    const endY = Math.ceil(Math.max(c1.wy, c2.wy) / stepMm) * stepMm;

    if (edit2D) {
      const cadMinX = Math.floor(Math.min(c1.wx, c2.wx) / 100) * 100;
      const cadMaxX = Math.ceil(Math.max(c1.wx, c2.wx) / 100) * 100;
      const cadMinY = Math.floor(Math.min(c1.wy, c2.wy) / 100) * 100;
      const cadMaxY = Math.ceil(Math.max(c1.wy, c2.wy) / 100) * 100;

      if (scale >= 0.45) {
        const subMinX = Math.floor(Math.min(c1.wx, c2.wx) / 50) * 50;
        const subMaxX = Math.ceil(Math.max(c1.wx, c2.wx) / 50) * 50;
        const subMinY = Math.floor(Math.min(c1.wy, c2.wy) / 50) * 50;
        const subMaxY = Math.ceil(Math.max(c1.wy, c2.wy) / 50) * 50;
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.06)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = subMinX; x <= subMaxX; x += 50) {
          if (x % 100 === 0) continue;
          const sx = Math.round(worldToScreen(x, 0).sx) + 0.5;
          ctx.moveTo(sx, RULER_TOP);
          ctx.lineTo(sx, H);
        }
        for (let y = subMinY; y <= subMaxY; y += 50) {
          if (y % 100 === 0) continue;
          const sy = Math.round(worldToScreen(0, y).sy) + 0.5;
          ctx.moveTo(RULER_LEFT, sy);
          ctx.lineTo(W, sy);
        }
        ctx.stroke();
      }

      const pxPer100 = 100 * scale;
      ctx.strokeStyle = pxPer100 >= 10 ? 'rgba(56, 189, 248, 0.16)' : 'rgba(56, 189, 248, 0.09)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = cadMinX; x <= cadMaxX; x += 100) {
        if (x % 500 === 0) continue;
        const sx = Math.round(worldToScreen(x, 0).sx) + 0.5;
        ctx.moveTo(sx, RULER_TOP);
        ctx.lineTo(sx, H);
      }
      for (let y = cadMinY; y <= cadMaxY; y += 100) {
        if (y % 500 === 0) continue;
        const sy = Math.round(worldToScreen(0, y).sy) + 0.5;
        ctx.moveTo(RULER_LEFT, sy);
        ctx.lineTo(W, sy);
      }
      ctx.stroke();

      const majMinX = Math.floor(Math.min(c1.wx, c2.wx) / 500) * 500;
      const majMaxX = Math.ceil(Math.max(c1.wx, c2.wx) / 500) * 500;
      const majMinY = Math.floor(Math.min(c1.wy, c2.wy) / 500) * 500;
      const majMaxY = Math.ceil(Math.max(c1.wy, c2.wy) / 500) * 500;
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = majMinX; x <= majMaxX; x += 500) {
        const sx = Math.round(worldToScreen(x, 0).sx) + 0.5;
        ctx.moveTo(sx, RULER_TOP);
        ctx.lineTo(sx, H);
      }
      for (let y = majMinY; y <= majMaxY; y += 500) {
        const sy = Math.round(worldToScreen(0, y).sy) + 0.5;
        ctx.moveTo(RULER_LEFT, sy);
        ctx.lineTo(W, sy);
      }
      ctx.stroke();
    } else {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = startX; x <= endX; x += stepMm) {
        const sx = Math.round(worldToScreen(x, 0).sx) + 0.5;
        ctx.moveTo(sx, RULER_TOP);
        ctx.lineTo(sx, H);
      }
      for (let y = startY; y <= endY; y += stepMm) {
        const sy = Math.round(worldToScreen(0, y).sy) + 0.5;
        ctx.moveTo(RULER_LEFT, sy);
        ctx.lineTo(W, sy);
      }
      ctx.stroke();
    }

    const p00 = worldToScreen(0, 0);

    // Đường trục gốc X=0, Y=0
    ctx.strokeStyle = edit2D ? 'rgba(96, 165, 250, 0.55)' : 'rgba(148, 163, 184, 0.32)';
    ctx.lineWidth = edit2D ? 1.2 : 1;
    ctx.beginPath();
    ctx.moveTo(RULER_LEFT, p00.sy);
    ctx.lineTo(W, p00.sy);
    ctx.moveTo(p00.sx, RULER_TOP);
    ctx.lineTo(p00.sx, H);
    ctx.stroke();

    if (remView) {
      drawRemnantSkeletonLayer(
        ctx,
        W,
        H,
        dpr,
        val,
        ripInfo,
        brs,
        mjs,
        remPlan,
        p,
        worldToScreen,
        hovEdge,
        actDragEdge,
        excludeRectId,
      );
      drawOriginMarker(ctx, p00);
    } else {
      const sheetLengthX = Math.max(val.bounds.maxX, 100);
      const pMax = worldToScreen(sheetLengthX, p.maxY);

      ctx.fillStyle = edit2D ? 'rgba(14, 116, 144, 0.13)' : 'rgba(30, 41, 59, 0.35)';
      ctx.fillRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);

      const overYHeight = val.maxViolatingY ?? val.partsBounds.maxY;
      if (val.exceedsMaxY && overYHeight > p.maxY + 1e-4) {
        const overTop = worldToScreen(sheetLengthX, overYHeight);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
        ctx.fillRect(p00.sx, overTop.sy, pMax.sx - p00.sx, pMax.sy - overTop.sy);
      }

      ctx.save();
      ctx.strokeStyle = val.exceedsMaxY ? '#ef4444' : '#38bdf8';
      ctx.lineWidth = edit2D ? 1.6 : 1.3;
      if (!edit2D) ctx.setLineDash([7, 5]);
      ctx.strokeRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);
      ctx.restore();

      ctx.fillStyle = val.exceedsMaxY ? '#fca5a5' : '#93c5fd';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText(
        `Khổ chuẩn Y = ${p.maxY} mm`,
        Math.max(RULER_LEFT + 8, p00.sx + 6),
        Math.max(RULER_TOP + 14, pMax.sy - 6),
      );

      if (!edit2D || draftRemRef) {
        ctx.save();
        if (edit2D && forceDimRemnant) {
          ctx.globalAlpha = 0.22;
        }
        drawRemnantOverlayLayer(
          ctx,
          remPlan,
          worldToScreen,
          false,
          edit2D ? null : hovEdge,
          edit2D ? null : actDragEdge,
          edit2D,
          excludeRectId,
        );
        ctx.restore();
      }

      const isMidSim = !edit2D && tl && simDist < tl.totalLength - 1e-3;
      const errorIdSet = new Set(val.errorContourIds || []);
      const overYIdSet = new Set(val.overYContourIds || []);
      const editViolationIds = new Set(
        edit2D && editCol
          ? [
              ...(editCol.collidingPartIds || []),
              ...(editCol.outOfBoundsPartIds || []),
              ...(editCol.ripCutConflictPartIds || []),
            ]
          : [],
      );

      for (const item of val.classifiedContours) {
        if (item.role === 'rip_cut') continue;

        const isCamductErr = errorIdSet.has(item.id);
        const isOverY = overYIdSet.has(item.id);
        const isEditViolation = editViolationIds.has(item.id);
        const isSelected = edit2D && selSubIds.has(item.id);
        const isBeingTransformed = Boolean(dimSubtreeIds?.has(item.id));
        const hasGap = activeMjIds?.has(item.id);
        const isHovered = hovPartId === item.id;
        const isFocused = quickInfo?.part?.id === item.id;
        const isOpenRebuiltCut = Boolean(val.isRebuiltFile && item.isClosedStrict === false);

        ctx.save();
        if (isBeingTransformed) {
          ctx.globalAlpha = 0.22;
        }

        ctx.beginPath();
        traceContourPath(ctx, item.contour, worldToScreen);

        if ((isEditViolation && !isBeingTransformed) || isCamductErr || isOverY) {
          if (item.role !== 'internal_divider' && !isOpenRebuiltCut) {
            ctx.fillStyle =
              isCamductErr || isEditViolation
                ? 'rgba(239, 68, 68, 0.26)'
                : 'rgba(239, 68, 68, 0.16)';
            ctx.fill();
          }
          ctx.strokeStyle = '#ef4444';
          ctx.lineWidth = isCamductErr || isEditViolation ? 2.6 : 2;
        } else if (isSelected) {
          if (item.role === 'hole') {
            ctx.fillStyle = 'rgba(7, 20, 37, 0.72)';
            ctx.fill();
          } else if (item.role !== 'internal_divider') {
            ctx.fillStyle = 'rgba(250, 204, 21, 0.24)';
            ctx.fill();
          }
          ctx.strokeStyle =
            item.role === 'internal_divider'
              ? '#fde68a'
              : item.role === 'hole'
                ? '#fde047'
                : '#facc15';
          ctx.lineWidth = item.role === 'part' ? 2.6 : 1.8;
        } else if (item.role === 'internal_divider') {
          ctx.strokeStyle = isMidSim
            ? 'rgba(129, 140, 248, 0.35)'
            : edit2D
              ? '#a5b4fc'
              : '#818cf8';
          ctx.lineWidth = edit2D ? 1.6 : 1.5;
        } else if (item.role === 'hole') {
          ctx.fillStyle = edit2D ? 'rgba(7, 20, 37, 0.76)' : 'rgba(251, 191, 36, 0.12)';
          ctx.fill();
          ctx.strokeStyle = isMidSim
            ? 'rgba(251, 191, 36, 0.35)'
            : edit2D
              ? '#f59e0b'
              : '#fbbf24';
          ctx.lineWidth = edit2D ? 1.5 : 1.4;
        } else {
          if (!isOpenRebuiltCut) {
            if (isFocused) {
              ctx.fillStyle = 'rgba(59, 130, 246, 0.24)';
            } else if (isHovered) {
              ctx.fillStyle = edit2D ? 'rgba(56, 189, 248, 0.28)' : 'rgba(56, 189, 248, 0.16)';
            } else if (hasGap) {
              ctx.fillStyle = edit2D ? 'rgba(248, 113, 113, 0.18)' : 'rgba(239, 68, 68, 0.10)';
            } else {
              ctx.fillStyle = edit2D ? 'rgba(14, 165, 233, 0.18)' : 'rgba(56, 189, 248, 0.08)';
            }
            ctx.fill();
          }
          ctx.strokeStyle = isFocused
            ? '#60a5fa'
            : isHovered
              ? '#bae6fd'
              : hasGap
                ? edit2D
                  ? '#f87171'
                  : 'rgba(248, 113, 113, 0.55)'
                : isMidSim
                  ? 'rgba(148, 163, 184, 0.35)'
                  : edit2D
                    ? '#38bdf8'
                    : 'rgba(56, 189, 248, 0.45)';
          ctx.lineWidth = isFocused || isHovered ? 2.0 : edit2D ? 1.7 : 1.1;
        }
        ctx.stroke();
        ctx.restore();
      }

      if (val.camductErrors?.length > 0) {
        ctx.save();
        for (const err of val.camductErrors) {
          for (const ptW of err.points || []) {
            const ptS = worldToScreen(ptW.x, ptW.y);
            ctx.fillStyle = 'rgba(239, 68, 68, 0.28)';
            ctx.beginPath();
            ctx.arc(ptS.sx, ptS.sy, 12, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = '#ef4444';
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(ptS.sx, ptS.sy, 7, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 10px system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('!', ptS.sx, ptS.sy + 0.5);
          }
        }
        ctx.restore();
      }

      if (val.ripCut) {
        const orig = val.ripCut.contour;
        const origA = worldToScreen(orig.startPoint.x, orig.startPoint.y);
        const origB = worldToScreen(orig.endPoint.x, orig.endPoint.y);
        ctx.save();
        ctx.strokeStyle = edit2D ? '#f97316' : 'rgba(167, 139, 250, 0.55)';
        ctx.lineWidth = edit2D ? 2.2 : 1.5;
        if (!edit2D) ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(origA.sx, origA.sy);
        ctx.lineTo(origB.sx, origB.sy);
        ctx.stroke();
        ctx.restore();

        if (ripInfo) {
          const labelPt = worldToScreen(ripInfo.x, ripInfo.yHigh);
          ctx.fillStyle = '#fdba74';
          ctx.font = '11px system-ui, sans-serif';
          ctx.fillText(
            `Cắt đứt trọn vẹn X${ripInfo.x.toFixed(1)} (${ripInfo.yLow.toFixed(1)} → ${ripInfo.yHigh.toFixed(1)})`,
            labelPt.sx - 235,
            Math.max(RULER_TOP + 16, labelPt.sy - 8),
          );
        }
      }

      if (!edit2D && tl && tl.steps.length > 0) {
        if (rapidArrows && isMidSim) {
          ctx.save();
          ctx.strokeStyle = 'rgba(250, 204, 21, 0.22)';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          for (const step of tl.steps) {
            if (step.kind !== 'rapid' || step.endDist <= simDist) continue;
            const a = worldToScreen(step.from.x, step.from.y);
            const b = worldToScreen(step.to.x, step.to.y);
            ctx.moveTo(a.sx, a.sy);
            ctx.lineTo(b.sx, b.sy);
          }
          ctx.stroke();
          ctx.restore();
        }

        for (const step of tl.steps) {
          if (step.startDist > simDist) break;
          const isPartial = step.endDist > simDist;
          const localMax = isPartial ? Math.max(0, simDist - step.startDist) : null;

          if (step.kind === 'rapid') {
            if (!rapidArrows) continue;
            const fromS = worldToScreen(step.from.x, step.from.y);
            const endW = isPartial ? sampleStepPoint(step, localMax) : step.to;
            const toS = worldToScreen(endW.x, endW.y);

            ctx.save();
            ctx.strokeStyle = '#facc15';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(fromS.sx, fromS.sy);
            ctx.lineTo(toS.sx, toS.sy);
            ctx.stroke();
            ctx.restore();

            drawArrowHead(ctx, fromS, toS, '#facc15', 7);
          } else if (step.kind === 'bridge') {
            ctx.save();
            ctx.strokeStyle = '#f43f5e';
            ctx.lineWidth = 2.6;
            ctx.beginPath();
            traceStepSegment(ctx, step, worldToScreen, localMax);
            ctx.stroke();
            ctx.restore();
          } else {
            ctx.save();
            if (step.role === 'rip_cut') {
              ctx.strokeStyle = '#f97316';
              ctx.lineWidth = 2.6;
            } else if (
              step.role === 'remnant_cut' ||
              step.role === 'remnant_split' ||
              step.role === 'remnant'
            ) {
              ctx.strokeStyle = '#10b981';
              ctx.lineWidth = 2.5;
            } else if (step.role === 'frame_relief' || step.role === 'skeleton_chop') {
              ctx.strokeStyle = '#e879f9';
              ctx.lineWidth = 2.3;
            } else if (step.role === 'hole') {
              ctx.strokeStyle = '#fbbf24';
              ctx.lineWidth = 2.2;
            } else if (step.role === 'internal_divider') {
              ctx.strokeStyle = '#818cf8';
              ctx.lineWidth = 2.1;
            } else {
              ctx.strokeStyle = '#22d3ee';
              ctx.lineWidth = 2.1;
            }
            ctx.beginPath();
            traceStepSegment(ctx, step, worldToScreen, localMax);
            ctx.stroke();
            ctx.restore();
          }
        }

        if (Array.isArray(mjs) && mjs.length > 0) {
          for (const mj of mjs) {
            const pt = worldToScreen(mj.x, mj.y);
            ctx.save();
            ctx.fillStyle = '#ef4444';
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(pt.sx, pt.sy, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }

        if (customStarts) {
          for (const ptW of Object.values(customStarts)) {
            if (!ptW) continue;
            const pt = worldToScreen(ptW.x, ptW.y);
            ctx.save();
            ctx.fillStyle = '#3b82f6';
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(pt.sx, pt.sy, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }

        if (simSt && (isMidSim || playing)) {
          const headS = worldToScreen(simSt.point.x, simSt.point.y);
          const isCutting = simSt.currentKind === 'cut' || simSt.currentKind === 'bridge';

          ctx.save();
          ctx.fillStyle = isCutting
            ? 'rgba(249, 115, 22, 0.28)'
            : 'rgba(250, 204, 21, 0.28)';
          ctx.beginPath();
          ctx.arc(headS.sx, headS.sy, 11, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = isCutting ? '#fb923c' : '#fde047';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(headS.sx, headS.sy, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
      }

      drawOriginMarker(ctx, p00);
    }

    ctx.restore(); // kết thúc clip vùng bản vẽ

    // Thanh thước tọa độ X (trên) và Y (trái)
    ctx.fillStyle = edit2D ? '#0d1f38' : '#121923';
    ctx.fillRect(0, 0, W, RULER_TOP);
    ctx.fillRect(0, 0, RULER_LEFT, H);

    ctx.strokeStyle = edit2D ? '#1e3a5f' : '#2a3647';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_TOP + 0.5);
    ctx.lineTo(W, RULER_TOP + 0.5);
    ctx.moveTo(RULER_LEFT + 0.5, 0);
    ctx.lineTo(RULER_LEFT + 0.5, H);
    ctx.stroke();

    ctx.fillStyle = edit2D ? '#93c5fd' : '#93a4b8';
    ctx.font = '10px monospace';

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let x = startX; x <= endX; x += stepMm) {
      const sx = worldToScreen(x, 0).sx;
      if (sx < RULER_LEFT || sx > W) continue;
      ctx.strokeStyle = edit2D ? '#3b82f6' : '#475569';
      ctx.beginPath();
      ctx.moveTo(sx, RULER_TOP - 5);
      ctx.lineTo(sx, RULER_TOP);
      ctx.stroke();
      ctx.fillText(String(x), sx, 4);
    }

    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let y = startY; y <= endY; y += stepMm) {
      const sy = worldToScreen(0, y).sy;
      if (sy < RULER_TOP || sy > H) continue;
      ctx.strokeStyle = edit2D ? '#3b82f6' : '#475569';
      ctx.beginPath();
      ctx.moveTo(RULER_LEFT - 5, sy);
      ctx.lineTo(RULER_LEFT, sy);
      ctx.stroke();
      ctx.fillText(String(y), RULER_LEFT - 7, sy);
    }

    ctx.fillStyle = edit2D ? '#0a192e' : '#161d27';
    ctx.fillRect(0, 0, RULER_LEFT, RULER_TOP);
    ctx.fillStyle = edit2D ? '#fde047' : '#93a4b8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('mm', RULER_LEFT / 2, RULER_TOP / 2);
  }, []);

  const renderDynamicOverlays = useCallback((ctx, st, view) => {
    const {
      sheet: sh,
      validation: val,
      showRemnantView: remView,
      edit2DActive: edit2D,
      selectedSubtreeIds: selSubIds,
      selectionPivot: selPivot,
      size: sz,
    } = st;

    if (!sh || !val) return;
    const W = sz.width;
    const H = sz.height;
    const { scale, offsetX, offsetY } = view;
    const worldToScreen = (wx, wy) => ({
      sx: offsetX + wx * scale,
      sy: offsetY - wy * scale,
    });

    const liveDrag = liveDragPreviewRef.current;
    const liveRotate = liveRotatePreviewRef.current;
    const mBox = marqueeBoxRef.current;
    const rDrag = rectDragRef.current;

    ctx.save();
    ctx.beginPath();
    ctx.rect(RULER_LEFT, RULER_TOP, W - RULER_LEFT, H - RULER_TOP);
    ctx.clip();

    // A. Khung chữ nhật tôn thừa đang kéo trực tiếp 60 FPS (không đụng state React / không chạy lại lõi)
    if (!edit2D && rDrag.active && rDrag.workingRects) {
      const idx = rDrag.workingRects.findIndex((r) => r.id === rDrag.rectId);
      if (idx !== -1) {
        drawSingleRemnantRect(
          ctx,
          rDrag.workingRects[idx],
          idx,
          worldToScreen,
          remView,
          null,
          { rectId: rDrag.rectId, edgeKey: rDrag.edgeKey },
          false,
        );
      }
    }

    // B. Lớp phủ Chỉnh sửa 2D: khung bao chọn, kéo thả cứng 2.0 mm, xoay chuột phải, quét khung
    if (edit2D) {
      if (!liveDrag && !liveRotate && selSubIds.size > 0 && sh?.parsed?.contours) {
        const selContours = sh.parsed.contours.filter((c) => selSubIds.has(c.id));
        if (selContours.length > 0) {
          const sb = computeSheetBounds(selContours);
          const pBL = worldToScreen(sb.minX, sb.minY);
          const pTR = worldToScreen(sb.maxX, sb.maxY);
          const boxLeft = Math.min(pBL.sx, pTR.sx) - 3;
          const boxTop = Math.min(pBL.sy, pTR.sy) - 3;
          const boxW = Math.abs(pTR.sx - pBL.sx) + 6;
          const boxH = Math.abs(pBL.sy - pTR.sy) + 6;

          ctx.save();
          ctx.strokeStyle = '#facc15';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([6, 4]);
          ctx.strokeRect(boxLeft, boxTop, boxW, boxH);
          ctx.restore();

          const dimText = `${sb.width.toFixed(1)} × ${sb.height.toFixed(1)} mm`;
          ctx.save();
          ctx.font = 'bold 11px system-ui, sans-serif';
          const tw = ctx.measureText(dimText).width;
          const cx = boxLeft + boxW / 2;
          const badgeW = tw + 14;
          const badgeH = 20;
          const badgeX = Math.max(RULER_LEFT + 6, Math.min(W - badgeW - 6, cx - badgeW / 2));
          const badgeY = Math.max(RULER_TOP + 6, boxTop - badgeH - 5);
          ctx.fillStyle = 'rgba(28, 25, 23, 0.92)';
          ctx.strokeStyle = '#facc15';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#fef08a';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(dimText, badgeX + badgeW / 2, badgeY + badgeH / 2);
          ctx.restore();

          if (selPivot) {
            const pvS = worldToScreen(selPivot.x, selPivot.y);
            ctx.save();
            ctx.strokeStyle = '#fde047';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(pvS.sx, pvS.sy, 6.5, 0, Math.PI * 2);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(pvS.sx - 10, pvS.sy);
            ctx.lineTo(pvS.sx + 10, pvS.sy);
            ctx.moveTo(pvS.sx, pvS.sy - 10);
            ctx.lineTo(pvS.sx, pvS.sy + 10);
            ctx.stroke();
            ctx.fillStyle = '#facc15';
            ctx.beginPath();
            ctx.arc(pvS.sx, pvS.sy, 2.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      if (liveDrag && sh?.parsed?.contours) {
        const { appliedDelta, isBlocked, ghostDelta, subtreeIds, selBounds } = liveDrag;
        const worldToApplied = (wx, wy) => worldToScreen(wx + appliedDelta.x, wy + appliedDelta.y);

        ctx.save();
        if (isBlocked && ghostDelta) {
          const worldToGhost = (wx, wy) => worldToScreen(wx + ghostDelta.x, wy + ghostDelta.y);
          ctx.save();
          ctx.setLineDash([6, 4]);
          for (const item of val.classifiedContours) {
            if (!subtreeIds.has(item.id)) continue;
            ctx.beginPath();
            traceContourPath(ctx, item.contour, worldToGhost);
            if (item.role !== 'internal_divider') {
              ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
              ctx.fill();
            }
            ctx.strokeStyle = '#f97316';
            ctx.lineWidth = item.role === 'part' ? 1.8 : 1.2;
            ctx.stroke();
          }
          ctx.restore();
        }

        for (const item of val.classifiedContours) {
          if (!subtreeIds.has(item.id)) continue;
          ctx.beginPath();
          traceContourPath(ctx, item.contour, worldToApplied);
          if (item.role === 'hole') {
            ctx.fillStyle = 'rgba(7, 20, 37, 0.72)';
            ctx.fill();
          } else if (item.role !== 'internal_divider') {
            ctx.fillStyle = 'rgba(250, 204, 21, 0.26)';
            ctx.fill();
          }
          ctx.strokeStyle =
            item.role === 'part'
              ? '#facc15'
              : item.role === 'hole'
                ? '#fde047'
                : '#fde68a';
          ctx.lineWidth = item.role === 'part' ? 2.6 : 1.7;
          ctx.stroke();
        }

        if (selPivot) {
          const pvS = worldToApplied(selPivot.x, selPivot.y);
          ctx.strokeStyle = '#fde047';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(pvS.sx, pvS.sy, 5.5, 0, Math.PI * 2);
          ctx.moveTo(pvS.sx - 9, pvS.sy);
          ctx.lineTo(pvS.sx + 9, pvS.sy);
          ctx.moveTo(pvS.sx, pvS.sy - 9);
          ctx.lineTo(pvS.sx, pvS.sy + 9);
          ctx.stroke();
        }

        if (selBounds) {
          const topCenter = worldToScreen(
            (selBounds.minX + selBounds.maxX) / 2 + appliedDelta.x,
            selBounds.maxY + appliedDelta.y,
          );
          const suffix = isBlocked
            ? ` · Khựng giới hạn (khe ≥ ${DEFAULT_MIN_PART_GAP_MM.toFixed(1)} mm)`
            : '';
          const deltaText = `${selBounds.width.toFixed(0)}×${selBounds.height.toFixed(0)} · ΔX ${appliedDelta.x >= 0 ? '+' : ''}${appliedDelta.x.toFixed(1)} · ΔY ${appliedDelta.y >= 0 ? '+' : ''}${appliedDelta.y.toFixed(1)} mm${suffix}`;
          ctx.font = 'bold 11px system-ui, sans-serif';
          const tw = ctx.measureText(deltaText).width;
          const bx = topCenter.sx - tw / 2 - 8;
          const by = Math.max(RULER_TOP + 8, topCenter.sy - 28);
          ctx.fillStyle = isBlocked ? 'rgba(124, 45, 18, 0.94)' : 'rgba(28, 25, 23, 0.92)';
          ctx.strokeStyle = isBlocked ? '#f97316' : '#facc15';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.roundRect(bx, by, tw + 16, 22, 5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = isBlocked ? '#fed7aa' : '#fef08a';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(deltaText, topCenter.sx, by + 11);
        }
        ctx.restore();
      }

      if (liveRotate && sh?.parsed?.contours) {
        const {
          pivot,
          subtreeIds,
          appliedAngleDeg,
          isBlocked,
          ghostAngleDeg,
          pointerWorld,
          snapLabel,
        } = liveRotate;

        ctx.save();
        if (isBlocked && ghostAngleDeg !== null && ghostAngleDeg !== undefined) {
          ctx.save();
          ctx.setLineDash([6, 4]);
          for (const item of val.classifiedContours) {
            if (!subtreeIds.has(item.id)) continue;
            ctx.beginPath();
            traceContourPathRotated(ctx, item.contour, ghostAngleDeg, pivot, offsetX, offsetY, scale);
            if (item.role !== 'internal_divider') {
              ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
              ctx.fill();
            }
            ctx.strokeStyle = '#f97316';
            ctx.lineWidth = item.role === 'part' ? 1.8 : 1.2;
            ctx.stroke();
          }
          ctx.restore();
        }

        for (const item of val.classifiedContours) {
          if (!subtreeIds.has(item.id)) continue;
          ctx.beginPath();
          traceContourPathRotated(ctx, item.contour, appliedAngleDeg, pivot, offsetX, offsetY, scale);
          if (item.role === 'hole') {
            ctx.fillStyle = 'rgba(7, 20, 37, 0.72)';
            ctx.fill();
          } else if (item.role !== 'internal_divider') {
            ctx.fillStyle = 'rgba(250, 204, 21, 0.26)';
            ctx.fill();
          }
          ctx.strokeStyle =
            item.role === 'part'
              ? '#facc15'
              : item.role === 'hole'
                ? '#fde047'
                : '#fde68a';
          ctx.lineWidth = item.role === 'part' ? 2.6 : 1.7;
          ctx.stroke();
        }

        const pvS = worldToScreen(pivot.x, pivot.y);
        const ptrS = worldToScreen(pointerWorld.x, pointerWorld.y);

        ctx.save();
        ctx.strokeStyle = isBlocked ? '#f97316' : '#facc15';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(pvS.sx, pvS.sy);
        ctx.lineTo(ptrS.sx, ptrS.sy);
        ctx.stroke();
        ctx.restore();

        ctx.strokeStyle = '#fde047';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(pvS.sx, pvS.sy, 6.5, 0, Math.PI * 2);
        ctx.moveTo(pvS.sx - 10, pvS.sy);
        ctx.lineTo(pvS.sx + 10, pvS.sy);
        ctx.moveTo(pvS.sx, pvS.sy - 10);
        ctx.lineTo(pvS.sx, pvS.sy + 10);
        ctx.stroke();
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(pvS.sx, pvS.sy, 3, 0, Math.PI * 2);
        ctx.fill();

        const signedStr = `${appliedAngleDeg >= 0 ? '+' : ''}${appliedAngleDeg.toFixed(1)}°`;
        const extras = [];
        if (snapLabel) extras.push(snapLabel);
        if (isBlocked) extras.push('Khựng giới hạn');
        const angleLabel = extras.length > 0 ? `Xoay ${signedStr} · ${extras.join(' · ')}` : `Xoay ${signedStr}`;

        ctx.font = 'bold 11px system-ui, sans-serif';
        const tw = ctx.measureText(angleLabel).width;
        const bx = pvS.sx - tw / 2 - 8;
        const by = Math.max(RULER_TOP + 8, pvS.sy - 34);
        ctx.fillStyle = isBlocked ? 'rgba(124, 45, 18, 0.94)' : 'rgba(28, 25, 23, 0.92)';
        ctx.strokeStyle = isBlocked ? '#f97316' : '#facc15';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(bx, by, tw + 16, 22, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isBlocked ? '#fed7aa' : '#fef08a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(angleLabel, pvS.sx, by + 11);
        ctx.restore();
      }

      if (mBox) {
        const pA = worldToScreen(mBox.x1, mBox.y1);
        const pB = worldToScreen(mBox.x2, mBox.y2);
        const mx = Math.min(pA.sx, pB.sx);
        const my = Math.min(pA.sy, pB.sy);
        const mw = Math.abs(pB.sx - pA.sx);
        const mh = Math.abs(pB.sy - pA.sy);
        ctx.save();
        ctx.fillStyle = 'rgba(250, 204, 21, 0.14)';
        ctx.fillRect(mx, my, mw, mh);
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(mx, my, mw, mh);
        ctx.restore();
      }
    }

    ctx.restore();
  }, []);

  const drawCanvasNow = useCallback(() => {
    const canvas = canvasRef.current;
    const st = renderStateRef.current;
    if (!canvas || !st || !st.size.width || !st.size.height) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(st.size.width * dpr);
    const targetH = Math.floor(st.size.height * dpr);

    // Chỉ cấp phát lại bộ đệm pixel GPU khi kích thước thực sự thay đổi
    if (canvasPixelSizeRef.current.w !== targetW || canvasPixelSizeRef.current.h !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      canvasPixelSizeRef.current = { w: targetW, h: targetH };
      staticBgRef.current.key = null;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const view = viewRef.current;
    const liveDrag = liveDragPreviewRef.current;
    const liveRotate = liveRotatePreviewRef.current;
    const mBox = marqueeBoxRef.current;
    const rDrag = rectDragRef.current;
    const useStaticCache = Boolean(
      st.sheet &&
        st.validation &&
        ((st.edit2DActive && (liveDrag || liveRotate || mBox)) ||
          (!st.edit2DActive && rDrag.active && rDrag.workingRects)),
    );

    if (useStaticCache) {
      const modeTag = rDrag.active
        ? `rem:${rDrag.rectId}`
        : liveDrag
          ? 'drag'
          : liveRotate
            ? 'rot'
            : 'marq';
      const bgKey = `${gestureIdRef.current}|${modeTag}|${targetW}x${targetH}|${view.scale}|${view.offsetX}|${view.offsetY}`;

      if (staticBgRef.current.key !== bgKey) {
        let off = staticBgRef.current.canvas;
        if (!off) {
          off = document.createElement('canvas');
          staticBgRef.current.canvas = off;
        }
        if (off.width !== targetW || off.height !== targetH) {
          off.width = targetW;
          off.height = targetH;
        }
        const bgCtx = off.getContext('2d');
        if (bgCtx) {
          bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          const dimSubtreeIds = liveRotate?.subtreeIds ?? liveDrag?.subtreeIds ?? null;
          renderBaseScene(bgCtx, st, view, {
            dimSubtreeIds,
            forceDimRemnant: Boolean(liveDrag || liveRotate),
            excludeRectId: rDrag.active ? rDrag.rectId : null,
          });
          staticBgRef.current.key = bgKey;
        }
      }

      if (staticBgRef.current.canvas && staticBgRef.current.key === bgKey) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(staticBgRef.current.canvas, 0, 0);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderDynamicOverlays(ctx, st, view);
        return;
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderBaseScene(ctx, st, view, {});
    renderDynamicOverlays(ctx, st, view);
  }, [renderBaseScene, renderDynamicOverlays]);

  drawCanvasNowRef.current = drawCanvasNow;

  // Xử lý toàn bộ thay đổi con trỏ đang chờ (gom tối đa 1 lần / frame 60 FPS)
  const flushInteractivePointerWork = useCallback(() => {
    const st = renderStateRef.current;
    if (!st) return;

    // 1. Kéo chỉnh 1 cạnh khung chữ nhật tôn thừa (dùng AABB + partGeos cache, tuyệt đối không chạy lại tối ưu)
    if (rectDragRef.current.active && rectDragRef.current.pendingCoord !== null && st.validation) {
      const rDrag = rectDragRef.current;
      const targetCoord = rDrag.pendingCoord;
      rDrag.pendingCoord = null;
      const targetRect = rDrag.workingRects?.find((r) => r.id === rDrag.rectId);
      if (targetRect) {
        const clamped = clampRemnantRectEdge(targetRect, rDrag.edgeKey, targetCoord, st.validation, {
          maxY: st.params.maxY,
          clearanceMm: st.params.remnantClearanceMm,
          otherRects: rDrag.workingRects,
          scanBounds: rDrag.scanBounds,
          partGeos: rDrag.partGeos,
        });
        if (
          clamped &&
          (clamped.x1 !== targetRect.x1 ||
            clamped.x2 !== targetRect.x2 ||
            clamped.y1 !== targetRect.y1 ||
            clamped.y2 !== targetRect.y2)
        ) {
          rDrag.workingRects = rDrag.workingRects.map((r) => (r.id === rDrag.rectId ? clamped : r));
          rDrag.dirty = true;
        }
      }
    }

    // 2. Kéo thả cứng cụm phôi trong Chỉnh sửa 2D (tái sử dụng collisionContext suốt 1 lần kéo)
    if (editDragRef.current.active && editDragRef.current.pendingWorld) {
      const ed = editDragRef.current;
      const { wx, wy } = ed.pendingWorld;
      ed.pendingWorld = null;
      const targetDelta = {
        x: round1(wx - ed.startWorld.x),
        y: round1(wy - ed.startWorld.y),
      };
      if (!ed.moved && Math.hypot(targetDelta.x, targetDelta.y) * viewRef.current.scale > 3) {
        ed.moved = true;
        gestureIdRef.current += 1;
        setCanvasTransformCursor(true);
      }
      if (ed.moved) {
        const solved = resolveConstrainedTranslation(
          ed.collisionContext,
          ed.lastValidDelta,
          targetDelta,
        );
        ed.lastValidDelta = solved.appliedDelta;
        ed.appliedDelta = solved.appliedDelta;
        liveDragPreviewRef.current = {
          appliedDelta: solved.appliedDelta,
          isBlocked: solved.isBlocked,
          ghostDelta: solved.ghostDelta,
          violation: solved.violation,
          subtreeIds: ed.subtreeIds,
          selBounds: ed.selBounds,
        };
        syncDragBlockedBanner(solved.isBlocked, solved.violation);
      }
    }

    // 3. Xoay tự do chuột phải trong Chỉnh sửa 2D
    if (rightRotateRef.current.active && rightRotateRef.current.pendingMove) {
      const rr = rightRotateRef.current;
      const { wx, wy, shiftKey } = rr.pendingMove;
      rr.pendingMove = null;
      if (rr.moved) {
        const { angle: targetAngleDeg, snapLabel } = snapRotationAngleDeg(
          rr.accumulatedRawDeg,
          shiftKey,
        );
        const solved = resolveConstrainedRotation(
          rr.collisionContext,
          rr.lastValidAngleDeg,
          targetAngleDeg,
        );
        rr.lastValidAngleDeg = solved.appliedAngleDeg;
        rr.appliedAngleDeg = solved.appliedAngleDeg;
        liveRotatePreviewRef.current = {
          pivot: rr.pivot,
          subtreeIds: rr.subtreeIds,
          appliedAngleDeg: solved.appliedAngleDeg,
          isBlocked: solved.isBlocked,
          ghostAngleDeg: solved.ghostAngleDeg,
          violation: solved.violation,
          pointerWorld: { x: wx, y: wy },
          snapLabel,
        };
        syncDragBlockedBanner(solved.isBlocked, solved.violation);
      }
    }
  }, [setCanvasTransformCursor, syncDragBlockedBanner]);

  const scheduleInteractiveFrame = useCallback(() => {
    if (drawRafRef.current) return;
    drawRafRef.current = window.requestAnimationFrame(() => {
      drawRafRef.current = 0;
      flushInteractivePointerWork();
      drawCanvasNow();
    });
  }, [flushInteractivePointerWork, drawCanvasNow]);

  // Vẽ lại khi props/state React của cảnh nền thay đổi (vô hiệu hóa cache nền tĩnh nếu cảnh thay đổi)
  useEffect(() => {
    staticBgRef.current.key = null;
    drawCanvasNow();
  }, [
    sheet,
    validation,
    ripCutInfo,
    timeline,
    simDistance,
    simState,
    isPlaying,
    showRapidArrows,
    showRemnantView,
    showDraftRemnantRef,
    edit2DActive,
    selectedSubtreeIds,
    selectionPivot,
    staticEditCollision,
    microJoints,
    bridges,
    remnantPlan,
    activeMicroJointIds,
    customStartPoints,
    hoveredPartId,
    hoveredEdge,
    activeDragEdge,
    quickEditPartInfo,
    params,
    size,
    drawCanvasNow,
  ]);

  const handleWheel = (e) => {
    if (!sheet) return;
    e.preventDefault();
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    const { scale, offsetX, offsetY } = viewRef.current;
    const wx = (sx - offsetX) / scale;
    const wy = (offsetY - sy) / scale;

    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * factor));

    viewRef.current = {
      scale: nextScale,
      offsetX: sx - wx * nextScale,
      offsetY: sy + wy * nextScale,
    };
    staticBgRef.current.key = null;
    const nextPct = Math.round(nextScale * 100);
    setZoomPercent((prev) => (prev === nextPct ? prev : nextPct));
    scheduleInteractiveFrame();
  };

  // Kéo thả cứng (Chuột trái) / Giữ xoay tự do (Chuột phải) / Quét khung (Chỉnh sửa 2D) HOẶC kéo tôn thừa / Pan (Chế độ Xem)
  const handlePointerDown = (e) => {
    if (!sheet || !canvasRef.current) return;
    if (contextMenu) setContextMenu(null);

    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // 1. Chế độ Chỉnh sửa 2D — tách hoàn toàn khỏi kéo 4 cạnh khung tôn thừa
    if (edit2DActive && validation) {
      // 1a. Chuột phải trong Chỉnh sửa 2D: giữ & kéo >= 5 px để xoay tự do; nhấp nhanh < 5 px mở menu ngữ cảnh
      if (e.button === 2) {
        suppressContextMenuRef.current = false;
        if (sx <= RULER_LEFT || sy <= RULER_TOP) return;
        const { scale, offsetX, offsetY } = viewRef.current;
        const wx = (sx - offsetX) / scale;
        const wy = (offsetY - sy) / scale;

        const partHit = findPartAtPoint(validation, wx, wy);
        let targetSelectedIds = selectedIds;
        if (partHit) {
          if (!selectedIds.includes(partHit.id)) {
            targetSelectedIds = [partHit.id];
            setSelectedIds(targetSelectedIds);
          }
        } else if (selectedIds.length === 0) {
          return;
        }

        const subtreeIds = collectSubtreeContourIds(validation, targetSelectedIds);
        if (subtreeIds.size === 0) return;

        const pivot = computeSelectionPivot(sheet.parsed, subtreeIds);
        const startPointerAngleDeg = Math.atan2(wy - pivot.y, wx - pivot.x) * (180 / Math.PI);
        const collisionContext = buildCollisionContext(validation, subtreeIds, {
          maxY: edit2DMaxY,
          maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
          minGapMm: DEFAULT_MIN_PART_GAP_MM,
          autoShiftRipCut,
          ripCutX: validation.ripCut?.contour?.startPoint?.x ?? null,
          pivot,
        });

        rightRotateRef.current = {
          active: true,
          startClientX: e.clientX,
          startClientY: e.clientY,
          selectedIds: targetSelectedIds,
          subtreeIds,
          pivot,
          prevPointerAngleDeg: startPointerAngleDeg,
          accumulatedRawDeg: 0,
          lastValidAngleDeg: 0,
          appliedAngleDeg: 0,
          collisionContext,
          pendingMove: null,
          moved: false,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }

      if (e.button !== 0 && e.button !== 1) return;

      // 1b. Chuột giữa hoặc giữ phím Cách + Chuột trái => kéo di chuyển góc nhìn bản vẽ
      if (e.button === 1 || spacePanRef.current) {
        dragRef.current = {
          active: true,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }

      if (e.button === 0 && sx > RULER_LEFT && sy > RULER_TOP) {
        const { scale, offsetX, offsetY } = viewRef.current;
        const wx = (sx - offsetX) / scale;
        const wy = (offsetY - sy) / scale;
        const isToggleKey = e.ctrlKey || e.metaKey || e.shiftKey;

        const strayTolMm = Math.max(4, 10 / scale);
        const strayHit = findStrayOrErrorContourAtPoint(validation, wx, wy, strayTolMm);
        if (strayHit) {
          setSelectedIds((prev) => {
            if (isToggleKey) {
              return prev.includes(strayHit.id)
                ? prev.filter((id) => id !== strayHit.id)
                : [...prev, strayHit.id];
            }
            return [strayHit.id];
          });
          return;
        }

        const partHit = findPartAtPoint(validation, wx, wy);
        if (partHit) {
          let nextSelected;
          if (isToggleKey) {
            nextSelected = selectedIds.includes(partHit.id)
              ? selectedIds.filter((id) => id !== partHit.id)
              : [...selectedIds, partHit.id];
            setSelectedIds(nextSelected);
            return;
          }

          if (selectedIds.includes(partHit.id)) {
            nextSelected = selectedIds;
          } else {
            nextSelected = [partHit.id];
            setSelectedIds(nextSelected);
          }

          const subtreeIds = collectSubtreeContourIds(validation, nextSelected);
          const selContours = (sheet.parsed?.contours || []).filter((c) => subtreeIds.has(c.id));
          const selBounds = selContours.length > 0 ? computeSheetBounds(selContours) : null;
          const collisionContext = buildCollisionContext(validation, subtreeIds, {
            maxY: edit2DMaxY,
            maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
            minGapMm: DEFAULT_MIN_PART_GAP_MM,
            autoShiftRipCut,
            ripCutX: validation.ripCut?.contour?.startPoint?.x ?? null,
          });
          editDragRef.current = {
            active: true,
            startWorld: { x: wx, y: wy },
            selectedIds: nextSelected,
            subtreeIds,
            selBounds,
            collisionContext,
            lastValidDelta: { x: 0, y: 0 },
            appliedDelta: { x: 0, y: 0 },
            pendingWorld: null,
            moved: false,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }

        // Ưu tiên 3: Kéo trên nền trống -> quét khung chọn nhiều phôi
        gestureIdRef.current += 1;
        marqueeRef.current = {
          active: true,
          startWorld: { x: wx, y: wy },
          currentWorld: { x: wx, y: wy },
          additive: isToggleKey,
          moved: false,
        };
        marqueeBoxRef.current = { x1: wx, y1: wy, x2: wx, y2: wy };
        scheduleInteractiveFrame();
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
    }

    if (e.button === 2) return;
    if (e.button !== 0 && e.button !== 1) return;

    // 2. Chế độ Xem / Mô phỏng: ưu tiên kéo 4 cạnh khung tôn thừa (60 FPS qua ref + rAF), sau đó kéo Pan
    if (
      !edit2DActive &&
      e.button === 0 &&
      remnantPlan?.effectiveMode !== REMNANT_MODES.OFF &&
      remnantPlan?.rects?.length > 0 &&
      validation
    ) {
      const edgeHit = hitTestRemnantRectEdge(sx, sy);
      if (edgeHit) {
        gestureIdRef.current += 1;
        const initialRects = remnantPlan.rects.map((r) => ({ ...r }));
        const cachedScanBounds =
          remnantPlan.scanBounds ??
          resolveScanBounds(validation, {
            maxY: params.maxY,
            actualSheetWidthMm: params.actualSheetWidthMm,
            edgeSeekOffsetY: params.edgeSeekOffsetY,
            edgeSeekOffsetX: params.edgeSeekOffsetX,
            overcutMm: params.overcutMm,
            clampYToZero: params.clampYToZero,
            clampXToZero: params.clampXToZero,
          });
        const cachedPartGeos =
          Array.isArray(remnantPlan.partGeos) &&
          remnantPlan.partGeos.length === (validation.parts?.length ?? 0)
            ? remnantPlan.partGeos
            : null;
        rectDragRef.current = {
          active: true,
          rectId: edgeHit.rectId,
          edgeKey: edgeHit.edgeKey,
          workingRects: initialRects,
          initialRects,
          scanBounds: cachedScanBounds,
          partGeos: cachedPartGeos,
          pendingCoord: null,
          dirty: false,
        };
        setActiveDragEdge({ rectId: edgeHit.rectId, edgeKey: edgeHit.edgeKey });
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
    }

    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e) => {
    if (!sheet || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    const { scale, offsetX, offsetY } = viewRef.current;
    const wx = (sx - offsetX) / scale;
    const wy = (offsetY - sy) / scale;

    // Cập nhật tọa độ thanh chân trực tiếp qua DOM ref (0 React re-render)
    if (cursorTextRef.current) {
      cursorTextRef.current.textContent = `X ${wx.toFixed(1)} · Y ${wy.toFixed(1)} mm`;
    }

    // 0. Đang giữ chuột phải xoay tự do quanh tâm cụm (gom bằng rAF)
    if (rightRotateRef.current.active) {
      const st = rightRotateRef.current;
      const movePx = Math.hypot(e.clientX - st.startClientX, e.clientY - st.startClientY);
      if (!st.moved && movePx >= RIGHT_ROTATE_DRAG_THRESHOLD_PX) {
        st.moved = true;
        gestureIdRef.current += 1;
        setCanvasTransformCursor(true);
        if (contextMenu) setContextMenu(null);
      }
      if (st.moved) {
        const distFromPivot = Math.hypot(wx - st.pivot.x, wy - st.pivot.y);
        if (distFromPivot >= 1.5) {
          const currAngleDeg = Math.atan2(wy - st.pivot.y, wx - st.pivot.x) * (180 / Math.PI);
          st.accumulatedRawDeg += normalizeDeltaDeg(currAngleDeg - st.prevPointerAngleDeg);
          st.prevPointerAngleDeg = currAngleDeg;
        }
        st.pendingMove = { wx, wy, shiftKey: e.shiftKey };
        scheduleInteractiveFrame();
      }
      return;
    }

    // 1. Đang kéo thả cứng cụm phôi trong Chỉnh sửa 2D (gom bằng rAF, 0 React re-render)
    if (editDragRef.current.active) {
      editDragRef.current.pendingWorld = { wx, wy };
      scheduleInteractiveFrame();
      return;
    }

    // 2. Đang quét khung chọn nhiều phôi (gom bằng rAF, 0 React re-render)
    if (marqueeRef.current.active) {
      const m = marqueeRef.current;
      m.currentWorld = { x: wx, y: wy };
      if (!m.moved && Math.hypot(wx - m.startWorld.x, wy - m.startWorld.y) * scale > 4) {
        m.moved = true;
      }
      marqueeBoxRef.current = {
        x1: m.startWorld.x,
        y1: m.startWorld.y,
        x2: wx,
        y2: wy,
      };
      scheduleInteractiveFrame();
      return;
    }

    // 3. Đang kéo chỉnh 1 cạnh khung chữ nhật tôn thừa (chỉ cập nhật nháp trong ref + rAF, tuyệt đối không gọi onUpdateCustomRemnantRects giữa chừng)
    if (rectDragRef.current.active && validation) {
      const edgeKey = rectDragRef.current.edgeKey;
      rectDragRef.current.pendingCoord = edgeKey === 'x1' || edgeKey === 'x2' ? wx : wy;
      scheduleInteractiveFrame();
      return;
    }

    // 4. Đang kéo di chuyển góc nhìn bản vẽ (Pan qua ref + rAF, 0 React re-render)
    if (dragRef.current.active) {
      const dx = e.clientX - dragRef.current.lastX;
      const dy = e.clientY - dragRef.current.lastY;
      if (
        Math.hypot(e.clientX - dragRef.current.startX, e.clientY - dragRef.current.startY) > 5
      ) {
        dragRef.current.moved = true;
      }
      dragRef.current.lastX = e.clientX;
      dragRef.current.lastY = e.clientY;

      viewRef.current = {
        ...viewRef.current,
        offsetX: viewRef.current.offsetX + dx,
        offsetY: viewRef.current.offsetY + dy,
      };
      staticBgRef.current.key = null;
      scheduleInteractiveFrame();
      return;
    }

    // Không kéo -> chỉ gọi setState hover khi ID hoặc cạnh THỰC SỰ thay đổi (chống re-render thừa)
    const edgeHit = hitTestRemnantRectEdge(sx, sy);
    const prevEdge = hoveredEdgeRef.current;
    if (edgeHit) {
      if (!prevEdge || prevEdge.rectId !== edgeHit.rectId || prevEdge.edgeKey !== edgeHit.edgeKey) {
        const nextEdge = { rectId: edgeHit.rectId, edgeKey: edgeHit.edgeKey };
        hoveredEdgeRef.current = nextEdge;
        setHoveredEdge(nextEdge);
      }
    } else if (prevEdge !== null) {
      hoveredEdgeRef.current = null;
      setHoveredEdge(null);
    }

    let nextPartId = null;
    if (!edgeHit && validation && sx > RULER_LEFT && sy > RULER_TOP) {
      const hit = findPartAtPoint(validation, wx, wy);
      nextPartId = hit ? hit.id : null;
    }
    if (hoveredPartIdRef.current !== nextPartId) {
      hoveredPartIdRef.current = nextPartId;
      setHoveredPartId(nextPartId);
    }
  };

  const handlePointerUp = (e) => {
    // Luôn flush nốt tọa độ cuối cùng trước khi chốt để không rớt 1 pixel nào
    if (drawRafRef.current) {
      window.cancelAnimationFrame(drawRafRef.current);
      drawRafRef.current = 0;
    }
    flushInteractivePointerWork();

    if (rightRotateRef.current.active) {
      const st = rightRotateRef.current;
      rightRotateRef.current.active = false;
      rightRotateRef.current.pendingMove = null;
      liveRotatePreviewRef.current = null;
      staticBgRef.current.key = null;
      setCanvasTransformCursor(false);
      syncDragBlockedBanner(false, null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Bỏ qua nếu chưa capture
      }
      if (st.moved) {
        suppressContextMenuRef.current = true;
        if (Math.abs(st.appliedAngleDeg) >= 0.1) {
          onRotateSelection?.(st.selectedIds, st.appliedAngleDeg, {
            pivot: st.pivot,
            collisionContext: st.collisionContext,
          });
        } else {
          drawCanvasNow();
        }
      }
      return;
    }

    if (editDragRef.current.active) {
      const st = editDragRef.current;
      editDragRef.current.active = false;
      editDragRef.current.pendingWorld = null;
      liveDragPreviewRef.current = null;
      staticBgRef.current.key = null;
      setCanvasTransformCursor(false);
      syncDragBlockedBanner(false, null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Bỏ qua nếu chưa capture
      }
      const { x: effDx, y: effDy } = st.appliedDelta;
      if (st.moved && (Math.abs(effDx) >= 0.1 || Math.abs(effDy) >= 0.1)) {
        onTranslateSelection?.(st.selectedIds, effDx, effDy, {
          collisionContext: st.collisionContext,
        });
      } else {
        drawCanvasNow();
      }
      return;
    }

    if (marqueeRef.current.active) {
      const m = marqueeRef.current;
      marqueeRef.current.active = false;
      marqueeBoxRef.current = null;
      staticBgRef.current.key = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Bỏ qua nếu chưa capture
      }
      if (m.moved && validation) {
        const hitIds = findPartsInSelectionBox(validation, {
          x1: m.startWorld.x,
          y1: m.startWorld.y,
          x2: m.currentWorld.x,
          y2: m.currentWorld.y,
        });
        setSelectedIds((prev) =>
          m.additive ? Array.from(new Set([...prev, ...hitIds])) : hitIds,
        );
      } else if (!m.additive) {
        setSelectedIds([]);
      }
      drawCanvasNow();
      return;
    }

    if (rectDragRef.current.active) {
      const rDrag = rectDragRef.current;
      const finalRects = rDrag.workingRects;
      const wasDirty = rDrag.dirty;
      rectDragRef.current.active = false;
      rectDragRef.current.pendingCoord = null;
      staticBgRef.current.key = null;
      setActiveDragEdge(null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Bỏ qua nếu chưa capture
      }
      // Chỉ commit state & tính lại đường cắt đúng 1 lần duy nhất khi thả chuột!
      if (wasDirty && finalRects) {
        onUpdateCustomRemnantRects?.(finalRects);
      } else {
        drawCanvasNow();
      }
      return;
    }

    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Bỏ qua nếu chưa capture
    }
  };

  // Chuột phải: nhấp nhanh (< 5 px) mở menu chỉnh nhanh; nếu vừa giữ kéo xoay (>= 5 px) thì chặn menu
  const handleContextMenu = (e) => {
    e.preventDefault();
    if (suppressContextMenuRef.current) {
      suppressContextMenuRef.current = false;
      return;
    }
    if (!sheet || !canvasRef.current || isRebuiltSheet) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = hitTestAtScreen(sx, sy);

    if (!hit) {
      setContextMenu(null);
      return;
    }

    const menuW = 232;
    const menuH = 186;
    const left = Math.max(8, Math.min(rect.width - menuW - 8, sx));
    const top = Math.max(8, Math.min(rect.height - menuH - 8, sy));

    setContextMenu({
      x: left,
      y: top,
      part: hit.part,
      snappedStartPoint: hit.snappedStartPoint,
    });
  };

  // Đúp chuột: mở hộp thoại chỉnh nhanh chi tiết (tắt khi đang ở Chỉnh sửa 2D để tránh bật hộp thoại khi bấm nhanh)
  const handleDoubleClick = (e) => {
    if (!sheet || !canvasRef.current || edit2DActive || isRebuiltSheet) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = hitTestAtScreen(sx, sy);
    setContextMenu(null);
    if (!hit) {
      setQuickEditPartInfo(null);
      return;
    }
    setQuickEditPartInfo({
      ...hit,
      cornerCandidates: extractCornerStartCandidates(hit.part),
    });
  };

  const handleApplyFreeRotate = () => {
    if (!edit2DActive || selectedIds.length === 0) return;
    const parsedAngle = Number.parseFloat(String(freeAngleInput).replace(',', '.'));
    if (!Number.isFinite(parsedAngle) || Math.abs(parsedAngle % 360) < 1e-6) return;
    onRotateSelection?.(selectedIds, parsedAngle);
  };

  const zoomStep = (multiplier) => {
    if (!sheet || !size.width || !size.height) return;
    const cx = RULER_LEFT + (size.width - RULER_LEFT) / 2;
    const cy = RULER_TOP + (size.height - RULER_TOP) / 2;
    const { scale, offsetX, offsetY } = viewRef.current;
    const wx = (cx - offsetX) / scale;
    const wy = (offsetY - cy) / scale;
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * multiplier));

    viewRef.current = {
      scale: nextScale,
      offsetX: cx - wx * nextScale,
      offsetY: cy + wy * nextScale,
    };
    staticBgRef.current.key = null;
    setZoomPercent(Math.round(nextScale * 100));
    drawCanvasNow();
  };

  const progressPct =
    timeline && timeline.totalLength > 0
      ? Math.round((simDistance / timeline.totalLength) * 100)
      : 0;
  const statusText = getSimStatusLabel(
    simState?.currentKind ?? 'idle',
    isPlaying,
    simState?.progress ?? 0,
  );

  const menuPartHasGap = contextMenu ? activeMicroJointIds?.has(contextMenu.part.id) : false;
  const menuPartHasBridge = contextMenu ? activeBridgePartIds?.has(contextMenu.part.id) : false;
  const menuPartHasCustomStart = contextMenu
    ? Boolean(customStartPoints?.[contextMenu.part.id])
    : false;

  const quickPart = quickEditPartInfo?.part ?? null;
  const quickPartHasGap = quickPart ? activeMicroJointIds?.has(quickPart.id) : false;
  const quickPartHasBridge = quickPart ? activeBridgePartIds?.has(quickPart.id) : false;
  const quickPartCustomStart = quickPart ? customStartPoints?.[quickPart.id] ?? null : null;

  const activeEdgeForCursor = edit2DActive ? null : activeDragEdge || hoveredEdge;
  const canvasCursorClass = !sheet
    ? ''
    : edit2DActive
      ? isSpacePanning
        ? 'cad-canvas-interactive'
        : hoveredPartId
          ? 'cad-canvas-pointer'
          : 'cad-canvas-crosshair'
      : activeEdgeForCursor
        ? activeEdgeForCursor.edgeKey === 'x1' || activeEdgeForCursor.edgeKey === 'x2'
          ? 'cad-canvas-ew-resize'
          : 'cad-canvas-ns-resize'
        : hoveredPartId
          ? 'cad-canvas-pointer'
          : 'cad-canvas-interactive';

  const remnantBannerDetail = useMemo(() => {
    if (!remnantPlan || remnantPlan.effectiveMode === REMNANT_MODES.OFF) {
      return bridges?.length > 0
        ? ` · Có ${bridges.length} mạch Cắt nối cầu chẻ khung xương`
        : ' · Khung xương tôn thừa liền mảnh (đang tắt xử lý tôn thừa)';
    }
    const parts = [];
    if (remnantPlan.polygons?.length > 0) {
      const extCount = remnantPlan.extendedPolygons?.length ?? 0;
      const extLabel = extCount > 0 ? `, gồm ${extCount} mảng bám biên` : '';
      parts.push(
        `Tôn thừa: ${remnantPlan.polygons.length} mảng (${remnantPlan.totalRemnantAreaM2.toFixed(2)} m²${extLabel})`,
      );
    }
    if (remnantPlan.effectiveMode === REMNANT_MODES.SMART) {
      parts.push(
        remnantPlan.reliefCount > 0
          ? `Xẻ khung: ${remnantPlan.reliefCount} nhát xẻ`
          : 'Xẻ khung: giữ nguyên 0 nhát xẻ',
      );
    } else if (remnantPlan.effectiveMode === REMNANT_MODES.CONTOUR_EXTEND) {
      parts.push('Khoanh bám biên sạch');
    } else if (remnantPlan.effectiveMode === REMNANT_MODES.RECT_ONLY) {
      parts.push('Chỉ khoanh chữ nhật');
    }
    if (remnantPlan.rects?.length > 0) {
      parts.push('kéo 4 cạnh xanh để chỉnh');
    }
    return parts.length > 0 ? ` · ${parts.join(' · ')}` : ' · Chưa có vùng tôn thừa đạt ngưỡng';
  }, [remnantPlan, bridges]);

  const canGoPrev = sheetIndex > 0;
  const canGoNext = sheetIndex !== -1 && sheetIndex < sheetCount - 1;

  return (
    <section
      className={`panel panel-center ${edit2DActive ? 'panel-center-edit2d' : ''}`}
      aria-label="Bản vẽ 2D"
    >
      <div className="panel-header canvas-header-single">
        <div className="canvas-title-group">
          {isLeftCollapsed && (
            <button
              type="button"
              className="btn-expand-left"
              onClick={onExpandLeftPanel}
              title="Mở lại Danh sách tấm"
              aria-label="Mở lại Danh sách tấm"
            >
              <IconSidebar className="ui-icon-sm" />
              <span className="mono">{sheetCount}</span>
            </button>
          )}
          <h2 className="canvas-heading-label">Bản vẽ 2D</h2>
          {sheet ? (
            <div className="sheet-quick-nav" aria-label="Chuyển nhanh tấm trước sau">
              <button
                type="button"
                className="btn-sheet-step"
                disabled={!canGoPrev}
                onClick={onSelectPrevSheet}
                title="Chuyển sang tấm trước (phím mũi tên lên)"
                aria-label="Tấm trước"
              >
                <IconChevronLeft className="ui-icon-xs" />
              </button>
              <span className="sheet-nav-name mono" title={sheet.name}>
                {sheet.name}
              </span>
              {sheetCount > 1 && sheetIndex >= 0 && (
                <span className="sheet-nav-pos mono">
                  {sheetIndex + 1} của {sheetCount}
                </span>
              )}
              <button
                type="button"
                className="btn-sheet-step"
                disabled={!canGoNext}
                onClick={onSelectNextSheet}
                title="Chuyển sang tấm kế tiếp (phím mũi tên xuống)"
                aria-label="Tấm tiếp theo"
              >
                <IconChevronRight className="ui-icon-xs" />
              </button>
            </div>
          ) : null}

          {edit2DActive ? (
            <span className="edit2d-mode-pill">
              {hasUnsavedEdit2DChanges && <i className="unsaved-dot" aria-hidden="true" />}
              Đang chỉnh 2D
            </span>
          ) : (
            sheet && activeModeLabel && (
              <span className="mode-pill-header">
                {activeModeLabel === 'Tối Ưu'
                  ? 'Tối ưu'
                  : activeModeLabel === 'Đã tối ưu (chỉ xem)'
                    ? 'Tệp đã tối ưu'
                    : activeModeLabel}
              </span>
            )
          )}
        </div>

        {edit2DActive ? (
          <div className="sim-toolbar edit2d-header-actions">
            <button
              type="button"
              className={`btn-save-edit2d ${hasUnsavedEdit2DChanges ? 'btn-save-edit2d-dirty' : ''}`}
              onClick={() => onSaveEdit2DDraft?.()}
              title={
                hasUnsavedEdit2DChanges
                  ? 'Chốt bố trí mới vào tấm, tính lại toàn bộ đường cắt và quay về xem mô phỏng (Ctrl+S)'
                  : 'Hoàn tất Chỉnh sửa 2D và quay về chế độ xem mô phỏng (Ctrl+S)'
              }
            >
              {hasUnsavedEdit2DChanges && <i className="unsaved-dot" aria-hidden="true" />}
              <span>Lưu chỉnh sửa</span>
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={!canUndo}
              onClick={onUndoGeometry}
              title="Hoàn tác thao tác chỉnh sửa 2D gần nhất trên bản nháp (Ctrl+Z)"
            >
              Hoàn tác{undoCount > 0 ? ` (${undoCount})` : ''}
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={!canRedo}
              onClick={onRedoGeometry}
              title="Làm lại thao tác vừa hoàn tác trên bản nháp (Ctrl+Y)"
            >
              Làm lại
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={!hasGeometryEdits}
              onClick={() => {
                setSelectedIds([]);
                onResetGeometryToOriginal?.();
              }}
              title="Khôi phục lại toàn bộ vị trí và chi tiết về đúng bản gốc ban đầu"
            >
              Khôi phục gốc
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={() => onToggleEdit2DMode?.(false)}
              title="Thoát Chỉnh sửa 2D (nếu còn thay đổi chưa lưu sẽ hỏi lưu hay bỏ)"
            >
              Thoát
            </button>
          </div>
        ) : (
          <div className="sim-toolbar">
            <button
              type="button"
              className="btn-edit2d-toggle"
              disabled={!sheet || isRebuiltSheet}
              onClick={() => {
                if (!sheet || isRebuiltSheet) return;
                onToggleEdit2DMode?.(true);
              }}
              title={
                isRebuiltSheet
                  ? 'Tệp đã tối ưu đang khóa ở chế độ chỉ xem mô phỏng'
                  : 'Bật chế độ Chỉnh sửa 2D để chọn, kéo thả, xoay, xóa nét lạ và đặt Gap giữ phôi hàng loạt'
              }
            >
              <IconEdit className="ui-icon-xs" />
              <span>Chỉnh sửa 2D</span>
            </button>
            <button
              type="button"
              className={`btn-remnant-toggle ${showRemnantView ? 'btn-remnant-toggle-active' : ''}`}
              disabled={!sheet}
              onClick={() => {
                setIsPlaying(false);
                setContextMenu(null);
                setShowRemnantView((v) => !v);
              }}
              title="Xem phần tôn thừa còn lại sau lấy phôi và các đường xẻ bảo toàn khung chữ L"
            >
              Tôn thừa sau lấy phôi
            </button>
            <div className="zoom-segmented" role="group" aria-label="Phóng thu bản vẽ">
              <button
                type="button"
                className="btn-zoom-step"
                disabled={!sheet}
                onClick={() => zoomStep(0.8)}
                title="Thu nhỏ"
                aria-label="Thu nhỏ"
              >
                −
              </button>
              <span className="zoom-readout mono">{zoomPercent}%</span>
              <button
                type="button"
                className="btn-zoom-step"
                disabled={!sheet}
                onClick={() => zoomStep(1.25)}
                title="Phóng to"
                aria-label="Phóng to"
              >
                +
              </button>
            </div>
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={!sheet}
              onClick={fitView}
            >
              Vừa khung
            </button>
          </div>
        )}
      </div>

      {/* Thanh công cụ Chỉnh sửa 2D 1 hàng duy nhất (tổng 2 tầng <= 82 px) */}
      {edit2DActive ? (
        <div className="edit2d-toolbar edit2d-toolbar-single" aria-label="Thanh công cụ chỉnh sửa 2D">
          <div className="edit2d-group">
            <span className="edit2d-selection-pill mono">
              {selectedIds.length > 0 ? `Chọn ${selectedIds.length}` : 'Chưa chọn'}
            </span>
            {selectedIds.length > 0 && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setSelectedIds([])}
              >
                Bỏ chọn
              </button>
            )}
          </div>

          <div className="edit2d-group edit2d-nudge-group" role="group" aria-label="Đẩy tinh chỉnh phôi đang chọn">
            <button
              type="button"
              className="btn-secondary btn-xs btn-nudge-dir"
              disabled={selectedIds.length === 0}
              onClick={() =>
                onTranslateSelection?.(selectedIds, 0, edit2DNudgeStepMm, { fromKeyboard: true })
              }
              title={`Đẩy lên +Y ${edit2DNudgeStepLabel} (phím mũi tên lên)`}
              aria-label={`Đẩy lên ${edit2DNudgeStepLabel}`}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs btn-nudge-dir"
              disabled={selectedIds.length === 0}
              onClick={() =>
                onTranslateSelection?.(selectedIds, 0, -edit2DNudgeStepMm, { fromKeyboard: true })
              }
              title={`Đẩy xuống -Y ${edit2DNudgeStepLabel} (phím mũi tên xuống)`}
              aria-label={`Đẩy xuống ${edit2DNudgeStepLabel}`}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs btn-nudge-dir"
              disabled={selectedIds.length === 0}
              onClick={() =>
                onTranslateSelection?.(selectedIds, -edit2DNudgeStepMm, 0, { fromKeyboard: true })
              }
              title={`Đẩy trái -X ${edit2DNudgeStepLabel} (phím mũi tên trái)`}
              aria-label={`Đẩy trái ${edit2DNudgeStepLabel}`}
            >
              ←
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs btn-nudge-dir"
              disabled={selectedIds.length === 0}
              onClick={() =>
                onTranslateSelection?.(selectedIds, edit2DNudgeStepMm, 0, { fromKeyboard: true })
              }
              title={`Đẩy phải +X ${edit2DNudgeStepLabel} (phím mũi tên phải)`}
              aria-label={`Đẩy phải ${edit2DNudgeStepLabel}`}
            >
              →
            </button>
            <span
              className="edit2d-step-pill mono"
              title="Bước đẩy tinh chỉnh 2D (chỉnh trong Cài đặt xưởng)"
            >
              {edit2DNudgeStepLabel}
            </span>
          </div>

          <div className="edit2d-group">
            <button
              type="button"
              className="btn-secondary btn-xs"
              disabled={selectedIds.length === 0}
              onClick={() => onRotateSelection?.(selectedIds, 90)}
              title="Xoay ngược chiều kim đồng hồ 90 độ quanh tâm cụm chọn"
            >
              Xoay 90°
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs"
              disabled={selectedIds.length === 0}
              onClick={() => onRotateSelection?.(selectedIds, 180)}
              title="Xoay 180 độ quanh tâm cụm chọn"
            >
              Xoay 180°
            </button>
            <div className="edit2d-angle-box">
              <input
                type="number"
                className="edit2d-angle-input mono"
                aria-label="Góc xoay tự do (độ)"
                step="1"
                value={freeAngleInput}
                disabled={selectedIds.length === 0}
                onChange={(e) => setFreeAngleInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleApplyFreeRotate();
                  }
                }}
              />
              <button
                type="button"
                className="btn-secondary btn-xs"
                disabled={selectedIds.length === 0}
                onClick={handleApplyFreeRotate}
                title="Xoay theo góc tự do đã nhập"
              >
                Xoay góc
              </button>
            </div>
          </div>

          <div className="edit2d-group">
            <button
              type="button"
              className="btn-danger-outline btn-xs"
              disabled={selectedIds.length === 0}
              onClick={() => {
                const toDel = [...selectedIds];
                setSelectedIds([]);
                onDeleteSelection?.(toDel);
              }}
              title="Xóa chi tiết hoặc nét cắt lạ đang chọn (phím Delete)"
            >
              Xóa chọn
            </button>
            {strayCutIds.length > 0 && (
              <button
                type="button"
                className="btn-danger-solid btn-xs"
                onClick={() => {
                  setSelectedIds([]);
                  onDeleteAllStrayCuts?.();
                }}
                title="Xóa toàn bộ nét cắt lạ nằm trong lòng chi tiết"
              >
                Xóa nét lạ ({strayCutIds.length})
              </button>
            )}
          </div>

          <div className="edit2d-group">
            <label
              className="edit2d-check"
              htmlFor="toggle-auto-shift-rip"
              title="Bật để tự đẩy đường cắt đứt cuối tấm ra sau khi kéo hoặc xoay phôi vượt sang phải (tối đa 6100 mm). Tắt để khóa cứng đường cắt đứt hiện tại."
            >
              <input
                id="toggle-auto-shift-rip"
                type="checkbox"
                checked={autoShiftRipCut}
                onChange={(e) => onToggleAutoShiftRipCut?.(e.target.checked)}
              />
              <span>Tự đẩy cắt đứt</span>
            </label>
            <label
              className="edit2d-check"
              htmlFor="toggle-draft-remnant-ref"
              title={
                sheetRemnantMode === REMNANT_MODES.OFF
                  ? 'Tấm hiện đang tắt xử lý tôn thừa ở cột thông số'
                  : 'Hiển thị lớp tham chiếu tôn thừa và xẻ khung chữ L tự cập nhật ngay sau khi thả chuột'
              }
            >
              <input
                id="toggle-draft-remnant-ref"
                type="checkbox"
                checked={showDraftRemnantRef}
                onChange={(e) => onToggleDraftRemnantRef?.(e.target.checked)}
              />
              <span>Hiện tôn thừa</span>
            </label>
            {showUpdateRipCutBtn && (
              <button
                type="button"
                className="btn-secondary btn-xs mono"
                onClick={() => onUpdateRipCutX?.(recommendedRipCutX)}
                title="Cập nhật tọa độ X của đường cắt đứt cuối tấm cách biên phôi 4.0 mm"
              >
                {recommendedRipCutX < currentRipCutX
                  ? `Thu cắt đứt X${recommendedRipCutX.toFixed(0)}`
                  : `Đẩy cắt đứt X${recommendedRipCutX.toFixed(0)}`}
              </button>
            )}
          </div>

          <div className="edit2d-group edit2d-group-right">
            <div className="zoom-segmented" role="group" aria-label="Phóng thu bản vẽ">
              <button
                type="button"
                className="btn-zoom-step"
                disabled={!sheet}
                onClick={() => zoomStep(0.8)}
                title="Thu nhỏ"
                aria-label="Thu nhỏ"
              >
                −
              </button>
              <span className="zoom-readout mono">{zoomPercent}%</span>
              <button
                type="button"
                className="btn-zoom-step"
                disabled={!sheet}
                onClick={() => zoomStep(1.25)}
                title="Phóng to"
                aria-label="Phóng to"
              >
                +
              </button>
            </div>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={!sheet}
              onClick={fitView}
            >
              Vừa khung
            </button>
          </div>
        </div>
      ) : (
        /* Thanh điều khiển Mô phỏng đường cắt 2D */
        <div className="sim-control-bar" aria-label="Điều khiển mô phỏng đường cắt">
          <div className="sim-buttons">
            <button
              type="button"
              className="btn-primary btn-sim"
              disabled={!sheet || !timeline}
              onClick={handleTogglePlay}
            >
              {isPlaying ? 'Tạm dừng' : 'Phát'}
            </button>
            <button
              type="button"
              className="btn-secondary btn-sim"
              disabled={!sheet || !timeline}
              onClick={handleRestart}
            >
              Chạy lại
            </button>
          </div>

          <div className="sim-scrubber-group">
            <input
              type="range"
              aria-label="Thanh tua mô phỏng đường cắt"
              className="sim-scrubber"
              min={0}
              max={timeline?.totalLength || 1}
              step={1}
              value={Math.min(simDistance, timeline?.totalLength || 0)}
              disabled={!sheet || !timeline}
              onChange={handleScrub}
            />
            <span className="sim-percent mono">{progressPct}%</span>
            <span
              className={`sim-status-tag ${
                simState?.currentKind === 'rapid'
                  ? 'sim-status-rapid'
                  : simState?.currentKind === 'cut' || simState?.currentKind === 'bridge'
                    ? 'sim-status-cut'
                    : ''
              }`}
            >
              {statusText}
            </span>
          </div>

          <div className="sim-speed-group">
            <div className="speed-pills" role="group" aria-label="Chọn tốc độ mô phỏng">
              {SPEED_PRESETS.map((sp) => (
                <button
                  key={sp}
                  type="button"
                  className={`btn-speed mono ${simSpeed === sp ? 'btn-speed-active' : ''}`}
                  disabled={!sheet}
                  onClick={() => setSimSpeed(sp)}
                >
                  {sp}x
                </button>
              ))}
            </div>
            <label className="sim-rapid-toggle" htmlFor="toggle-rapid-arrows">
              <input
                id="toggle-rapid-arrows"
                type="checkbox"
                checked={showRapidArrows}
                disabled={!sheet || showRemnantView}
                onChange={(e) => setShowRapidArrows(e.target.checked)}
              />
              <span>Mũi tên không tải</span>
            </label>
          </div>
        </div>
      )}

      <div ref={containerRef} className={`canvas-stage ${edit2DActive ? 'canvas-stage-edit2d' : ''}`}>
        <canvas
          ref={canvasRef}
          className={`cad-canvas ${canvasCursorClass}`}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onContextMenu={handleContextMenu}
          onDoubleClick={handleDoubleClick}
          onPointerLeave={() => {
            if (cursorTextRef.current) cursorTextRef.current.textContent = '—';
            if (hoveredPartIdRef.current !== null) {
              hoveredPartIdRef.current = null;
              setHoveredPartId(null);
            }
            if (!rectDragRef.current.active && hoveredEdgeRef.current !== null) {
              hoveredEdgeRef.current = null;
              setHoveredEdge(null);
            }
          }}
        />

        {!sheet && (
          <div className="canvas-placeholder canvas-overlay-empty">
            <p className="empty-title">Chưa chọn tấm cắt</p>
            <p className="empty-hint">
              Nạp tệp CNC, bấm <strong>Mở thư mục</strong> trên thanh đầu trang hoặc chọn từ{' '}
              <strong>Danh sách tệp mẫu</strong> ở cột trái để xem bản vẽ 2D, chỉnh sửa 2D, giữ tôn
              thừa và mô phỏng đường cắt.
            </p>
          </div>
        )}

        {/* Dải nhắc thao tác gọn khi đang ở chế độ Chỉnh sửa 2D */}
        {edit2DActive && !activeEditCollision?.hasViolation && !editBlockedNotice && (
          <div className="edit2d-hint-strip" aria-hidden="true">
            Kéo trái: di chuyển · Giữ chuột phải: xoay tự do · Quét khung: chọn nhiều
          </div>
        )}

        {/* Thanh nổi áp dụng hàng loạt Gap giữ phôi & Nối cầu khi có phôi đang chọn */}
        {edit2DActive && selectedPartIds.length > 0 && (
          <div className="edit2d-batch-dock" role="toolbar" aria-label="Tác vụ hàng loạt cho phôi đang chọn">
            <span className="edit2d-batch-label mono">{selectedPartIds.length} phôi:</span>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={() => onBatchSetMicroJoint?.(selectedPartIds, true)}
              title="Bật Gap giữ phôi cho tất cả chi tiết đang chọn"
            >
              Bật Gap
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => onBatchSetMicroJoint?.(selectedPartIds, false)}
              title="Tắt Gap giữ phôi cho tất cả chi tiết đang chọn"
            >
              Tắt Gap
            </button>
            <span className="edit2d-batch-sep" aria-hidden="true" />
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={() => onBatchSetBridgeCut?.(selectedPartIds, true)}
              title="Bật Cắt nối cầu cho các chi tiết đang chọn (phôi có Gap vẫn tự bỏ qua)"
            >
              Bật Nối cầu
            </button>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => onBatchSetBridgeCut?.(selectedPartIds, false)}
              title="Tắt Cắt nối cầu cho các chi tiết đang chọn"
            >
              Tắt Nối cầu
            </button>
          </div>
        )}

        {/* Cảnh báo va chạm và vượt khổ trực quan theo thời gian thực khi Chỉnh sửa 2D */}
        {edit2DActive && activeEditCollision?.hasViolation && (
          <div className="edit2d-collision-banner" role="alert">
            <strong>
              {dragBlockedBanner?.isBlocked
                ? `Chặn va chạm và vượt khổ (khe tối thiểu ${DEFAULT_MIN_PART_GAP_MM.toFixed(0)} mm):`
                : `Cảnh báo va chạm và vượt khổ (${activeEditCollision.issues.length}):`}
            </strong>
            <span>
              {activeEditCollision.issues
                .slice(0, 2)
                .map((it) => it.message)
                .join(' · ')}
              {activeEditCollision.issues.length > 2
                ? ` (+${activeEditCollision.issues.length - 2} cảnh báo khác)`
                : ''}
            </span>
          </div>
        )}

        {/* Thông báo chặn thao tác xoay thanh công cụ hoặc đẩy phím mũi tên */}
        {edit2DActive && editBlockedNotice && (
          <div
            className={`edit2d-blocked-toast ${activeEditCollision?.hasViolation ? 'edit2d-blocked-toast-offset' : ''}`}
            role="status"
          >
            <span>
              <strong>Đã chặn:</strong>
              {editBlockedNotice}
            </span>
            <button
              type="button"
              className="btn-dismiss-msg"
              aria-label="Đóng thông báo chặn"
              onClick={() => onDismissEditBlockedNotice?.()}
            >
              <IconClose className="ui-icon-xs" />
            </button>
          </div>
        )}

        {/* Menu chuột phải chỉnh nhanh chi tiết */}
        {contextMenu && (
          <div
            className="part-context-menu"
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            role="menu"
            aria-label="Menu chỉnh nhanh chi tiết"
          >
            <div className="context-menu-header">
              Chi tiết #{contextMenu.part.id} ({contextMenu.part.bounds.width.toFixed(0)} ×{' '}
              {contextMenu.part.bounds.height.toFixed(0)} mm)
            </div>
            <button
              type="button"
              className="context-menu-item"
              role="menuitem"
              onClick={() => {
                onTogglePartMicroJoint?.(contextMenu.part.id);
                setContextMenu(null);
              }}
            >
              {menuPartHasGap ? 'Tắt Gap giữ phôi' : 'Bật Gap giữ phôi'}
            </button>
            <button
              type="button"
              className="context-menu-item"
              role="menuitem"
              onClick={() => {
                onTogglePartBridgeCut?.(contextMenu.part.id);
                setContextMenu(null);
              }}
            >
              {menuPartHasBridge ? 'Tắt Cắt nối cầu phôi này' : 'Bật Cắt nối cầu phôi này'}
            </button>
            <button
              type="button"
              className="context-menu-item"
              role="menuitem"
              onClick={() => {
                if (contextMenu.snappedStartPoint) {
                  onSetPartStartPoint?.(contextMenu.part.id, contextMenu.snappedStartPoint);
                }
                setContextMenu(null);
              }}
            >
              Đặt điểm bắt đầu tại đây
              {contextMenu.snappedStartPoint && (
                <span className="context-menu-sub">
                  X{contextMenu.snappedStartPoint.x.toFixed(1)} · Y
                  {contextMenu.snappedStartPoint.y.toFixed(1)}
                </span>
              )}
            </button>
            {menuPartHasCustomStart && (
              <button
                type="button"
                className="context-menu-item context-menu-item-muted"
                role="menuitem"
                onClick={() => {
                  onClearPartStartPoint?.(contextMenu.part.id);
                  setContextMenu(null);
                }}
              >
                Khôi phục điểm bắt đầu tự động
              </button>
            )}
          </div>
        )}

        {/* Hộp thoại chỉnh nhanh chi tiết khi Đúp chuột */}
        {quickPart && (
          <div
            className="part-quick-dialog"
            role="dialog"
            aria-label={`Chỉnh nhanh chi tiết ${quickPart.id}`}
          >
            <div className="quick-dialog-header">
              <strong>Chỉnh nhanh chi tiết #{quickPart.id}</strong>
              <button
                type="button"
                className="btn-icon-remove"
                aria-label="Đóng hộp thoại chỉnh nhanh"
                onClick={() => setQuickEditPartInfo(null)}
              >
                <IconClose className="ui-icon-xs" />
              </button>
            </div>

            <div className="quick-dialog-body">
              <div className="quick-info-grid">
                <div className="quick-info-cell">
                  <span className="quick-info-label">Kích thước khung bao</span>
                  <strong className="mono">
                    {quickPart.bounds.width.toFixed(1)} × {quickPart.bounds.height.toFixed(1)} mm
                  </strong>
                </div>
                <div className="quick-info-cell">
                  <span className="quick-info-label">Lỗ bên trong</span>
                  <strong className="mono">{quickPart.childIds?.length ?? 0} lỗ</strong>
                </div>
                <div className="quick-info-cell">
                  <span className="quick-info-label">Phạm vi X</span>
                  <span className="mono">
                    {quickPart.bounds.minX.toFixed(1)} → {quickPart.bounds.maxX.toFixed(1)} mm
                  </span>
                </div>
                <div className="quick-info-cell">
                  <span className="quick-info-label">Phạm vi Y</span>
                  <span className="mono">
                    {quickPart.bounds.minY.toFixed(1)} → {quickPart.bounds.maxY.toFixed(1)} mm
                  </span>
                </div>
              </div>

              <div className="quick-section">
                <div className="quick-section-row">
                  <span>
                    Gap giữ phôi:{' '}
                    <strong className={quickPartHasGap ? 'text-danger' : 'text-muted'}>
                      {quickPartHasGap ? `Đang bật (${params.microJointMm} mm)` : 'Đang tắt'}
                    </strong>
                  </span>
                  <button
                    type="button"
                    className={quickPartHasGap ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'}
                    onClick={() => onTogglePartMicroJoint?.(quickPart.id)}
                  >
                    {quickPartHasGap ? 'Tắt Gap' : 'Bật Gap giữ phôi'}
                  </button>
                </div>
                <div className="quick-section-row">
                  <span>
                    Cắt nối cầu:{' '}
                    <strong className={quickPartHasBridge ? 'text-ok' : 'text-muted'}>
                      {quickPartHasBridge ? 'Cho phép nối cầu' : 'Đang tắt'}
                    </strong>
                  </span>
                  <button
                    type="button"
                    className={quickPartHasBridge ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'}
                    onClick={() => onTogglePartBridgeCut?.(quickPart.id)}
                  >
                    {quickPartHasBridge ? 'Tắt nối cầu' : 'Bật nối cầu'}
                  </button>
                </div>
              </div>

              <div className="quick-section">
                <div className="quick-section-row">
                  <span>
                    Điểm bắt đầu:{' '}
                    <strong className="mono">
                      {quickPartCustomStart
                        ? `X${quickPartCustomStart.x.toFixed(1)} · Y${quickPartCustomStart.y.toFixed(1)}`
                        : 'Tự động tối ưu'}
                    </strong>
                  </span>
                  {quickPartCustomStart && (
                    <button
                      type="button"
                      className="btn-link-inline"
                      onClick={() => onClearPartStartPoint?.(quickPart.id)}
                    >
                      Khôi phục tự động
                    </button>
                  )}
                </div>

                {quickEditPartInfo.snappedStartPoint && (
                  <button
                    type="button"
                    className="btn-secondary btn-sm quick-full-btn"
                    onClick={() =>
                      onSetPartStartPoint?.(quickPart.id, quickEditPartInfo.snappedStartPoint)
                    }
                  >
                    Đặt tại vị trí đúp chuột (X{quickEditPartInfo.snappedStartPoint.x.toFixed(1)} · Y
                    {quickEditPartInfo.snappedStartPoint.y.toFixed(1)})
                  </button>
                )}

                {quickEditPartInfo.cornerCandidates?.length > 0 && (
                  <div className="quick-corners-grid">
                    {quickEditPartInfo.cornerCandidates.map((cand) => (
                      <button
                        key={cand.label}
                        type="button"
                        className="btn-corner-pick"
                        onClick={() => onSetPartStartPoint?.(quickPart.id, cand.point)}
                      >
                        <span>{cand.label}</span>
                        <small className="mono">
                          X{cand.point.x.toFixed(1)} · Y{cand.point.y.toFixed(1)}
                        </small>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Biểu ngữ chú thích khi bật chế độ Tôn thừa sau lấy phôi */}
        {sheet && showRemnantView && (
          <div className="remnant-banner">
            <strong>Chế độ xem: Tôn thừa sau lấy phôi</strong>
            <span>{remnantBannerDetail}</span>
          </div>
        )}

        {sheet && (
          <div className="canvas-legend" aria-label="Chú giải màu bản vẽ 2D">
            {edit2DActive ? (
              <>
                <span>
                  <i className="dot dot-origin" /> Gốc máy (0,0)
                </span>
                <span>
                  <i className="dot dot-part" /> Phôi chi tiết
                </span>
                <span>
                  <i className="dot dot-selected" /> Đang chọn
                </span>
                <span>
                  <i className="dot dot-hole" /> Lỗ bên trong
                </span>
                {showDraftRemnantRef && (
                  <>
                    <span>
                      <i className="dot dot-remnant-keep" /> Tôn thừa giữ lại
                    </span>
                    <span>
                      <i className="dot dot-chop" /> Xẻ khung chữ L
                    </span>
                  </>
                )}
                <span>
                  <i className="dot dot-rip-adj" /> Cắt đứt cuối tấm
                </span>
              </>
            ) : showRemnantView ? (
              <>
                <span>
                  <i className="dot dot-remnant-keep" /> Tôn thừa giữ lại
                </span>
                <span>
                  <i className="dot dot-remnant" /> Xương phế liệu
                </span>
                <span>
                  <i className="dot dot-chop" /> Xẻ khung chữ L
                </span>
                <span>
                  <i className="dot dot-cavity" /> Khoang đã lấy phôi
                </span>
                <span>
                  <i className="dot dot-gap" /> Gap giữ phôi
                </span>
                <span>
                  <i className="dot dot-rip-adj" /> Cắt đứt cuối tấm
                </span>
              </>
            ) : (
              <>
                <span>
                  <i className="dot dot-origin" /> Gốc máy (0,0)
                </span>
                <span>
                  <i className="dot dot-part" /> Nét cắt chi tiết
                </span>
                <span>
                  <i className="dot dot-hole" /> Cổ trổ và lỗ ty
                </span>
                <span>
                  <i className="dot dot-rapid" /> Đường chạy không tải
                </span>
                <span>
                  <i className="dot dot-remnant-keep" /> Tôn thừa giữ lại
                </span>
                <span>
                  <i className="dot dot-chop" /> Xẻ khung chữ L
                </span>
                <span>
                  <i className="dot dot-gap" /> Gap giữ phôi
                </span>
                <span>
                  <i className="dot dot-rip-adj" /> Cắt đứt cuối tấm
                </span>
              </>
            )}
          </div>
        )}
      </div>

      <div className="panel-footer canvas-footer-single mono">
        <span>
          Tọa độ: <span ref={cursorTextRef}>—</span>
        </span>
        <span>
          {validation
            ? `${validation.parts.length} chi tiết · ${validation.holes.length} lỗ · Dài ${validation.bounds.maxX.toFixed(1)} mm`
            : 'Chưa có dữ liệu'}
        </span>
        <span className="canvas-footer-right">
          {edit2DActive
            ? `Lưới 100 mm · khe ≥ ${DEFAULT_MIN_PART_GAP_MM.toFixed(0)} mm · phím ↑↓←→ đẩy ${edit2DNudgeStepLabel} · Ctrl+S lưu`
            : activeEdgeForCursor
              ? 'Đang kéo cạnh tôn thừa (khóa khe ≥ 4 mm)'
              : hoveredPartId
                ? `Chi tiết #${hoveredPartId} · Đúp chuột chỉnh nhanh · Chuột phải mở menu`
                : ripCutInfo
                  ? `Cắt đứt X${ripCutInfo.x.toFixed(1)} (Y${ripCutInfo.adjustedStartY.toFixed(1)} → Y${ripCutInfo.adjustedEndY.toFixed(1)})`
                  : 'Cắt đứt cuối tấm: —'}
        </span>
      </div>
    </section>
  );
});
