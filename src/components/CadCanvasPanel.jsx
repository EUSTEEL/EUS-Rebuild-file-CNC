import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSimulationTimeline,
  computeArcGeometry,
  findPartAtPoint,
  sampleStepPoint,
  sampleTimelineAtDistance,
} from '../core/index.js';

const RULER_LEFT = 46;
const RULER_TOP = 24;
const MIN_SCALE = 0.04;
const MAX_SCALE = 15;
const BASE_SIM_SPEED_MM_PER_SEC = 500;
const SPEED_PRESETS = [1, 5, 10, 25, 50];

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
  activeMicroJointIds,
  onTogglePartMicroJoint,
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

  // Khi đổi tấm hoặc đổi chế độ cắt, mặc định hiển thị toàn bộ đường chạy (100%) và dừng mô phỏng
  useEffect(() => {
    setIsPlaying(false);
    setSimDistance(timeline ? timeline.totalLength : 0);
  }, [sheet?.id, timeline]);

  // Vòng lặp animation mô phỏng mượt mà ở tốc độ 1x–50x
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
    setSimDistance(0);
    setIsPlaying(true);
  };

  const handleScrub = (e) => {
    const val = Number.parseFloat(e.target.value);
    if (Number.isFinite(val)) {
      setIsPlaying(false);
      setSimDistance(val);
    }
  };

  const fitView = useCallback(() => {
    const { width, height } = size;
    if (!width || !height || !validation) return;

    const plotW = Math.max(100, width - RULER_LEFT - 24);
    const plotH = Math.max(100, height - RULER_TOP - 24);

    const maxX = Math.max(validation.bounds.maxX, 1000);
    const maxY = Math.max(
      validation.bounds.maxY,
      params.maxY,
      ripCutInfo ? ripCutInfo.yHigh : 0,
      1200,
    );
    const minY = Math.min(validation.bounds.minY, ripCutInfo ? ripCutInfo.yLow : 0, 0);

    const worldW = maxX + 120;
    const worldH = maxY - minY + 120;
    const scale = Math.max(MIN_SCALE, Math.min(plotW / worldW, plotH / worldH));

    const offsetX = RULER_LEFT + (plotW - maxX * scale) / 2 + 12;
    const midY = (minY + maxY) / 2;
    const offsetY = RULER_TOP + plotH / 2 + midY * scale + 12;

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

  // Vẽ Bản vẽ 2D + Lớp mô phỏng đường cắt + Mũi tên chạy không tải + Chấm đỏ cầu giữ phôi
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

    // 2. Lưới tọa độ
    const stepMm = chooseGridStep(scale);
    const topLeftW = screenToWorld(RULER_LEFT, RULER_TOP);
    const bottomRightW = screenToWorld(W, H);

    const startX = Math.floor(topLeftW.wx / stepMm) * stepMm;
    const endX = Math.ceil(bottomRightW.wx / stepMm) * stepMm;
    const startY = Math.floor(bottomRightW.wy / stepMm) * stepMm;
    const endY = Math.ceil(topLeftW.wy / stepMm) * stepMm;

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

    // 3. Khung khổ tôn chuẩn nét đứt
    const sheetLengthX = Math.max(validation.bounds.maxX, 100);
    const p00 = worldToScreen(0, 0);
    const pMax = worldToScreen(sheetLengthX, params.maxY);

    ctx.fillStyle = 'rgba(30, 41, 59, 0.35)';
    ctx.fillRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);

    if (validation.partsBounds.maxY > params.maxY + 1e-4) {
      const pOverTop = worldToScreen(sheetLengthX, validation.partsBounds.maxY);
      ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
      ctx.fillRect(p00.sx, pOverTop.sy, pMax.sx - p00.sx, pMax.sy - pOverTop.sy);
    }

    // Đường trục gốc X=0, Y=0
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(RULER_LEFT, p00.sy);
    ctx.lineTo(W, p00.sy);
    ctx.moveTo(p00.sx, RULER_TOP);
    ctx.lineTo(p00.sx, H);
    ctx.stroke();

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
      pMax.sy - 6,
    );

    // 4. Lớp nền phôi & chi tiết (mờ dịu để làm nổi bật nét cắt đang mô phỏng)
    const isMidSim = timeline && simDistance < timeline.totalLength - 1e-3;
    for (const item of validation.classifiedContours) {
      if (item.role === 'rip_cut') continue;

      const isOverY = item.bounds.maxY > params.maxY + 1e-4;
      const hasGap = activeMicroJointIds?.has(item.id);
      const isHovered = hoveredPartId === item.id;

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
        if (isHovered) {
          ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
        } else if (hasGap) {
          ctx.fillStyle = 'rgba(239, 68, 68, 0.10)';
        } else {
          ctx.fillStyle = 'rgba(56, 189, 248, 0.06)';
        }
        ctx.fill();
        ctx.strokeStyle = isHovered
          ? '#7dd3fc'
          : hasGap
            ? 'rgba(248, 113, 113, 0.55)'
            : isMidSim
              ? 'rgba(148, 163, 184, 0.35)'
              : 'rgba(56, 189, 248, 0.45)';
        ctx.lineWidth = isHovered ? 1.8 : 1.1;
      }
      ctx.stroke();
    }

    // 5. Đường cắt đứt cuối tấm gốc (nét đứt tím mờ để đối chiếu trước/sau bù)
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
        const adjB = worldToScreen(ripCutInfo.x, ripCutInfo.yHigh);
        ctx.fillStyle = '#fdba74';
        ctx.font = '11px system-ui, sans-serif';
        ctx.fillText(
          `Cắt đứt X${ripCutInfo.x.toFixed(1)} (${ripCutInfo.yLow.toFixed(1)} → ${ripCutInfo.yHigh.toFixed(1)})`,
          adjB.sx - 185,
          Math.max(RULER_TOP + 16, adjB.sy - 8),
        );
      }
    }

    // 6. Lớp Mô phỏng đường cắt (từ đầu đến simDistance) & Đường chạy không tải mũi tên vàng
    if (timeline && timeline.steps.length > 0) {
      // 6a. Vẽ trước đường chạy không tải CHƯA đi qua (vàng nhạt nét đứt) nếu bật hiển thị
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

      // 6b. Vẽ tất cả các bước ĐÃ đi qua (hoặc đang đi dở tại simDistance)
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
          ctx.strokeStyle = step.isReturnHome
            ? 'rgba(250, 204, 21, 0.65)'
            : '#facc15';
          ctx.lineWidth = step.isReturnHome ? 1.3 : 1.5;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(fromS.sx, fromS.sy);
          ctx.lineTo(toS.sx, toS.sy);
          ctx.stroke();
          ctx.restore();

          // Mũi tên vàng chỉ hướng chạy không tải
          drawArrowHead(ctx, fromS, toS, '#facc15', 7);
        } else if (step.kind === 'bridge') {
          ctx.save();
          ctx.strokeStyle = '#c084fc';
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          traceStepSegment(ctx, step, worldToScreen, localMax);
          ctx.stroke();
          ctx.restore();
        } else {
          // Nét cắt chính: phân màu rõ chi tiết / lỗ trong / cắt đứt cuối tấm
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

      // 6c. Chấm đỏ cầu giữ phôi (hiển thị nổi bật tại vị trí cầu giữ phôi)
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

      // 6d. Đầu mỏ cắt đang chạy mô phỏng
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

    ctx.restore(); // kết thúc clip vùng bản vẽ

    // 7. Thanh thước tọa độ X (trên) và Y (trái)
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
    microJoints,
    activeMicroJointIds,
    hoveredPartId,
    params.maxY,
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

  const handlePointerDown = (e) => {
    if (!sheet) return;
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
    const wasClick = !dragRef.current.moved;
    dragRef.current.active = false;
    e.currentTarget.releasePointerCapture(e.pointerId);

    // Nếu là cú bấm trực tiếp lên chi tiết -> bật/tắt Chừa cầu giữ phôi cho chi tiết đó
    if (wasClick && sheet && validation && canvasRef.current && onTogglePartMicroJoint) {
      const rect = canvasRef.current.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (sx > RULER_LEFT && sy > RULER_TOP) {
        const { scale, offsetX, offsetY } = viewRef.current;
        const wx = (sx - offsetX) / scale;
        const wy = (offsetY - sy) / scale;
        const hit = findPartAtPoint(validation, wx, wy);
        if (hit) {
          onTogglePartMicroJoint(hit.id);
        }
      }
    }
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

  return (
    <section className="panel panel-center" aria-label="Bản vẽ 2D">
      <div className="panel-header">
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
              disabled={!sheet}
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

        {sheet && (
          <div className="canvas-legend" aria-label="Chú giải màu bản vẽ 2D">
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
              <i className="dot dot-gap" /> Chừa cầu giữ phôi
            </span>
            <span>
              <i className="dot dot-rip-adj" /> Cắt đứt cuối tấm
            </span>
            <span>
              <i className="dot dot-over" /> Vượt khổ Y
            </span>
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
          {hoveredPartId
            ? `Bấm để bật/tắt chừa cầu giữ phôi cho chi tiết #${hoveredPartId}`
            : ripCutInfo
              ? `Cắt đứt cuối tấm X${ripCutInfo.x.toFixed(1)}: Y${ripCutInfo.adjustedStartY.toFixed(1)} → Y${ripCutInfo.adjustedEndY.toFixed(1)}`
              : 'Đường cắt đứt cuối tấm: —'}
        </span>
      </div>
    </section>
  );
}
