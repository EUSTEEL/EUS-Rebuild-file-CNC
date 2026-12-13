import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSimulationTimeline,
  computeArcGeometry,
  findNearestStartPointOnPart,
  findPartAtPoint,
  sampleStepPoint,
  sampleTimelineAtDistance,
} from '../core/index.js';

const RULER_LEFT = 46;
const RULER_TOP = 24;
const MIN_SCALE = 0.04;
const MAX_SCALE = 15;
const BASE_SIM_SPEED_MM_PER_SEC = 500;
const SPEED_PRESETS = [1, 2, 3, 5, 10, 25, 50];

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
  if (!contour?.segments?.length) return;
  const start = worldToScreen(contour.startPoint.x, contour.startPoint.y);
  ctx.moveTo(start.sx, start.sy);

  for (const seg of contour.segments) {
    if (seg.type === 'G02' || seg.type === 'G03') {
      const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
      if (!arc) {
        const pt = worldToScreen(seg.to.x, seg.to.y);
        ctx.lineTo(pt.sx, pt.sy);
        continue;
      }
      const arcLen = Math.abs(arc.sweep) * arc.radius;
      const steps = Math.max(12, Math.ceil(arcLen / 4));
      for (let i = 1; i <= steps; i += 1) {
        const angle = arc.startAngle + (arc.sweep * i) / steps;
        const wx = arc.cx + arc.radius * Math.cos(angle);
        const wy = arc.cy + arc.radius * Math.sin(angle);
        const pt = worldToScreen(wx, wy);
        ctx.lineTo(pt.sx, pt.sy);
      }
    } else {
      const pt = worldToScreen(seg.to.x, seg.to.y);
      ctx.lineTo(pt.sx, pt.sy);
    }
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

/**
 * Vẽ chế độ "Tôn thừa sau lấy phôi":
 * - Tô phần tấm tôn kim loại còn lại sau khi đục rỗng toàn bộ các chi tiết đã lấy phôi (destination-out).
 * - Thể hiện sắc nét viền khung xương tôn thừa, các mạch cắt chẻ khung xương (cắt nối tiếp chi tiết),
 *   đường cắt đứt cuối tấm và chấm đỏ Gap giữ phôi.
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
  params,
  worldToScreen,
) {
  const offscreen = document.createElement('canvas');
  offscreen.width = Math.floor(width * dpr);
  offscreen.height = Math.floor(height * dpr);
  const rCtx = offscreen.getContext('2d');
  if (!rCtx) return;

  rCtx.save();
  rCtx.scale(dpr, dpr);

  const sheetLengthX = ripCutInfo ? ripCutInfo.x : Math.max(validation.bounds.maxX, 100);
  const p00 = worldToScreen(0, 0);
  const pMax = worldToScreen(sheetLengthX, params.maxY);
  const left = p00.sx;
  const top = pMax.sy;
  const rectW = pMax.sx - p00.sx;
  const rectH = p00.sy - pMax.sy;

  // 1. Phủ nền tấm tôn nguyên bản màu thép sáng + vân gạch chéo để nổi bật rõ phần tôn thừa còn lại
  rCtx.fillStyle = 'rgba(100, 116, 139, 0.68)';
  rCtx.fillRect(left, top, rectW, rectH);

  // Vân gạch chéo nhẹ tạo cảm giác mặt tôn kim loại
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

  // 2. Đục rỗng toàn bộ các chi tiết đã lấy phôi khỏi tấm tôn
  rCtx.globalCompositeOperation = 'destination-out';
  rCtx.fillStyle = '#000000';
  for (const part of validation.parts) {
    rCtx.beginPath();
    traceContourPath(rCtx, part.contour, worldToScreen);
    rCtx.closePath();
    rCtx.fill();
  }

  // Đục khe mảnh dọc theo các đường cắt chẻ khung xương (cắt nối tiếp chi tiết)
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

  rCtx.restore();

  // Ghép lớp tôn thừa lên bản vẽ chính
  ctx.drawImage(offscreen, 0, 0, width, height);

  // 3. Viền rõ mép ngoài tấm tôn & mép các khoang đã lấy phôi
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

  // 4. Tô nổi bật các mạch cắt chẻ khung xương do "Cắt nối tiếp chi tiết" gây ra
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

    // Đánh dấu 2 đầu mạch cắt chẻ xương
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

  // 5. Đường cắt đứt cuối tấm (cam sáng)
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

  // 6. Chấm đỏ Gap giữ phôi còn dính với khung xương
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
  if (currentKind === 'bridge') return 'Cắt nối tiếp';
  if (currentKind === 'cut') return 'Đang cắt';
  return 'Sẵn sàng';
}

export function CadCanvasPanel({
  sheet,
  validation,
  ripCutInfo,
  activeProgram,
  activeModeLabel,
  microJoints,
  bridges,
  activeMicroJointIds,
  customStartPoints,
  onTogglePartMicroJoint,
  onSetPartStartPoint,
  onClearPartStartPoint,
  params,
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const viewRef = useRef({ scale: 0.15, offsetX: 80, offsetY: 400 });
  const dragRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
  });

  const [size, setSize] = useState({ width: 0, height: 0 });
  const [cursorWorld, setCursorWorld] = useState(null);
  const [hoveredPartId, setHoveredPartId] = useState(null);
  const [focusedPartInfo, setFocusedPartInfo] = useState(null);
  const [contextMenu, setContextMenu] = useState(null);
  const [showRemnantView, setShowRemnantView] = useState(false);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [renderTick, setRenderTick] = useState(0);

  // Trạng thái trình mô phỏng đường cắt 2D
  const [isPlaying, setIsPlaying] = useState(false);
  const [simSpeed, setSimSpeed] = useState(10);
  const [simDistance, setSimDistance] = useState(0);
  const [showRapidArrows, setShowRapidArrows] = useState(true);

  const timeline = useMemo(
    () => (activeProgram ? buildSimulationTimeline(activeProgram) : null),
    [activeProgram],
  );

  // Khi đổi tấm hoặc đổi chế độ cắt, mặc định hiển thị 100% đường cắt và đóng menu chuột phải
  useEffect(() => {
    setIsPlaying(false);
    setSimDistance(timeline ? timeline.totalLength : 0);
    setContextMenu(null);
  }, [sheet?.id, timeline]);

  // Đóng menu chuột phải khi bấm phím Esc
  useEffect(() => {
    if (!contextMenu) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [contextMenu]);

  // Vòng lặp animation mô phỏng ở tốc độ 1x–50x (dừng tại cuối đường cắt đứt cuối tấm, không quay về gốc)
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
    setZoomPercent(Math.round(scale * 100));
    setRenderTick((t) => t + 1);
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

  // Vẽ Bản vẽ 2D (Chế độ mô phỏng đường cắt HOẶC Chế độ Tôn thừa sau lấy phôi)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !size.width || !size.height) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(size.width * dpr);
    canvas.height = Math.floor(size.height * dpr);

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    const W = size.width;
    const H = size.height;
    const { scale, offsetX, offsetY } = viewRef.current;

    const worldToScreen = (wx, wy) => ({
      sx: offsetX + wx * scale,
      sy: offsetY - wy * scale,
    });
    const screenToWorld = (sx, sy) => ({
      wx: (sx - offsetX) / scale,
      wy: (offsetY - sy) / scale,
    });

    // 1. Nền tối vùng bản vẽ
    ctx.fillStyle = '#0a0f16';
    ctx.fillRect(0, 0, W, H);

    if (!sheet || !validation) {
      ctx.restore();
      return;
    }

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

    const p00 = worldToScreen(0, 0);

    // Đường trục gốc X=0, Y=0
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.32)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(RULER_LEFT, p00.sy);
    ctx.lineTo(W, p00.sy);
    ctx.moveTo(p00.sx, RULER_TOP);
    ctx.lineTo(p00.sx, H);
    ctx.stroke();

    if (showRemnantView) {
      // CHẾ ĐỘ XEM "TÔN THỪA SAU LẤY PHÔI"
      drawRemnantSkeletonLayer(
        ctx,
        W,
        H,
        dpr,
        validation,
        ripCutInfo,
        bridges,
        microJoints,
        params,
        worldToScreen,
      );
      drawOriginMarker(ctx, p00);
    } else {
      // CHẾ ĐỘ BẢN VẼ 2D + MÔ PHỎNG ĐƯỜNG CẮT
      const sheetLengthX = Math.max(validation.bounds.maxX, 100);
      const pMax = worldToScreen(sheetLengthX, params.maxY);

      ctx.fillStyle = 'rgba(30, 41, 59, 0.35)';
      ctx.fillRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);

      if (validation.partsBounds.maxY > params.maxY + 1e-4) {
        const overTop = worldToScreen(sheetLengthX, validation.partsBounds.maxY);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
        ctx.fillRect(p00.sx, overTop.sy, pMax.sx - p00.sx, pMax.sy - overTop.sy);
      }

      ctx.save();
      ctx.strokeStyle = validation.exceedsMaxY ? '#ef4444' : '#38bdf8';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([7, 5]);
      ctx.strokeRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);
      ctx.restore();

      ctx.fillStyle = validation.exceedsMaxY ? '#fca5a5' : '#93c5fd';
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText(
        `Khổ chuẩn Y = ${params.maxY} mm`,
        Math.max(RULER_LEFT + 8, p00.sx + 6),
        Math.max(RULER_TOP + 14, pMax.sy - 6),
      );

      // Lớp nền phôi & chi tiết
      const isMidSim = timeline && simDistance < timeline.totalLength - 1e-3;
      for (const item of validation.classifiedContours) {
        if (item.role === 'rip_cut') continue;

        const isOverY = item.bounds.maxY > params.maxY + 1e-4;
        const hasGap = activeMicroJointIds?.has(item.id);
        const isHovered = hoveredPartId === item.id;
        const isFocused = focusedPartInfo?.part?.id === item.id;

        ctx.beginPath();
        traceContourPath(ctx, item.contour, worldToScreen);

        if (isOverY) {
          ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
          ctx.fill();
          ctx.strokeStyle = '#ef4444';
          ctx.lineWidth = 2;
        } else if (item.role === 'hole') {
          ctx.fillStyle = 'rgba(251, 191, 36, 0.12)';
          ctx.fill();
          ctx.strokeStyle = isMidSim ? 'rgba(251, 191, 36, 0.35)' : '#fbbf24';
          ctx.lineWidth = 1.4;
        } else {
          if (isFocused) {
            ctx.fillStyle = 'rgba(59, 130, 246, 0.24)';
          } else if (isHovered) {
            ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
          } else if (hasGap) {
            ctx.fillStyle = 'rgba(239, 68, 68, 0.10)';
          } else {
            ctx.fillStyle = 'rgba(56, 189, 248, 0.06)';
          }
          ctx.fill();
          ctx.strokeStyle = isFocused
            ? '#60a5fa'
            : isHovered
              ? '#7dd3fc'
              : hasGap
                ? 'rgba(248, 113, 113, 0.55)'
                : isMidSim
                  ? 'rgba(148, 163, 184, 0.35)'
                  : 'rgba(56, 189, 248, 0.45)';
          ctx.lineWidth = isFocused || isHovered ? 1.8 : 1.1;
        }
        ctx.stroke();
      }

      // Đường cắt đứt cuối tấm gốc (nét đứt tím mờ để đối chiếu)
      if (validation.ripCut) {
        const orig = validation.ripCut.contour;
        const origA = worldToScreen(orig.startPoint.x, orig.startPoint.y);
        const origB = worldToScreen(orig.endPoint.x, orig.endPoint.y);
        ctx.save();
        ctx.strokeStyle = 'rgba(167, 139, 250, 0.65)';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(origA.sx, origA.sy);
        ctx.lineTo(origB.sx, origB.sy);
        ctx.stroke();
        ctx.restore();

        if (ripCutInfo) {
          const labelPt = worldToScreen(ripCutInfo.x, ripCutInfo.yHigh);
          ctx.fillStyle = '#fdba74';
          ctx.font = '11px system-ui, sans-serif';
          ctx.fillText(
            `Cắt đứt X${ripCutInfo.x.toFixed(1)} (${ripCutInfo.yLow.toFixed(1)} → ${ripCutInfo.yHigh.toFixed(1)})`,
            labelPt.sx - 195,
            Math.max(RULER_TOP + 16, labelPt.sy - 8),
          );
        }
      }

      // Lớp Mô phỏng đường cắt & Đường chạy không tải mũi tên vàng (không còn bước về gốc)
      if (timeline && timeline.steps.length > 0) {
        if (showRapidArrows && isMidSim) {
          ctx.save();
          ctx.strokeStyle = 'rgba(250, 204, 21, 0.22)';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          for (const step of timeline.steps) {
            if (step.kind !== 'rapid' || step.endDist <= simDistance) continue;
            const a = worldToScreen(step.from.x, step.from.y);
            const b = worldToScreen(step.to.x, step.to.y);
            ctx.moveTo(a.sx, a.sy);
            ctx.lineTo(b.sx, b.sy);
          }
          ctx.stroke();
          ctx.restore();
        }

        for (const step of timeline.steps) {
          if (step.startDist > simDistance) break;
          const isPartial = step.endDist > simDistance;
          const localMax = isPartial ? Math.max(0, simDistance - step.startDist) : null;

          if (step.kind === 'rapid') {
            if (!showRapidArrows) continue;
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
            } else if (step.role === 'hole') {
              ctx.strokeStyle = '#fbbf24';
              ctx.lineWidth = 2.2;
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

        // Chấm đỏ Gap giữ phôi
        if (Array.isArray(microJoints) && microJoints.length > 0) {
          for (const mj of microJoints) {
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

        // Đánh dấu điểm bắt đầu tùy chỉnh do người dùng ghim bằng chuột phải
        if (customStartPoints) {
          for (const ptW of Object.values(customStartPoints)) {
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

        // Đầu mỏ cắt đang chạy mô phỏng
        if (simState && (isMidSim || isPlaying)) {
          const headS = worldToScreen(simState.point.x, simState.point.y);
          const isCutting = simState.currentKind === 'cut' || simState.currentKind === 'bridge';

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
    ctx.fillStyle = '#121923';
    ctx.fillRect(0, 0, W, RULER_TOP);
    ctx.fillRect(0, 0, RULER_LEFT, H);

    ctx.strokeStyle = '#2a3647';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_TOP + 0.5);
    ctx.lineTo(W, RULER_TOP + 0.5);
    ctx.moveTo(RULER_LEFT + 0.5, 0);
    ctx.lineTo(RULER_LEFT + 0.5, H);
    ctx.stroke();

    ctx.fillStyle = '#93a4b8';
    ctx.font = '10px monospace';

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let x = startX; x <= endX; x += stepMm) {
      const sx = worldToScreen(x, 0).sx;
      if (sx < RULER_LEFT || sx > W) continue;
      ctx.strokeStyle = '#475569';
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
      ctx.strokeStyle = '#475569';
      ctx.beginPath();
      ctx.moveTo(RULER_LEFT - 5, sy);
      ctx.lineTo(RULER_LEFT, sy);
      ctx.stroke();
      ctx.fillText(String(y), RULER_LEFT - 7, sy);
    }

    ctx.fillStyle = '#161d27';
    ctx.fillRect(0, 0, RULER_LEFT, RULER_TOP);
    ctx.fillStyle = '#93a4b8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('mm', RULER_LEFT / 2, RULER_TOP / 2);

    ctx.restore();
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
    microJoints,
    bridges,
    activeMicroJointIds,
    customStartPoints,
    hoveredPartId,
    focusedPartInfo,
    params,
    size,
    renderTick,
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
    setZoomPercent(Math.round(nextScale * 100));
    setRenderTick((t) => t + 1);
  };

  // Tách Pan sang kéo Chuột trái (0) / Chuột giữa (1) để không xung đột Chuột phải (2)
  const handlePointerDown = (e) => {
    if (!sheet) return;
    if (e.button === 2) return; // Chuột phải dành riêng cho menu chỉnh nhanh
    if (contextMenu) setContextMenu(null);
    if (e.button !== 0 && e.button !== 1) return;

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
      setRenderTick((t) => t + 1);
    }

    const { scale, offsetX, offsetY } = viewRef.current;
    const wx = (sx - offsetX) / scale;
    const wy = (offsetY - sy) / scale;
    setCursorWorld({ x: wx, y: wy });

    if (!dragRef.current.active && validation && sx > RULER_LEFT && sy > RULER_TOP) {
      const hit = findPartAtPoint(validation, wx, wy);
      setHoveredPartId(hit ? hit.id : null);
    }
  };

  const handlePointerUp = (e) => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Bỏ qua nếu pointer chưa capture
    }
  };

  // Chuột phải: bắt trúng chi tiết/đỉnh và mở menu chỉnh nhanh (Bật/tắt Gap, Đặt điểm bắt đầu)
  const handleContextMenu = (e) => {
    e.preventDefault();
    if (!sheet || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = hitTestAtScreen(sx, sy);

    if (!hit) {
      setContextMenu(null);
      return;
    }

    const menuW = 225;
    const menuH = 148;
    const left = Math.max(8, Math.min(rect.width - menuW - 8, sx));
    const top = Math.max(8, Math.min(rect.height - menuH - 8, sy));

    setContextMenu({
      x: left,
      y: top,
      part: hit.part,
      snappedStartPoint: hit.snappedStartPoint,
    });
  };

  // Đúp chuột: bắt trúng chi tiết & đỉnh (kiến trúc sẵn sàng mở rộng chỉnh sửa nhanh ở Đợt 3)
  const handleDoubleClick = (e) => {
    if (!sheet || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const hit = hitTestAtScreen(sx, sy);
    setContextMenu(null);
    setFocusedPartInfo(hit);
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
    setZoomPercent(Math.round(nextScale * 100));
    setRenderTick((t) => t + 1);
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
  const menuPartHasCustomStart = contextMenu
    ? Boolean(customStartPoints?.[contextMenu.part.id])
    : false;

  return (
    <section className="panel panel-center" aria-label="Bản vẽ 2D">
      <div className="panel-header canvas-header-wrap">
        <div className="canvas-title-group">
          <h2>Bản vẽ 2D</h2>
          {sheet && <span className="badge">{sheet.name}</span>}
          {sheet && activeModeLabel && (
            <span className="mode-pill-header">{activeModeLabel}</span>
          )}
        </div>
        <div className="sim-toolbar">
          <button
            type="button"
            className={`btn-remnant-toggle ${showRemnantView ? 'btn-remnant-toggle-active' : ''}`}
            disabled={!sheet}
            onClick={() => {
              setIsPlaying(false);
              setContextMenu(null);
              setShowRemnantView((v) => !v);
            }}
            title="Xem phần tôn thừa khung xương còn lại sau khi lấy hết phôi chi tiết"
          >
            Tôn thừa sau lấy phôi
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={!sheet}
            onClick={() => zoomStep(1.25)}
            title="Phóng to"
          >
            +
          </button>
          <span className="zoom-readout">{zoomPercent}%</span>
          <button
            type="button"
            className="btn-ghost"
            disabled={!sheet}
            onClick={() => zoomStep(0.8)}
            title="Thu nhỏ"
          >
            −
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={!sheet}
            onClick={fitView}
          >
            Vừa khung
          </button>
        </div>
      </div>

      {/* Thanh điều khiển Mô phỏng đường cắt 2D */}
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
          <span className="sim-percent">{progressPct}%</span>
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
          <span className="sim-speed-label">Tốc độ:</span>
          <div className="speed-pills" role="group" aria-label="Chọn tốc độ mô phỏng">
            {SPEED_PRESETS.map((sp) => (
              <button
                key={sp}
                type="button"
                className={`btn-speed ${simSpeed === sp ? 'btn-speed-active' : ''}`}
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

      <div ref={containerRef} className="canvas-stage">
        <canvas
          ref={canvasRef}
          className={`cad-canvas ${
            !sheet
              ? ''
              : hoveredPartId
                ? 'cad-canvas-pointer'
                : 'cad-canvas-interactive'
          }`}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onContextMenu={handleContextMenu}
          onDoubleClick={handleDoubleClick}
          onPointerLeave={() => {
            setCursorWorld(null);
            setHoveredPartId(null);
          }}
        />

        {!sheet && (
          <div className="canvas-placeholder canvas-overlay-empty">
            <p className="empty-title">Chưa chọn tấm cắt</p>
            <p className="empty-hint">
              Nạp tệp <code>.CNC</code> hoặc chọn nhanh <code>197.CNC</code> /{' '}
              <code>16617.CNC</code> ở cột trái để xem bản vẽ 2D, so sánh 3 chế độ và mô phỏng đường cắt.
            </p>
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

        {/* Biểu ngữ chú thích khi bật chế độ Tôn thừa sau lấy phôi */}
        {sheet && showRemnantView && (
          <div className="remnant-banner">
            <strong>Chế độ xem: Tôn thừa sau lấy phôi</strong>
            <span>
              {bridges?.length > 0
                ? ` · Có ${bridges.length} mạch cắt nối tiếp chẻ khung xương (màu đỏ hồng)`
                : ' · Khung xương tôn thừa liền mảnh (chưa bật cắt nối tiếp)'}
            </span>
          </div>
        )}

        {sheet && (
          <div className="canvas-legend" aria-label="Chú giải màu bản vẽ 2D">
            {showRemnantView ? (
              <>
                <span>
                  <i className="dot dot-remnant" /> Tôn thừa còn lại
                </span>
                <span>
                  <i className="dot dot-cavity" /> Khoang đã lấy phôi
                </span>
                <span>
                  <i className="dot dot-bridge" /> Mạch cắt chẻ xương (nối tiếp)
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
                  <i className="dot dot-hole" /> Cổ trổ / lỗ tyren
                </span>
                <span>
                  <i className="dot dot-rapid" /> Đường chạy không tải
                </span>
                <span>
                  <i className="dot dot-gap" /> Gap giữ phôi
                </span>
                <span>
                  <i className="dot dot-rip-adj" /> Cắt đứt cuối tấm
                </span>
                <span>
                  <i className="dot dot-over" /> Vượt khổ Y
                </span>
              </>
            )}
          </div>
        )}
      </div>

      <div className="panel-footer">
        <span>
          Tọa độ:{' '}
          {cursorWorld
            ? `X ${cursorWorld.x.toFixed(1)} · Y ${cursorWorld.y.toFixed(1)} mm`
            : '—'}
        </span>
        <span>
          {validation
            ? `Chi tiết: ${validation.parts.length} | Lỗ: ${validation.holes.length} | Dài X: ${validation.bounds.maxX.toFixed(1)} mm`
            : 'Chưa có dữ liệu'}
        </span>
        <span>
          {focusedPartInfo
            ? `Đang chọn chi tiết #${focusedPartInfo.part.id} (${focusedPartInfo.part.bounds.width.toFixed(0)}×${focusedPartInfo.part.bounds.height.toFixed(0)} mm) — Chuột phải để chỉnh nhanh`
            : hoveredPartId
              ? `Chi tiết #${hoveredPartId} — Chuột phải để bật Gap / đặt điểm bắt đầu`
              : ripCutInfo
                ? `Cắt đứt cuối tấm X${ripCutInfo.x.toFixed(1)}: Y${ripCutInfo.adjustedStartY.toFixed(1)} → Y${ripCutInfo.adjustedEndY.toFixed(1)}`
                : 'Đường cắt đứt cuối tấm: —'}
        </span>
      </div>
    </section>
  );
}
