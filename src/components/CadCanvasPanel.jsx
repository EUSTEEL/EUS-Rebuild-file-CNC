import { useCallback, useEffect, useRef, useState } from 'react';
import { computeArcGeometry } from '../core/index.js';

const RULER_LEFT = 46;
const RULER_TOP = 24;
const MIN_SCALE = 0.04;
const MAX_SCALE = 15;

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

export function CadCanvasPanel({ sheet, validation, ripCutInfo, params }) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const viewRef = useRef({ scale: 0.15, offsetX: 80, offsetY: 400 });
  const dragRef = useRef({ active: false, lastX: 0, lastY: 0 });

  const [size, setSize] = useState({ width: 0, height: 0 });
  const [cursorWorld, setCursorWorld] = useState(null);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [renderTick, setRenderTick] = useState(0);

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

  // Theo dõi kích thước vùng canvas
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

  // Tự động fit góc nhìn khi đổi tấm hoặc khi canvas có kích thước lần đầu
  useEffect(() => {
    if (sheet && size.width > 0 && size.height > 0) {
      fitView();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet?.id, size.width > 0 && size.height > 0]);

  // Vẽ Canvas CAD 2D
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

    // 1. Nền tối vùng vẽ
    ctx.fillStyle = '#0a0f16';
    ctx.fillRect(0, 0, W, H);

    if (!sheet || !validation) {
      ctx.restore();
      return;
    }

    // Clip trong khu vực đồ họa (không đè lên thước)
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

    // 3. Khung khổ tôn chuẩn (0..sheetLen x 0..maxY) nét đứt
    const sheetLengthX = Math.max(validation.bounds.maxX, 100);
    const p00 = worldToScreen(0, 0);
    const pMax = worldToScreen(sheetLengthX, params.maxY);

    // Tô nền khổ tôn nhẹ
    ctx.fillStyle = 'rgba(30, 41, 59, 0.35)';
    ctx.fillRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);

    // Tô đỏ vùng vượt khổ Y nếu có chi tiết vượt quá params.maxY
    if (validation.partsBounds.maxY > params.maxY + 1e-4) {
      const pOverTop = worldToScreen(sheetLengthX, validation.partsBounds.maxY);
      ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
      ctx.fillRect(
        p00.sx,
        pOverTop.sy,
        pMax.sx - p00.sx,
        pMax.sy - pOverTop.sy,
      );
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

    // Khung khổ tôn ngang chuẩn nét đứt
    ctx.save();
    ctx.strokeStyle = validation.exceedsMaxY ? '#ef4444' : '#38bdf8';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([7, 5]);
    ctx.strokeRect(p00.sx, pMax.sy, pMax.sx - p00.sx, p00.sy - pMax.sy);
    ctx.restore();

    // Nhãn đường giới hạn khổ Y chuẩn
    ctx.fillStyle = validation.exceedsMaxY ? '#fca5a5' : '#93c5fd';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(
      `Khổ chuẩn Y = ${params.maxY} mm`,
      Math.max(RULER_LEFT + 8, p00.sx + 6),
      pMax.sy - 6,
    );

    // 4. Vẽ các chi tiết (biên ngoài) & lỗ trong
    for (const item of validation.classifiedContours) {
      if (item.role === 'rip_cut') continue;

      const isOverY = item.bounds.maxY > params.maxY + 1e-4;
      ctx.beginPath();
      traceContourPath(ctx, item.contour, worldToScreen);

      if (isOverY) {
        ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
        ctx.fill();
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2;
      } else if (item.role === 'hole') {
        ctx.fillStyle = 'rgba(251, 191, 36, 0.15)';
        ctx.fill();
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.8;
      } else {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.08)';
        ctx.fill();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.4;
      }
      ctx.stroke();
    }

    // 5. Vẽ đường Rip Cut TRƯỚC và SAU khi bù
    if (validation.ripCut) {
      const orig = validation.ripCut.contour;
      const origA = worldToScreen(orig.startPoint.x, orig.startPoint.y);
      const origB = worldToScreen(orig.endPoint.x, orig.endPoint.y);

      // Rip Cut gốc (nét đứt tím)
      ctx.save();
      ctx.strokeStyle = '#a78bfa';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(origA.sx, origA.sy);
      ctx.lineTo(origB.sx, origB.sy);
      ctx.stroke();
      ctx.restore();

      // Rip Cut sau khi bù (nét liền cam sáng, hơi lệch 2px để thấy rõ cả 2 lớp khi zoom)
      if (ripCutInfo) {
        const adjA = worldToScreen(ripCutInfo.x, ripCutInfo.adjustedStartY);
        const adjB = worldToScreen(ripCutInfo.x, ripCutInfo.adjustedEndY);

        ctx.save();
        ctx.strokeStyle = '#f97316';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(adjA.sx + 2.5, adjA.sy);
        ctx.lineTo(adjB.sx + 2.5, adjB.sy);
        ctx.stroke();

        // Đánh dấu 2 đầu mút sau khi bù
        ctx.fillStyle = '#f97316';
        ctx.beginPath();
        ctx.arc(adjA.sx + 2.5, adjA.sy, 3.5, 0, Math.PI * 2);
        ctx.arc(adjB.sx + 2.5, adjB.sy, 3.5, 0, Math.PI * 2);
        ctx.fill();

        // Nhãn tọa độ Rip Cut
        ctx.fillStyle = '#fdba74';
        ctx.font = '11px system-ui, sans-serif';
        ctx.fillText(
          `Rip X${ripCutInfo.x.toFixed(1)} (${ripCutInfo.yLow.toFixed(1)} → ${ripCutInfo.yHigh.toFixed(1)})`,
          adjB.sx - 155,
          Math.max(RULER_TOP + 16, adjB.sy - 8),
        );
        ctx.restore();
      }
    }

    ctx.restore(); // kết thúc clip vùng vẽ

    // 6. Vẽ thanh thước tọa độ X (phía trên) và Y (bên trái)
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

    // Vạch thước X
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

    // Vạch thước Y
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

    // Ô góc giao thước
    ctx.fillStyle = '#161d27';
    ctx.fillRect(0, 0, RULER_LEFT, RULER_TOP);
    ctx.fillStyle = '#93a4b8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('mm', RULER_LEFT / 2, RULER_TOP / 2);

    ctx.restore();
  }, [sheet, validation, ripCutInfo, params.maxY, size, renderTick]);

  // Xử lý Zoom theo con trỏ chuột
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

  // Xử lý Pan kéo thả
  const handlePointerDown = (e) => {
    if (!sheet) return;
    dragRef.current = { active: true, lastX: e.clientX, lastY: e.clientY };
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
    setCursorWorld({
      x: (sx - offsetX) / scale,
      y: (offsetY - sy) / scale,
    });
  };

  const handlePointerUp = (e) => {
    if (dragRef.current.active) {
      dragRef.current.active = false;
      e.currentTarget.releasePointerCapture(e.pointerId);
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

  return (
    <section className="panel panel-center" aria-label="Canvas CAD 2D">
      <div className="panel-header">
        <div className="canvas-title-group">
          <h2>Canvas CAD 2D</h2>
          {sheet && <span className="badge">{sheet.name}</span>}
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

      <div ref={containerRef} className="canvas-stage">
        <canvas
          ref={canvasRef}
          className={`cad-canvas ${sheet ? 'cad-canvas-interactive' : ''}`}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => setCursorWorld(null)}
        />

        {!sheet && (
          <div className="canvas-placeholder canvas-overlay-empty">
            <p className="empty-title">Chưa chọn tấm CNC</p>
            <p className="empty-hint">
              Nạp file <code>.CNC</code> hoặc chọn nhanh <code>197.CNC</code> /{' '}
              <code>16617.CNC</code> ở cột trái để xem bản vẽ CAD 2D và kiểm tra khổ tôn.
            </p>
          </div>
        )}

        {sheet && (
          <div className="canvas-legend" aria-label="Chú giải màu CAD">
            <span>
              <i className="dot dot-part" /> Chi tiết
            </span>
            <span>
              <i className="dot dot-hole" /> Lỗ trong
            </span>
            <span>
              <i className="dot dot-over" /> Vượt khổ Y
            </span>
            <span>
              <i className="dot dot-rip-orig" /> Rip gốc
            </span>
            <span>
              <i className="dot dot-rip-adj" /> Rip sau bù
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
            ? `Chi tiết: ${validation.parts.length} | Lỗ: ${validation.holes.length} | Max X: ${validation.bounds.maxX.toFixed(1)} mm`
            : 'Chưa có dữ liệu'}
        </span>
        <span>
          {ripCutInfo
            ? `Rip Cut X${ripCutInfo.x.toFixed(1)}: Y${ripCutInfo.originalStartY.toFixed(1)}..${ripCutInfo.originalEndY.toFixed(1)} → Y${ripCutInfo.adjustedStartY.toFixed(1)}..${ripCutInfo.adjustedEndY.toFixed(1)}`
            : 'Rip Cut: —'}
        </span>
      </div>
    </section>
  );
}
